// 健康范围必须按实际目录 sourceKey 集合，而不是按 `${区服}:${侧}` 命名推断。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getSyncStatus } from '../src/repositories/ops.ts';

describe('getSyncStatus scope', () => {
  it('关闭调度传入空来源集合时，所有历史来源均为范围外', async () => {
    const conn = {
      query: async () => [[
        { source_id: 's1', source_key: 'old:event', game_server_id: 'old', side: 'event', last_status: 'ok', last_checked_at: new Date(), fail_streak: 0, nomatch_streak: 0, stale_events: 0 },
      ], []],
    };
    const items = await getSyncStatus(conn, { sourceKeys: [] });
    assert.equal(items.every((i) => i.inSyncScope === false), true);
  });

  it('目录只注册 sample:event 时，残留 sample:gacha 仍为范围外', async () => {
    const conn = {
      query: async () => [[
        { source_id: 's1', source_key: 'sample:event', game_server_id: 'sample', side: 'event', last_status: 'ok', last_checked_at: new Date(), fail_streak: 0, nomatch_streak: 0, stale_events: 0 },
        { source_id: 's2', source_key: 'sample:gacha', game_server_id: 'sample', side: 'gacha', last_status: 'ok', last_checked_at: new Date(), fail_streak: 0, nomatch_streak: 0, stale_events: 0 },
      ], []],
    };
    const items = await getSyncStatus(conn, { sourceKeys: ['sample:event'] });
    assert.deepEqual(items.map((i) => [i.sourceKey, i.inSyncScope]), [['sample:event', true], ['sample:gacha', false]]);
  });
});
