// 只读事件查询仓库（AGENTS §4：apps/server 不得直写 SQL，查询也必须在本包）。
//
// 查询语义（docs/database.md §6 + docs/api.md §2.2）：
//   · 时间窗按 [from, to] 与行窗口求交；starts_at/ends_at 可为 NULL：
//       starts_at NULL = -∞（不知道何时开始），ends_at NULL = +∞（不知道何时结束）
//   · includeStale=false 时隐藏 is_stale=1 的行（默认；日历需要时显式带上）
//   · 默认按 ends_at/起始排序，NULL 排最后
import type { Connection } from 'mysql2/promise';
import type { DbClient } from '../connection.ts';

export interface ListEventsOptions {
  gameServerIds?: string[];
  kinds?: string[];
  statuses?: string[];
  /** epoch ms */
  from?: number;
  to?: number;
  endsFrom?: number;
  endsTo?: number;
  includeStale?: boolean;
  includeNeedsReview?: boolean;
  offset?: number;
  limit?: number;
}

export interface EventListRow {
  id: number;
  gameServerId: string;
  kind: string;
  title: string;
  subtitle: string | null;
  category: string | null;
  startsAt: number | null;
  endsAt: number | null;
  startsConfidence: string;
  endsConfidence: string;
  needsReview: boolean;
  status: string;
  rawTimeText: string | null;
  stale: boolean;
  timezone: string;
  sourceLabel: string;
  sourceUrl: string | null;
  sourceTrust: string;
  progress: {
    eventId: number;
    status: string;
    completedAt: number | null;
    rewardClaimedAt: number | null;
    note: string | null;
    updatedAt: number;
  } | null;
}

interface EventListDbRow {
  id: number;
  game_server_id: string;
  kind: string;
  title: string;
  subtitle: string | null;
  category: string | null;
  starts_at: Date | null;
  ends_at: Date | null;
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
  progress_completed_at: Date | null;
  progress_reward_claimed_at: Date | null;
  progress_note: string | null;
  progress_updated_at: Date | null;
}

const placeholders = (n: number): string => Array.from({ length: n }, () => '?').join(',');

interface EventWhere { where: string[]; params: unknown[]; }

function eventWhere(options: ListEventsOptions): EventWhere {
  const where: string[] = [];
  const params: unknown[] = [];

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
    // 结束时间未知（NULL）= +∞，仍与窗口相交
    where.push('(e.ends_at IS NULL OR e.ends_at >= ?)');
    params.push(new Date(options.from));
  }
  if (options.to != null) {
    // 开始时间未知（NULL）= -∞，仍与窗口相交
    where.push('(e.starts_at IS NULL OR e.starts_at <= ?)');
    params.push(new Date(options.to));
  }
  if (options.endsFrom != null) {
    where.push('e.ends_at IS NOT NULL AND e.ends_at >= ?');
    params.push(new Date(options.endsFrom));
  }
  if (options.endsTo != null) {
    where.push('e.ends_at IS NOT NULL AND e.ends_at <= ?');
    params.push(new Date(options.endsTo));
  }
  if (!options.includeStale) where.push('e.is_stale = 0');
  if (options.includeNeedsReview === false) where.push('e.needs_review = 0');
  return { where, params };
}

/** 与 listEvents 完全相同的过滤条件下计数（用于 total/hasMore）。 */
export async function countEvents(conn: DbClient, options: ListEventsOptions): Promise<number> {
  const { where, params } = eventWhere(options);
  const [rows] = await conn.query(
    `SELECT COUNT(*) AS n FROM events e ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`,
    params,
  );
  return Number((rows as Array<{ n: number }>)[0]?.n ?? 0);
}

export async function listEvents(conn: DbClient, options: ListEventsOptions): Promise<EventListRow[]> {
  const { where, params } = eventWhere(options);
  const limit = Math.min(Math.max(Number(options.limit ?? 100), 1), 500);
  const offset = Math.max(Number(options.offset ?? 0), 0);
  params.push(limit, offset);

  const [rows] = await conn.query(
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
    params,
  );
  return (rows as EventListDbRow[]).map((r) => ({
    id: Number(r.id),
    gameServerId: r.game_server_id,
    kind: r.kind,
    title: r.title,
    subtitle: r.subtitle,
    category: r.category,
    startsAt: r.starts_at ? r.starts_at.getTime() : null,
    endsAt: r.ends_at ? r.ends_at.getTime() : null,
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
      completedAt: r.progress_completed_at ? r.progress_completed_at.getTime() : null,
      rewardClaimedAt: r.progress_reward_claimed_at ? r.progress_reward_claimed_at.getTime() : null,
      note: r.progress_note,
      updatedAt: r.progress_updated_at ? r.progress_updated_at.getTime() : Date.now(),
    },
  }));
}