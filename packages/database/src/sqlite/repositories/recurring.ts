// SQLite 版「周期任务完成状态」仓库 —— 与 MariaDB src/repositories/recurring.ts
// 同名同返回结构（类型直接从 MariaDB 版 `import type` 复用，运行时零依赖）。
//
// 语义复刻要点（与 MariaDB 版一致）：
//   · 身份 = (user_id, task_id, period_start)，唯一约束保证同一周期只有一行；
//   · period_key = 周期起点 epoch 毫秒的**规范化字符串** `String(periodStart)`（无小数）；
//   · set 重复标记 = 幂等 upsert（重复完成只刷新 completed_at，不新增行）；
//   · set completed=false = 删除该周期完成行；若已有 reminder_occurrences 表，并把本轮因
//     「目标已完成/旧周期」被跳过、且仍在补发窗口（6h）内的提醒恢复为 pending（guarded）。
//
// 方言差异：MariaDB 的 `SUBSTRING_INDEX(stage_key, ':', 2)` 等取段在这里用等价的 LIKE 前缀匹配
// （stage_key 形如 `rec:<taskId>:<human>@<periodKey>@<nextResetAt>`）代替。
import type { AsyncDatabase } from '../connection.ts';
import { isoToMs, nowIso, toIso } from '../connection.ts';
import type {
  ListRecurringCompletionsInput,
  RecurringCompletionRow,
  SetRecurringCompletionInput,
} from '../../repositories/recurring.ts';

export type {
  ListRecurringCompletionsInput,
  RecurringCompletionRow,
  SetRecurringCompletionInput,
};

const USER_DEFAULT = 'me';
const CATCHUP_WINDOW_MS = 6 * 3600_000;

interface RecurringCompletionDbRow {
  task_id: string;
  period_start: string;
  completed_at: string;
}

function mapRow(row: RecurringCompletionDbRow): RecurringCompletionRow {
  return {
    taskId: String(row.task_id),
    periodStart: isoToMs(row.period_start) ?? 0,
    completedAt: isoToMs(row.completed_at) ?? 0,
  };
}

/** 该后端是否已建 reminder_occurrences 表（提醒切片尚未移植到 SQLite 时不存在）。 */
async function hasReminderOccurrences(db: AsyncDatabase): Promise<boolean> {
  const row = await db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'reminder_occurrences' LIMIT 1")
    .get<{ name: string }>();
  return Boolean(row);
}

/**
 * 撤销完成是临时抑制：把本轮已被轮询跳过、且仍在补发窗口内的提醒恢复为 pending。
 * 仅当 reminder_occurrences 已存在时执行（提醒切片未移植前为无害 no-op）。
 */
async function restoreSkippedRecurringReminders(
  db: AsyncDatabase,
  userId: string,
  taskId: string,
  periodKey: string,
  nowMs: number,
): Promise<void> {
  if (!(await hasReminderOccurrences(db))) return;
  await db
    .prepare(
      `UPDATE reminder_occurrences
          SET status = 'pending', last_error = NULL, claim_token = NULL,
              claim_expires_at = NULL, updated_at = ?
        WHERE user_id = ? AND target_type = 'recurring_task'
          AND stage_key LIKE ?
          AND status = 'skipped'
          AND last_error = 'target_done_or_stale_period'
          AND due_at >= ?`,
    )
    .run(nowIso(), userId, `rec:${taskId}:%@${periodKey}@%`, toIso(nowMs - CATCHUP_WINDOW_MS));
}

/** 列表：按 user + taskIds 过滤（taskIds 为空直接返回 []，避免无意义全表扫描）。 */
export async function listRecurringCompletions(
  db: AsyncDatabase,
  input: ListRecurringCompletionsInput,
): Promise<RecurringCompletionRow[]> {
  if (input.taskIds.length === 0) return [];
  const placeholders = input.taskIds.map(() => '?').join(',');
  const rows = await db
    .prepare(
      `SELECT task_id, period_start, completed_at
         FROM recurring_task_completions
        WHERE user_id = ? AND task_id IN (${placeholders})`,
    )
    .all<RecurringCompletionDbRow>(input.userId || USER_DEFAULT, ...input.taskIds);
  return rows.map(mapRow);
}

/** 幂等 upsert；completed=false 时删除该周期行。 */
export async function setRecurringCompletion(
  db: AsyncDatabase,
  input: SetRecurringCompletionInput,
): Promise<RecurringCompletionRow | null> {
  const userId = input.userId || USER_DEFAULT;
  const periodIso = toIso(input.periodStart);
  const periodKey = String(input.periodStart);

  if (!input.completed) {
    await db
      .prepare('DELETE FROM recurring_task_completions WHERE user_id = ? AND task_id = ? AND period_start = ?')
      .run(userId, input.taskId, periodIso);
    await restoreSkippedRecurringReminders(db, userId, input.taskId, periodKey, input.now ?? Date.now());
    return null;
  }

  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO recurring_task_completions
         (user_id, task_id, period_start, period_key, completed_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, task_id, period_start) DO UPDATE SET
         period_key = excluded.period_key,
         completed_at = excluded.completed_at,
         updated_at = excluded.updated_at`,
    )
    .run(userId, input.taskId, periodIso, periodKey, now, now, now);

  const row = await db
    .prepare(
      `SELECT task_id, period_start, completed_at
         FROM recurring_task_completions
        WHERE user_id = ? AND task_id = ? AND period_start = ?
        LIMIT 1`,
    )
    .get<RecurringCompletionDbRow>(userId, input.taskId, periodIso);
  return row ? mapRow(row) : null;
}
