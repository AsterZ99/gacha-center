// syncAll 来源开关过滤（`enabledSourceKeys`）与 `entries` 覆盖的离线验收。
//
// 覆盖：
//   ① 仅启用 gacha → event 侧 skipped、只有 gacha upserts 落库、event 的 stale/health 不动；
//   ② 全部来源停用 → 不调用 refresh（spy 计数）且 entry status='skipped'、counts 不变；
//   ③ 整条 refresh 失败兜底只影响启用侧（停用侧保持 skipped、不写 stale/health）；
//   ④ 带 `side` 的 recordOverride（单侧独立采集）在发请求前生效：停用侧不调用 refresh、不再请求、
//      该侧按 skipped 保留旧数据与 health；无 `side` 的 override 保持兼容（始终应用）。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { syncAll } from '../src/sync.ts';
import { buildCatalog } from '../src/normalize.ts';
import { InMemorySyncStore } from '../src/memory-store.ts';
import { createHlGachaOverride } from '../src/hl-gacha.ts';

const T = (iso) => Date.parse(iso);

const GAMES = [
  { id: 'hsr', name: '崩坏：星穹铁道', source: '官方公告', eventSource: 'Bwiki 活动一览' },
];
const CATALOG = buildCatalog(GAMES);

function records({ eventDown = false } = {}) {
  return {
    hsr: {
      gacha: [{
        key: 'hsr:gacha:0',
        title: '「铭心之萃•银狼LV.999」角色活动跃迁',
        show: '银狼LV.999',
        startTs: T('2026-11-11T10:00:00+08:00'),
        endTs: T('2026-12-02T11:59:00+08:00'),
        tz: 'Asia/Shanghai',
        raw: '2026/11/11 4.7版本更新后 ~ 2026/12/02 11:59',
      }],
      events: eventDown ? [] : [{
        key: 'hsr:event:0',
        title: '版本活动「银河漫游」',
        startTs: T('2026-11-20T10:00:00+08:00'),
        endTs: T('2026-12-10T03:59:00+08:00'),
        tz: 'Asia/Shanghai',
        raw: '2026/11/20 10:00 ~ 2026/12/10 03:59',
        category: '常规活动',
      }],
      gachaFail: null,
      eventFail: eventDown ? { kind: 'down', reason: 'simulated-network-down' } : null,
    },
  };
}

function makeEngine(recordsFactory) {
  const state = { current: null, failures: new Set(), refreshCalls: 0 };
  const engine = {
    async listGames() { return GAMES; },
    async refresh() {
      state.refreshCalls++;
      if (state.failures.has(state.current)) throw new Error('simulated-network-down');
      return { schemaVersion: 1, refreshedAt: 0, games: recordsFactory() };
    },
  };
  const prepareEntry = async (id) => { state.current = id; };
  return { engine, prepareEntry, state };
}

function run(engine, prepareEntry, store, { now, enabledSourceKeys, targetIds = ['hsr'] }) {
  return syncAll({
    engine, store, prepareEntry, targetIds, now: () => now, trigger: 'manual', log: () => {},
    entries: CATALOG, enabledSourceKeys,
  });
}

describe('① 仅启用 gacha：event 侧 skipped、只有 gacha 落库、event 的 stale/health 不动', () => {
  it('event 上一轮 down 的 stale/health 在 event 停用后保持不变', async () => {
    const store = new InMemorySyncStore();
    const T0 = T('2026-11-25T10:00:00+08:00');
    const T1 = T('2026-11-25T11:00:00+08:00');
    const T2 = T('2026-11-25T12:00:00+08:00');

    // 第 1 轮：两侧健康 → 建立 gacha + event 两条数据与健康记录。
    const ok = makeEngine(() => records());
    await run(ok.engine, ok.prepareEntry, store, { now: T0 });
    assert.equal(store.rowsOf('hsr').length, 2);

    // 第 2 轮：event 侧 down → event 行 stale，健康 failStreak=1。
    const down = makeEngine(() => records({ eventDown: true }));
    const r2 = await run(down.engine, down.prepareEntry, store, { now: T1 });
    assert.equal(r2.counts.down, 1);
    const eventRowAfterDown = store.rowsOf('hsr').find((r) => r.kind === 'event');
    assert.equal(eventRowAfterDown.isStale, true);
    const eventUpdatedAfterDown = eventRowAfterDown.updatedAt;
    const eventHealthBefore = { ...store.health.get('src:hsr:event') };
    assert.equal(eventHealthBefore.failStreak, 1);

    // 第 3 轮：仅启用 gacha（数据本身正常）→ event 被跳过，绝不改动 event 的 stale/health。
    const gachaOnly = makeEngine(() => records());
    const r3 = await run(gachaOnly.engine, gachaOnly.prepareEntry, store, { now: T2, enabledSourceKeys: ['hsr:gacha'] });

    assert.equal(store.rowsOf('hsr').length, 2, '不采集/不落库 event，不得增删行');
    const eventRowAfter = store.rowsOf('hsr').find((r) => r.kind === 'event');
    assert.equal(eventRowAfter.isStale, true, 'event 停用后 stale 保持（不被误清）');
    assert.equal(eventRowAfter.updatedAt, eventUpdatedAfterDown, 'event 行完全未被写入');
    assert.deepEqual({ ...store.health.get('src:hsr:event') }, eventHealthBefore, 'event 来源健康不动');

    // 结果口径：event=skipped、gacha=ok，counts 只统计启用侧。
    assert.deepEqual(r3.counts, { ok: 1, nomatch: 0, down: 0 });
    assert.equal(r3.entries[0].status, 'ok');
    const items = store.runItems.filter((i) => i.runId === r3.runId);
    assert.equal(items.find((i) => i.side === 'event').status, 'skipped');
    assert.equal(items.find((i) => i.side === 'event').itemsCount, 0);
    assert.equal(items.find((i) => i.side === 'gacha').status, 'ok');
  });
});

describe('② 全部来源停用：不调用 refresh、entry=skipped、counts 不变', () => {
  it('跳过网络刷新，只提交 skipped 侧', async () => {
    const store = new InMemorySyncStore();
    const { engine, prepareEntry, state } = makeEngine(() => records());
    const report = await run(engine, prepareEntry, store, {
      now: T('2026-11-25T10:00:00+08:00'), enabledSourceKeys: [],
    });

    assert.equal(state.refreshCalls, 0, '所有来源停用不得调用 engine.refresh');
    assert.deepEqual(report.counts, { ok: 0, nomatch: 0, down: 0 }, 'counts 不变');
    assert.equal(report.entries[0].status, 'skipped');
    assert.equal(store.rowsOf().length, 0, '不落库任何数据');
    const items = store.runItems.filter((i) => i.runId === report.runId);
    assert.equal(items.length, 2);
    assert.ok(items.every((i) => i.status === 'skipped' && i.itemsCount === 0));
  });
});

describe('③ 整条 refresh 失败：兜底只影响启用侧', () => {
  it('启用侧 down、停用侧 skipped；停用侧 stale/health 不动', async () => {
    const store = new InMemorySyncStore();
    const T0 = T('2026-11-25T10:00:00+08:00');
    const T1 = T('2026-11-25T11:00:00+08:00');

    // 先建立两侧健康基线。
    const seed = makeEngine(() => records());
    await run(seed.engine, seed.prepareEntry, store, { now: T0 });

    // 只启用 gacha，且整条 refresh 抛错 → 走 catch 兜底。
    const broken = makeEngine(() => records());
    broken.state.failures.add('hsr');
    broken.state.current = 'hsr';
    const report = await run(broken.engine, broken.prepareEntry, store, { now: T1, enabledSourceKeys: ['hsr:gacha'] });

    assert.equal(report.counts.down, 1, '只对启用侧计 down');
    assert.equal(report.entries[0].status, 'failed');
    const items = store.runItems.filter((i) => i.runId === report.runId);
    assert.equal(items.find((i) => i.side === 'gacha').status, 'down');
    assert.equal(items.find((i) => i.side === 'event').status, 'skipped');

    // gacha 行被标 stale；event 行未受影响。
    assert.equal(store.rowsOf('hsr').find((r) => r.kind === 'gacha').isStale, true);
    assert.equal(store.rowsOf('hsr').find((r) => r.kind === 'event').isStale, false, '停用侧不得被标 stale');
    // event 健康保持基线（ok / failStreak 0）；gacha failStreak 递增。
    assert.equal(store.health.get('src:hsr:event').failStreak, 0);
    assert.equal(store.health.get('src:hsr:event').status, 'ok');
    assert.equal(store.health.get('src:hsr:gacha').failStreak, 1);
  });
});

// ───────────────────────────── ④ 单侧 override 的来源开关在发请求前生效 ─────────────────────────────

const HL_GAMES = [{ id: 'hl', name: '碧蓝航线', eventSource: '官网公告' }];
const HL_CATALOG = buildCatalog(HL_GAMES);

/** hl 的 core 记录：活动侧来自官网公告；卡池侧尚未配置（由 BWiki override 补齐）。 */
function hlCoreRecords() {
  return {
    hl: {
      events: [{
        key: 'hl:event:0',
        title: '限时活动「星光下的港湾」',
        startTs: T('2026-11-20T10:00:00+08:00'),
        endTs: T('2026-12-10T03:59:00+08:00'),
        tz: 'Asia/Shanghai',
        raw: '2026/11/20 10:00 ~ 2026/12/10 03:59',
        category: '限时活动',
      }],
      gachaFail: { kind: 'nomatch', reason: 'core 未配置 hl 卡池' },
      eventFail: null,
    },
  };
}

function hlEngine() {
  const state = { refreshCalls: 0, current: null };
  const engine = {
    async listGames() { return HL_GAMES; },
    async refresh() {
      state.refreshCalls++;
      return { schemaVersion: 1, refreshedAt: 0, games: hlCoreRecords() };
    },
  };
  const prepareEntry = async (id) => { state.current = id; };
  return { engine, prepareEntry, state };
}

/** BWiki wikitext 夹具：一期当前/未来卡池（BWiki 存档只给日期区间）。 */
const BWIKI = '{{建造模拟器/限时建造/存档区|2026.11.24-2026.12.10}}\n{{建造模拟器/限时建造/存档区|莫洛托夫|2}}';
const BWIKI_NOW = T('2026-12-01T00:00:00+08:00');

function bwikiFetcher() {
  const state = { calls: 0 };
  const fetcher = async () => {
    state.calls++;
    return { ok: true, status: 200, json: async () => ({ parse: { wikitext: BWIKI } }) };
  };
  return { fetcher, state };
}

function runHl(engine, prepareEntry, store, { now, enabledSourceKeys, recordOverrides }) {
  return syncAll({
    engine, store, prepareEntry, targetIds: ['hl'], now: () => now, trigger: 'manual', log: () => {},
    entries: HL_CATALOG, enabledSourceKeys, recordOverrides,
  });
}

describe('④ 单侧 override（side）的来源开关在发请求前生效', () => {
  it('关闭 hl:gacha、保留 hl:event：BWiki 请求计数保持 0，event 正常、gacha skipped 且旧数据/health 不动', async () => {
    const store = new InMemorySyncStore();
    const T0 = T('2026-12-01T10:00:00+08:00');
    const T1 = T('2026-12-01T11:00:00+08:00');

    // 第 1 轮：两侧启用 → BWiki override 被调用一次，卡池落库。
    const { fetcher, state: wiki } = bwikiFetcher();
    const override = createHlGachaOverride(fetcher, () => BWIKI_NOW);
    assert.equal(override.side, 'gacha', 'createHlGachaOverride 必须声明 side=gacha');
    const first = hlEngine();
    const r1 = await runHl(first.engine, first.prepareEntry, store, {
      now: T0, recordOverrides: [override],
    });
    assert.equal(wiki.calls, 1, '两侧启用时 BWiki 被请求一次');
    assert.deepEqual(r1.counts, { ok: 2, nomatch: 0, down: 0 });
    const gachaRowBefore = store.rowsOf('hl').find((r) => r.kind === 'gacha');
    assert.ok(gachaRowBefore, '首轮 BWiki 卡池应落库');
    assert.equal(store.rowsOf('hl').length, 2);
    const gachaHealthBefore = { ...store.health.get('src:hl:gacha') };
    const eventHealthBefore = { ...store.health.get('src:hl:event') };

    // 第 2 轮：仅启用 hl:event（关闭 hl:gacha）→ override 不被调用、BWiki 零请求。
    // 用计数 spy 包住 override.refresh，确认「测试夹具计数为 0」与「refresh 没被调用」同时成立。
    let refreshCalls = 0;
    const spyOverride = {
      gameServerId: 'hl',
      side: 'gacha',
      async refresh(rec, entry) {
        refreshCalls++;
        return override.refresh(rec, entry);
      },
    };
    const second = hlEngine();
    const r2 = await runHl(second.engine, second.prepareEntry, store, {
      now: T1, enabledSourceKeys: ['hl:event'], recordOverrides: [spyOverride],
    });
    assert.equal(refreshCalls, 0, 'side 被停用时 override.refresh 不得被调用');
    assert.equal(wiki.calls, 1, 'gacha 停用后 BWiki 请求计数不再增加');
    assert.equal(second.state.refreshCalls, 1, 'core 仍整区服抓取一次（已知边界）');

    // 结果口径：event=ok、gacha=skipped；counts 只统计启用侧。
    assert.deepEqual(r2.counts, { ok: 1, nomatch: 0, down: 0 });
    assert.equal(r2.entries[0].status, 'ok');
    const items = store.runItems.filter((i) => i.runId === r2.runId);
    assert.equal(items.find((i) => i.side === 'gacha').status, 'skipped');
    assert.equal(items.find((i) => i.side === 'gacha').itemsCount, 0);
    assert.equal(items.find((i) => i.side === 'event').status, 'ok');

    // 旧卡池记录保留且未被写入（override 没跑 → 该侧 rec 未改）；gacha health 完全不动。
    const gachaRowAfter = store.rowsOf('hl').find((r) => r.kind === 'gacha');
    assert.ok(gachaRowAfter, 'gacha 停用不得删除旧排期');
    assert.equal(gachaRowAfter.updatedAt, gachaRowBefore.updatedAt, 'gacha 行未被写入');
    assert.deepEqual({ ...store.health.get('src:hl:gacha') }, gachaHealthBefore, 'gacha 来源健康不动');
    // event 正常更新。
    assert.notDeepEqual({ ...store.health.get('src:hl:event') }, eventHealthBefore);
    assert.equal(store.health.get('src:hl:event').status, 'ok');
  });

  it('side=gacha 的 override 停用时，不把该侧记为 down（即使 BWiki 会失败也不会触发）', async () => {
    const store = new InMemorySyncStore();
    const failing = async () => { throw new Error('bwiki-should-not-be-requested'); };
    let refreshCalls = 0;
    const override = createHlGachaOverride(failing, () => BWIKI_NOW);
    const spyOverride = {
      gameServerId: 'hl',
      side: override.side,
      async refresh(rec, entry) { refreshCalls++; return override.refresh(rec, entry); },
    };
    const { engine, prepareEntry } = hlEngine();
    const report = await runHl(engine, prepareEntry, store, {
      now: T('2026-12-01T10:00:00+08:00'),
      enabledSourceKeys: ['hl:event'],
      recordOverrides: [spyOverride],
    });
    assert.equal(refreshCalls, 0);
    assert.equal(report.counts.down, 0, '停用侧不得因 override 失败计 down');
    assert.equal(store.rowsOf('hl').filter((r) => r.kind === 'gacha').length, 0);
  });

  it('side=event 的 override 在 event 停用时不被调用；gacha 正常', async () => {
    const store = new InMemorySyncStore();
    let refreshCalls = 0;
    const override = {
      gameServerId: 'hl',
      side: 'event',
      async refresh(rec) {
        refreshCalls++;
        return { ...rec, events: [{ title: '覆盖后的活动', startTs: T('2026-11-25T00:00:00+08:00'), endTs: T('2026-12-03T09:59:00+08:00'), raw: '11-25 ~ 12-03' }], eventFail: null };
      },
    };
    const { engine, prepareEntry } = hlEngine();
    const report = await runHl(engine, prepareEntry, store, {
      now: T('2026-12-01T10:00:00+08:00'),
      enabledSourceKeys: ['hl:gacha'],
      recordOverrides: [override],
    });
    assert.equal(refreshCalls, 0, 'event 停用后 side=event 的 override 不得被调用');
    const items = store.runItems.filter((i) => i.runId === report.runId);
    assert.equal(items.find((i) => i.side === 'event').status, 'skipped');
    // gacha 侧照常处理：本用例未提供 BWiki override，core 的 gacha 记录为 nomatch（仍计入 counts）。
    assert.equal(items.find((i) => i.side === 'gacha').status, 'nomatch');
    assert.equal(report.counts.ok + report.counts.nomatch, 1, '只统计启用的 gacha 侧');
    assert.equal(report.entries[0].status, 'ok', 'skipped 侧不把条目判成 partial/failed');
    // event 停用 → 该侧不写 stale / health（即使 core 记录里 event 是 nomatch，也不写健康状态）。
    assert.equal(store.health.get('src:hl:event').status, 'unknown', '停用侧 health 不动');
    assert.equal(store.health.get('src:hl:event').failStreak, 0);
    // override 没跑 → 停用侧不落库任何行，绝不被 override 改写。
    assert.ok(!store.rowsOf('hl').some((r) => r.title === '覆盖后的活动'));
    assert.equal(store.rowsOf('hl').filter((r) => r.kind === 'event').length, 0, '停用侧不落库');
    assert.equal(report.counts.ok, 0, '停用侧不计 ok');
    assert.equal(report.counts.nomatch, 1, '只有启用的 gacha 侧计入 nomatch（core 记录）');
  });

  it('side=event 的 override 在 event 启用时照常生效', async () => {
    const store = new InMemorySyncStore();
    let refreshCalls = 0;
    const override = {
      gameServerId: 'hl',
      side: 'event',
      async refresh(rec) {
        refreshCalls++;
        return { ...rec, events: [{ title: '覆盖后的活动', startTs: T('2026-11-25T00:00:00+08:00'), endTs: T('2026-12-03T09:59:00+08:00'), raw: '11-25 ~ 12-03' }], eventFail: null };
      },
    };
    const { engine, prepareEntry } = hlEngine();
    const report = await runHl(engine, prepareEntry, store, {
      now: T('2026-12-01T10:00:00+08:00'),
      recordOverrides: [override],
    });
    assert.equal(refreshCalls, 1, 'event 启用时 override 被调用一次');
    // event 侧按覆盖后的结果 ok；gacha 侧 core 记录为 nomatch（本用例未提供 BWiki override）。
    assert.equal(report.entries[0].sides.find((s) => s.side === 'event').status, 'ok');
    assert.equal(report.entries[0].sides.find((s) => s.side === 'gacha').status, 'nomatch');
    assert.ok(store.rowsOf('hl').some((r) => r.title === '覆盖后的活动' && r.kind === 'event'));
    assert.ok(!store.rowsOf('hl').some((r) => r.title === '限时活动「星光下的港湾」'));
  });

  it('无 side 的 override 保持兼容：即使该区服来源被部分停用也始终应用', async () => {
    const store = new InMemorySyncStore();
    let refreshCalls = 0;
    const override = {
      gameServerId: 'hl',
      // 无 side：兼容行为，始终应用。
      async refresh(rec) {
        refreshCalls++;
        return { ...rec, events: [{ title: '覆盖后的活动', startTs: T('2026-11-25T00:00:00+08:00'), endTs: T('2026-12-03T09:59:00+08:00'), raw: '11-25 ~ 12-03' }], eventFail: null };
      },
    };
    const { engine, prepareEntry } = hlEngine();
    await runHl(engine, prepareEntry, store, {
      now: T('2026-12-01T10:00:00+08:00'),
      enabledSourceKeys: ['hl:gacha'],
      recordOverrides: [override],
    });
    assert.equal(refreshCalls, 1, '无 side 的 override 不参与来源开关过滤');
  });
});

describe('⑤ hl 夹具自检：BWiki override 启用时 gacha 侧 ok', () => {
  it('不提供 enabledSourceKeys → BWiki 被调用一次、两侧 ok、卡池落库', async () => {
    const store = new InMemorySyncStore();
    const { fetcher, state: wiki } = bwikiFetcher();
    const override = createHlGachaOverride(fetcher, () => BWIKI_NOW);
    const { engine, prepareEntry } = hlEngine();
    const report = await runHl(engine, prepareEntry, store, {
      now: T('2026-12-01T10:00:00+08:00'),
      recordOverrides: [override],
    });
    assert.equal(wiki.calls, 1);
    assert.deepEqual(report.counts, { ok: 2, nomatch: 0, down: 0 });
    assert.ok(store.rowsOf('hl').some((r) => r.kind === 'gacha'));
  });
});

// ───────────────────────────── ⑥ 同区服多单侧 override：按 side 绑定，全部执行（P2） ─────────────────────────────

describe('⑥ 同区服双侧单侧 override 全部执行（按 side 绑定）', () => {
  const T0 = T('2026-12-01T10:00:00+08:00');

  function hlSideOverrides() {
    const calls = { gacha: 0, event: 0 };
    const overrides = [
      {
        gameServerId: 'hl',
        side: 'gacha',
        async refresh(rec) {
          calls.gacha++;
          return {
            ...rec,
            gacha: [{ title: 'BWiki 限时建造卡池', startTs: T('2026-11-24T00:00:00+08:00'), endTs: T('2026-12-10T23:59:59+08:00'), raw: '2026.11.24-2026.12.10' }],
            gachaFail: null,
          };
        },
      },
      {
        gameServerId: 'hl',
        side: 'event',
        async refresh(rec) {
          calls.event++;
          return {
            ...rec,
            events: [{ title: '覆盖后的活动', startTs: T('2026-11-25T00:00:00+08:00'), endTs: T('2026-12-03T09:59:00+08:00'), raw: '11-25 ~ 12-03' }],
            eventFail: null,
          };
        },
      },
    ];
    return { overrides, calls };
  }

  it('同 entry 两个 side override、两侧启用 → 两个 spy 各被调用 1 次、两侧都 ok', async () => {
    const store = new InMemorySyncStore();
    const { overrides, calls } = hlSideOverrides();
    const { engine, prepareEntry, state } = hlEngine();
    const report = await runHl(engine, prepareEntry, store, { now: T0, recordOverrides: overrides });

    assert.equal(calls.gacha, 1, 'gacha 侧 override 应被调用 1 次');
    assert.equal(calls.event, 1, 'event 侧 override 应被调用 1 次');
    assert.equal(state.refreshCalls, 0, '启用侧全部有单侧 override → 不得调用 core.refresh');
    assert.equal(report.entries[0].status, 'ok');
    assert.equal(report.entries[0].sides.find((s) => s.side === 'gacha').status, 'ok');
    assert.equal(report.entries[0].sides.find((s) => s.side === 'event').status, 'ok');
    assert.deepEqual(report.counts, { ok: 2, nomatch: 0, down: 0 });
    assert.ok(store.rowsOf('hl').some((r) => r.kind === 'gacha' && r.title === 'BWiki 限时建造卡池'));
    assert.ok(store.rowsOf('hl').some((r) => r.kind === 'event' && r.title === '覆盖后的活动'));
  });

  it('同 entry 两个 override 只启用一侧 → 另一侧 override 不调用、该侧 skipped', async () => {
    const store = new InMemorySyncStore();
    const { overrides, calls } = hlSideOverrides();
    const { engine, prepareEntry, state } = hlEngine();
    const report = await runHl(engine, prepareEntry, store, {
      now: T0, enabledSourceKeys: ['hl:gacha'], recordOverrides: overrides,
    });

    assert.equal(calls.gacha, 1);
    assert.equal(calls.event, 0, '停用侧的 override 绝不调用');
    assert.equal(state.refreshCalls, 0, '启用侧（gacha）有单侧 override → 无需 core');
    assert.equal(report.entries[0].sides.find((s) => s.side === 'gacha').status, 'ok');
    assert.equal(report.entries[0].sides.find((s) => s.side === 'event').status, 'skipped');
    assert.equal(report.counts.ok, 1);
  });

  it('同一 side 的多个 override 按数组顺序依次应用', async () => {
    const store = new InMemorySyncStore();
    const order = [];
    const overrides = [
      {
        gameServerId: 'hl',
        side: 'gacha',
        async refresh(rec) {
          order.push('first');
          return { ...rec, gacha: [{ title: '第一手卡池', startTs: T('2026-11-24T00:00:00+08:00'), endTs: T('2026-12-10T23:59:59+08:00'), raw: '11-24 ~ 12-10' }], gachaFail: null };
        },
      },
      {
        gameServerId: 'hl',
        side: 'gacha',
        async refresh(rec) {
          order.push('second');
          return { ...rec, gacha: [...(rec.gacha ?? []), { title: '第二手卡池', startTs: T('2026-11-25T00:00:00+08:00'), endTs: T('2026-12-10T23:59:59+08:00'), raw: '11-25 ~ 12-10' }] };
        },
      },
    ];
    const { engine, prepareEntry } = hlEngine();
    const report = await runHl(engine, prepareEntry, store, { now: T0, enabledSourceKeys: ['hl:gacha'], recordOverrides: overrides });
    assert.deepEqual(order, ['first', 'second'], '按 recordOverrides 数组顺序依次应用');
    assert.equal(report.entries[0].sides.find((s) => s.side === 'gacha').status, 'ok');
    const titles = store.rowsOf('hl').filter((r) => r.kind === 'gacha').map((r) => r.title);
    assert.ok(titles.includes('第二手卡池'));
  });
});
