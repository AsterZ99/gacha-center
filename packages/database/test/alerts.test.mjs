// 断源告警仓库：只读查询 + 阈值参数 + 映射
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { listSourceAlerts } from '../src/repositories/ops.ts';

describe('listSourceAlerts', () => {
  it('默认阈值 3；按 failStreak 映射，只 select 活动源', async () => {
    let captured = null;
    const conn = {
      query: async (sql, params) => {
        captured = { sql, params };
        return [[
          { game_server_id: 'hsr', side: 'event', fail_streak: 3, last_error: 'HTTP 567', last_checked_at: new Date('2026-11-24T05:00:00Z') },
          { game_server_id: 'zzz', side: 'gacha', fail_streak: 5, last_error: null, last_checked_at: null },
        ], []];
      },
    };
    const items = await listSourceAlerts(conn);
    assert.match(captured.sql, /fail_streak >= \?/);
    assert.match(captured.sql, /s\.is_active = 1/);
    assert.deepEqual(captured.params, [3, 2]);
    assert.match(captured.sql, /last_checked_at >= DATE_SUB/);
    assert.equal(items.length, 2);
    assert.equal(items[0].gameServerId, 'hsr');
    assert.equal(items[1].failStreak, 5);
    assert.equal(items[1].lastError, null);
    assert.equal(items[1].lastCheckedAt, null);
  });

  it('自定义阈值透传', async () => {
    let params = null;
    const conn = { query: async (_sql, p) => { params = p; return [[], []]; } };
    assert.deepEqual(await listSourceAlerts(conn, 5), []);
    assert.deepEqual(params, [5, 2]);
  });
});
