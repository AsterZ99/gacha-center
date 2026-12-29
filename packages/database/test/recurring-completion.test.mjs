import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setRecurringCompletion } from '../src/repositories/recurring.ts';

describe('周期任务完成撤销', () => {
  it('取消完成会删除完成行，并把本轮被轮询跳过的提醒恢复为 pending', async () => {
    const calls = [];
    const conn = {
      async query(sql, params) { calls.push({ sql: String(sql), params }); return [{ affectedRows: 1 }]; },
    };
    const now = Date.parse('2026-11-26T12:00:00+08:00');
    const result = await setRecurringCompletion(conn, {
      userId: 'me', taskId: 'genshin-abyss', periodStart: 1794772800000, completed: false, now,
    });
    assert.equal(result, null);
    assert.equal(calls.length, 2);
    assert.match(calls[0].sql, /DELETE FROM recurring_task_completions/);
    assert.match(calls[1].sql, /status = 'pending'/);
    assert.match(calls[1].sql, /status = 'skipped'/);
    assert.match(calls[1].sql, /last_error = 'target_done_or_stale_period'/);
    assert.doesNotMatch(calls[1].sql, /attempts = 0/);
    assert.deepEqual(calls[1].params, ['me', 'genshin-abyss', '1794772800000', new Date(now - 6 * 3_600_000)]);
  });
});
