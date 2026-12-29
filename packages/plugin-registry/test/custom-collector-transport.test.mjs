// 自定义采集器共用统一 transport（外部审查 P2 回归）。
//
// 修复前：`createPluginCollectionRuntime` 把原生 fetch（`options.fetchImpl ?? globalThis.fetch`）
// 注入自定义采集器（bstar / wuwa-event / hl-gacha），外层 `syncAll` 的 `transport.withEntry`
// 约束不到它们：
//   · `transport.stats.attempts` 不增长 → 该侧 `requestCount` 恒为 0；
//   · 条目预算（`entryBudgetMs`）也管不到自定义请求（延迟夹具仍能完成）。
// 修复后：runtime 接收 `transport`，自定义采集器经 `transport.fetchRaw` 发出请求
// → 与 core 共用同一条目预算（`withEntry` 的 deadline）+ `attempts` 统计。
//
// 断言真实数字（attempts / requestCount），不用宽泛的「>0 就行」代替精确值。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { InMemorySyncStore, createNodeTransport, createWuwaEventOverride, syncAll } from '@gacha-center/calendar-adapter';
import { PLUGIN_CONTRACT_VERSION, PluginRegistry, createPluginCollectionRuntime } from '../src/index.ts';

const T = (iso) => Date.parse(iso);
const T0 = T('2026-11-30T08:00:00+08:00');

/** P10：测试用 wuwa 注册表（core gacha + 自定义 event override），不依赖已删除的 first-party 实现。 */
function makeWuwaRegistry() {
  const registry = new PluginRegistry();
  registry.register({
    id: 'wuwa',
    contractVersion: PLUGIN_CONTRACT_VERSION,
    games: [{ id: 'wuwa', title: '鸣潮' }],
    servers: [{ id: 'wuwa', gameId: 'wuwa', regionLabel: '国服', timezone: 'Asia/Shanghai' }],
    sources: [
      { id: 'wuwa:gacha', serverId: 'wuwa', kind: 'gacha', trust: 'official', label: '官方公告' },
      { id: 'wuwa:event', serverId: 'wuwa', kind: 'official', trust: 'official', label: '官方公告', collector: { kind: 'custom', ref: 'wuwa-event-override' } },
    ],
  });
  return registry;
}

/** 用 runtime 传入的 fetchImpl/now 构造真实的 wuwa 活动 override（核心不再内置该工厂）。 */
function wuwaCollectorFactories() {
  return {
    'wuwa-event-override': ({ fetchImpl, now }) => ({ kind: 'record-override', override: createWuwaEventOverride(fetchImpl, now) }),
  };
}

const WUWA_SUMMARY = { id: 'wuwa', name: '鸣潮·国服', source: '官方公告', eventSource: '官方公告' };
const GACHA_1 = {
  title: '限定角色活动「共鸣回响」',
  show: '共鸣者·今汐',
  startTs: T('2026-11-20T10:00:00+08:00'),
  endTs: T('2026-12-03T09:59:00+08:00'),
  tz: 'Asia/Shanghai',
  raw: '2026/11/20 10:00 ~ 2026/12/03 09:59',
};

/** 与 wuwa-migration 同口径的 wuwa 活动接口 payload（2 条 tag 5/3 活动）。 */
function eventPayload() {
  return {
    game: [
      {
        id: '50925', tag: 5,
        tabTitle: { 'zh-Hans': '[回音盈域] 养成材料限时双倍活动' },
        startTimeMs: T('2026-11-25T11:00:00+08:00'),
        endTimeMs: T('2026-12-03T03:59:59+08:00'),
      },
      {
        id: '50919', tag: 3,
        tabTitle: { 'zh-Hans': '[拉海洛方块・逆转]休闲活动' },
        startTimeMs: T('2026-11-18T11:00:00+08:00'),
        endTimeMs: T('2026-12-03T03:59:59+08:00'),
      },
    ],
    recommend: [],
  };
}

/** 只覆盖 wuwa 的 core engine 替身：`refresh()` 是桩（不走 transport），返回 1 条卡池。 */
function makeEngine() {
  const state = { refreshCalls: 0 };
  const engine = {
    async listGames() { return [WUWA_SUMMARY]; },
    async refresh() {
      state.refreshCalls++;
      return {
        schemaVersion: 1,
        refreshedAt: 0,
        games: { wuwa: { gacha: [GACHA_1], events: [], gachaFail: null, eventFail: { kind: 'nomatch' } } },
      };
    },
  };
  return { engine, state };
}

/** 假 Response（transport 只读 ok/status；override 只调 json()）。 */
function fakeJsonResponse(body) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    async json() { return body; },
    async text() { return JSON.stringify(body); },
  };
}

/** wuwa 活动接口假 fetch：entrypoint.json → contentUrl；其余 → payload。 */
function makeWuwaFetch(state) {
  return async (url) => {
    const href = String(url);
    state.calls.push(href);
    if (href.endsWith('entrypoint.json')) {
      return fakeJsonResponse({ contentUrl: ['https://notice.example.test/wuwa/zh-Hans.json'] });
    }
    return fakeJsonResponse(eventPayload());
  };
}

/** 用 transport 跑一轮 wuwa 同步（可指定 entryBudgetMs 与是否启用 core 侧）。 */
async function runWithTransport({ entryBudgetMs, fetchImpl, clock }) {
  const { engine } = makeEngine();
  const registry = makeWuwaRegistry();
  const transport = createNodeTransport({
    fetchImpl,
    now: () => clock.now,
    sleep: async (ms) => { clock.now += ms; },
    ...(entryBudgetMs === undefined ? {} : { entryBudgetMs }),
  });
  const runtime = await createPluginCollectionRuntime({ registry, engine, now: () => clock.now, transport, collectorFactories: wuwaCollectorFactories() });
  const store = new InMemorySyncStore();
  const report = await syncAll({
    engine,
    store,
    transport,
    now: () => clock.now,
    targetIds: ['wuwa'],
    trigger: 'manual',
    log: () => {},
    entries: runtime.catalog,
    customEntries: runtime.customEntries,
    recordOverrides: runtime.recordOverrides,
  });
  return { transport, runtime, store, report };
}

describe('自定义采集器共用 transport：请求计数', () => {
  it('runtime 传 transport → wuwa 活动接口 attempts=2、event 侧 requestCount=2；core 侧仍正常', async () => {
    const clock = { now: T0 };
    const calls = { calls: [] };
    const fetchImpl = makeWuwaFetch(calls);

    const { transport, report, store } = await runWithTransport({ fetchImpl, clock });

    // 假 fetch 只被 wuwa 的 event override 调用（core 是桩）：entrypoint.json + zh-Hans.json。
    assert.deepEqual(calls.calls.map((u) => new URL(u).pathname.split('/').pop()), ['entrypoint.json', 'zh-Hans.json']);
    assert.equal(transport.stats.attempts, 2, '自定义采集器的 2 次请求都计入 transport.stats.attempts');

    const wuwa = report.entries.find((e) => e.gameServerId === 'wuwa');
    assert.ok(wuwa, 'report 含 wuwa');
    const eventSide = wuwa.sides.find((s) => s.side === 'event');
    const gachaSide = wuwa.sides.find((s) => s.side === 'gacha');
    assert.equal(eventSide.status, 'ok');
    assert.equal(eventSide.requestCount, 2, '自定义来源 requestCount=2（修复前恒为 0）');
    assert.equal(gachaSide.status, 'ok', 'core 侧照常正常');
    assert.deepEqual(report.counts, { ok: 2, nomatch: 0, down: 0 });
    assert.equal(store.health.get('src:wuwa:event').status, 'ok');
    assert.equal(store.rowsOf('wuwa').filter((r) => r.kind === 'event').length, 2, '活动公告正常入库');
  });

  it('对照（修复前口径）：runtime 未传 transport 只传 fetchImpl → 请求仍成功但 attempts=0、requestCount=0', async () => {
    const clock = { now: T0 };
    const calls = { calls: [] };
    const fetchImpl = makeWuwaFetch(calls);
    const { engine } = makeEngine();
    const registry = makeWuwaRegistry();

    // 旧接线：runtime 只拿 fetchImpl（原生 fetch 路径），syncAll 仍带 transport 做预算与计数。
    const runtime = await createPluginCollectionRuntime({ registry, engine, now: () => clock.now, fetchImpl, collectorFactories: wuwaCollectorFactories() });
    const transport = createNodeTransport({ fetchImpl, now: () => clock.now, sleep: async (ms) => { clock.now += ms; } });
    const store = new InMemorySyncStore();
    const report = await syncAll({
      engine, store, transport, now: () => clock.now, targetIds: ['wuwa'], trigger: 'manual', log: () => {},
      entries: runtime.catalog, customEntries: runtime.customEntries, recordOverrides: runtime.recordOverrides,
    });

    assert.equal(calls.calls.length, 2, '旧路径仍走 fetchImpl（请求照常发出）');
    assert.equal(transport.stats.attempts, 0, '旧路径 transport.stats.attempts=0（未经过 transport）');
    const eventSide = report.entries.find((e) => e.gameServerId === 'wuwa').sides.find((s) => s.side === 'event');
    assert.equal(eventSide.status, 'ok');
    assert.equal(eventSide.requestCount, 0, '修复前该侧 requestCount=0');
  });

  it('对照（审查原场景）：entryBudgetMs=1 + 35ms 延迟夹具 + 旧接线 → 请求仍完成、attempts=0、requestCount=0', async () => {
    const clock = { now: T0 };
    const state = { calls: 0 };
    const fetchImpl = async (url) => {
      state.calls++;
      clock.now += 35; // 35ms 延迟夹具（> 1ms 预算）
      return String(url).endsWith('entrypoint.json')
        ? fakeJsonResponse({ contentUrl: ['https://notice.example.test/wuwa/zh-Hans.json'] })
        : fakeJsonResponse(eventPayload());
    };
    const { engine } = makeEngine();
    const registry = makeWuwaRegistry();
    // 修复前：runtime 只拿 fetchImpl（原生 fetch 直连），预算写在外层 transport 上却管不到。
    const runtime = await createPluginCollectionRuntime({ registry, engine, now: () => clock.now, fetchImpl, collectorFactories: wuwaCollectorFactories() });
    const transport = createNodeTransport({
      fetchImpl: async () => { throw new Error('transport.fetchRaw 不应被调用'); },
      now: () => clock.now,
      sleep: async (ms) => { clock.now += ms; },
      entryBudgetMs: 1,
    });
    const store = new InMemorySyncStore();
    const report = await syncAll({
      engine, store, transport, now: () => clock.now, targetIds: ['wuwa'], trigger: 'manual', log: () => {},
      entries: runtime.catalog, customEntries: runtime.customEntries, recordOverrides: runtime.recordOverrides,
    });

    assert.equal(state.calls, 2, '35ms 延迟夹具在 1ms 预算下仍完成（修复前的缺陷）');
    assert.equal(transport.stats.attempts, 0);
    const eventSide = report.entries.find((e) => e.gameServerId === 'wuwa').sides.find((s) => s.side === 'event');
    assert.equal(eventSide.status, 'ok');
    assert.equal(eventSide.requestCount, 0, '来源结果记为 requestCount=0（审查原文）');
    assert.deepEqual(report.counts, { ok: 2, nomatch: 0, down: 0 });
  });
});

describe('自定义采集器共用 transport：条目预算约束', () => {
  it('entryBudgetMs=20 + 35ms 延迟夹具 → event 侧 down、error 含预算语义、requestCount=1（attempts=1）', async () => {
    const clock = { now: T0 };
    const state = { calls: 0 };
    const deadline = T0 + 20;

    // 假时钟延迟夹具：每次请求推进 35ms（> 20ms 预算）；超预算就按 TimeoutError 抛（等价于
    // 真实 AbortSignal.timeout 的 abort），不用真定时器 → 完全确定性。
    const fetchImpl = async (url) => {
      state.calls++;
      clock.now += 35;
      if (clock.now > deadline) {
        throw Object.assign(new Error('simulated request timeout'), { name: 'TimeoutError' });
      }
      return String(url).endsWith('entrypoint.json')
        ? fakeJsonResponse({ contentUrl: ['https://notice.example.test/wuwa/zh-Hans.json'] })
        : fakeJsonResponse(eventPayload());
    };

    const { transport, report, store } = await runWithTransport({ entryBudgetMs: 20, fetchImpl, clock });

    assert.equal(transport.stats.attempts, 1, '超预算只记 1 次尝试');
    assert.equal(transport.stats.exhausted, 1, '预算耗尽计数 +1');
    assert.equal(state.calls, 1, '预算耗尽后不再发新请求');

    const wuwa = report.entries.find((e) => e.gameServerId === 'wuwa');
    const eventSide = wuwa.sides.find((s) => s.side === 'event');
    assert.equal(eventSide.status, 'down', '自定义来源侧必须 down（不是成功）');
    assert.equal(eventSide.itemsCount, 0);
    assert.equal(eventSide.requestCount, 1, '该侧 requestCount >= 1（预算耗尽的尝试也计入）');
    assert.equal(store.health.get('src:wuwa:event').status, 'down');
    assert.match(String(store.health.get('src:wuwa:event').error), /预算|budget/i, 'error 带预算/超时语义');
    const eventItem = store.runItems.find((i) => i.runId === report.runId && i.side === 'event');
    assert.match(String(eventItem.error), /预算|budget/i);
    assert.equal(store.rowsOf('wuwa').filter((r) => r.kind === 'event').length, 0);
    // 该条目的 core 侧（gacha，engine 桩）仍 ok → partial。
    assert.equal(wuwa.status, 'partial');
    assert.deepEqual(report.counts, { ok: 1, nomatch: 0, down: 1 });
  });

  it('同夹具、预算充足（entryBudgetMs=1000）→ event 侧 ok、attempts=2、requestCount=2', async () => {
    const clock = { now: T0 };
    const state = { calls: 0 };
    const deadline = T0 + 1000;
    const fetchImpl = async (url) => {
      state.calls++;
      clock.now += 35;
      if (clock.now > deadline) {
        throw Object.assign(new Error('simulated request timeout'), { name: 'TimeoutError' });
      }
      return String(url).endsWith('entrypoint.json')
        ? fakeJsonResponse({ contentUrl: ['https://notice.example.test/wuwa/zh-Hans.json'] })
        : fakeJsonResponse(eventPayload());
    };

    const { transport, report, store } = await runWithTransport({ entryBudgetMs: 1000, fetchImpl, clock });

    assert.equal(transport.stats.attempts, 2);
    assert.equal(state.calls, 2);
    const eventSide = report.entries.find((e) => e.gameServerId === 'wuwa').sides.find((s) => s.side === 'event');
    assert.equal(eventSide.status, 'ok');
    assert.equal(eventSide.itemsCount, 2);
    assert.equal(eventSide.requestCount, 2);
    assert.equal(store.health.get('src:wuwa:event').status, 'ok');
    assert.equal(store.rowsOf('wuwa').filter((r) => r.kind === 'event').length, 2);
  });

  it('预算耗尽只标 down、保留旧数据（先成功后超预算：旧 event 行仍在且 isStale）', async () => {
    const clock = { now: T0 };
    const { engine } = makeEngine();
    const registry = makeWuwaRegistry();
    const state = { calls: [] };
    const fetchImpl = makeWuwaFetch(state);
    const transport = createNodeTransport({ fetchImpl, now: () => clock.now, sleep: async (ms) => { clock.now += ms; }, entryBudgetMs: 1000 });
    const runtime = await createPluginCollectionRuntime({ registry, engine, now: () => clock.now, transport, collectorFactories: wuwaCollectorFactories() });
    const store = new InMemorySyncStore();
    const run = () => syncAll({
      engine, store, transport, now: () => clock.now, targetIds: ['wuwa'], trigger: 'manual', log: () => {},
      entries: runtime.catalog, customEntries: runtime.customEntries, recordOverrides: runtime.recordOverrides,
    });

    await run();
    const before = store.rowsOf('wuwa').filter((r) => r.kind === 'event');
    assert.equal(before.length, 2, '首轮预算充足：2 条 event 入库');

    // 第 2 轮：预算收紧到 20ms 的延迟夹具 → event 侧 down，旧行仍在（isStale）。
    const slowClock = { now: clock.now };
    const deadline = slowClock.now + 20;
    const slowFetch = async (url) => {
      slowClock.now += 35;
      if (slowClock.now > deadline) throw Object.assign(new Error('simulated request timeout'), { name: 'TimeoutError' });
      return String(url).endsWith('entrypoint.json')
        ? fakeJsonResponse({ contentUrl: ['https://notice.example.test/wuwa/zh-Hans.json'] })
        : fakeJsonResponse(eventPayload());
    };
    const transport2 = createNodeTransport({ fetchImpl: slowFetch, now: () => slowClock.now, sleep: async (ms) => { slowClock.now += ms; }, entryBudgetMs: 20 });
    // runtime 把 transport 实例闭包进采集器 → 第 2 轮要用新 transport 重新建 runtime。
    const runtime2 = await createPluginCollectionRuntime({ registry, engine, now: () => slowClock.now, transport: transport2, collectorFactories: wuwaCollectorFactories() });
    const report = await syncAll({
      engine, store, transport: transport2, now: () => slowClock.now, targetIds: ['wuwa'], trigger: 'manual', log: () => {},
      entries: runtime2.catalog, customEntries: runtime2.customEntries, recordOverrides: runtime2.recordOverrides,
    });

    assert.equal(report.entries.find((e) => e.gameServerId === 'wuwa').sides.find((s) => s.side === 'event').status, 'down');
    const after = store.rowsOf('wuwa').filter((r) => r.kind === 'event');
    assert.equal(after.length, 2, '预算耗不尽不得删除旧 event 行');
    assert.ok(after.every((r) => r.isStale === true), '旧 event 行标 isStale');
    assert.equal(store.health.get('src:wuwa:event').status, 'down');
  });
});

describe('自定义采集器共用 transport：fetchImpl 优先级（向后兼容）', () => {
  it('显式 options.fetchImpl 优先于 transport 派生的 fetch → 请求走 fetchImpl、transport.stats.attempts=0', async () => {
    const clock = { now: T0 };
    const state = { calls: [] };
    const fetchImpl = makeWuwaFetch(state);
    const { engine } = makeEngine();
    const registry = makeWuwaRegistry();
    let transportRawCalls = 0;
    const transport = createNodeTransport({
      fetchImpl: async () => { transportRawCalls++; throw new Error('transport.fetchRaw 不应被调用'); },
      now: () => clock.now,
      sleep: async (ms) => { clock.now += ms; },
    });

    const runtime = await createPluginCollectionRuntime({ registry, engine, now: () => clock.now, transport, fetchImpl, collectorFactories: wuwaCollectorFactories() });
    const store = new InMemorySyncStore();
    const report = await syncAll({
      engine, store, transport, now: () => clock.now, targetIds: ['wuwa'], trigger: 'manual', log: () => {},
      entries: runtime.catalog, customEntries: runtime.customEntries, recordOverrides: runtime.recordOverrides,
    });

    assert.equal(transportRawCalls, 0, 'fetchImpl 显式提供时不得走 transport.fetchRaw');
    assert.equal(transport.stats.attempts, 0);
    assert.equal(state.calls.length, 2, '请求走显式 fetchImpl（2 次）');
    const eventSide = report.entries.find((e) => e.gameServerId === 'wuwa').sides.find((s) => s.side === 'event');
    assert.equal(eventSide.status, 'ok');
    assert.equal(eventSide.requestCount, 0, '未经过 transport → requestCount 0（显式 fetchImpl 的既有口径）');
  });
});
