// SQLite 版「个人进度」仓库 —— 与 MariaDB src/repositories/progress.ts 同名同返回结构。
//
// 五态语义（与 MariaDB 版逐字对齐）：
//   · completed      → completed_at = now（重复标记会刷新完成时刻；仍只有一行）
//   · reward_claimed → reward_claimed_at 缺失才补（COALESCE）；completed_at 缺失才补
//   · ignored        → 两个时间戳保持原样（终态但不回退）
//   · not_started / in_progress → 两个时间戳清空
//   · note：省略 = 保留原备注；传 null = 清空
//   · updated_at 每次 upsert 都刷新
import type { AsyncDatabase, SqliteValue } from '../connection.ts';
import { isoToMs, nowIso } from '../connection.ts';
import type {
  DeleteProgressInput,
  GetProgressInput,
  ProgressRepository,
  ProgressRow,
  UpsertProgressInput,
} from '../../contract/types.ts';
import type { ListTodosOptions, TodoRow } from '../../repositories/progress.ts';

const DEFAULT_USER = 'me';
const PROGRESS_COLUMNS = 'id, user_id, event_id, status, completed_at, reward_claimed_at, note, updated_at';
const placeholders = (n: number): string => Array.from({ length: n }, () => '?').join(',');

interface ProgressDbRow {
  id: number;
  user_id: string;
  event_id: number;
  status: string;
  completed_at: string | null;
  reward_claimed_at: string | null;
  note: string | null;
  updated_at: string;
}

function mapProgress(row: ProgressDbRow): ProgressRow {
  return {
    id: Number(row.id),
    userId: row.user_id,
    eventId: Number(row.event_id),
    status: row.status,
    completedAt: isoToMs(row.completed_at),
    rewardClaimedAt: isoToMs(row.reward_claimed_at),
    note: row.note,
    updatedAt: isoToMs(row.updated_at) ?? Date.now(),
  };
}

/** 读个人进度；无行 = 用户从未标记（调用方按 not_started 处理）。 */
export async function getProgress(
  db: AsyncDatabase,
  input: GetProgressInput,
): Promise<ProgressRow | null> {
  const userId = input.userId ?? DEFAULT_USER;
  const row = await db
    .prepare(`SELECT ${PROGRESS_COLUMNS} FROM event_progress WHERE user_id = ? AND event_id = ? LIMIT 1`)
    .get<ProgressDbRow>(userId, input.eventId);
  return row ? mapProgress(row) : null;
}

/** 五态 upsert（唯一键 user_id + event_id）。 */
export async function upsertProgress(
  db: AsyncDatabase,
  input: UpsertProgressInput,
): Promise<ProgressRow> {
  const userId = input.userId ?? DEFAULT_USER;
  const noteProvided = input.note !== undefined;
  const note = input.note ?? null;
  const { status } = input;

  return db.transaction(async (tx) => {
    const now = nowIso();
    const existing = await tx
      .prepare(`SELECT ${PROGRESS_COLUMNS} FROM event_progress WHERE user_id = ? AND event_id = ? LIMIT 1`)
      .get<ProgressDbRow>(userId, input.eventId);

    // 与 MariaDB 的 CASE 分支逐条对应。
    let completedAt: string | null;
    if (status === 'completed') completedAt = now;
    else if (status === 'reward_claimed') completedAt = existing?.completed_at ?? now;
    else if (status === 'not_started' || status === 'in_progress') completedAt = null;
    else completedAt = existing?.completed_at ?? null;

    let rewardClaimedAt: string | null;
    if (status === 'reward_claimed') rewardClaimedAt = existing?.reward_claimed_at ?? now;
    else if (status === 'not_started' || status === 'in_progress') rewardClaimedAt = null;
    else rewardClaimedAt = existing?.reward_claimed_at ?? null;

    const nextNote = noteProvided ? note : (existing?.note ?? null);

    await tx
      .prepare(`INSERT INTO event_progress
          (user_id, event_id, status, completed_at, reward_claimed_at, note, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id, event_id) DO UPDATE SET
          status = excluded.status,
          completed_at = excluded.completed_at,
          reward_claimed_at = excluded.reward_claimed_at,
          note = excluded.note,
          updated_at = excluded.updated_at`)
      .run(userId, input.eventId, status, completedAt, rewardClaimedAt, nextNote, now);

    const row = await tx
      .prepare(`SELECT ${PROGRESS_COLUMNS} FROM event_progress WHERE user_id = ? AND event_id = ? LIMIT 1`)
      .get<ProgressDbRow>(userId, input.eventId);
    if (!row) throw new Error('upsertProgress 后读不到进度行（唯一键/事务语义异常）');
    return mapProgress(row);
  });
}

/** 删除个人进度；返回是否确有行被删（重复删除 → false，天然幂等）。 */
export async function deleteProgress(
  db: AsyncDatabase,
  input: DeleteProgressInput,
): Promise<boolean> {
  const userId = input.userId ?? DEFAULT_USER;
  const res = await db
    .prepare('DELETE FROM event_progress WHERE user_id = ? AND event_id = ?')
    .run(userId, input.eventId);
  return res.changes > 0;
}

/** 事件是否存在（写接口 404 判定用，不在路由层写 SQL）。 */
export async function eventExists(db: AsyncDatabase, eventId: number): Promise<boolean> {
  const row = await db.prepare('SELECT 1 AS ok FROM events WHERE id = ? LIMIT 1').get<{ ok: number }>(eventId);
  return row !== undefined;
}

/** SQLite 实现满足平台无关契约的编译期断言。 */
export const sqliteProgressRepository: ProgressRepository<AsyncDatabase> = {
  getProgress,
  upsertProgress,
  deleteProgress,
};

// ───────────────────────────── 待办（listTodos / countTodos） ─────────────────────────────
//
// 与 MariaDB src/repositories/progress.ts 的 listTodos/countTodos 逐条对齐：
//   · 默认只看未完成（not_started / in_progress）；无进度行视作 not_started（LEFT JOIN + OR p.status IS NULL）
//   · 待办不收卡池（kind='gacha'）：卡池是展示/提醒对象，不是需要用户行动的任务
//   · 到期优先级：未来到期按临近优先，其次刚结束，最后无结束时间（避免旧待办占满 limit 挤掉临期）
//   · includeNeedsReview=false 排除待核对行；gameServerIds 只在展示层按用户选择过滤（AGENTS §3.4）
// 方言差异：时刻存 UTC ISO8601 文本，定长字典序 = 时间序，故 ORDER BY 直接比较字符串。

const DEFAULT_TODO_STATUSES = ['not_started', 'in_progress'];
const TODO_EXCLUDED_KINDS = new Set(['gacha']);

interface TodoDbRow {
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
  progress_id: number | null;
  progress_user_id: string | null;
  progress_status: string | null;
  progress_completed_at: string | null;
  progress_reward_claimed_at: string | null;
  progress_note: string | null;
  progress_updated_at: string | null;
}

interface TodoWhere { where: string[]; params: SqliteValue[]; }

function todoWhere(options: ListTodosOptions, userId: string): TodoWhere {
  const statuses = options.statuses?.length ? options.statuses : DEFAULT_TODO_STATUSES;
  const where: string[] = [];
  // 卡池不是待办任务；待办只收需要用户行动的条目。
  for (const kind of TODO_EXCLUDED_KINDS) where.push('e.kind <> ?');
  // LEFT JOIN 的参数（p.user_id = ?）在 WHERE 之前
  const params: SqliteValue[] = [userId, ...TODO_EXCLUDED_KINDS];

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
export async function countTodos(db: AsyncDatabase, options: ListTodosOptions = {}): Promise<number> {
  const userId = options.userId ?? DEFAULT_USER;
  const { where, params } = todoWhere(options, userId);
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n
         FROM events e
         JOIN game_servers g ON g.id = e.game_server_id
         LEFT JOIN event_progress p ON p.event_id = e.id AND p.user_id = ?
        WHERE ${where.join(' AND ')}`,
    )
    .get<{ n: number }>(...params);
  return Number(row?.n ?? 0);
}

export async function listTodos(db: AsyncDatabase, options: ListTodosOptions = {}): Promise<TodoRow[]> {
  const userId = options.userId ?? DEFAULT_USER;
  const { where, params } = todoWhere(options, userId);
  const limit = Math.min(Math.max(Number(options.limit ?? 100), 1), 500);
  const offset = Math.max(Number(options.offset ?? 0), 0);
  const now = nowIso();
  const bind: SqliteValue[] = [...params, limit, offset];

  const rows = await db.prepare(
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
        CASE WHEN e.ends_at >= '${now}' THEN 0 ELSE 1 END,
        CASE WHEN e.ends_at >= '${now}' THEN e.ends_at END ASC,
        CASE WHEN e.ends_at < '${now}' THEN e.ends_at END DESC,
        e.id
      LIMIT ? OFFSET ?`,
  ).all<TodoDbRow>(...bind);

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
    progress: r.progress_id == null || r.progress_updated_at == null
      ? null
      : {
          id: Number(r.progress_id),
          userId: r.progress_user_id ?? userId,
          eventId: Number(r.id),
          status: r.progress_status ?? 'not_started',
          completedAt: isoToMs(r.progress_completed_at),
          rewardClaimedAt: isoToMs(r.progress_reward_claimed_at),
          note: r.progress_note,
          updatedAt: isoToMs(r.progress_updated_at) ?? Date.now(),
        },
  }));
}
