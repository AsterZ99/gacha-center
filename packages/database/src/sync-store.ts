// MariaDbSyncStore —— SyncStore 的 MariaDB 实现（T3）
//
// 边界（AGENTS §4）：**所有 SQL 都在 packages/database**，apps/server 不得直写 SQL；
// 编排逻辑（packages/calendar-adapter/src/sync.ts）只依赖 SyncStore 接口。
//
// 关键语义：
//   · 一次 commitEntry = 一个短事务 ⇒ 单条目失败不会污染其它条目已提交的数据；
//   · `is_stale` 只由 stale 更新这一处修改（断源标 1 / 恢复清 0），并写 event_changes 审计；
//   · 待核对行的幂等由 planUpsert 决定（noop = 只刷新 last_seen_at），本层不额外造行；
//   · 时间一律 UTC（连接 timezone='Z' + session time_zone='+00:00'），展示层按 IANA 换算。
import { createHash, randomUUID } from 'node:crypto';
import type { Connection } from 'mysql2/promise';
import { withTransaction, type DbClient } from './connection.ts';
import {
  fallbackKeyOf,
  stableIdOf,
  statusOf,
  type ExistingEvent,
  type PlannedEvent,
} from '@gacha-center/calendar-adapter';
import type {
  CatalogEntry, CatalogSource, EntryCommit, HealthUpdate, RunFinish, RunStart, SideOutcome, SyncStore,
} from '@gacha-center/calendar-adapter';
import { openConnection } from './connection.ts';
import { rescheduleEventOccurrences } from './repositories/reminders.ts';
import { runPreflight } from './preflight.ts';

export const sourceIdOf = (gameServerId: string, side: string, sourceKey: string): string =>
  createHash('sha1').update([gameServerId, side, sourceKey].join('|')).digest('hex').slice(0, 40);

/** 来源级对账的业务键：`(game_server_id, source_key)`（source_key 已含区服前缀，同区服内唯一）。
 *  **不**用 sources.id / sourceIdOf 比较：id 可能是历史手工种子行或不同算法派生，业务上不可靠。 */
const sourcePairKey = (gameServerId: string, sourceKey: string): string => `${gameServerId}\u0000${sourceKey}`;

const toUtcDate = (ms: number): Date => new Date(ms);

interface EventRowDb {
  id: number;
  game_server_id: string;
  kind: string;
  title: string | null;
  title_norm: string | null;
  starts_at: Date | null;
  ends_at: Date | null;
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
    startsAt: row.starts_at ? row.starts_at.getTime() : null,
    endsAt: row.ends_at ? row.ends_at.getTime() : null,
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


/** 人工确认后的时间保护决策：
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

export class MariaDbSyncStore implements SyncStore {
  private readonly conn: DbClient;
  readonly expectedDb: string;

  constructor(conn: DbClient, expectedDb: string) {
    this.conn = conn;
    this.expectedDb = expectedDb;
  }

  /** 用运行时账号（gc_app，仅 DML）打开；连接前跑 preflight（库名/版本/字符集/授权）。 */
  static async open(): Promise<MariaDbSyncStore> {
    const conn = await openConnection('app');
    const expectedDb = process.env.GC_EXPECTED_DB_NAME ?? process.env.GC_DEV_DB_NAME ?? '';
    if (!expectedDb) throw new Error('缺少 GC_EXPECTED_DB_NAME / GC_DEV_DB_NAME，拒绝连接');
    await runPreflight(conn, expectedDb);
    return new MariaDbSyncStore(conn, expectedDb);
  }

  async close(): Promise<void> {
    await this.conn.end().catch(() => {});
  }

  async beginRun(input: RunStart): Promise<number> {
    const [res] = await this.conn.query(
      `INSERT INTO sync_runs (\`trigger\`, status, core_version, started_at, servers_total)
       VALUES (?, 'running', ?, ?, ?)`,
      [input.trigger, input.coreVersion, toUtcDate(input.startedAt), input.serversTotal],
    );
    return Number((res as { insertId: number }).insertId);
  }

  async finishRun(input: RunFinish): Promise<void> {
    await this.conn.query(
      `UPDATE sync_runs
          SET status = ?, finished_at = ?, duration_ms = ?, ok_count = ?, nomatch_count = ?, down_count = ?, error_summary = ?
        WHERE id = ?`,
      [
        input.status, toUtcDate(input.finishedAt), input.durationMs,
        input.counts.ok, input.counts.nomatch, input.counts.down,
        input.errorSummary == null ? null : JSON.stringify(input.errorSummary),
        input.runId,
      ],
    );
  }

  async ensureCatalog(entries: CatalogEntry[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const entry of entries) {
      await this.conn.query(
        `INSERT INTO games (id, name, icon_url, is_builtin, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, 1, 100, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))
         ON DUPLICATE KEY UPDATE name = ?, icon_url = COALESCE(icon_url, ?), updated_at = UTC_TIMESTAMP(3)`,
        [entry.gameId, entry.gameName, entry.iconUrl ?? null, entry.gameName, entry.iconUrl ?? null],
      );
      await this.conn.query(
        `INSERT INTO game_servers (id, game_id, code, label, timezone, core_entry_id, is_default, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, 1, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))
         ON DUPLICATE KEY UPDATE label = ?, timezone = ?, core_entry_id = ?, enabled = 1, updated_at = UTC_TIMESTAMP(3)`,
        [entry.gameServerId, entry.gameId, entry.serverCode, entry.serverLabel, entry.timezone, entry.coreEntryId,
          entry.serverLabel, entry.timezone, entry.coreEntryId],
      );
      for (const src of entry.sources) {
        const wantedId = sourceIdOf(entry.gameServerId, src.side, src.sourceKey);
        // 唯一键 (game_server, side, source_key) 可能已存在（历史行/手工种子行）：
        // upsert 后必须回读**实际 id**，否则 events.source_id 会指向不存在的行（FK 1452）。
        const sourceId = await this.ensureSource(entry.gameServerId, wantedId, src);
        out.set(`${entry.gameServerId}:${src.side}`, sourceId);
      }
    }
    await this.reconcileCatalogEnabled(entries);
    return out;
  }

  /**
   * 目录对账（P2，与 SQLite 版同名同语义）：只改启用标记，不删任何行（events / subscriptions /
   * preferences 等历史数据与关联保持原样）；再次 ensureCatalog 含该项时由 upsert 恢复。
   *
   * 两段独立对账：
   *   · server 级：已入库但不在本次 entries 的区服 → game_servers.enabled=0；
   *   · source 级：库中 is_active=1 但「其 server 不在本次 entries」或「其 (game_server_id,
   *     source_key) 不在本次 entry.sources」的来源 → sources.is_active=0。
   * 来源比对以 source_key（业务键）为准，不用 id/sourceIdOf（可能是历史手工种子行或不同派生）；
   * UPDATE 时用读到的实际 sources.id 按块置 0。
   * 用「先读 id 再按块 IN」而不是 NOT IN 占位符：entries 为空时也能安全执行（全部停用），
   * 且单条 SQL 的参数个数有上限也不受影响。
   */
  private async reconcileCatalogEnabled(entries: CatalogEntry[]): Promise<void> {
    const keepServers = new Set(entries.map((entry) => entry.gameServerId));
    const keepSources = new Set<string>();
    for (const entry of entries) {
      for (const src of entry.sources) keepSources.add(sourcePairKey(entry.gameServerId, src.sourceKey));
    }
    const CHUNK = 200;

    // server 级
    const [serverRows] = await this.conn.query('SELECT id FROM game_servers');
    const disabledServerIds = (serverRows as Array<{ id: string }>)
      .map((row) => String(row.id))
      .filter((id) => !keepServers.has(id));
    for (let i = 0; i < disabledServerIds.length; i += CHUNK) {
      const chunk = disabledServerIds.slice(i, i + CHUNK);
      const placeholders = chunk.map(() => '?').join(', ');
      await this.conn.query(
        `UPDATE game_servers SET enabled = 0, updated_at = UTC_TIMESTAMP(3) WHERE enabled = 1 AND id IN (${placeholders})`,
        chunk,
      );
    }

    // source 级：只看当前启用来源，按 (game_server_id, source_key) 与本次 entries 比对
    const [sourceRows] = await this.conn.query('SELECT id, game_server_id, source_key FROM sources WHERE is_active = 1');
    const staleSourceIds = (sourceRows as Array<{ id: string; game_server_id: string; source_key: string }>)
      .filter((row) => !keepServers.has(row.game_server_id) || !keepSources.has(sourcePairKey(row.game_server_id, row.source_key)))
      .map((row) => String(row.id));
    for (let i = 0; i < staleSourceIds.length; i += CHUNK) {
      const chunk = staleSourceIds.slice(i, i + CHUNK);
      const placeholders = chunk.map(() => '?').join(', ');
      await this.conn.query(
        `UPDATE sources SET is_active = 0, updated_at = UTC_TIMESTAMP(3) WHERE is_active = 1 AND id IN (${placeholders})`,
        chunk,
      );
    }
  }

  private async ensureSource(gameServerId: string, wantedId: string, src: CatalogSource): Promise<string> {
    await this.conn.query(
      `INSERT INTO sources (id, game_server_id, side, source_key, label, url, trust, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))
       ON DUPLICATE KEY UPDATE label = ?, url = ?, trust = ?, is_active = 1, updated_at = UTC_TIMESTAMP(3)`,
      [wantedId, gameServerId, src.side, src.sourceKey, src.label, src.url, src.trust,
        src.label, src.url, src.trust],
    );
    const [rows] = await this.conn.query(
      'SELECT id FROM sources WHERE game_server_id = ? AND side = ? AND source_key = ? LIMIT 1',
      [gameServerId, src.side, src.sourceKey],
    );
    const actual = (rows as Array<{ id: string }>)[0]?.id;
    if (!actual) throw new Error(`ensureSource 回读失败：${gameServerId}/${src.side}/${src.sourceKey}`);
    return actual;
  }

  async loadExisting(gameServerId: string): Promise<ExistingEvent[]> {
    const [rows] = await this.conn.query(
      `SELECT e.id, e.game_server_id, e.kind, e.title, e.title_norm, e.starts_at, e.ends_at,
              e.starts_confidence, e.ends_confidence, e.raw_time_text, e.category,
              s.source_key, e.source_namespace, e.source_notice_id, e.source_item_id,
              e.content_hash, e.status, e.needs_review, e.external_key, e.manual_override
         FROM events e
         LEFT JOIN sources s ON s.id = e.source_id
        WHERE e.game_server_id = ?
        ORDER BY e.id`,
      [gameServerId],
    );
    return (rows as EventRowDb[]).map(mapExisting);
  }

  /** 一个 entry 一事务：events upsert + 审计 + stale + run items + source health（独占连接，失败只回滚本条目）。 */
  async commitEntry(commit: EntryCommit): Promise<void> {
    await withTransaction(this.conn, async (tx) => {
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
          await tx.query(
            'UPDATE events SET last_seen_at = ?, updated_at = ? WHERE id = ?',
            [toUtcDate(commit.at), toUtcDate(commit.at), target],
          );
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
        await tx.query(
          'UPDATE sync_runs SET shared_request_count = shared_request_count + ? WHERE id = ?',
          [sharedRequestCount, commit.runId],
        );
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

  private async insertEvent(conn: Connection, event: PlannedEvent, sourceId: string, at: number): Promise<{ id: number; reused: boolean }> {
    const externalKey = this.buildExternalKey(event);
    try {
      const [res] = await conn.query(
        `INSERT INTO events
          (game_server_id, kind, external_key, title, title_norm, subtitle, category, starts_at, ends_at,
           starts_confidence, ends_confidence, status, raw_time_text, source_namespace, source_notice_id, source_item_id,
           needs_review, source_id, source_trust, content_hash, is_stale, first_seen_at, last_seen_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
        [
          event.gameServerId, event.kind, externalKey, event.title, event.titleNorm, event.subtitle, event.category,
          event.startsAt == null ? null : toUtcDate(event.startsAt),
          event.endsAt == null ? null : toUtcDate(event.endsAt),
          event.startsConfidence, event.endsConfidence, event.status, event.rawTimeText,
          event.sourceNamespace, event.noticeId, event.itemId,
          event.needsReview ? 1 : 0, sourceId, event.sourceTrust, event.contentHash,
          toUtcDate(at), toUtcDate(at), toUtcDate(at),
        ],
      );
      return { id: Number((res as { insertId: number }).insertId), reused: false };
    } catch (e) {
      // 兜底：同区服+类型+external_key 已存在（典型是待核对行）→ 仅在**来源与稳定身份完全一致**时更新。
      // 复审反例：只按 external_key 更新会跨公告子项/跨期覆盖旧行（旧进度、旧 id 被新期继承）。
      // 身份不一致时必须失败（本轮 entry 报错、旧行保留），绝不静默覆盖。
      if (Number((e as { errno?: number }).errno) !== 1062) throw e;
      const [rows] = await conn.query(
        `SELECT id, source_id, source_namespace, source_notice_id, source_item_id, title_norm,
                starts_at, ends_at
           FROM events WHERE game_server_id = ? AND kind = ? AND external_key = ? LIMIT 1`,
        [event.gameServerId, event.kind, externalKey],
      );
      const hit = (rows as Array<{
        id: number; source_id: string | null; source_namespace: string | null;
        source_notice_id: string | null; source_item_id: string | null; title_norm: string | null;
        starts_at: Date | null; ends_at: Date | null;
      }>)[0];
      if (!hit) throw e;
      const stableFields = [hit.source_namespace, hit.source_notice_id, hit.source_item_id];
      const incomingStable = [event.sourceNamespace, event.noticeId, event.itemId];
      const stableFilled = stableFields.every((v) => v != null) && incomingStable.every((v) => v != null);
      // 复审反例：三个稳定身份字段全空时不得视为"身份一致"。只有两种情况允许更新：
      //   a) 双方稳定身份**都非空且完全相等**；b) 双方都为空，且 start/end **精确到毫秒**相同（同一外部键语义）。
      const sameStable = stableFilled
        ? stableFields.every((v, i) => v === incomingStable[i])
        : (stableFields.every((v) => v == null) && incomingStable.every((v) => v == null)
          && (hit.starts_at?.getTime() ?? null) === (event.startsAt ?? null)
          && (hit.ends_at?.getTime() ?? null) === (event.endsAt ?? null));
      const sameSource = (hit.source_id ?? null) === (sourceId ?? null);
      const sameTitle = (hit.title_norm ?? '') === (event.titleNorm ?? '');
      if (sameStable && sameSource && sameTitle) {
        const id = Number(hit.id);
        await this.updateEvent(conn, id, event, at);
        return { id, reused: true };
      }
      // 复审反例：同一窗口第二次重现时，历史行仍可能占着原键/备用键（键被历史记录占用）。
      // 身份不一致时不能用旧行，也不能让本轮失败：用**唯一后缀键**独立插入（外部键仅作唯一约束，
      // 身份匹配从来不依赖它；后续同步会按窗口重叠/稳定身份更新到这一行）。
      const uniqueKey = createHash('sha1')
        .update([externalKey, 'alt', randomUUID()].join('|'))
        .digest('hex');
      const [altRes] = await conn.query(
        `INSERT INTO events
          (game_server_id, kind, external_key, title, title_norm, subtitle, category, starts_at, ends_at,
           starts_confidence, ends_confidence, status, raw_time_text, source_namespace, source_notice_id, source_item_id,
           needs_review, source_id, source_trust, content_hash, is_stale, first_seen_at, last_seen_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
        [
          event.gameServerId, event.kind, uniqueKey, event.title, event.titleNorm, event.subtitle, event.category,
          event.startsAt == null ? null : toUtcDate(event.startsAt),
          event.endsAt == null ? null : toUtcDate(event.endsAt),
          event.startsConfidence, event.endsConfidence, event.status, event.rawTimeText,
          event.sourceNamespace, event.noticeId, event.itemId,
          event.needsReview ? 1 : 0, sourceId, event.sourceTrust, event.contentHash,
          toUtcDate(at), toUtcDate(at), toUtcDate(at),
        ],
      );
      return { id: Number((altRes as { insertId: number }).insertId), reused: false };
    }
  }

  private async updateEvent(conn: Connection, id: number, event: PlannedEvent, at: number): Promise<boolean> {
    const externalKey = this.buildExternalKey(event);
    const [existingRows] = await conn.query(
      `SELECT kind, manual_override, starts_at, ends_at, starts_confidence, ends_confidence, status, review_version
         FROM events WHERE id = ? FOR UPDATE`, [id],
    );
    const existing = (existingRows as Array<Record<string, unknown>>)[0];
    const decision = existing == null ? 'none' : manualOverrideDecision({
      manualOverride: Number(existing.manual_override ?? 0),
      startsAt: existing.starts_at == null ? null : new Date(existing.starts_at as Date).getTime(),
      endsAt: existing.ends_at == null ? null : new Date(existing.ends_at as Date).getTime(),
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
      // 状态必须由**保留后的最终时间**推导（不能沿用上游旧窗口推导出的状态）。
      const keptStatus = statusOf({
        startsAt: existing.starts_at == null ? null : new Date(existing.starts_at as Date).getTime(),
        endsAt: existing.ends_at == null ? null : new Date(existing.ends_at as Date).getTime(),
      }, at);
      const bump = existingStatus !== keptStatus;
      await conn.query(
        `UPDATE events
            SET kind = ?, title = ?, title_norm = ?, subtitle = ?, category = ?, status = ?,
                source_namespace = COALESCE(?, source_namespace),
                source_notice_id = COALESCE(?, source_notice_id),
                source_item_id = COALESCE(?, source_item_id),
                needs_review = ?, source_trust = ?, last_seen_at = ?, updated_at = ?, is_stale = 0
                ${bump ? ', review_version = review_version + 1' : ''}
          WHERE id = ?`,
        [event.kind, event.title, event.titleNorm, event.subtitle, event.category, keptStatus,
          event.sourceNamespace, event.noticeId, event.itemId,
          event.needsReview ? 1 : 0, event.sourceTrust, toUtcDate(at), toUtcDate(at), id],
      );
      return true;
    }
    if (decision === 'clear') {
      await conn.query(
        'UPDATE events SET manual_override = 0, manual_override_at = NULL, manual_override_note = NULL WHERE id = ?', [id],
      );
    }
    // 正常更新：仅当审核依赖字段（开始/结束/分侧可信度/状态）变化时递增 review_version。
    const relevantChanged = existing != null && (
      String(existing.kind ?? '') !== event.kind
      || (existing.starts_at == null ? null : new Date(existing.starts_at as Date).getTime()) !== (event.startsAt ?? null)
      || (existing.ends_at == null ? null : new Date(existing.ends_at as Date).getTime()) !== (event.endsAt ?? null)
      || String(existing.starts_confidence ?? 'unknown') !== event.startsConfidence
      || String(existing.ends_confidence ?? 'unknown') !== event.endsConfidence
      || existingStatus !== event.status
    );
    const bumpSql = relevantChanged ? ', review_version = review_version + 1' : '';
    const baseParams = [
      event.kind, event.title, event.titleNorm, event.subtitle, event.category,
      event.startsAt == null ? null : toUtcDate(event.startsAt),
      event.endsAt == null ? null : toUtcDate(event.endsAt),
      event.startsConfidence, event.endsConfidence, event.status, event.rawTimeText,
      event.sourceNamespace, event.noticeId, event.itemId,
      event.needsReview ? 1 : 0, event.sourceTrust, event.contentHash,
      toUtcDate(at), toUtcDate(at),
    ];
    try {
      // 刷新外部键到**当前窗口**：改期后释放旧键，避免历史键长期占用导致后续原窗口重现时无处落库。
      await conn.query(
        `UPDATE events
            SET kind = ?, title = ?, title_norm = ?, subtitle = ?, category = ?, starts_at = ?, ends_at = ?,
                starts_confidence = ?, ends_confidence = ?, status = ?, raw_time_text = ?,
                source_namespace = COALESCE(?, source_namespace),
                source_notice_id = COALESCE(?, source_notice_id),
                source_item_id = COALESCE(?, source_item_id),
                needs_review = ?, source_trust = ?, content_hash = ?, last_seen_at = ?, updated_at = ?,
                external_key = ?${bumpSql}
          WHERE id = ?`,
        [...baseParams, externalKey, id],
      );
    } catch (e) {
      if (Number((e as { errno?: number }).errno) !== 1062) throw e;
      // 当前窗口键已被其它行占用（历史遗留）：保留原有键继续更新，后续同步仍可按窗口/稳定身份匹配。
      await conn.query(
        `UPDATE events
            SET kind = ?, title = ?, title_norm = ?, subtitle = ?, category = ?, starts_at = ?, ends_at = ?,
                starts_confidence = ?, ends_confidence = ?, status = ?, raw_time_text = ?,
                source_namespace = COALESCE(?, source_namespace),
                source_notice_id = COALESCE(?, source_notice_id),
                source_item_id = COALESCE(?, source_item_id),
                needs_review = ?, source_trust = ?, content_hash = ?, last_seen_at = ?, updated_at = ?${bumpSql}
          WHERE id = ?`,
        [...baseParams, id],
      );
    }
    if (relevantChanged) {
      await rescheduleEventOccurrences(conn, id, { startsAt: event.startsAt ?? null, endsAt: event.endsAt ?? null, startsConfidence: event.startsConfidence, endsConfidence: event.endsConfidence }, at);
    }
    return false;
  }

  private async insertOverrideKept(
    conn: Connection, id: number, event: PlannedEvent, at: number, runId: number,
  ): Promise<void> {
    await conn.query(
      `INSERT INTO event_changes (event_id, change_type, old_values, new_values, sync_run_id, detected_at)
       VALUES (?, 'manual_override_kept', JSON_OBJECT('manual_override', 1), ?, ?, ?)`,
      [id, JSON.stringify({ startsAt: event.startsAt ?? null, endsAt: event.endsAt ?? null,
        startsConfidence: event.startsConfidence, endsConfidence: event.endsConfidence }), runId, toUtcDate(at)],
    );
  }

  private async insertChanges(conn: Connection, eventId: number, changes: Array<{ changeType: string; field: string; from: unknown; to: unknown; note?: string | null }>, at: number, runId: number): Promise<void> {
    for (const c of changes) {
      await conn.query(
        `INSERT INTO event_changes (event_id, change_type, old_values, new_values, sync_run_id, detected_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [eventId, c.changeType,
          c.from == null ? null : JSON.stringify({ field: c.field, value: c.from, note: c.note ?? null }),
          c.to == null ? null : JSON.stringify({ field: c.field, value: c.to, note: c.note ?? null }),
          runId, toUtcDate(at)],
      );
    }
  }

  /** 断源只标受影响 source 的行；恢复清 stale；两个方向都写审计（只增不改）。 */
  private async applyStale(conn: Connection, sourceId: string, isStale: boolean, at: number, runId: number): Promise<void> {
    if (isStale) {
      await conn.query(
        `INSERT INTO event_changes (event_id, change_type, old_values, new_values, sync_run_id, detected_at)
         SELECT id, 'source_failed', JSON_OBJECT('is_stale', 0), JSON_OBJECT('is_stale', 1), ?, ?
           FROM events WHERE source_id = ? AND is_stale = 0`,
        [runId, toUtcDate(at), sourceId],
      );
    } else {
      await conn.query(
        `INSERT INTO event_changes (event_id, change_type, old_values, new_values, sync_run_id, detected_at)
         SELECT id, 'restored', JSON_OBJECT('is_stale', 1), JSON_OBJECT('is_stale', 0), ?, ?
           FROM events WHERE source_id = ? AND is_stale = 1`,
        [runId, toUtcDate(at), sourceId],
      );
    }
    await conn.query('UPDATE events SET is_stale = ? WHERE source_id = ?', [isStale ? 1 : 0, sourceId]);
  }

  private async insertRunItem(conn: Connection, runId: number, gameServerId: string, side: SideOutcome): Promise<void> {
    await conn.query(
      `INSERT INTO sync_run_items (sync_run_id, game_server_id, side, status, items_count, error, request_count, duration_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [runId, gameServerId, side.side, side.status, side.itemsCount, side.error, side.requestCount, side.durationMs],
    );
  }

  private async upsertHealth(conn: Connection, h: HealthUpdate): Promise<void> {
    const [rows] = await conn.query(
      'SELECT fail_streak, nomatch_streak, last_ok_at FROM source_health WHERE source_id = ?',
      [h.sourceId],
    );
    const cur = (rows as Array<{ fail_streak: number; nomatch_streak: number; last_ok_at: Date | null }>)[0];
    const failStreak = h.status === 'down' ? Number(cur?.fail_streak ?? 0) + 1 : 0;
    const nomatchStreak = h.status === 'nomatch' ? Number(cur?.nomatch_streak ?? 0) + 1 : (h.status === 'ok' ? 0 : Number(cur?.nomatch_streak ?? 0));
    const lastOkAt = h.status === 'ok' ? toUtcDate(h.at) : (cur?.last_ok_at ?? null);
    await conn.query(
      `INSERT INTO source_health (source_id, last_ok_at, last_checked_at, last_status, last_error, fail_streak, nomatch_streak, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE last_ok_at = ?, last_checked_at = ?, last_status = ?, last_error = ?,
                               fail_streak = ?, nomatch_streak = ?, updated_at = ?`,
      [h.sourceId, lastOkAt, toUtcDate(h.at), h.status, h.error ?? null, failStreak, nomatchStreak, toUtcDate(h.at),
        lastOkAt, toUtcDate(h.at), h.status, h.error ?? null, failStreak, nomatchStreak, toUtcDate(h.at)],
    );
  }
}

export type { SyncStore };
