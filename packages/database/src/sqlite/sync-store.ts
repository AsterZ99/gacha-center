// SqliteSyncStore —— SyncStore 的 SQLite 实现（T3 / ADR-019）。
//
// 边界（AGENTS §4）：所有 SQL 都在 packages/database；编排逻辑（packages/calendar-adapter/src/sync.ts）
// 只依赖 SyncStore 接口。本实现与 MariaDB src/sync-store.ts 行为对齐：
//   · 一次 commitEntry = 一个短事务 ⇒ 单条目失败不会污染其它条目已提交的数据；
//   · `is_stale` 只由 stale 更新这一处修改（断源标 1 / 恢复清 0），并写 event_changes 审计；
//   · ensureCatalog 幂等登记 games / game_servers / sources，并回读 sources 的**实际 id**
//     （唯一键可能命中历史/种子行），返回 `${gameServerId}:${side}` → sourceId；
//     并对账启用状态：不在本次 entries 的已入库区服置 enabled=0、其 sources.is_active=0
//     （只标记停用，不删行；再次 ensureCatalog 含该区服时恢复 enabled=1 / is_active=1）；
//   · loadExisting 含 needs_review / ended（供 ADR-004 身份匹配）。
//
// 方言差异（SQLite）：
//   · 无 `SELECT ... FOR UPDATE` / GET_LOCK：`db.transaction` 的 BEGIN IMMEDIATE 已取写锁，
//     事务内先读后写等价于 MariaDB 行锁 + 命名锁串行化；
//   · `INSERT ... ON DUPLICATE KEY UPDATE` → `ON CONFLICT DO UPDATE`；`INSERT IGNORE` → `ON CONFLICT DO NOTHING`；
//   · JSON_OBJECT → 应用层 JSON.stringify；时刻列存 UTC ISO8601 文本（定长字典序 = 时间序）。
import { createHash, randomUUID } from 'node:crypto';
import {
  fallbackKeyOf, stableIdOf, statusOf, type ExistingEvent, type PlannedEvent,
} from '@gacha-center/calendar-adapter';
import type {
  CatalogEntry, CatalogSource, EntryCommit, HealthUpdate, RunFinish, RunStart, SideOutcome, SyncStore,
} from '@gacha-center/calendar-adapter';
import type { AsyncDatabase } from './connection.ts';
import { isoToMs, toIso } from './connection.ts';

export const sourceIdOf = (gameServerId: string, side: string, sourceKey: string): string =>
  createHash('sha1').update([gameServerId, side, sourceKey].join('|')).digest('hex').slice(0, 40);

/** 来源级对账的业务键：`(game_server_id, source_key)`（source_key 已含区服前缀，同区服内唯一）。
 *  **不**用 sources.id / sourceIdOf 比较：id 可能是历史手工种子行或不同算法派生，业务上不可靠。 */
const sourcePairKey = (gameServerId: string, sourceKey: string): string => `${gameServerId}\u0000${sourceKey}`;

const toMs = (v: string | null | undefined): number | null => isoToMs(v ?? null);
const toIsoOrNull = (ms: number | null | undefined): string | null => (ms == null ? null : toIso(ms));

function isUniqueViolation(e: unknown): boolean {
  const err = e as { errcode?: number; message?: string };
  return err?.errcode === 2067 || err?.errcode === 1555 || /UNIQUE constraint failed/i.test(String(err?.message ?? ''));
}

interface EventRowDb {
  id: number;
  game_server_id: string;
  kind: string;
  title: string | null;
  title_norm: string | null;
  starts_at: string | null;
  ends_at: string | null;
  starts_confidence: string | null;
  ends_confidence: string | null;
  raw_time_text: string | null;
  category: string | null;
  source_key: string | null;
  source_namespace: string | null;
  source_notice_id: string | null;
  source_item_id: string | null;
  content_hash: string | null;
  status: string | null;
  needs_review: number | null;
  external_key: string | null;
  manual_override: number | null;
}

function mapExisting(row: EventRowDb): ExistingEvent {
  return {
    id: Number(row.id),
    gameServerId: row.game_server_id,
    kind: row.kind,
    title: row.title,
    titleNorm: row.title_norm ?? undefined,
    startsAt: toMs(row.starts_at),
    endsAt: toMs(row.ends_at),
    startsConfidence: (row.starts_confidence ?? 'unknown') as ExistingEvent['startsConfidence'],
    endsConfidence: (row.ends_confidence ?? 'unknown') as ExistingEvent['endsConfidence'],
    rawTimeText: row.raw_time_text,
    category: row.category,
    sourceKey: row.source_key,
    sourceNamespace: row.source_namespace,
    noticeId: row.source_notice_id,
    itemId: row.source_item_id,
    stableId: stableIdOf({
      gameServerId: row.game_server_id,
      sourceNamespace: row.source_namespace,
      noticeId: row.source_notice_id,
      itemId: row.source_item_id,
    }),
    contentHash: row.content_hash ?? '',
    status: (row.status ?? 'active') as ExistingEvent['status'],
    needsReview: Number(row.needs_review ?? 0) === 1,
    externalKey: row.external_key,
    manualOverride: Number(row.manual_override ?? 0) === 1,
  };
}

/** 人工确认后的时间保护决策（与 MariaDB 版同名同语义）：
 *  - none：无人工覆盖，正常更新；
 *  - clear：上游已追平人工确认值 → 解除覆盖；
 *  - keep：上游仍是旧值 → 不得覆盖人工确认时间（仅更新非时间字段）。 */
export type ManualOverrideDecision = 'none' | 'clear' | 'keep';

export function manualOverrideDecision(
  existing: { manualOverride: number | boolean; startsAt: number | null; endsAt: number | null; startsConfidence: string; endsConfidence: string },
  incoming: { startsAt: number | null; endsAt: number | null; startsConfidence: string; endsConfidence: string },
): ManualOverrideDecision {
  if (!Number(existing.manualOverride)) return 'none';
  const eq = (a: number | null, b: number | null) => (a == null && b == null) || (a != null && b != null && a === b);
  if (eq(existing.startsAt, incoming.startsAt) && eq(existing.endsAt, incoming.endsAt)
      && existing.startsConfidence === incoming.startsConfidence
      && existing.endsConfidence === incoming.endsConfidence) return 'clear';
  return 'keep';
}

/** 候选/同步正式时间变化后重算事件未处理提醒的 due_at —— 仅当存在 reminder_occurrences 表时执行。 */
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

export class SqliteSyncStore implements SyncStore {
  private readonly db: AsyncDatabase;

  constructor(db: AsyncDatabase) {
    this.db = db;
  }

  async close(): Promise<void> {
    await this.db.close().catch(() => {});
  }

  async beginRun(input: RunStart): Promise<number> {
    const res = await this.db.prepare(
      `INSERT INTO sync_runs ("trigger", status, core_version, started_at, servers_total)
       VALUES (?, 'running', ?, ?, ?)`,
    ).run(input.trigger, input.coreVersion, toIso(input.startedAt), input.serversTotal);
    return Number(res.lastInsertRowid);
  }

  async finishRun(input: RunFinish): Promise<void> {
    await this.db.prepare(
      `UPDATE sync_runs
          SET status = ?, finished_at = ?, duration_ms = ?, ok_count = ?, nomatch_count = ?, down_count = ?, error_summary = ?
        WHERE id = ?`,
    ).run(input.status, toIso(input.finishedAt), input.durationMs,
      input.counts.ok, input.counts.nomatch, input.counts.down,
      input.errorSummary == null ? null : JSON.stringify(input.errorSummary), input.runId);
  }

  async ensureCatalog(entries: CatalogEntry[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const entry of entries) {
      const now = toIso(Date.now());
      await this.db.prepare(
        `INSERT INTO games (id, name, icon_url, is_builtin, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, 1, 100, ?, ?)
         ON CONFLICT DO UPDATE SET name = excluded.name,
             icon_url = COALESCE(games.icon_url, excluded.icon_url), updated_at = excluded.updated_at`,
      ).run(entry.gameId, entry.gameName, entry.iconUrl ?? null, now, now);
      await this.db.prepare(
        `INSERT INTO game_servers (id, game_id, code, label, timezone, core_entry_id, is_default, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?, ?)
         ON CONFLICT DO UPDATE SET label = excluded.label, timezone = excluded.timezone,
             core_entry_id = excluded.core_entry_id, enabled = 1, updated_at = excluded.updated_at`,
      ).run(entry.gameServerId, entry.gameId, entry.serverCode, entry.serverLabel, entry.timezone,
        entry.coreEntryId, now, now);
      for (const src of entry.sources) {
        const wantedId = sourceIdOf(entry.gameServerId, src.side, src.sourceKey);
        // 唯一键 (game_server_id, side, source_key) 可能已存在（历史行/手工种子行）：
        // upsert 后必须回读**实际 id**，否则 events.source_id 会指向不存在的行（FK）。
        const sourceId = await this.ensureSource(entry.gameServerId, wantedId, src, now);
        out.set(`${entry.gameServerId}:${src.side}`, sourceId);
      }
    }
    await this.reconcileCatalogEnabled(entries);
    return out;
  }

  /**
   * 目录对账（P2，与 MariaDB 版同名同语义）：只改启用标记，不删任何行——events / subscriptions /
   * preferences 等历史数据与关联保持原样；再次 ensureCatalog 含该项时由 upsert 恢复。
   *
   * 两段独立对账：
   *   · server 级：已入库但不在本次 entries 的区服 → game_servers.enabled=0；
   *   · source 级：库中 is_active=1 但「其 server 不在本次 entries」或「其 (game_server_id,
   *     source_key) 不在本次 entry.sources」的来源 → sources.is_active=0。
   * 来源比对以 source_key（业务键）为准，不用 id/sourceIdOf（可能是历史手工种子行或不同派生）；
   * UPDATE 时用读到的实际 sources.id 按块置 0。
   * 用「先读 id 再按块 IN」而不是 NOT IN 占位符：entries 为空时也能安全执行（全部停用），
   * 且单条 SQL 的参数个数有上限（SQLite 变量限制）也不受影响。
   */
  private async reconcileCatalogEnabled(entries: CatalogEntry[]): Promise<void> {
    const now = toIso(Date.now());
    const keepServers = new Set(entries.map((entry) => entry.gameServerId));
    const keepSources = new Set<string>();
    for (const entry of entries) {
      for (const src of entry.sources) keepSources.add(sourcePairKey(entry.gameServerId, src.sourceKey));
    }
    const CHUNK = 200;

    // server 级
    const serverRows = await this.db.prepare('SELECT id FROM game_servers').all<{ id: string }>();
    const disabledServerIds = serverRows.map((row) => String(row.id)).filter((id) => !keepServers.has(id));
    for (let i = 0; i < disabledServerIds.length; i += CHUNK) {
      const chunk = disabledServerIds.slice(i, i + CHUNK);
      const placeholders = chunk.map(() => '?').join(', ');
      await this.db.prepare(
        `UPDATE game_servers SET enabled = 0, updated_at = ? WHERE enabled = 1 AND id IN (${placeholders})`,
      ).run(now, ...chunk);
    }

    // source 级：只看当前启用来源，按 (game_server_id, source_key) 与本次 entries 比对
    const sourceRows = await this.db.prepare(
      'SELECT id, game_server_id, source_key FROM sources WHERE is_active = 1',
    ).all<{ id: string; game_server_id: string; source_key: string }>();
    const staleSourceIds = sourceRows
      .filter((row) => !keepServers.has(row.game_server_id) || !keepSources.has(sourcePairKey(row.game_server_id, row.source_key)))
      .map((row) => String(row.id));
    for (let i = 0; i < staleSourceIds.length; i += CHUNK) {
      const chunk = staleSourceIds.slice(i, i + CHUNK);
      const placeholders = chunk.map(() => '?').join(', ');
      await this.db.prepare(
        `UPDATE sources SET is_active = 0, updated_at = ? WHERE is_active = 1 AND id IN (${placeholders})`,
      ).run(now, ...chunk);
    }
  }

  private async ensureSource(gameServerId: string, wantedId: string, src: CatalogSource, now: string): Promise<string> {
    await this.db.prepare(
      `INSERT INTO sources (id, game_server_id, side, source_key, label, url, trust, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT DO UPDATE SET label = excluded.label, url = excluded.url, trust = excluded.trust,
           is_active = 1, updated_at = excluded.updated_at`,
    ).run(wantedId, gameServerId, src.side, src.sourceKey, src.label, src.url, src.trust, now, now);
    const actual = await this.db.prepare(
      'SELECT id FROM sources WHERE game_server_id = ? AND side = ? AND source_key = ? LIMIT 1',
    ).get<{ id: string }>(gameServerId, src.side, src.sourceKey);
    if (!actual) throw new Error(`ensureSource 回读失败：${gameServerId}/${src.side}/${src.sourceKey}`);
    return actual.id;
  }

  async loadExisting(gameServerId: string): Promise<ExistingEvent[]> {
    const rows = await this.db.prepare(
      `SELECT e.id, e.game_server_id, e.kind, e.title, e.title_norm, e.starts_at, e.ends_at,
              e.starts_confidence, e.ends_confidence, e.raw_time_text, e.category,
              s.source_key, e.source_namespace, e.source_notice_id, e.source_item_id,
              e.content_hash, e.status, e.needs_review, e.external_key, e.manual_override
         FROM events e
         LEFT JOIN sources s ON s.id = e.source_id
        WHERE e.game_server_id = ?
        ORDER BY e.id`,
    ).all<EventRowDb>(gameServerId);
    return rows.map(mapExisting);
  }

  /** 一个 entry 一事务：events upsert + 审计 + stale + run items + source health（失败只回滚本条目）。 */
  async commitEntry(commit: EntryCommit): Promise<void> {
    await this.db.transaction(async (tx) => {
      const tempToReal = new Map<number, number>();
      for (const u of commit.upserts) {
        const plan = u.plan;
        if (plan.action === 'create') {
          const { id, reused } = await this.insertEvent(tx, plan.event, u.sourceId, commit.at);
          tempToReal.set(-(tempToReal.size + 1), id);
          // duplicate 兜底（待核对兜底键撞唯一键时）：不伪造 created 审计，按改期记录
          const changes = reused
            ? plan.changes.map((c) => (c.changeType === 'created' ? { ...c, changeType: 'rescheduled' as const } : c))
            : plan.changes;
          await this.insertChanges(tx, id, changes, commit.at, commit.runId);
        } else if (plan.action === 'update') {
          const target = tempToReal.get(plan.targetId) ?? plan.targetId;
          const locked = await this.updateEvent(tx, target, plan.event, commit.at);
          if (locked) await this.insertOverrideKept(tx, target, plan.event, commit.at, commit.runId);
          else await this.insertChanges(tx, target, plan.changes, commit.at, commit.runId);
        } else {
          const target = tempToReal.get(plan.targetId) ?? plan.targetId;
          await tx.prepare('UPDATE events SET last_seen_at = ?, updated_at = ? WHERE id = ?')
            .run(toIso(commit.at), toIso(commit.at), target);
        }
      }
      for (const st of commit.stale) {
        await this.applyStale(tx, st.sourceId, st.isStale, commit.at, commit.runId);
      }
      for (const side of commit.sides) {
        await this.insertRunItem(tx, commit.runId, commit.entry.gameServerId, side);
      }
      // 整区服共享请求数（运行级）：同一 run 多个 entry 累加，不覆盖；逐侧 request_count 不含它。
      const sharedRequestCount = commit.sharedRequestCount ?? 0;
      if (sharedRequestCount > 0) {
        await tx.prepare(
          'UPDATE sync_runs SET shared_request_count = shared_request_count + ? WHERE id = ?',
        ).run(sharedRequestCount, commit.runId);
      }
      for (const h of commit.health) {
        await this.upsertHealth(tx, h);
      }
    });
  }

  private buildExternalKey(event: PlannedEvent): string {
    return fallbackKeyOf({
      gameServerId: event.gameServerId, kind: event.kind, title: event.title,
      startsAt: event.startsAt, endsAt: event.endsAt, sourceKey: event.sourceKey, stableId: event.stableId,
    });
  }

  private async insertEvent(tx: AsyncDatabase, event: PlannedEvent, sourceId: string, at: number): Promise<{ id: number; reused: boolean }> {
    const externalKey = this.buildExternalKey(event);
    const atIso = toIso(at);
    const insertSql = (key: string) => tx.prepare(
      `INSERT INTO events
        (game_server_id, kind, external_key, title, title_norm, subtitle, category, starts_at, ends_at,
         starts_confidence, ends_confidence, status, raw_time_text, source_namespace, source_notice_id, source_item_id,
         needs_review, source_id, source_trust, content_hash, is_stale, first_seen_at, last_seen_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    ).run(
      event.gameServerId, event.kind, key, event.title, event.titleNorm, event.subtitle, event.category,
      toIsoOrNull(event.startsAt), toIsoOrNull(event.endsAt),
      event.startsConfidence, event.endsConfidence, event.status, event.rawTimeText,
      event.sourceNamespace, event.noticeId, event.itemId,
      event.needsReview ? 1 : 0, sourceId, event.sourceTrust, event.contentHash,
      atIso, atIso, atIso,
    );
    try {
      const res = await insertSql(externalKey);
      return { id: Number(res.lastInsertRowid), reused: false };
    } catch (e) {
      // 兜底：同区服+类型+external_key 已存在（典型是待核对行）→ 仅在**来源与稳定身份完全一致**时更新。
      if (!isUniqueViolation(e)) throw e;
      const hit = await tx.prepare(
        `SELECT id, source_id, source_namespace, source_notice_id, source_item_id, title_norm,
                starts_at, ends_at
           FROM events WHERE game_server_id = ? AND kind = ? AND external_key = ? LIMIT 1`,
      ).get<{
        id: number; source_id: string | null; source_namespace: string | null;
        source_notice_id: string | null; source_item_id: string | null; title_norm: string | null;
        starts_at: string | null; ends_at: string | null;
      }>(event.gameServerId, event.kind, externalKey);
      if (!hit) throw e;
      const stableFields = [hit.source_namespace, hit.source_notice_id, hit.source_item_id];
      const incomingStable = [event.sourceNamespace, event.noticeId, event.itemId];
      const stableFilled = stableFields.every((v) => v != null) && incomingStable.every((v) => v != null);
      // 只有两种情况允许更新：a) 双方稳定身份都非空且完全相等；b) 双方都为空且 start/end 精确到毫秒相同。
      const sameStable = stableFilled
        ? stableFields.every((v, i) => v === incomingStable[i])
        : (stableFields.every((v) => v == null) && incomingStable.every((v) => v == null)
          && toMs(hit.starts_at) === (event.startsAt ?? null)
          && toMs(hit.ends_at) === (event.endsAt ?? null));
      const sameSource = (hit.source_id ?? null) === (sourceId ?? null);
      const sameTitle = (hit.title_norm ?? '') === (event.titleNorm ?? '');
      if (sameStable && sameSource && sameTitle) {
        const id = Number(hit.id);
        await this.updateEvent(tx, id, event, at);
        return { id, reused: true };
      }
      // 身份不一致时：用**唯一后缀键**独立插入（外部键仅作唯一约束，身份匹配从不依赖它）。
      const uniqueKey = createHash('sha1').update([externalKey, 'alt', randomUUID()].join('|')).digest('hex');
      const altRes = await insertSql(uniqueKey);
      return { id: Number(altRes.lastInsertRowid), reused: false };
    }
  }

  private async updateEvent(tx: AsyncDatabase, id: number, event: PlannedEvent, at: number): Promise<boolean> {
    const externalKey = this.buildExternalKey(event);
    const atIso = toIso(at);
    const existing = await tx.prepare(
      `SELECT kind, manual_override, starts_at, ends_at, starts_confidence, ends_confidence, status, review_version
         FROM events WHERE id = ?`,
    ).get<Record<string, unknown>>(id);
    const decision = existing == null ? 'none' : manualOverrideDecision({
      manualOverride: Number(existing.manual_override ?? 0),
      startsAt: toMs(existing.starts_at as string | null),
      endsAt: toMs(existing.ends_at as string | null),
      startsConfidence: String(existing.starts_confidence ?? 'unknown'),
      endsConfidence: String(existing.ends_confidence ?? 'unknown'),
    }, {
      startsAt: event.startsAt ?? null,
      endsAt: event.endsAt ?? null,
      startsConfidence: event.startsConfidence,
      endsConfidence: event.endsConfidence,
    });
    const existingStatus = existing == null ? null : String(existing.status ?? 'active');
    if (decision === 'keep') {
      // 上游仍返回旧值：保留人工确认的时间/可信度/内容指纹/外部键，其余字段照常刷新。
      const keptStatus = statusOf({
        startsAt: toMs(existing?.starts_at as string | null),
        endsAt: toMs(existing?.ends_at as string | null),
      }, at);
      const bump = existingStatus !== keptStatus;
      await tx.prepare(
        `UPDATE events
            SET kind = ?, title = ?, title_norm = ?, subtitle = ?, category = ?, status = ?,
                source_namespace = COALESCE(?, source_namespace),
                source_notice_id = COALESCE(?, source_notice_id),
                source_item_id = COALESCE(?, source_item_id),
                needs_review = ?, source_trust = ?, last_seen_at = ?, updated_at = ?, is_stale = 0
                ${bump ? ', review_version = review_version + 1' : ''}
          WHERE id = ?`,
      ).run(event.kind, event.title, event.titleNorm, event.subtitle, event.category, keptStatus,
        event.sourceNamespace, event.noticeId, event.itemId,
        event.needsReview ? 1 : 0, event.sourceTrust, atIso, atIso, id);
      return true;
    }
    if (decision === 'clear') {
      await tx.prepare(
        'UPDATE events SET manual_override = 0, manual_override_at = NULL, manual_override_note = NULL WHERE id = ?',
      ).run(id);
    }
    // 正常更新：仅当审核依赖字段（开始/结束/分侧可信度/状态）变化时递增 review_version。
    const relevantChanged = existing != null && (
      String(existing.kind ?? '') !== event.kind
      || toMs(existing.starts_at as string | null) !== (event.startsAt ?? null)
      || toMs(existing.ends_at as string | null) !== (event.endsAt ?? null)
      || String(existing.starts_confidence ?? 'unknown') !== event.startsConfidence
      || String(existing.ends_confidence ?? 'unknown') !== event.endsConfidence
      || existingStatus !== event.status
    );
    const bumpSql = relevantChanged ? ', review_version = review_version + 1' : '';
    const baseParams = [
      event.kind, event.title, event.titleNorm, event.subtitle, event.category,
      toIsoOrNull(event.startsAt), toIsoOrNull(event.endsAt),
      event.startsConfidence, event.endsConfidence, event.status, event.rawTimeText,
      event.sourceNamespace, event.noticeId, event.itemId,
      event.needsReview ? 1 : 0, event.sourceTrust, event.contentHash,
      atIso, atIso,
    ];
    try {
      await tx.prepare(
        `UPDATE events
            SET kind = ?, title = ?, title_norm = ?, subtitle = ?, category = ?, starts_at = ?, ends_at = ?,
                starts_confidence = ?, ends_confidence = ?, status = ?, raw_time_text = ?,
                source_namespace = COALESCE(?, source_namespace),
                source_notice_id = COALESCE(?, source_notice_id),
                source_item_id = COALESCE(?, source_item_id),
                needs_review = ?, source_trust = ?, content_hash = ?, last_seen_at = ?, updated_at = ?,
                external_key = ?${bumpSql}
          WHERE id = ?`,
      ).run(...baseParams, externalKey, id);
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      // 当前窗口键已被其它行占用（历史遗留）：保留原有键继续更新。
      await tx.prepare(
        `UPDATE events
            SET kind = ?, title = ?, title_norm = ?, subtitle = ?, category = ?, starts_at = ?, ends_at = ?,
                starts_confidence = ?, ends_confidence = ?, status = ?, raw_time_text = ?,
                source_namespace = COALESCE(?, source_namespace),
                source_notice_id = COALESCE(?, source_notice_id),
                source_item_id = COALESCE(?, source_item_id),
                needs_review = ?, source_trust = ?, content_hash = ?, last_seen_at = ?, updated_at = ?${bumpSql}
          WHERE id = ?`,
      ).run(...baseParams, id);
    }
    if (relevantChanged) {
      await rescheduleEventOccurrencesSqlite(tx, id, {
        startsAt: event.startsAt ?? null, endsAt: event.endsAt ?? null,
        startsConfidence: event.startsConfidence, endsConfidence: event.endsConfidence,
      }, at);
    }
    return false;
  }

  private async insertOverrideKept(tx: AsyncDatabase, id: number, event: PlannedEvent, at: number, runId: number): Promise<void> {
    await tx.prepare(
      `INSERT INTO event_changes (event_id, change_type, old_values, new_values, sync_run_id, detected_at)
       VALUES (?, 'manual_override_kept', ?, ?, ?, ?)`,
    ).run(id, JSON.stringify({ manual_override: 1 }),
      JSON.stringify({ startsAt: event.startsAt ?? null, endsAt: event.endsAt ?? null,
        startsConfidence: event.startsConfidence, endsConfidence: event.endsConfidence }), runId, toIso(at));
  }

  private async insertChanges(
    tx: AsyncDatabase,
    eventId: number,
    changes: Array<{ changeType: string; field: string; from: unknown; to: unknown; note?: string | null }>,
    at: number, runId: number,
  ): Promise<void> {
    for (const c of changes) {
      await tx.prepare(
        `INSERT INTO event_changes (event_id, change_type, old_values, new_values, sync_run_id, detected_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(eventId, c.changeType,
        c.from == null ? null : JSON.stringify({ field: c.field, value: c.from, note: c.note ?? null }),
        c.to == null ? null : JSON.stringify({ field: c.field, value: c.to, note: c.note ?? null }),
        runId, toIso(at));
    }
  }

  /** 断源只标受影响 source 的行；恢复清 stale；两个方向都写审计（只增不改）。 */
  private async applyStale(tx: AsyncDatabase, sourceId: string, isStale: boolean, at: number, runId: number): Promise<void> {
    const ids = isStale
      ? await tx.prepare('SELECT id FROM events WHERE source_id = ? AND is_stale = 0').all<{ id: number }>(sourceId)
      : await tx.prepare('SELECT id FROM events WHERE source_id = ? AND is_stale = 1').all<{ id: number }>(sourceId);
    const changeType = isStale ? 'source_failed' : 'restored';
    const oldValues = JSON.stringify({ is_stale: isStale ? 0 : 1 });
    const newValues = JSON.stringify({ is_stale: isStale ? 1 : 0 });
    for (const row of ids) {
      await tx.prepare(
        `INSERT INTO event_changes (event_id, change_type, old_values, new_values, sync_run_id, detected_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(Number(row.id), changeType, oldValues, newValues, runId, toIso(at));
    }
    await tx.prepare('UPDATE events SET is_stale = ? WHERE source_id = ?').run(isStale ? 1 : 0, sourceId);
  }

  private async insertRunItem(tx: AsyncDatabase, runId: number, gameServerId: string, side: SideOutcome): Promise<void> {
    await tx.prepare(
      `INSERT INTO sync_run_items (sync_run_id, game_server_id, side, status, items_count, error, request_count, duration_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(runId, gameServerId, side.side, side.status, side.itemsCount, side.error, side.requestCount, side.durationMs);
  }

  private async upsertHealth(tx: AsyncDatabase, h: HealthUpdate): Promise<void> {
    const cur = await tx.prepare(
      'SELECT fail_streak, nomatch_streak, last_ok_at FROM source_health WHERE source_id = ?',
    ).get<{ fail_streak: number; nomatch_streak: number; last_ok_at: string | null }>(h.sourceId);
    const failStreak = h.status === 'down' ? Number(cur?.fail_streak ?? 0) + 1 : 0;
    const nomatchStreak = h.status === 'nomatch' ? Number(cur?.nomatch_streak ?? 0) + 1 : (h.status === 'ok' ? 0 : Number(cur?.nomatch_streak ?? 0));
    const lastOkAt = h.status === 'ok' ? toIso(h.at) : (cur?.last_ok_at ?? null);
    await tx.prepare(
      `INSERT INTO source_health (source_id, last_ok_at, last_checked_at, last_status, last_error, fail_streak, nomatch_streak, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_id) DO UPDATE SET last_ok_at = excluded.last_ok_at,
           last_checked_at = excluded.last_checked_at, last_status = excluded.last_status,
           last_error = excluded.last_error, fail_streak = excluded.fail_streak,
           nomatch_streak = excluded.nomatch_streak, updated_at = excluded.updated_at`,
    ).run(h.sourceId, lastOkAt, toIso(h.at), h.status, h.error ?? null, failStreak, nomatchStreak, toIso(h.at));
  }
}

export type { SyncStore };
