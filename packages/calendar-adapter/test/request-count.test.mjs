// 请求计数归属（外部审查 P2 · 混合来源会重复记录请求数）的回归。
//
// 修复前：`sync.ts` 在来源循环末尾统一写 `sideOut.requestCount = attemptsOf(transport) - stats0`，
// 同区服多个来源（gacha override 1 次 + event override 2 次，总 attempts=3）会被每个 side 都记 3 次。
//
// 修复后计数按采集器归属：
//   · 单侧 override 的 attempts 增量 → 该 side 的 requestCount（同 side 多个 override 合计）；
//   · 整区服采集器（core engine.refresh / customEntries provider）的 attempts 增量 → 共享请求：
//     EntrySyncResult.sharedRequestCount，由它服务的 side 的 requestCount 记 0（不重复计入逐源统计）。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { syncAll } from '../src/sync.ts';
import { buildCatalog } from '../src/normalize.ts';
import { InMemorySyncStore } from '../src/memory-store.ts';
import { createNodeTransport } from '../src/transport.ts';

const T = (iso) => Date.parse(iso);
const NOW0 = T('2026-11-25T10:00:00+08:00');
const GAMES = [{ id: 'hsr', name: '崩坏：星穹铁道', source: '官方公告', eventSource: 'Bwiki 活动一览' }];
const CATALOG = buildCatalog(GAMES);

function okResponse() {
  return { ok: true, status: 200, headers: { get: () => null } };
}

function makeTransport(fetchImpl) {
  return createNodeTransport({
    fetchImpl: fetchImpl ?? (async () => okResponse()),
    now: () => NOW0,
    sleep: async () => {},
  });
}

const GACHA_ITEM = {
  title: '「铭心之萃•银狼LV.999」角色活动跃迁',
  show: '银狼LV.999',
  startTs: T('2026-11-11T10:00:00+08:00'),
  endTs: T('2026-12-02T11:59:00+08:00'),
  tz: 'Asia/Shanghai',
  raw: '2026/11/11 4.7版本更新后 ~ 2026/12/02 11:59',
};
const EVENT_ITEM = {
  title: '版本活动「银河漫游」',
  startTs: T('2026-11-20T10:00:00+08:00'),
  endTs: T('2026-12-10T03:59:00+08:00'),
  tz: 'Asia/Shanghai',
  raw: '2026/11/20 10:00 ~ 2026/12/10 03:59',
  category: '常规活动',
};

function sideOf(report, side) {
  return report.entries.find((e) => e.gameServerId === 'hsr').sides.find((s) => s.side === side);
}

describe('请求计数归属 · 混合来源（P2）', () => {
  it('同区服 gacha override 1 次 + event override 2 次 → attempts=3，gacha=1、event=2（不再都 3）', async () => {
    const calls = [];
    const transport = makeTransport(async (url) => { calls.push(String(url)); return okResponse(); });

    const overrides = [
      {
        gameServerId: 'hsr',
        side: 'gacha',
        async refresh(rec) {
          await transport.fetchRaw('https://example.test/gacha');
          return { ...rec, gacha: [GACHA_ITEM], gachaFail: null };
        },
      },
      {
        gameServerId: 'hsr',
        side: 'event',
        async refresh(rec) {
          await transport.fetchRaw('https://example.test/event-1');
          await transport.fetchRaw('https://example.test/event-2');
          return { ...rec, events: [EVENT_ITEM], eventFail: null };
        },
      },
    ];
    const engine = {
      async listGames() { return GAMES; },
      async refresh() { throw new Error('两侧都有单侧 override → 不应调用 core'); },
    };
    const store = new InMemorySyncStore();

    const report = await syncAll({
      engine, store, transport, now: () => NOW0, targetIds: ['hsr'], trigger: 'manual', log: () => {},
      entries: CATALOG, recordOverrides: overrides,
    });

    assert.equal(transport.stats.attempts, 3, 'transport 正确记录总计 3 次');
    assert.equal(calls.length, 3);
    assert.equal(sideOf(report, 'gacha').requestCount, 1, 'gacha 侧只记自己的 1 次');
    assert.equal(sideOf(report, 'event').requestCount, 2, 'event 侧只记自己的 2 次（修复前是 3）');
    assert.notEqual(sideOf(report, 'event').requestCount, 3);
    assert.equal(report.entries[0].sharedRequestCount, undefined, '没有整区服采集器 → 无共享请求');

    const items = store.runItems.filter((i) => i.runId === report.runId);
    assert.equal(items.find((i) => i.side === 'gacha').requestCount, 1);
    assert.equal(items.find((i) => i.side === 'event').requestCount, 2);
    assert.equal(store.rowsOf('hsr').length, 2, '两侧数据照常入库');
  });

  it('同 side 多个 override 按执行顺序合并为该侧总数', async () => {
    const transport = makeTransport();
    const override = (n) => ({
      gameServerId: 'hsr',
      side: 'gacha',
      async refresh(rec) {
        for (let i = 0; i < n; i++) await transport.fetchRaw(`https://example.test/gacha-${i}`);
        return { ...rec, gacha: [GACHA_ITEM], gachaFail: null };
      },
    });
    const engine = { async listGames() { return GAMES; }, async refresh() { throw new Error('不应调用 core'); } };
    const store = new InMemorySyncStore();
    const report = await syncAll({
      engine, store, transport, now: () => NOW0, targetIds: ['hsr'], trigger: 'manual', log: () => {},
      entries: CATALOG, recordOverrides: [override(1), override(2)],
      enabledSourceKeys: ['hsr:gacha'],
    });

    assert.equal(transport.stats.attempts, 3);
    assert.equal(sideOf(report, 'gacha').requestCount, 3, '同 side 的两个 override 合并为这一侧的总数');
    assert.equal(sideOf(report, 'event').status, 'skipped');
    assert.equal(sideOf(report, 'event').requestCount, 0);
  });
});

describe('请求计数归属 · 整区服采集器的共享请求', () => {
  it('customEntry provider 的 refresh 调 transport.fetchRaw 1 次服务两侧 → 两侧 requestCount=0、sharedRequestCount=1、attempts=1', async () => {
    const transport = makeTransport();
    const customEntry = {
      entry: CATALOG[0],
      async refresh() {
        await transport.fetchRaw('https://example.test/whole');
        return { gacha: [GACHA_ITEM], events: [EVENT_ITEM], gachaFail: null, eventFail: null };
      },
    };
    const engine = {
      async listGames() { return GAMES; },
      async refresh() { throw new Error('有 customEntry provider → 不应调用 engine.refresh'); },
    };
    const store = new InMemorySyncStore();

    const report = await syncAll({
      engine, store, transport, now: () => NOW0, targetIds: ['hsr'], trigger: 'manual', log: () => {},
      entries: CATALOG, customEntries: [customEntry],
    });

    assert.equal(transport.stats.attempts, 1);
    assert.equal(sideOf(report, 'gacha').requestCount, 0, '整区服服务的一侧不记 requestCount（避免重复）');
    assert.equal(sideOf(report, 'event').requestCount, 0);
    assert.equal(report.entries[0].sharedRequestCount, 1, '整区服的 1 次请求记为共享请求');

    const items = store.runItems.filter((i) => i.runId === report.runId);
    assert.equal(items.find((i) => i.side === 'gacha').requestCount, 0, 'sync_run_items 仍只写该侧自己的数（0）');
    assert.equal(items.find((i) => i.side === 'event').requestCount, 0);
    assert.equal(store.rowsOf('hsr').length, 2);
  });

  it('只有一侧依赖整区服时也按共享口径：sharedRequestCount=1、该侧 requestCount=0', async () => {
    const transport = makeTransport();
    const customEntry = {
      entry: CATALOG[0],
      async refresh() {
        await transport.fetchRaw('https://example.test/whole');
        return { gacha: [GACHA_ITEM], events: [EVENT_ITEM], gachaFail: null, eventFail: null };
      },
    };
    const engine = { async listGames() { return GAMES; }, async refresh() { throw new Error('不应调用 engine.refresh'); } };
    const store = new InMemorySyncStore();

    const report = await syncAll({
      engine, store, transport, now: () => NOW0, targetIds: ['hsr'], trigger: 'manual', log: () => {},
      entries: CATALOG, customEntries: [customEntry],
      enabledSourceKeys: ['hsr:gacha'],
    });

    assert.equal(transport.stats.attempts, 1);
    assert.equal(sideOf(report, 'gacha').requestCount, 0, '只有一侧依赖整区服也不塞进 side.requestCount');
    assert.equal(report.entries[0].sharedRequestCount, 1);
    assert.equal(sideOf(report, 'event').status, 'skipped');
    assert.equal(sideOf(report, 'event').requestCount, 0);
  });

  it('入口 catch 兜底路径：不把总 attempts 复制给每个启用侧（requestCount=0，总增量记 sharedRequestCount）', async () => {
    const transport = makeTransport();
    const customEntry = {
      entry: CATALOG[0],
      async refresh() {
        await transport.fetchRaw('https://example.test/whole');
        return { gacha: [GACHA_ITEM], events: [EVENT_ITEM], gachaFail: null, eventFail: null };
      },
    };
    const engine = { async listGames() { return GAMES; }, async refresh() { throw new Error('不应调用 engine.refresh'); } };
    const store = new InMemorySyncStore();
    // 采集成功后在 try 里抛异常 → 走入口 catch 兜底路径。
    const originalLoad = store.loadExisting.bind(store);
    let failOnce = true;
    store.loadExisting = async (gameServerId) => {
      if (failOnce) { failOnce = false; throw new Error('simulated-load-failure'); }
      return originalLoad(gameServerId);
    };

    const report = await syncAll({
      engine, store, transport, now: () => NOW0, targetIds: ['hsr'], trigger: 'manual', log: () => {},
      entries: CATALOG, customEntries: [customEntry],
    });

    const entry = report.entries.find((e) => e.gameServerId === 'hsr');
    assert.equal(entry.status, 'failed');
    assert.equal(entry.sides.find((s) => s.side === 'gacha').requestCount, 0, '兜底路径不复制总 attempts 给每个启用侧');
    assert.equal(entry.sides.find((s) => s.side === 'event').requestCount, 0);
    assert.equal(entry.sharedRequestCount, 1, '总 attempts 增量记为 sharedRequestCount');
    assert.equal(transport.stats.attempts, 1);
  });

  it('一侧停用时其 override 不发请求（不回归）：gacha 1 次、event skipped 0 次', async () => {
    let calls = 0;
    const transport = makeTransport(async () => { calls++; return okResponse(); });
    const overrides = [
      {
        gameServerId: 'hsr', side: 'gacha',
        async refresh(rec) { await transport.fetchRaw('https://example.test/gacha'); return { ...rec, gacha: [GACHA_ITEM], gachaFail: null }; },
      },
      {
        gameServerId: 'hsr', side: 'event',
        async refresh(rec) { await transport.fetchRaw('https://example.test/event'); return { ...rec, events: [EVENT_ITEM], eventFail: null }; },
      },
    ];
    const engine = { async listGames() { return GAMES; }, async refresh() { throw new Error('不应调用 core'); } };
    const store = new InMemorySyncStore();
    const report = await syncAll({
      engine, store, transport, now: () => NOW0, targetIds: ['hsr'], trigger: 'manual', log: () => {},
      entries: CATALOG, recordOverrides: overrides, enabledSourceKeys: ['hsr:gacha'],
    });

    assert.equal(transport.stats.attempts, 1);
    assert.equal(calls, 1);
    assert.equal(sideOf(report, 'gacha').requestCount, 1);
    assert.equal(sideOf(report, 'event').status, 'skipped');
    assert.equal(sideOf(report, 'event').requestCount, 0);
    assert.equal(report.entries[0].sharedRequestCount, undefined);
  });
});
