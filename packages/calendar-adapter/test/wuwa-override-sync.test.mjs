// 鸣潮活动 override：只替换 events，不新增区服/来源，不影响 gacha。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { syncAll } from '../src/sync.ts';
import { InMemorySyncStore } from '../src/memory-store.ts';

const NOW = Date.parse('2026-11-30T00:00:00Z');
const GAMES = [{ id: 'wuwa', name: '鸣潮', source: '官方公告', eventSource: '官方公告' }];
const T = (iso) => Date.parse(iso);

function engine() {
  const state = { refreshCalls: 0 };
  return {
    state,
    engine: {
      async listGames() { return GAMES; },
      async refresh() {
        state.refreshCalls++;
        return { schemaVersion: 1, games: { wuwa: {
          gacha: [{ title: '卡池保持', startTs: T('2026-11-12T04:00:00+08:00'), endTs: T('2026-12-03T09:59:00+08:00'), raw: '11-12 04:00 ~ 12-03 09:59' }],
          events: [],
          gachaFail: null,
          eventFail: { kind: 'nomatch' },
        } } };
      },
    },
  };
}

describe('sync recordOverrides', () => {
  it('wuwa 只覆盖 events，gacha 行保留，区服/来源不重复', async () => {
    const { engine: e, state } = engine();
    const store = new InMemorySyncStore();
    let calls = 0;
    const report = await syncAll({
      engine: e, store, targetIds: ['wuwa'], now: () => NOW, prepareEntry: async () => {},
      recordOverrides: [{
        gameServerId: 'wuwa',
        async refresh(rec) {
          calls++;
          return { ...rec, events: [{ title: '官方活动', startTs: T('2026-11-25T00:00:00+08:00'), endTs: T('2026-12-03T09:59:00+08:00'), raw: '11-25 ~ 12-03' }], eventFail: null };
        },
      }],
    });
    assert.equal(report.status, 'ok');
    assert.equal(calls, 1);
    assert.equal(state.refreshCalls, 1);
    const rows = store.rowsOf('wuwa');
    assert.ok(rows.some((r) => r.title === '卡池保持' && r.kind === 'gacha'));
    assert.ok(rows.some((r) => r.title === '官方活动' && r.kind === 'event'));
    assert.equal(rows.filter((r) => r.gameServerId === 'wuwa').length, 2);
  });
});
