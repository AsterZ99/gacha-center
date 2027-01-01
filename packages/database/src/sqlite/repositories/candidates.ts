// SQLite 版「Agent 候选排期 + 人工核对」仓库 —— 与 MariaDB src/repositories/candidates.ts
// 同名同返回结构（类型直接从 MariaDB 版 `import type` 复用，运行时零依赖）。
//
// 语义复刻要点（与 MariaDB 版一致）：
//   · 去重指纹 candidateContentHash 含 target_event_id；legacyCandidateContentHash 不含，
//     用于升级期识别旧候选并原子改写（同目标才复用）。
//   · 创建：同 content_hash 复投返回已有行（created=false）；唯一键冲突兜底回读；
//     读回失败抛 CandidateWriteAmbiguousError（写入结果不明）。
//   · 确认/驳回单事务：拒绝只改候选状态；确认锁候选 + 目标事件，校验目标存在/区服类型一致/
//     review_version 乐观锁，更新 events 时间与分侧可信度、置 manual_override=1、写
//     event_changes(manual_confirmed)，并把候选置 accepted。
//   · 无 target_event_id 的确认 = 新活动确认：按 ADR-004 重检身份（稳定四元组优先，其次
//     同源+同标题+窗口重叠+候选唯一），命中唯一正式行返回 matched_existing；多条→歧义；
//     身份不足→identity_required，不创建。
//
// 方言差异：SQLite 无 `SELECT ... FOR UPDATE` / GET_LOCK；`db.transaction`（BEGIN IMMEDIATE）
// 已取得写锁，事务内先读后写等价于 MariaDB 的行锁 + 命名锁串行化。时刻列存 UTC ISO8601 文本。
import { createHash } from 'node:crypto';
import {
  contentHashOf, fallbackKeyOf, normalizeTitle, stableIdOf, statusOf, windowsOverlap,
} from '@gacha-center/calendar-adapter';
import type { AsyncDatabase } from '../connection.ts';
import { isoToMs, toIso } from '../connection.ts';
import type {
  CandidateInput, CandidateRow, ReviewOutcome, TargetEventSnapshot,
} from '../../repositories/candidates.ts';

export type { CandidateInput, CandidateRow, ReviewOutcome, TargetEventSnapshot };

/** 候选写入结果不明（与 MariaDB 版同名同字段）。 */
export class CandidateWriteAmbiguousError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'CandidateWriteAmbiguousError';
    (this as { cause?: unknown }).cause = cause;
  }
}

const toMs = (v: string | null | undefined): number | null => isoToMs(v ?? null);
const titleNorm = (title: string): string => title.trim().normalize('NFKC').toLowerCase();
const iso = (ms: number | null) => (ms == null ? '' : new Date(ms).toISOString());
const toIsoOrNull = (ms: number | null): string | null => (ms == null ? null : toIso(ms));

/** 事件类型从旧 core `event` 迁移到新解析器 `version`（或反向）后，既有候选仍应可确认到原事件。 */
function compatibleTargetKind(candidateKind: string, targetKind: string): boolean {
  if (candidateKind === targetKind) return true;
  return (candidateKind === 'event' && targetKind === 'version')
    || (candidateKind === 'version' && targetKind === 'event');
}

function compatibleTargetKinds(kind: string): string[] {
  return kind === 'event' || kind === 'version' ? ['event', 'version'] : [kind];
}

/** SQLite 唯一约束冲突（UNIQUE / PRIMARY KEY）。node:sqlite 用 message + errcode 表达。 */
function isUniqueViolation(e: unknown): boolean {
  const err = e as { errcode?: number; message?: string };
  return err?.errcode === 2067 || err?.errcode === 1555 || /UNIQUE constraint failed/i.test(String(err?.message ?? ''));
}

/** 旧版指纹（不含 targetEventId）：仅用于升级期识别/迁移既有候选。 */
export function legacyCandidateContentHash(input: Pick<CandidateInput,
  'gameServerId' | 'kind' | 'title' | 'startsAt' | 'endsAt' | 'sourceUrl'>): string {
  return createHash('sha1')
    .update(`${input.gameServerId}|${input.kind}|${titleNorm(input.title)}|${iso(input.startsAt)}|${iso(input.endsAt)}|${input.sourceUrl}`)
    .digest('hex');
}

/** 去重指纹：区服|类型|归一标题|开始|结束|来源链接|目标事件。
 * 必须含 targetEventId：同一内容对不同事件的变更建议是两条候选；同目标重复提交才去重。 */
export function candidateContentHash(input: Pick<CandidateInput,
  'gameServerId' | 'kind' | 'title' | 'startsAt' | 'endsAt' | 'sourceUrl' | 'targetEventId'>): string {
  const target = input.targetEventId == null ? '' : String(input.targetEventId);
  return createHash('sha1')
    .update(`${input.gameServerId}|${input.kind}|${titleNorm(input.title)}|${iso(input.startsAt)}|${iso(input.endsAt)}|${input.sourceUrl}|${target}`)
    .digest('hex');
}

function mapRow(r: Record<string, unknown>): CandidateRow {
  const targetId = r.target_event_id == null ? null : Number(r.target_event_id);
  return {
    id: Number(r.id),
    gameServerId: String(r.game_server_id),
    kind: String(r.kind),
    title: String(r.title),
    subtitle: r.subtitle == null ? null : String(r.subtitle),
    startsAt: toMs(r.starts_at as string | null),
    endsAt: toMs(r.ends_at as string | null),
    startsConfidence: String(r.starts_confidence),
    endsConfidence: String(r.ends_confidence),
    sourceUrl: String(r.source_url),
    sourceLabel: String(r.source_label),
    sourceTrust: String(r.source_trust),
    evidence: r.evidence == null ? null : String(r.evidence),
    sourceKey: r.source_key == null ? null : String(r.source_key),
    sourceNamespace: r.source_namespace == null ? null : String(r.source_namespace),
    sourceNoticeId: r.source_notice_id == null ? null : String(r.source_notice_id),
    sourceItemId: r.source_item_id == null ? null : String(r.source_item_id),
    status: String(r.status),
    targetEventId: targetId,
    targetEvent: targetId == null || r.t_target_id == null ? null : {
      id: Number(r.t_target_id),
      title: String(r.t_title),
      startsAt: toMs(r.t_starts_at as string | null),
      endsAt: toMs(r.t_ends_at as string | null),
      startsConfidence: String(r.t_starts_confidence),
      endsConfidence: String(r.t_ends_confidence),
      status: String(r.t_status),
      externalKey: String(r.t_external_key),
      updatedAt: toMs(r.t_updated_at as string | null)!,
      version: Number(r.t_review_version),
    },
    reviewNote: r.review_note == null ? null : String(r.review_note),
    reviewedBy: r.reviewed_by == null ? null : String(r.reviewed_by),
    reviewedAt: toMs(r.reviewed_at as string | null),
    createdByClient: r.created_by_client == null ? null : String(r.created_by_client),
    contentHash: String(r.content_hash),
    createdAt: toMs(r.created_at as string | null)!,
    updatedAt: toMs(r.updated_at as string | null)!,
  };
}

const SELECT = `SELECT c.id, c.game_server_id, c.kind, c.title, c.subtitle, c.starts_at, c.ends_at,
  c.starts_confidence, c.ends_confidence, c.source_url, c.source_label, c.source_trust, c.evidence,
  c.source_key, c.source_namespace, c.source_notice_id, c.source_item_id,
  c.status, c.target_event_id, c.review_note, c.reviewed_by, c.reviewed_at, c.created_by_client,
  c.content_hash, c.created_at, c.updated_at,
  te.id AS t_target_id, te.title AS t_title, te.starts_at AS t_starts_at, te.ends_at AS t_ends_at,
  te.starts_confidence AS t_starts_confidence, te.ends_confidence AS t_ends_confidence,
  te.status AS t_status, te.external_key AS t_external_key, te.updated_at AS t_updated_at, te.review_version AS t_review_version
  FROM event_candidates c LEFT JOIN events te ON te.id = c.target_event_id`;

async function readCandidateById(db: AsyncDatabase, id: number): Promise<CandidateRow | null> {
  const row = await db.prepare(`${SELECT} WHERE c.id = ?`).get<Record<string, unknown>>(id);
  return row ? mapRow(row) : null;
}

/** 候选写入；同 content_hash 复投返回已有行（created=false），不重复落库。
 *  升级兼容：旧指纹（不含 targetEventId）同目标的行会原子改写为新指纹后复用。 */
export async function createEventCandidate(
  db: AsyncDatabase, input: CandidateInput,
): Promise<{ row: CandidateRow; created: boolean; serverNotFound?: boolean; targetNotFound?: boolean; targetMismatch?: boolean }> {
  const server = await db.prepare('SELECT 1 AS ok FROM game_servers WHERE id = ? AND enabled = 1')
    .get<{ ok: number }>(input.gameServerId);
  if (!server) return { row: null as unknown as CandidateRow, created: false, serverNotFound: true };
  if (input.targetEventId != null) {
    const target = await db.prepare('SELECT game_server_id, kind FROM events WHERE id = ?')
      .get<{ game_server_id: string; kind: string }>(input.targetEventId);
    if (!target) return { row: null as unknown as CandidateRow, created: false, targetNotFound: true };
    if (String(target.game_server_id) !== input.gameServerId || !compatibleTargetKind(input.kind, String(target.kind))) {
      return { row: null as unknown as CandidateRow, created: false, targetMismatch: true };
    }
  }
  const hash = candidateContentHash(input);
  const current = await db.prepare(`${SELECT} WHERE c.content_hash = ? LIMIT 1`).get<Record<string, unknown>>(hash);
  if (current) return { row: mapRow(current), created: false };
  if (input.targetEventId != null) {
    const legacy = legacyCandidateContentHash(input);
    const legacyRow = await db.prepare(`${SELECT} WHERE c.content_hash = ? AND c.target_event_id = ? LIMIT 1`)
      .get<Record<string, unknown>>(legacy, input.targetEventId);
    if (legacyRow) {
      const legacyId = Number(legacyRow.id);
      try {
        await db.prepare('UPDATE event_candidates SET content_hash = ? WHERE id = ? AND content_hash = ?')
          .run(hash, legacyId, legacy);
      } catch (e) {
        if (!isUniqueViolation(e)) throw new CandidateWriteAmbiguousError('旧候选指纹迁移失败', e);
      }
      const refreshed = await readCandidateById(db, legacyId);
      if (!refreshed) throw new CandidateWriteAmbiguousError('旧候选指纹迁移后回读失败');
      return { row: refreshed, created: false };
    }
  }
  const nowIsoText = toIso(Date.now());
  try {
    const res = await db.prepare(
      `INSERT INTO event_candidates
        (game_server_id, kind, title, subtitle, starts_at, ends_at, starts_confidence, ends_confidence,
         source_url, source_label, source_trust, evidence, source_key, source_namespace, source_notice_id, source_item_id,
         target_event_id, created_by_client, content_hash, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      input.gameServerId, input.kind, input.title, input.subtitle,
      toIsoOrNull(input.startsAt), toIsoOrNull(input.endsAt),
      input.startsConfidence, input.endsConfidence, input.sourceUrl, input.sourceLabel, input.sourceTrust,
      input.evidence, input.sourceKey, input.sourceNamespace, input.sourceNoticeId, input.sourceItemId,
      input.targetEventId, input.createdByClient, hash, nowIsoText, nowIsoText,
    );
    const id = Number(res.lastInsertRowid);
    try {
      const row = await readCandidateById(db, id);
      if (!row) throw new CandidateWriteAmbiguousError('候选已写入但回读失败');
      return { row, created: true };
    } catch (e) {
      throw new CandidateWriteAmbiguousError('候选已写入但回读失败', e);
    }
  } catch (e) {
    if (e instanceof CandidateWriteAmbiguousError) throw e;
    if (isUniqueViolation(e)) {
      try {
        const row = await db.prepare(`${SELECT} WHERE c.content_hash = ?`).get<Record<string, unknown>>(hash);
        if (!row) throw new CandidateWriteAmbiguousError('候选重复命中但回读为空');
        return { row: mapRow(row), created: false };
      } catch (e2) {
        throw new CandidateWriteAmbiguousError('候选重复命中但回读失败', e2);
      }
    }
    throw new CandidateWriteAmbiguousError('候选写入结果不明', e);
  }
}

export async function listEventCandidates(
  db: AsyncDatabase, opts: { status?: string; limit?: number } = {},
): Promise<CandidateRow[]> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 100);
  if (opts.status && opts.status !== 'all') {
    const rows = await db.prepare(`${SELECT} WHERE c.status = ? ORDER BY c.created_at DESC, c.id DESC LIMIT ?`)
      .all<Record<string, unknown>>(opts.status, limit);
    return rows.map(mapRow);
  }
  const rows = await db.prepare(`${SELECT} ORDER BY c.created_at DESC, c.id DESC LIMIT ?`)
    .all<Record<string, unknown>>(limit);
  return rows.map(mapRow);
}

/** 与 listEventCandidates 相同过滤条件下的总数（用于 total/hasMore）。 */
export async function countEventCandidates(
  db: AsyncDatabase, opts: { status?: string } = {},
): Promise<number> {
  const row = opts.status && opts.status !== 'all'
    ? await db.prepare('SELECT COUNT(*) AS n FROM event_candidates c WHERE c.status = ?').get<{ n: number }>(opts.status)
    : await db.prepare('SELECT COUNT(*) AS n FROM event_candidates c').get<{ n: number }>();
  return Number(row?.n ?? 0);
}

export async function getEventCandidate(db: AsyncDatabase, id: number): Promise<CandidateRow | null> {
  return readCandidateById(db, id);
}

/** 候选时间变化后重算事件未处理提醒的 due_at —— 仅当本后端存在 reminder_occurrences 表时执行。
 *  提醒表由独立的提醒切片迁移负责；此处守卫以避免候选切片对提醒切片的硬依赖。 */
async function rescheduleEventOccurrencesSqlite(
  tx: AsyncDatabase,
  eventId: number,
  times: { startsAt: number | null; endsAt: number | null; startsConfidence: string; endsConfidence: string },
  now: number,
): Promise<number> {
  const present = await tx.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'reminder_occurrences'")
    .get<{ x: number }>();
  if (!present) return 0;
  const skipReasons = "('start_confidence_not_exact','end_confidence_not_exact')";
  const rows = await tx.prepare(
    `SELECT id, stage_key, status, last_error FROM reminder_occurrences
      WHERE target_type = 'event' AND target_id = ?
        AND (status IN ('pending','failed') OR (status = 'skipped' AND last_error IN ${skipReasons}))`,
  ).all<{ id: number; stage_key: string; status: string; last_error: string | null }>(eventId);
  const nowIsoText = toIso(now);
  let changed = 0;
  for (const row of rows) {
    const m = /:(\d+)([dh])(?:@|$)/.exec(String(row.stage_key));
    if (!m) continue;
    const offsetMinutes = m[2] === 'd' ? Number(m[1]) * 1440 : Number(m[1]) * 60;
    const isStart = String(row.stage_key).includes(':start:');
    const base = isStart ? times.startsAt : times.endsAt;
    const confidence = isStart ? times.startsConfidence : times.endsConfidence;
    const eligible = base != null && confidence === 'exact';
    const skipReason = isStart ? 'start_confidence_not_exact' : 'end_confidence_not_exact';
    if (!eligible) {
      if (row.status === 'pending' || row.status === 'failed') {
        const res = await tx.prepare(
          `UPDATE reminder_occurrences SET status='skipped', last_error=?, updated_at=?
            WHERE id=? AND status IN ('pending','failed')`,
        ).run(skipReason, nowIsoText, Number(row.id));
        changed += res.changes;
      }
      continue;
    }
    const dueAt = toIso(base - offsetMinutes * 60_000);
    if (row.status === 'skipped') {
      const res = await tx.prepare(
        `UPDATE reminder_occurrences SET status='pending', last_error=NULL, due_at=?, updated_at=?
          WHERE id=? AND status='skipped' AND last_error=?`,
      ).run(dueAt, nowIsoText, Number(row.id), skipReason);
      changed += res.changes;
    } else {
      const res = await tx.prepare(
        `UPDATE reminder_occurrences SET due_at=?, updated_at=?
          WHERE id=? AND status IN ('pending','failed')`,
      ).run(dueAt, nowIsoText, Number(row.id));
      changed += res.changes;
    }
  }
  return changed;
}

/**
 * 新活动确认：只有身份明确、且重检未命中正式排期时才创建。
 *  - 稳定三件套优先；其次 sourceKey + 标题 + 窗口（ADR-004 严格匹配）；
 *  - 命中唯一正式事件 → matched_existing（审核者应改走改期）；多条 → identity_ambiguous；
 *  - 无可靠身份 → identity_required（不创建）。
 * SQLite 单写者在 BEGIN IMMEDIATE 下串行，无需 MariaDB 的 GET_LOCK。
 */
async function confirmNewCandidate(
  tx: AsyncDatabase,
  c: Record<string, unknown>,
  input: { id: number; reviewer: string; note?: string | null; now: number },
): Promise<ReviewOutcome> {
  const atIso = toIso(input.now);
  const server = String(c.game_server_id);
  const kind = String(c.kind);
  const title = String(c.title);
  const startsAt = toMs(c.starts_at as string | null);
  const endsAt = toMs(c.ends_at as string | null);
  const startsConfidence = String(c.starts_confidence);
  const endsConfidence = String(c.ends_confidence);
  const sourceKey = c.source_key == null ? null : String(c.source_key);
  const sourceNamespace = c.source_namespace == null ? null : String(c.source_namespace);
  const sourceNoticeId = c.source_notice_id == null ? null : String(c.source_notice_id);
  const sourceItemId = c.source_item_id == null ? null : String(c.source_item_id);
  const stableId = stableIdOf({ gameServerId: server, sourceNamespace, noticeId: sourceNoticeId, itemId: sourceItemId });
  if (stableId == null && (startsAt == null || endsAt == null)) return { kind: 'identity_required' };
  const identity = stableId ?? (sourceKey == null ? null
    : `source:${sourceKey}|title:${normalizeTitle(title)}`);
  if (identity == null) return { kind: 'identity_required' };

  const kinds = compatibleTargetKinds(kind);
  const events = await tx.prepare(
    `SELECT e.id, e.title, e.starts_at, e.ends_at, e.source_namespace, e.source_notice_id, e.source_item_id,
            s.source_key
       FROM events e LEFT JOIN sources s ON s.id = e.source_id
      WHERE e.game_server_id = ? AND e.kind IN (${kinds.map(() => '?').join(',')})`,
  ).all<Record<string, unknown>>(server, ...kinds);
  const toEvent = (e: Record<string, unknown>) => ({ eventId: Number(e.id), title: String(e.title) });
  if (stableId != null) {
    const matches = events.filter((e) => stableIdOf({
      gameServerId: server,
      sourceNamespace: e.source_namespace == null ? null : String(e.source_namespace),
      noticeId: e.source_notice_id == null ? null : String(e.source_notice_id),
      itemId: e.source_item_id == null ? null : String(e.source_item_id),
    }) === stableId);
    if (matches.length > 1) return { kind: 'identity_ambiguous', eventIds: matches.map((e) => Number(e.id)) };
    if (matches.length === 1) return { kind: 'matched_existing', ...toEvent(matches[0]) };
  } else {
    const titleNorm = normalizeTitle(title);
    const pool = events.filter((e) => e.source_key != null && String(e.source_key) === sourceKey
      && normalizeTitle(String(e.title)) === titleNorm);
    const definite: Array<Record<string, unknown>> = [];
    const unresolved: Array<Record<string, unknown>> = [];
    for (const e of pool) {
      const es = toMs(e.starts_at as string | null);
      const ee = toMs(e.ends_at as string | null);
      if (es == null || ee == null) { unresolved.push(e); continue; }
      if (windowsOverlap(es, ee, startsAt, endsAt) === true) definite.push(e);
    }
    if (unresolved.length > 0 || definite.length > 1) {
      return { kind: 'identity_ambiguous', eventIds: [...unresolved, ...definite].map((e) => Number(e.id)) };
    }
    if (definite.length === 1) return { kind: 'matched_existing', ...toEvent(definite[0]) };
  }

  if (startsAt != null && endsAt != null && endsAt <= startsAt) {
    return { kind: 'invalid_time', message: '候选时间必须满足 endsAt 晚于 startsAt' };
  }
  const sourceId = sourceKey == null ? null : (() => {
    const side = kind === 'gacha' ? 'gacha' : 'event';
    return createHash('sha1').update([server, side, sourceKey].join('|')).digest('hex').slice(0, 40);
  })();
  if (sourceId != null) {
    await tx.prepare(
      `INSERT OR IGNORE INTO sources (id, game_server_id, side, source_key, label, url, trust, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    ).run(sourceId, server, kind === 'gacha' ? 'gacha' : 'event', sourceKey,
      String(c.source_label).slice(0, 128), String(c.source_url), String(c.source_trust), atIso, atIso);
  }
  const titleNormVal = normalizeTitle(title).slice(0, 191);
  const status = statusOf({ startsAt, endsAt }, input.now);
  const hash = contentHashOf({ title, startsAt, endsAt, category: null });
  const externalKey = fallbackKeyOf({
    gameServerId: server, kind, title, startsAt, endsAt, sourceKey, stableId,
  });
  const overrideNote = `candidate:${input.id} ${String(c.source_label)}`.slice(0, 512);
  let eventId: number;
  try {
    const res = await tx.prepare(
      `INSERT INTO events
        (game_server_id, kind, external_key, title, title_norm, subtitle, starts_at, ends_at,
         starts_confidence, ends_confidence, status, source_namespace, source_notice_id, source_item_id,
         needs_review, source_id, source_url, source_trust, content_hash, is_stale, manual_override,
         manual_override_at, manual_override_note, review_version, first_seen_at, last_seen_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?,?,?,0,1,?,?,1,?,?,?)`,
    ).run(
      server, kind, externalKey, title, titleNormVal,
      c.subtitle == null ? null : String(c.subtitle),
      toIsoOrNull(startsAt), toIsoOrNull(endsAt),
      startsConfidence, endsConfidence, status, sourceNamespace, sourceNoticeId, sourceItemId,
      sourceId, String(c.source_url), String(c.source_trust), hash, atIso, overrideNote,
      atIso, atIso, atIso,
    );
    eventId = Number(res.lastInsertRowid);
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    const hit = await tx.prepare(
      'SELECT id, title FROM events WHERE game_server_id = ? AND kind = ? AND external_key = ? LIMIT 1',
    ).get<{ id: number; title: string }>(server, kind, externalKey);
    if (hit) return { kind: 'matched_existing', eventId: Number(hit.id), title: String(hit.title) };
    return { kind: 'identity_busy' };
  }
  await tx.prepare(
    `INSERT INTO event_changes (event_id, change_type, old_values, new_values, sync_run_id, detected_at)
     VALUES (?, 'created', NULL, ?, NULL, ?)`,
  ).run(eventId, JSON.stringify({
    candidateId: input.id, title, startsAt, endsAt, startsConfidence, endsConfidence,
    sourceUrl: String(c.source_url), sourceLabel: String(c.source_label),
    sourceNamespace, sourceNoticeId, sourceItemId, reviewer: input.reviewer, note: input.note ?? null,
  }), atIso);
  await tx.prepare(
    `UPDATE event_candidates SET status='accepted', target_event_id=?, review_note=?, reviewed_by=?, reviewed_at=?, updated_at=?
      WHERE id=? AND status='pending'`,
  ).run(eventId, input.note ?? null, input.reviewer, atIso, atIso, input.id);
  const candidate = await readCandidateById(tx, input.id);
  const e = await tx.prepare(
    `SELECT id, title, starts_at, ends_at, starts_confidence, ends_confidence, status, external_key, updated_at, review_version
       FROM events WHERE id = ?`,
  ).get<Record<string, unknown>>(eventId);
  if (!candidate || !e) throw new CandidateWriteAmbiguousError('新活动确认后回读失败');
  const event: TargetEventSnapshot = {
    id: Number(e.id), title: String(e.title), startsAt: toMs(e.starts_at as string | null),
    endsAt: toMs(e.ends_at as string | null), startsConfidence: String(e.starts_confidence),
    endsConfidence: String(e.ends_confidence), status: String(e.status), externalKey: String(e.external_key),
    updatedAt: toMs(e.updated_at as string | null)!, version: Number(e.review_version ?? 1),
  };
  return { kind: 'ok', candidate, event };
}

/**
 * 确认/驳回候选（单事务）：
 *  - confirm：锁候选 + 目标事件；校验目标仍在；更新事件时间/分侧可信度、content_hash、needs_review=0，并置 manual_override=1
 *    （后续采集不得用上游旧值覆盖）；候选 accepted；写 event_changes(manual_confirmed)。
 *  - reject：只更新候选状态/审核元数据。
 */
export async function reviewEventCandidate(
  db: AsyncDatabase,
  input: { id: number; action: 'confirm' | 'reject'; reviewer: string; note?: string | null; now: number; expectedTargetVersion?: number | null },
): Promise<ReviewOutcome> {
  const atIso = toIso(input.now);
  return await db.transaction(async (tx) => {
    const c = await tx.prepare(`${SELECT} WHERE c.id = ?`).get<Record<string, unknown>>(input.id);
    if (!c) return { kind: 'not_found' };
    if (String(c.status) !== 'pending') return { kind: 'conflict', status: String(c.status) };

    if (input.action === 'reject') {
      await tx.prepare(
        `UPDATE event_candidates SET status='rejected', review_note=?, reviewed_by=?, reviewed_at=?, updated_at=?
          WHERE id=? AND status='pending'`,
      ).run(input.note ?? null, input.reviewer, atIso, atIso, input.id);
      const candidate = await readCandidateById(tx, input.id);
      if (!candidate) return { kind: 'not_found' };
      return { kind: 'ok', candidate, event: null as unknown as TargetEventSnapshot };
    }

    const targetId = c.target_event_id == null ? null : Number(c.target_event_id);
    if (targetId == null) {
      return await confirmNewCandidate(tx, c, input);
    }
    const e = await tx.prepare(
      `SELECT id, game_server_id, kind, title, starts_at, ends_at, starts_confidence, ends_confidence,
              status, external_key, category, content_hash, updated_at, review_version
         FROM events WHERE id = ?`,
    ).get<Record<string, unknown>>(targetId);
    if (!e) return { kind: 'target_missing' };
    if (input.expectedTargetVersion == null) return { kind: 'version_required' };
    const currentVersion = Number(e.review_version ?? 1);
    if (Number(input.expectedTargetVersion) !== currentVersion) {
      return { kind: 'target_changed', currentUpdatedAt: currentVersion };
    }
    if (String(e.game_server_id) !== String(c.game_server_id) || !compatibleTargetKind(String(c.kind), String(e.kind))) {
      return { kind: 'target_mismatch' };
    }

    const startsAt = c.starts_at == null ? toMs(e.starts_at as string | null) : toMs(c.starts_at as string);
    const endsAt = c.ends_at == null ? toMs(e.ends_at as string | null) : toMs(c.ends_at as string);
    const startsConfidence = c.starts_at == null ? String(e.starts_confidence) : String(c.starts_confidence);
    const endsConfidence = c.ends_at == null ? String(e.ends_confidence) : String(c.ends_confidence);
    if (startsAt != null && endsAt != null && endsAt <= startsAt) {
      return { kind: 'invalid_time', message: '候选时间必须满足 endsAt 晚于 startsAt' };
    }
    const hash = contentHashOf({
      title: String(e.title),
      startsAt,
      endsAt,
      category: e.category == null ? null : String(e.category),
    });
    // 状态必须由最终采用的时间推导（改到未来 → scheduled；改到过去 → ended），不能沿用旧状态。
    const status = statusOf({ startsAt, endsAt }, input.now);
    const note = `candidate:${input.id} ${String(c.source_label)}`;
    await tx.prepare(
      `UPDATE events
          SET starts_at=?, ends_at=?, starts_confidence=?, ends_confidence=?, content_hash=?, status=?,
              needs_review=0, manual_override=1, manual_override_at=?, manual_override_note=?, updated_at=?,
              review_version = review_version + 1
        WHERE id=?`,
    ).run(toIsoOrNull(startsAt), toIsoOrNull(endsAt),
      startsConfidence, endsConfidence, hash, status, atIso, note.slice(0, 512), atIso, targetId);
    // 正式时间变化后，已有未处理提醒的 due_at 必须跟着重算（否则旧 due + 新正文）。
    await rescheduleEventOccurrencesSqlite(tx, targetId, { startsAt, endsAt, startsConfidence, endsConfidence }, input.now);
    await tx.prepare(
      `INSERT INTO event_changes (event_id, change_type, old_values, new_values, sync_run_id, detected_at)
       VALUES (?, 'manual_confirmed', ?, ?, NULL, ?)`,
    ).run(targetId,
      JSON.stringify({ startsAt: toMs(e.starts_at as string | null), endsAt: toMs(e.ends_at as string | null),
        startsConfidence: String(e.starts_confidence), endsConfidence: String(e.ends_confidence) }),
      JSON.stringify({ candidateId: input.id, startsAt, endsAt, startsConfidence, endsConfidence,
        sourceUrl: String(c.source_url), sourceLabel: String(c.source_label), reviewer: input.reviewer,
        note: input.note ?? null }),
      atIso);
    await tx.prepare(
      `UPDATE event_candidates SET status='accepted', review_note=?, reviewed_by=?, reviewed_at=?, updated_at=?
        WHERE id=? AND status='pending'`,
    ).run(input.note ?? null, input.reviewer, atIso, atIso, input.id);
    const candidate = await readCandidateById(tx, input.id);
    const s = await tx.prepare(
      `SELECT id, title, starts_at, ends_at, starts_confidence, ends_confidence, status, external_key, updated_at, review_version
         FROM events WHERE id = ?`,
    ).get<Record<string, unknown>>(targetId);
    if (!candidate || !s) throw new CandidateWriteAmbiguousError('确认候选后回读失败');
    return {
      kind: 'ok',
      candidate,
      event: {
        id: Number(s.id), title: String(s.title), startsAt: toMs(s.starts_at as string | null),
        endsAt: toMs(s.ends_at as string | null), startsConfidence: String(s.starts_confidence),
        endsConfidence: String(s.ends_confidence), status: String(s.status), externalKey: String(s.external_key),
        updatedAt: toMs(s.updated_at as string | null)!,
        version: Number(s.review_version ?? 1),
      },
    };
  });
}

/** 一次性整理旧指纹候选（升级窗口内产生的行）：同目标重新计算当前指纹；
 *  若目标指纹已被占用，只报告不删除（人工合并），避免丢证据。 */
export async function reconcileLegacyCandidateHashes(
  db: AsyncDatabase, apply = false,
): Promise<{ scanned: number; rehashed: number; duplicates: Array<{ id: number; existingId: number }> }> {
  const rows = await db.prepare(
    `SELECT id, game_server_id, kind, title, starts_at, ends_at, source_url, target_event_id, content_hash
       FROM event_candidates WHERE target_event_id IS NOT NULL ORDER BY id`,
  ).all<Record<string, unknown>>();
  let rehashed = 0;
  const duplicates: Array<{ id: number; existingId: number }> = [];
  for (const r of rows) {
    const startsAt = toMs(r.starts_at as string | null);
    const endsAt = toMs(r.ends_at as string | null);
    const base = {
      gameServerId: String(r.game_server_id), kind: String(r.kind), title: String(r.title),
      startsAt, endsAt, sourceUrl: String(r.source_url),
    };
    const legacy = legacyCandidateContentHash(base);
    if (String(r.content_hash) !== legacy) continue;
    const target = candidateContentHash({ ...base, targetEventId: Number(r.target_event_id) });
    const hit = await db.prepare('SELECT id FROM event_candidates WHERE content_hash = ? LIMIT 1')
      .get<{ id: number }>(target);
    if (hit) { duplicates.push({ id: Number(r.id), existingId: Number(hit.id) }); continue; }
    if (apply) {
      await db.prepare('UPDATE event_candidates SET content_hash = ? WHERE id = ? AND content_hash = ?')
        .run(target, Number(r.id), legacy);
      rehashed += 1;
    }
  }
  return { scanned: rows.length, rehashed, duplicates };
}
