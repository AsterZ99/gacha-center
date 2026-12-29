// 周期任务完成状态（服务端持久化；规则本身在 shared/server 代码，不落任务表）。
import type { DbClient } from '../connection.ts';

export interface RecurringCompletionRow {
  taskId: string;
  periodStart: number;
  completedAt: number;
}
export interface ListRecurringCompletionsInput {
  userId: string;
  taskIds: string[];
}
export interface SetRecurringCompletionInput {
  userId: string;
  taskId: string;
  periodStart: number;
  completed: boolean;
  now?: number;
}

const USER_DEFAULT = 'me';

export async function listRecurringCompletions(conn: DbClient, input: ListRecurringCompletionsInput): Promise<RecurringCompletionRow[]> {
  if (input.taskIds.length === 0) return [];
  const placeholders = input.taskIds.map(() => '?').join(',');
  const [rows] = await conn.query(
    `SELECT task_id, period_start, completed_at
       FROM recurring_task_completions
      WHERE user_id = ? AND task_id IN (${placeholders})`,
    [input.userId || USER_DEFAULT, ...input.taskIds],
  );
  return (rows as Array<{ task_id: string; period_start: Date; completed_at: Date }>).map((r) => ({
    taskId: String(r.task_id),
    periodStart: r.period_start.getTime(),
    completedAt: r.completed_at.getTime(),
  }));
}

/** 幂等 upsert；completed=false 时删除该周期行。 */
export async function setRecurringCompletion(conn: DbClient, input: SetRecurringCompletionInput): Promise<RecurringCompletionRow | null> {
  const userId = input.userId || USER_DEFAULT;
  if (!input.completed) {
    await conn.query(
      'DELETE FROM recurring_task_completions WHERE user_id = ? AND task_id = ? AND period_start = ?',
      [userId, input.taskId, new Date(input.periodStart)],
    );
    // 完成是临时抑制：撤销后恢复本轮已被轮询跳过、且仍在补发窗口内的提醒。
    const now = input.now ?? Date.now();
    await conn.query(
      `UPDATE reminder_occurrences
          SET status = 'pending', last_error = NULL, claim_token = NULL,
              claim_expires_at = NULL, updated_at = UTC_TIMESTAMP(3)
        WHERE user_id = ? AND target_type = 'recurring_task'
          AND SUBSTRING_INDEX(SUBSTRING_INDEX(stage_key, ':', 2), ':', -1) = ?
          AND SUBSTRING_INDEX(SUBSTRING_INDEX(stage_key, '@', 2), '@', -1) = ?
          AND status = 'skipped'
          AND last_error = 'target_done_or_stale_period'
          AND due_at >= ?`,
      [userId, input.taskId, String(input.periodStart), new Date(now - 6 * 3600_000)],
    );
    return null;
  }
  await conn.query(
    `INSERT INTO recurring_task_completions (user_id, task_id, period_start, period_key, completed_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))
     ON DUPLICATE KEY UPDATE period_key = VALUES(period_key), completed_at = UTC_TIMESTAMP(3), updated_at = UTC_TIMESTAMP(3)`,
    [userId, input.taskId, new Date(input.periodStart), String(input.periodStart)],
  );
  const [rows] = await conn.query(
    'SELECT task_id, period_start, completed_at FROM recurring_task_completions WHERE user_id = ? AND task_id = ? AND period_start = ? LIMIT 1',
    [userId, input.taskId, new Date(input.periodStart)],
  );
  const r = (rows as Array<{ task_id: string; period_start: Date; completed_at: Date }>)[0];
  return r ? { taskId: String(r.task_id), periodStart: r.period_start.getTime(), completedAt: r.completed_at.getTime() } : null;
}
