// 只读应提醒查询：必须沿用领取的目标有效性规则（月卡周期、补发窗口、活动宽限）
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { listUpcomingReminders } from '../src/repositories/reminders.ts';

describe('listUpcomingReminders', () => {
  it('SQL 包含月卡周期/补发窗口/活动 start-end 宽限条件，且不写状态', async () => {
    let captured = null;
    const conn = {
      query: async (sql, params) => {
        captured = { sql, params };
        return [[{
          id: 9, target_type: 'subscription', target_id: 1, stage_key: 'sub:7d@2026-12-01',
          channel: 'feishu', due_at: new Date(), priority: 'normal', status: 'pending',
          event_title: null, starts_at: null, ends_at: null, event_tz: null,
          plan_name: '月卡', expires_on: '2026-12-01', sub_tz: 'Asia/Shanghai',
        }], []];
      },
    };
    const items = await listUpcomingReminders(conn, { now: Date.now(), windowHours: 24, limit: 5 });
    assert.equal(items.length, 1);
    for (const needle of [
      "o.status IN ('pending','failed')",
      "o.stage_key LIKE 'sub:%@%'",
      "SUBSTRING_INDEX(o.stage_key, '@', -1) = DATE_FORMAT(s.expires_on, '%Y-%m-%d')",
      's.expires_on >= CURRENT_DATE()',
      'DATE_SUB(?, INTERVAL 24 HOUR)',
      'DATE_SUB(?, INTERVAL 6 HOUR)',
      'INTERVAL 30 MINUTE',
      "e.starts_confidence = 'exact'",
      "e.ends_confidence = 'exact'",
    ]) assert.ok(captured.sql.includes(needle), `missing ${needle}`);
    assert.ok(!/UPDATE|INSERT INTO reminder_occurrences/.test(captured.sql), '只读查询不得写状态');
  });
});
