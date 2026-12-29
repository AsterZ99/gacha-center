// SQLite 版「事件只读查询」仓库 —— 与 MariaDB src/repositories/events.ts 同名同返回结构。
//
// 查询语义（与 MariaDB 版一致，docs/database.md §6）：
//   · 时间窗按 [from, to] 与行窗口求交；starts_at/ends_at 可为 NULL：
//       starts_at NULL = -∞，ends_at NULL = +∞
//   · includeStale=false 隐藏 is_stale=1；includeNeedsReview=false 隐藏 needs_review=1；
//   · 排序：ends_at NULL 排最后，其余按 ends_at、id。
// 时间存 UTC ISO8601 文本，定长字典序 = 时间序，故区间比较直接比字符串。
import type { AsyncDatabase, SqliteValue } from '../connection.ts';
import { isoToMs, toIso } from '../connection.ts';
import type { EventListRow, EventsRepository, ListEventsOptions } from '../../contract/types.ts';

const placeholders = (n: number): string => Array.from({ length: n }, () => '?').join(',');

interface EventListDbRow {
  id: number;
  game_server_id: string;
  kind: string;
  title: string;
  subtitle: string | null;
  category: string | null;
  starts_at: string | null;
  ends_at: string | null;
  starts_confidence: string;
  ends_confidence: string;
  needs_review: number;
  status: string;
  raw_time_text: string | null;
  is_stale: number;
  timezone: string;
  source_label: string | null;
  source_url: string | null;
  source_trust: string | null;
  progress_status: string | null;
  progress_completed_at: string | null;
  progress_reward_claimed_at: string | null;
  progress_note: string | null;
  progress_updated_at: string | null;
}

interface EventWhere { where: string[]; params: SqliteValue[]; }

function eventWhere(options: ListEventsOptions): EventWhere {
  const where: string[] = [];
  const params: SqliteValue[] = [];

  if (options.gameServerIds?.length) {
    where.push(`e.game_server_id IN (${placeholders(options.gameServerIds.length)})`);
    params.push(...options.gameServerIds);
  }
  if (options.kinds?.length) {
    where.push(`e.kind IN (${placeholders(options.kinds.length)})`);
    params.push(...options.kinds);
  }
  if (options.statuses?.length) {
    where.push(`e.status IN (${placeholders(options.statuses.length)})`);
    params.push(...options.statuses);
  }
  if (options.from != null) {
    where.push('(e.ends_at IS NULL OR e.ends_at >= ?)');
    params.push(toIso(options.from));
  }
  if (options.to != null) {
    where.push('(e.starts_at IS NULL OR e.starts_at <= ?)');
    params.push(toIso(options.to));
  }
  if (options.endsFrom != null) {
    where.push('e.ends_at IS NOT NULL AND e.ends_at >= ?');
    params.push(toIso(options.endsFrom));
  }
  if (options.endsTo != null) {
    where.push('e.ends_at IS NOT NULL AND e.ends_at <= ?');
    params.push(toIso(options.endsTo));
  }
  if (!options.includeStale) where.push('e.is_stale = 0');
  if (options.includeNeedsReview === false) where.push('e.needs_review = 0');
  return { where, params };
}

/** 与 listEvents 完全相同的过滤条件下计数（用于 total/hasMore）。 */
export async function countEvents(db: AsyncDatabase, options: ListEventsOptions): Promise<number> {
  const { where, params } = eventWhere(options);
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM events e ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`)
    .get<{ n: number }>(...params);
  return Number(row?.n ?? 0);
}

export async function listEvents(db: AsyncDatabase, options: ListEventsOptions): Promise<EventListRow[]> {
  const { where, params } = eventWhere(options);
  const limit = Math.min(Math.max(Number(options.limit ?? 100), 1), 500);
  const offset = Math.max(Number(options.offset ?? 0), 0);
  const bind: SqliteValue[] = [...params, limit, offset];

  const rows = await db.prepare(
    `SELECT e.id, e.game_server_id, e.kind, e.title, e.subtitle, e.category, e.starts_at, e.ends_at,
            e.starts_confidence, e.ends_confidence, e.needs_review, e.status, e.raw_time_text, e.is_stale,
            g.timezone, s.label AS source_label, s.url AS source_url, s.trust AS source_trust,
            p.status AS progress_status, p.completed_at AS progress_completed_at,
            p.reward_claimed_at AS progress_reward_claimed_at, p.note AS progress_note,
            p.updated_at AS progress_updated_at
       FROM events e
       JOIN game_servers g ON g.id = e.game_server_id
       LEFT JOIN sources s ON s.id = e.source_id
       LEFT JOIN event_progress p ON p.event_id = e.id AND p.user_id = 'me'
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY (e.ends_at IS NULL), e.ends_at, e.id
      LIMIT ? OFFSET ?`,
  ).all<EventListDbRow>(...bind);

  return rows.map((r) => ({
    id: Number(r.id),
    gameServerId: r.game_server_id,
    kind: r.kind,
    title: r.title,
    subtitle: r.subtitle,
    category: r.category,
    startsAt: isoToMs(r.starts_at),
    endsAt: isoToMs(r.ends_at),
    startsConfidence: r.starts_confidence,
    endsConfidence: r.ends_confidence,
    needsReview: Number(r.needs_review) === 1,
    status: r.status,
    rawTimeText: r.raw_time_text,
    stale: Number(r.is_stale) === 1,
    timezone: r.timezone,
    sourceLabel: r.source_label ?? '未知来源',
    sourceUrl: r.source_url,
    sourceTrust: r.source_trust ?? 'third_party',
    progress: r.progress_status == null ? null : {
      eventId: Number(r.id),
      status: r.progress_status,
      completedAt: isoToMs(r.progress_completed_at),
      rewardClaimedAt: isoToMs(r.progress_reward_claimed_at),
      note: r.progress_note,
      updatedAt: isoToMs(r.progress_updated_at) ?? Date.now(),
    },
  }));
}

/** SQLite 实现满足平台无关契约的编译期断言。 */
export const sqliteEventsRepository: EventsRepository<AsyncDatabase> = {
  listEvents,
  countEvents,
};
