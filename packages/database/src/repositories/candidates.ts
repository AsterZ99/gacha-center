// Agent 候选排期 + 人工核对（M5）：与 events 物理分离；确认在单事务内更新正式排期。
import { createHash } from 'node:crypto';
import { contentHashOf, fallbackKeyOf, normalizeTitle, stableIdOf, statusOf, windowsOverlap } from '@gacha-center/calendar-adapter';
import { withTransaction, type DbClient } from '../connection.ts';
import { rescheduleEventOccurrences } from './reminders.ts';

export interface CandidateInput {
  gameServerId: string;
  kind: string;
  title: string;
  subtitle: string | null;
  startsAt: number | null;
  endsAt: number | null;
  startsConfidence: string;
  endsConfidence: string;
  sourceUrl: string;
  sourceLabel: string;
  sourceTrust: string;
  evidence: string | null;
  sourceKey: string | null;
  sourceNamespace: string | null;
  sourceNoticeId: string | null;
  sourceItemId: string | null;
  targetEventId: number | null;
  createdByClient: string | null;
}

export interface TargetEventSnapshot {
  id: number;
  title: string;
  startsAt: number | null;
  endsAt: number | null;
  startsConfidence: string;
  endsConfidence: string;
  status: string;
  externalKey: string;
  updatedAt: number;
  /** 审核乐观并发版本（review_version），仅在相关字段变化时递增 */
  version: number;
}

export interface CandidateRow {
  id: number;
  gameServerId: string;
  kind: string;
  title: string;
  subtitle: string | null;
  startsAt: number | null;
  endsAt: number | null;
  startsConfidence: string;
  endsConfidence: string;
  sourceUrl: string;
  sourceLabel: string;
  sourceTrust: string;
  evidence: string | null;
  sourceKey: string | null;
  sourceNamespace: string | null;
  sourceNoticeId: string | null;
  sourceItemId: string | null;
  status: string;
  targetEventId: number | null;
  targetEvent: TargetEventSnapshot | null;
  reviewNote: string | null;
  reviewedBy: string | null;
  reviewedAt: number | null;
  createdByClient: string | null;
  contentHash: string;
  createdAt: number;
  updatedAt: number;
}

export class CandidateWriteAmbiguousError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'CandidateWriteAmbiguousError';
    (this as { cause?: unknown }).cause = cause;
  }
}

const toMs = (v: Date | null): number | null => (v ? v.getTime() : null);
const titleNorm = (title: string): string => title.trim().normalize('NFKC').toLowerCase();
const iso = (ms: number | null) => (ms == null ? '' : new Date(ms).toISOString());

/** 事件类型从旧 core `event` 迁移到新解析器 `version`（或反向）后，既有候选仍应可确认到原事件。 */
function compatibleTargetKind(candidateKind: string, targetKind: string): boolean {
  if (candidateKind === targetKind) return true;
  return (candidateKind === 'event' && targetKind === 'version')
    || (candidateKind === 'version' && targetKind === 'event');
}

function compatibleTargetKinds(kind: string): string[] {
  return kind === 'event' || kind === 'version' ? ['event', 'version'] : [kind];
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
    startsAt: toMs(r.starts_at as Date | null),
    endsAt: toMs(r.ends_at as Date | null),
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
      startsAt: toMs(r.t_starts_at as Date | null),
      endsAt: toMs(r.t_ends_at as Date | null),
      startsConfidence: String(r.t_starts_confidence),
      endsConfidence: String(r.t_ends_confidence),
      status: String(r.t_status),
      externalKey: String(r.t_external_key),
      updatedAt: toMs(r.t_updated_at as Date)!,
      version: Number(r.t_review_version),
    },
    reviewNote: r.review_note == null ? null : String(r.review_note),
    reviewedBy: r.reviewed_by == null ? null : String(r.reviewed_by),
    reviewedAt: toMs(r.reviewed_at as Date | null),
    createdByClient: r.created_by_client == null ? null : String(r.created_by_client),
    contentHash: String(r.content_hash),
    createdAt: toMs(r.created_at as Date)!,
    updatedAt: toMs(r.updated_at as Date)!,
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

/** 候选写入；同 content_hash 复投返回已有行（created=false），不重复落库。
 *  升级兼容：旧指纹（不含 targetEventId）同目标的行会原子改写为新指纹后复用。 */
export async function createEventCandidate(
  conn: DbClient, input: CandidateInput,
): Promise<{ row: CandidateRow; created: boolean; serverNotFound?: boolean; targetNotFound?: boolean; targetMismatch?: boolean }> {
  const [server] = await conn.query('SELECT 1 FROM game_servers WHERE id = ? AND enabled = 1', [input.gameServerId]);
  if ((server as unknown[]).length === 0) return { row: null as unknown as CandidateRow, created: false, serverNotFound: true };
  if (input.targetEventId != null) {
    const [targets] = await conn.query('SELECT game_server_id, kind FROM events WHERE id = ?', [input.targetEventId]);
    const target = (targets as Array<Record<string, unknown>>)[0];
    if (!target) return { row: null as unknown as CandidateRow, created: false, targetNotFound: true };
    if (String(target.game_server_id) !== input.gameServerId || !compatibleTargetKind(input.kind, String(target.kind))) {
      return { row: null as unknown as CandidateRow, created: false, targetMismatch: true };
    }
  }
  const hash = candidateContentHash(input);
  const [current] = await conn.query(`${SELECT} WHERE c.content_hash = ? LIMIT 1`, [hash]);
  if ((current as unknown[]).length > 0) return { row: mapRow((current as Array<Record<string, unknown>>)[0]), created: false };
  if (input.targetEventId != null) {
    const legacy = legacyCandidateContentHash(input);
    const [legacyRows] = await conn.query(
      `${SELECT} WHERE c.content_hash = ? AND c.target_event_id = ? LIMIT 1`, [legacy, input.targetEventId],
    );
    const legacyRow = (legacyRows as Array<Record<string, unknown>>)[0];
    if (legacyRow) {
      try {
        await conn.query('UPDATE event_candidates SET content_hash = ? WHERE id = ? AND content_hash = ?', [hash, Number(legacyRow.id), legacy]);
      } catch (e) {
        if ((e as { errno?: number }).errno !== 1062) throw new CandidateWriteAmbiguousError('旧候选指纹迁移失败', e);
      }
      const [refreshed] = await conn.query(`${SELECT} WHERE c.id = ?`, [Number(legacyRow.id)]);
      return { row: mapRow((refreshed as Array<Record<string, unknown>>)[0]), created: false };
    }
  }
  try {
    const [res] = await conn.query(
      `INSERT INTO event_candidates
        (game_server_id, kind, title, subtitle, starts_at, ends_at, starts_confidence, ends_confidence,
         source_url, source_label, source_trust, evidence, source_key, source_namespace, source_notice_id, source_item_id,
         target_event_id, created_by_client, content_hash, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`,
      [input.gameServerId, input.kind, input.title, input.subtitle,
        input.startsAt == null ? null : new Date(input.startsAt), input.endsAt == null ? null : new Date(input.endsAt),
        input.startsConfidence, input.endsConfidence, input.sourceUrl, input.sourceLabel, input.sourceTrust,
        input.evidence, input.sourceKey, input.sourceNamespace, input.sourceNoticeId, input.sourceItemId,
        input.targetEventId, input.createdByClient, hash],
    );
    const id = Number((res as { insertId: number }).insertId);
    try {
      const [rows] = await conn.query(`${SELECT} WHERE c.id = ?`, [id]);
      return { row: mapRow((rows as Array<Record<string, unknown>>)[0]), created: true };
    } catch (e) {
      throw new CandidateWriteAmbiguousError('候选已写入但回读失败', e);
    }
  } catch (e) {
    if (e instanceof CandidateWriteAmbiguousError) throw e;
    if ((e as { errno?: number }).errno === 1062) {
      try {
        const [rows] = await conn.query(`${SELECT} WHERE c.content_hash = ?`, [hash]);
        return { row: mapRow((rows as Array<Record<string, unknown>>)[0]), created: false };
      } catch (e2) {
        throw new CandidateWriteAmbiguousError('候选重复命中但回读失败', e2);
      }
    }
    throw new CandidateWriteAmbiguousError('候选写入结果不明', e);
  }
}

export async function listEventCandidates(
  conn: DbClient, opts: { status?: string; limit?: number } = {},
): Promise<CandidateRow[]> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 100);
  if (opts.status && opts.status !== 'all') {
    const [rows] = await conn.query(`${SELECT} WHERE c.status = ? ORDER BY c.created_at DESC, c.id DESC LIMIT ?`, [opts.status, limit]);
    return (rows as Array<Record<string, unknown>>).map(mapRow);
  }
  const [rows] = await conn.query(`${SELECT} ORDER BY c.created_at DESC, c.id DESC LIMIT ?`, [limit]);
  return (rows as Array<Record<string, unknown>>).map(mapRow);
}

/** 与 listEventCandidates 相同过滤条件下的总数（用于 total/hasMore）。 */
export async function countEventCandidates(
  conn: DbClient, opts: { status?: string } = {},
): Promise<number> {
  const [rows] = opts.status && opts.status !== 'all'
    ? await conn.query('SELECT COUNT(*) AS n FROM event_candidates c WHERE c.status = ?', [opts.status])
    : await conn.query('SELECT COUNT(*) AS n FROM event_candidates c');
  return Number((rows as Array<{ n: number }>)[0]?.n ?? 0);
}

export async function getEventCandidate(conn: DbClient, id: number): Promise<CandidateRow | null> {
  const [rows] = await conn.query(`${SELECT} WHERE c.id = ?`, [id]);
  const row = (rows as Array<Record<string, unknown>>)[0];
  return row ? mapRow(row) : null;
}

export type ReviewOutcome =
  | { kind: 'ok'; candidate: CandidateRow; event: TargetEventSnapshot }
  | { kind: 'not_found' }
  | { kind: 'conflict'; status: string }
  | { kind: 'target_missing' }
  | { kind: 'target_mismatch' }
  | { kind: 'invalid_time'; message: string }
  | { kind: 'target_changed'; currentUpdatedAt: number }
  | { kind: 'version_required' }
  | { kind: 'identity_required' }
  | { kind: 'matched_existing'; eventId: number; title: string }
  | { kind: 'identity_ambiguous'; eventIds: number[] }
  | { kind: 'identity_busy' };


const lockNameFor = (identity: string): string =>
  `gc:newcand:${createHash('sha1').update(identity).digest('hex').slice(0, 48)}`;

/**
 * 新活动确认：只有身份明确、且重检未命中正式排期时才创建。
 *  - 稳定三件套优先；其次 sourceKey + 标题 + 窗口（ADR-004 严格匹配）；
 *  - 命中唯一正式事件 → matched_existing（审核者应改走改期）；多条 → identity_ambiguous（保留候选）；
 *  - 无可靠身份 → identity_required（不创建）；
 *  - 同身份确认用 GET_LOCK 串行化（提交/回滚后在同一连接释放），防止两条候选同时新建。
 */
async function confirmNewCandidate(
  tx: DbClient,
  c: Record<string, unknown>,
  input: { id: number; reviewer: string; note?: string | null; now: number },
  at: Date,
  setLock: (name: string) => void,
): Promise<ReviewOutcome> {
  const server = String(c.game_server_id);
  const kind = String(c.kind);
  const title = String(c.title);
  const startsAt = toMs(c.starts_at as Date | null);
  const endsAt = toMs(c.ends_at as Date | null);
  const startsConfidence = String(c.starts_confidence);
  const endsConfidence = String(c.ends_confidence);
  const sourceKey = c.source_key == null ? null : String(c.source_key);
  const sourceNamespace = c.source_namespace == null ? null : String(c.source_namespace);
  const sourceNoticeId = c.source_notice_id == null ? null : String(c.source_notice_id);
  const sourceItemId = c.source_item_id == null ? null : String(c.source_item_id);
  const stableId = stableIdOf({ gameServerId: server, sourceNamespace, noticeId: sourceNoticeId, itemId: sourceItemId });
  // 无稳定身份时：先要求完整窗口，再按「来源+标题」锁串行化，锁内按窗口重叠重检。
  // 锁键不包含具体时刻，保证重叠窗口（+1h~+3h / +2h~+4h）落在同一把锁下；
  // 不重叠的新一期仍可在锁内重检后创建为独立事件。
  if (stableId == null && (startsAt == null || endsAt == null)) return { kind: 'identity_required' };
  const identity = stableId ?? (sourceKey == null ? null
    : `source:${sourceKey}|title:${normalizeTitle(title)}`);
  if (identity == null) return { kind: 'identity_required' };

  const lockKind = kind === 'event' || kind === 'version' ? 'event-version' : kind;
  const lockName = lockNameFor(`${server}|${lockKind}|${identity}`);
  const [lockRows] = await tx.query('SELECT GET_LOCK(?, 5) AS ok', [lockName]);
  if (Number((lockRows as Array<{ ok: number }>)[0]?.ok) !== 1) return { kind: 'identity_busy' };
  setLock(lockName);

  const kinds = compatibleTargetKinds(kind);
  const [evRows] = await tx.query(
    `SELECT e.id, e.title, e.starts_at, e.ends_at, e.source_namespace, e.source_notice_id, e.source_item_id,
            s.source_key
       FROM events e LEFT JOIN sources s ON s.id = e.source_id
      WHERE e.game_server_id = ? AND e.kind IN (${kinds.map(() => '?').join(',')})`,
    [server, ...kinds],
  );
  const events = evRows as Array<Record<string, unknown>>;
  const toEvent = (e: Record<string, unknown>) => ({
    eventId: Number(e.id), title: String(e.title),
  });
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
    // 完整窗口的候选：对同源同名池逐条分类。
    //  - 已有行任一侧时间缺失 → 无法判断是否同一活动，必须保留为歧义（不得当作“不重叠”而新建）；
    //  - 已有行窗口完整且重叠 → 明确命中；
    //  - 已有行窗口完整且不重叠 → 明确新一期，可新建。
    const definite: Array<Record<string, unknown>> = [];
    const unresolved: Array<Record<string, unknown>> = [];
    for (const e of pool) {
      const es = toMs(e.starts_at as Date | null);
      const ee = toMs(e.ends_at as Date | null);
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
  const sourceId = sourceKey == null ? null : await (async () => {
    const side = kind === 'gacha' ? 'gacha' : 'event';
    const sid = createHash('sha1').update([server, side, sourceKey].join('|')).digest('hex').slice(0, 40);
    await tx.query(
      `INSERT IGNORE INTO sources (id, game_server_id, side, source_key, label, url, trust, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))`,
      [sid, server, side, sourceKey, String(c.source_label).slice(0, 128), String(c.source_url), String(c.source_trust)],
    );
    return sid;
  })();
  const titleNorm = normalizeTitle(title).slice(0, 191);
  const status = statusOf({ startsAt, endsAt }, input.now);
  const hash = contentHashOf({ title, startsAt, endsAt, category: null });
  const externalKey = fallbackKeyOf({
    gameServerId: server, kind, title, startsAt, endsAt, sourceKey, stableId,
  });
  const overrideNote = `candidate:${input.id} ${String(c.source_label)}`.slice(0, 512);
  let eventId: number;
  try {
    const [res] = await tx.query(
      `INSERT INTO events
        (game_server_id, kind, external_key, title, title_norm, subtitle, starts_at, ends_at,
         starts_confidence, ends_confidence, status, source_namespace, source_notice_id, source_item_id,
         needs_review, source_id, source_url, source_trust, content_hash, is_stale, manual_override,
         manual_override_at, manual_override_note, review_version, first_seen_at, last_seen_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?,?,?,0,1,?,?,1,?,?,?)`,
      [server, kind, externalKey, title, titleNorm,
        c.subtitle == null ? null : String(c.subtitle),
        startsAt == null ? null : new Date(startsAt), endsAt == null ? null : new Date(endsAt),
        startsConfidence, endsConfidence, status, sourceNamespace, sourceNoticeId, sourceItemId,
        sourceId, String(c.source_url), String(c.source_trust), hash, at, overrideNote,
        at, at, at],
    );
    eventId = Number((res as { insertId: number }).insertId);
  } catch (e) {
    if ((e as { errno?: number }).errno !== 1062) throw e;
    const [hitRows] = await tx.query(
      'SELECT id, title FROM events WHERE game_server_id = ? AND kind = ? AND external_key = ? LIMIT 1',
      [server, kind, externalKey],
    );
    const hit = (hitRows as Array<Record<string, unknown>>)[0];
    if (hit) return { kind: 'matched_existing', eventId: Number(hit.id), title: String(hit.title) };
    return { kind: 'identity_busy' };
  }
  await tx.query(
    `INSERT INTO event_changes (event_id, change_type, old_values, new_values, sync_run_id, detected_at)
     VALUES (?, 'created', NULL, ?, NULL, ?)`,
    [eventId, JSON.stringify({
      candidateId: input.id, title, startsAt, endsAt, startsConfidence, endsConfidence,
      sourceUrl: String(c.source_url), sourceLabel: String(c.source_label),
      sourceNamespace, sourceNoticeId, sourceItemId, reviewer: input.reviewer, note: input.note ?? null,
    }), at],
  );
  await tx.query(
    `UPDATE event_candidates SET status='accepted', target_event_id=?, review_note=?, reviewed_by=?, reviewed_at=?, updated_at=?
      WHERE id=? AND status='pending'`,
    [eventId, input.note ?? null, input.reviewer, at, at, input.id],
  );
  const [rows] = await tx.query(`${SELECT} WHERE c.id = ?`, [input.id]);
  const [snap] = await tx.query(
    `SELECT id, title, starts_at, ends_at, starts_confidence, ends_confidence, status, external_key, updated_at, review_version
       FROM events WHERE id = ?`, [eventId],
  );
  const e = (snap as Array<Record<string, unknown>>)[0];
  const event: TargetEventSnapshot = {
    id: Number(e.id), title: String(e.title), startsAt: toMs(e.starts_at as Date | null),
    endsAt: toMs(e.ends_at as Date | null), startsConfidence: String(e.starts_confidence),
    endsConfidence: String(e.ends_confidence), status: String(e.status), externalKey: String(e.external_key),
    updatedAt: toMs(e.updated_at as Date)!, version: Number(e.review_version ?? 1),
  };
  return { kind: 'ok', candidate: mapRow((rows as Array<Record<string, unknown>>)[0]), event };
}

/**
 * 确认/驳回候选（单事务）：
 *  - confirm：锁候选 + 目标事件；校验目标仍在；更新事件时间/分侧可信度、content_hash、needs_review=0，并置 manual_override=1
 *    （后续采集不得用上游旧值覆盖）；候选 accepted；写 event_changes(manual_confirmed)。
 *  - reject：只更新候选状态/审核元数据。
 */
export async function reviewEventCandidate(
  conn: DbClient,
  input: { id: number; action: 'confirm' | 'reject'; reviewer: string; note?: string | null; now: number; expectedTargetVersion?: number | null },
): Promise<ReviewOutcome> {
  const at = new Date(input.now);
  let advisoryLock: string | null = null;
  return await withTransaction(conn, async (tx) => {
    const [cRows] = await tx.query(`${SELECT} WHERE c.id = ? FOR UPDATE`, [input.id]);
    const c = (cRows as Array<Record<string, unknown>>)[0];
    if (!c) return { kind: 'not_found' };
    if (String(c.status) !== 'pending') return { kind: 'conflict', status: String(c.status) };

    if (input.action === 'reject') {
      await tx.query(
        `UPDATE event_candidates SET status='rejected', review_note=?, reviewed_by=?, reviewed_at=?, updated_at=?
          WHERE id=? AND status='pending'`,
        [input.note ?? null, input.reviewer, at, at, input.id],
      );
      const [rows] = await tx.query(`${SELECT} WHERE c.id = ?`, [input.id]);
      return { kind: 'ok', candidate: mapRow((rows as Array<Record<string, unknown>>)[0]), event: null as unknown as TargetEventSnapshot };
    }

    const targetId = c.target_event_id == null ? null : Number(c.target_event_id);
    if (targetId == null) {
      const created = await confirmNewCandidate(tx, c, input, at, (name) => { advisoryLock = name; });
      return created;
    }
    const [eRows] = await tx.query(
      `SELECT id, game_server_id, kind, title, starts_at, ends_at, starts_confidence, ends_confidence,
              status, external_key, category, content_hash, updated_at, review_version
         FROM events WHERE id = ? FOR UPDATE`, [targetId],
    );
    const e = (eRows as Array<Record<string, unknown>>)[0];
    if (!e) return { kind: 'target_missing' };
    if (input.expectedTargetVersion == null) return { kind: 'version_required' };
    const currentVersion = Number(e.review_version ?? 1);
    if (input.expectedTargetVersion != null && Number(input.expectedTargetVersion) !== currentVersion) {
      return { kind: 'target_changed', currentUpdatedAt: currentVersion };
    }
    if (String(e.game_server_id) !== String(c.game_server_id) || !compatibleTargetKind(String(c.kind), String(e.kind))) {
      return { kind: 'target_mismatch' };
    }

    const startsAt = c.starts_at == null ? toMs(e.starts_at as Date | null) : toMs(c.starts_at as Date);
    const endsAt = c.ends_at == null ? toMs(e.ends_at as Date | null) : toMs(c.ends_at as Date);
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
    await tx.query(
      `UPDATE events
          SET starts_at=?, ends_at=?, starts_confidence=?, ends_confidence=?, content_hash=?, status=?,
              needs_review=0, manual_override=1, manual_override_at=?, manual_override_note=?, updated_at=?,
              review_version = review_version + 1
        WHERE id=?`,
      [startsAt == null ? null : new Date(startsAt), endsAt == null ? null : new Date(endsAt),
        startsConfidence, endsConfidence, hash, status, at, note.slice(0, 512), at, targetId],
    );
    // 正式时间变化后，已有未处理提醒的 due_at 必须跟着重算（否则旧 due + 新正文）。
    await rescheduleEventOccurrences(tx, targetId, { startsAt, endsAt, startsConfidence, endsConfidence }, input.now);
    await tx.query(
      `INSERT INTO event_changes (event_id, change_type, old_values, new_values, sync_run_id, detected_at)
       VALUES (?, 'manual_confirmed', ?, ?, NULL, ?)`,
      [targetId,
        JSON.stringify({ startsAt: toMs(e.starts_at as Date | null), endsAt: toMs(e.ends_at as Date | null),
          startsConfidence: String(e.starts_confidence), endsConfidence: String(e.ends_confidence) }),
        JSON.stringify({ candidateId: input.id, startsAt, endsAt, startsConfidence, endsConfidence,
          sourceUrl: String(c.source_url), sourceLabel: String(c.source_label), reviewer: input.reviewer,
          note: input.note ?? null }),
        at],
    );
    await tx.query(
      `UPDATE event_candidates SET status='accepted', review_note=?, reviewed_by=?, reviewed_at=?, updated_at=?
        WHERE id=? AND status='pending'`,
      [input.note ?? null, input.reviewer, at, at, input.id],
    );
    const [rows] = await tx.query(`${SELECT} WHERE c.id = ?`, [input.id]);
    const [snap] = await tx.query(
      `SELECT id, title, starts_at, ends_at, starts_confidence, ends_confidence, status, external_key, updated_at, review_version
         FROM events WHERE id=?`, [targetId],
    );
    const s = (snap as Array<Record<string, unknown>>)[0];
    return {
      kind: 'ok',
      candidate: mapRow((rows as Array<Record<string, unknown>>)[0]),
      event: {
        id: Number(s.id), title: String(s.title), startsAt: toMs(s.starts_at as Date | null),
        endsAt: toMs(s.ends_at as Date | null), startsConfidence: String(s.starts_confidence),
        endsConfidence: String(s.ends_confidence), status: String(s.status), externalKey: String(s.external_key),
        updatedAt: toMs(s.updated_at as Date)!,
        version: Number(s.review_version ?? 1),
      },
    };
  }, {
    // 命名锁必须在**取得它的同一条连接**上释放；withTransaction 在提交/回滚后、归还连接前调用。
    onDone: async (tx) => {
      if (advisoryLock) await tx.query('SELECT RELEASE_LOCK(?)', [advisoryLock]);
    },
  });
}


/** 一次性整理旧指纹候选（升级窗口内产生的行）：同目标重新计算当前指纹；
 *  若目标指纹已被占用，只报告不删除（人工合并），避免丢证据。 */
export async function reconcileLegacyCandidateHashes(
  conn: DbClient, apply = false,
): Promise<{ scanned: number; rehashed: number; duplicates: Array<{ id: number; existingId: number }> }> {
  const [rows] = await conn.query(
    `SELECT id, game_server_id, kind, title, starts_at, ends_at, source_url, target_event_id, content_hash
       FROM event_candidates WHERE target_event_id IS NOT NULL ORDER BY id`,
  );
  let rehashed = 0;
  const duplicates: Array<{ id: number; existingId: number }> = [];
  for (const r of rows as Array<Record<string, unknown>>) {
    const startsAt = r.starts_at == null ? null : new Date(r.starts_at as Date).getTime();
    const endsAt = r.ends_at == null ? null : new Date(r.ends_at as Date).getTime();
    const base = {
      gameServerId: String(r.game_server_id), kind: String(r.kind), title: String(r.title),
      startsAt, endsAt, sourceUrl: String(r.source_url),
    };
    const legacy = legacyCandidateContentHash(base);
    if (String(r.content_hash) !== legacy) continue;
    const target = candidateContentHash({ ...base, targetEventId: Number(r.target_event_id) });
    const [dup] = await conn.query('SELECT id FROM event_candidates WHERE content_hash = ? LIMIT 1', [target]);
    const hit = (dup as Array<Record<string, unknown>>)[0];
    if (hit) { duplicates.push({ id: Number(r.id), existingId: Number(hit.id) }); continue; }
    if (apply) {
      await conn.query('UPDATE event_candidates SET content_hash = ? WHERE id = ? AND content_hash = ?', [target, Number(r.id), legacy]);
      rehashed += 1;
    }
  }
  return { scanned: (rows as unknown[]).length, rehashed, duplicates };
}
