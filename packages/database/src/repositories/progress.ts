// 个人进度仓库（M2 / 需求 §5-D：五态 not_started|in_progress|completed|reward_claimed|ignored）。
//
// 边界（AGENTS §4）：SQL 只在本包；apps/server 只能调用这里的仓库函数。
// 时间（docs/database.md P5）：DATETIME(3) 一律 UTC（连接在 connection.ts 里已固定 time_zone='+00:00'），
// 仓库对外统一返回 epoch ms，展示层再按 IANA 时区格式化。
//
// 时间戳语义（唯一真源是本文件；路由/测试/真库探针都以它为准）：
//   · completed      → completed_at = UTC_TIMESTAMP(3)（重新标记完成会刷新完成时刻；行仍只有 1 行）
//   · reward_claimed → reward_claimed_at 保持/补齐（COALESCE：已有值不动，缺失才补）
//                      completed_at 在缺失时同样补齐（领奖隐含"已完成"，但不得覆盖已有完成时刻）
//   · ignored        → 两个时间戳保持原样（终态，但不是"回退"）
//   · not_started / in_progress → 两个时间戳清空（回到未完成，避免旧完成时间误导提醒/UI）
//   · updated_at     每次 upsert 都刷新
// 公开数据的刷新（sync）**永不覆盖** event_progress（schema.ts 注释 / 需求 §5-D）。
import type { Connection } from 'mysql2/promise';
import type { DbClient } from '../connection.ts';
import type { EventListRow } from './events.ts';

export interface ProgressRow {
  id: number;
  userId: string;
  eventId: number;
  status: string;
  completedAt: number | null;
  rewardClaimedAt: number | null;
  note: string | null;
  updatedAt: number;
}

export interface GetProgressInput {
  userId?: string;
  eventId: number;
}

export interface UpsertProgressInput {
  userId?: string;
  eventId: number;
  status: string;
  /** 省略（undefined）→ 保留原备注；传 null → 清空备注 */
  note?: string | null;
}

export interface DeleteProgressInput {
  userId?: string;
  eventId: number;
}

export interface ListTodosOptions {
  userId?: string;
  /** 进度状态过滤；缺省 = ['not_started', 'in_progress']（未完成待办） */
  statuses?: string[];
  gameServerIds?: string[];
  includeNeedsReview?: boolean;
  offset?: number;
  limit?: number;
}

/** 待办行：事件 DTO 的原料 + 个人进度（无进度行 = NULL，语义等同 not_started）。 */
export type TodoRow = EventListRow & { progress: ProgressRow | null };

const DEFAULT_USER = 'me';
const DEFAULT_TODO_STATUSES = ['not_started', 'in_progress'];

const placeholders = (n: number): string => Array.from({ length: n }, () => '?').join(',');

interface ProgressDbRow {
  id: number;
  user_id: string;
  event_id: number;
  status: string;
  completed_at: Date | null;
  reward_claimed_at: Date | null;
  note: string | null;
  updated_at: Date;
}

interface TodoDbRow {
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
  progress_id: number | null;
  progress_user_id: string | null;
  progress_status: string | null;
  progress_completed_at: Date | null;
  progress_reward_claimed_at: Date | null;
  progress_note: string | null;
  progress_updated_at: Date | null;
}

const PROGRESS_COLUMNS = 'id, user_id, event_id, status, completed_at, reward_claimed_at, note, updated_at';

const toMs = (d: Date | null): number | null => (d ? d.getTime() : null);

function mapProgress(row: ProgressDbRow): ProgressRow {
  return {
    id: Number(row.id),
    userId: row.user_id,
    eventId: Number(row.event_id),
    status: row.status,
    completedAt: toMs(row.completed_at),
    rewardClaimedAt: toMs(row.reward_claimed_at),
    note: row.note,
    updatedAt: row.updated_at.getTime(),
  };
}

/** 读个人进度；没有进度行 = 用户从未标记（调用方按 not_started 处理）。 */
export async function getProgress(conn: DbClient, input: GetProgressInput): Promise<ProgressRow | null> {
  const userId = input.userId ?? DEFAULT_USER;
  const [rows] = await conn.query(
    `SELECT ${PROGRESS_COLUMNS} FROM event_progress WHERE user_id = ? AND event_id = ? LIMIT 1`,
    [userId, input.eventId],
  );
  const row = (rows as ProgressDbRow[])[0];
  return row ? mapProgress(row) : null;
}

/**
 * 五态 upsert（唯一键 user_id + event_id）。
 * 用 CASE 在 UPDATE 分支维护 completed_at / reward_claimed_at，语义见文件头注释。
 */
export async function upsertProgress(conn: DbClient, input: UpsertProgressInput): Promise<ProgressRow> {
  const userId = input.userId ?? DEFAULT_USER;
  const noteProvided = input.note !== undefined;
  const note = input.note ?? null;
  const { status } = input;

  await conn.query(
    `INSERT INTO event_progress
       (user_id, event_id, status, completed_at, reward_claimed_at, note, updated_at)
     VALUES
       (?, ?, ?,
        CASE WHEN ? IN ('completed', 'reward_claimed') THEN UTC_TIMESTAMP(3) ELSE NULL END,
        CASE WHEN ? = 'reward_claimed' THEN UTC_TIMESTAMP(3) ELSE NULL END,
        ?,
        UTC_TIMESTAMP(3))
     ON DUPLICATE KEY UPDATE
       status = VALUES(status),
       completed_at = CASE
         WHEN ? = 'completed' THEN UTC_TIMESTAMP(3)
         WHEN ? = 'reward_claimed' THEN COALESCE(completed_at, UTC_TIMESTAMP(3))
         WHEN ? IN ('not_started', 'in_progress') THEN NULL
         ELSE completed_at
       END,
       reward_claimed_at = CASE
         WHEN ? = 'reward_claimed' THEN COALESCE(reward_claimed_at, UTC_TIMESTAMP(3))
         WHEN ? IN ('not_started', 'in_progress') THEN NULL
         ELSE reward_claimed_at
       END,
       note = IF(?, VALUES(note), note),
       updated_at = UTC_TIMESTAMP(3)`,
    [
      userId, input.eventId, status,
      status, status,
      note,
      status,
      status,
      status,
      status,
      status,
      noteProvided ? 1 : 0,
    ],
  );

  const [rows] = await conn.query(
    `SELECT ${PROGRESS_COLUMNS} FROM event_progress WHERE user_id = ? AND event_id = ? LIMIT 1`,
    [userId, input.eventId],
  );
  const row = (rows as ProgressDbRow[])[0];
  if (!row) throw new Error('upsertProgress 后读不到进度行（唯一键/事务语义异常）');
  return mapProgress(row);
}

/** 删除个人进度；返回是否确有行被删（重复删除 → false，天然幂等）。 */
export async function deleteProgress(conn: DbClient, input: DeleteProgressInput): Promise<boolean> {
  const userId = input.userId ?? DEFAULT_USER;
  const [res] = await conn.query(
    'DELETE FROM event_progress WHERE user_id = ? AND event_id = ?',
    [userId, input.eventId],
  );
  return Number((res as { affectedRows: number }).affectedRows) > 0;
}

/** 事件是否存在（写接口的 404 判定；不在路由层写 SQL）。 */
export async function eventExists(conn: DbClient, eventId: number): Promise<boolean> {
  const [rows] = await conn.query('SELECT 1 AS ok FROM events WHERE id = ? LIMIT 1', [eventId]);
  return (rows as unknown[]).length > 0;
}

/**
 * 待办列表：events JOIN game_servers/sources，LEFT JOIN event_progress。
 * · 默认只看未完成（not_started / in_progress）；无进度行视作 not_started
 * · 到期优先级：未来到期按临近优先，其次刚结束，最后无结束时间；避免旧待办占满 limit 挤掉临期
 * · 跨区服聚合只在展示层由调用方用 gameServerIds 选择（AGENTS §3.4）
 */
interface TodoWhere { where: string[]; params: unknown[]; }

const TODO_EXCLUDED_KINDS = new Set(['gacha']);

function todoWhere(options: ListTodosOptions, userId: string): TodoWhere {
  const statuses = options.statuses?.length ? options.statuses : DEFAULT_TODO_STATUSES;
  const where: string[] = [];
  // 卡池是展示/提醒对象，不是待办任务；待办只收需要用户行动的条目。
  for (const kind of TODO_EXCLUDED_KINDS) where.push('e.kind <> ?');
  // LEFT JOIN 的参数在 WHERE 之前
  const params: unknown[] = [userId, ...TODO_EXCLUDED_KINDS];

  if (options.gameServerIds?.length) {
    where.push(`e.game_server_id IN (${placeholders(options.gameServerIds.length)})`);
    params.push(...options.gameServerIds);
  }
  if (options.includeNeedsReview === false) where.push('e.needs_review = 0');
  // 无进度行 = not_started：请求含 not_started 时必须把 p.event_id IS NULL 的行也纳入
  const includeUntracked = statuses.includes('not_started');
  where.push(`(p.status IN (${placeholders(statuses.length)})${includeUntracked ? ' OR p.status IS NULL' : ''})`);
  params.push(...statuses);
  return { where, params };
}

/** 与 listTodos 完全相同的过滤条件下计数（用于 total/hasMore）。 */
export async function countTodos(conn: DbClient, options: ListTodosOptions = {}): Promise<number> {
  const userId = options.userId ?? DEFAULT_USER;
  const { where, params } = todoWhere(options, userId);
  const [rows] = await conn.query(
    `SELECT COUNT(*) AS n
       FROM events e
       JOIN game_servers g ON g.id = e.game_server_id
       LEFT JOIN event_progress p ON p.event_id = e.id AND p.user_id = ?
      WHERE ${where.join(' AND ')}`,
    params,
  );
  return Number((rows as Array<{ n: number }>)[0]?.n ?? 0);
}

export async function listTodos(conn: DbClient, options: ListTodosOptions = {}): Promise<TodoRow[]> {
  const userId = options.userId ?? DEFAULT_USER;
  const { where, params } = todoWhere(options, userId);
  const limit = Math.min(Math.max(Number(options.limit ?? 100), 1), 500);
  const offset = Math.max(Number(options.offset ?? 0), 0);
  params.push(limit, offset);

  const [rows] = await conn.query(
    `SELECT e.id, e.game_server_id, e.kind, e.title, e.subtitle, e.category, e.starts_at, e.ends_at,
            e.starts_confidence, e.ends_confidence, e.needs_review, e.status, e.raw_time_text, e.is_stale,
            g.timezone,
            s.label AS source_label, s.url AS source_url, s.trust AS source_trust,
            p.id AS progress_id, p.user_id AS progress_user_id, p.status AS progress_status,
            p.completed_at AS progress_completed_at, p.reward_claimed_at AS progress_reward_claimed_at,
            p.note AS progress_note, p.updated_at AS progress_updated_at
       FROM events e
       JOIN game_servers g ON g.id = e.game_server_id
       LEFT JOIN sources s ON s.id = e.source_id
       LEFT JOIN event_progress p ON p.event_id = e.id AND p.user_id = ?
      WHERE ${where.join(' AND ')}
      ORDER BY
        (e.ends_at IS NULL),
        CASE WHEN e.ends_at >= UTC_TIMESTAMP(3) THEN 0 ELSE 1 END,
        CASE WHEN e.ends_at >= UTC_TIMESTAMP(3) THEN e.ends_at END ASC,
        CASE WHEN e.ends_at < UTC_TIMESTAMP(3) THEN e.ends_at END DESC,
        e.id
      LIMIT ? OFFSET ?`,
    params,
  );

  return (rows as TodoDbRow[]).map((r) => ({
    id: Number(r.id),
    gameServerId: r.game_server_id,
    kind: r.kind,
    title: r.title,
    subtitle: r.subtitle,
    category: r.category,
    startsAt: toMs(r.starts_at),
    endsAt: toMs(r.ends_at),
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
    progress: r.progress_id == null || r.progress_updated_at == null
      ? null
      : mapProgress({
          id: r.progress_id,
          user_id: r.progress_user_id ?? userId,
          event_id: r.id,
          status: r.progress_status ?? 'not_started',
          completed_at: r.progress_completed_at,
          reward_claimed_at: r.progress_reward_claimed_at,
          note: r.progress_note,
          updated_at: r.progress_updated_at,
        }),
  }));
}