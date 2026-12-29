// 统一插件采集执行入口（collection-runtime）回归。
//
// P10：不再依赖旧 first-party / compat 插件实现。以下用**测试内 fixture 注册表**覆盖：
//   1. catalog 由注册表声明派生（gameName 沿用旧 buildCatalog 的 summary.name 公式）；
//   2. 来源级 collector 归属与 customEntries / recordOverrides 装配（用注入的 collectorFactories）；
//   3. 未知 collector ref / 非法来源 suffix 的失败路径；
//   4. runtime.serverIds 与 catalog 顺序一致，也与 pluginCatalog 同一份注册表同源；
//   5. 生产入口（index / sync-once / plugin-runtime）都走统一 runtime。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  PLUGIN_CONTRACT_VERSION,
  PluginRegistry,
  createPluginCollectionRuntime,
  pluginCatalog,
} from '../src/index.ts';

const CONTRACT = PLUGIN_CONTRACT_VERSION;

const emptyEngine = { listGames: async () => [] };

/** 构造最小可用 provider entry（整区服 custom-entry 需覆盖本区服全部来源侧）。 */
function bstarProviderEntry() {
  return {
    gameServerId: 'bstar-cn',
    gameId: 'bstar',
    gameName: '蓝色星原：旅谣',
    serverLabel: '国服',
    serverCode: 'cn',
    timezone: 'Asia/Shanghai',
    coreEntryId: 'bstar-cn',
    sources: [
      { side: 'gacha', sourceKey: 'bstar-cn:gacha', label: '官网', url: null, trust: 'official' },
      { side: 'event', sourceKey: 'bstar-cn:event', label: '官网', url: null, trust: 'official' },
    ],
  };
}

/** 一个含 core + 自定义来源的注册表（wuwa/hl/bstar），用于装配测试。 */
function customCollectorRegistry() {
  const registry = new PluginRegistry();
  registry.register({
    id: 'wuwa',
    contractVersion: CONTRACT,
    games: [{ id: 'wuwa', title: '鸣潮' }],
    servers: [{ id: 'wuwa', gameId: 'wuwa', regionLabel: '国服', timezone: 'Asia/Shanghai' }],
    sources: [
      { id: 'wuwa:gacha', serverId: 'wuwa', kind: 'gacha', trust: 'official', label: '官方公告', collector: { kind: 'core', ref: 'gacha-calendar-core' } },
      { id: 'wuwa:event', serverId: 'wuwa', kind: 'official', trust: 'official', label: '官方公告', collector: { kind: 'custom', ref: 'wuwa-event-override' } },
    ],
  });
  registry.register({
    id: 'hl',
    contractVersion: CONTRACT,
    games: [{ id: 'hl', title: '碧蓝航线' }],
    servers: [{ id: 'hl', gameId: 'hl', regionLabel: '国服', timezone: 'Asia/Shanghai' }],
    sources: [
      { id: 'hl:event', serverId: 'hl', kind: 'official', trust: 'official', label: '官网公告' },
      { id: 'hl:gacha', serverId: 'hl', kind: 'gacha', trust: 'community', label: 'BWiki', dateOnly: true, collector: { kind: 'custom', ref: 'hl-gacha-override' } },
    ],
  });
  registry.register({
    id: 'bstar',
    contractVersion: CONTRACT,
    games: [{ id: 'bstar', title: '蓝色星原：旅谣' }],
    servers: [{ id: 'bstar-cn', gameId: 'bstar', regionLabel: '国服', timezone: 'Asia/Shanghai' }],
    sources: [
      { id: 'bstar-cn:gacha', serverId: 'bstar-cn', kind: 'gacha', trust: 'official', label: '官网', collector: { kind: 'custom', ref: 'custom-bstar' } },
      { id: 'bstar-cn:event', serverId: 'bstar-cn', kind: 'official', trust: 'official', label: '官网', collector: { kind: 'custom', ref: 'custom-bstar' } },
    ],
  });
  return registry;
}

const wuwaOverride = { gameServerId: 'wuwa', side: 'event', refresh: async (rec) => rec };
const hlOverride = { gameServerId: 'hl', side: 'gacha', refresh: async (rec) => rec };

function customCollectorFactories() {
  return {
    'custom-bstar': () => ({ kind: 'custom-entry', provider: { entry: bstarProviderEntry(), refresh: async () => ({}) } }),
    'wuwa-event-override': () => ({ kind: 'record-override', override: wuwaOverride }),
    'hl-gacha-override': () => ({ kind: 'record-override', override: hlOverride }),
  };
}

async function buildRuntime(extra = {}) {
  const registry = customCollectorRegistry();
  const { collectorFactories, ...rest } = extra;
  const runtime = await createPluginCollectionRuntime({
    registry,
    engine: emptyEngine,
    collectorFactories: { ...customCollectorFactories(), ...(collectorFactories ?? {}) },
    ...rest,
  });
  return { registry, runtime };
}

describe('collection-runtime：catalog 由注册表声明派生（gameName 用旧 buildCatalog 公式）', () => {
  it('summary.name 去区服后缀；summary 缺失回退插件 games[].title；iconUrl 来自 summary', async () => {
    const registry = new PluginRegistry();
    registry.register({
      id: 'uma',
      contractVersion: CONTRACT,
      games: [{ id: 'uma', title: '赛马娘' }],
      servers: [
        { id: 'uma-cn', gameId: 'uma', regionLabel: '国服', timezone: 'Asia/Shanghai' },
        { id: 'uma-tw', gameId: 'uma', regionLabel: '台服', timezone: 'Asia/Taipei' },
        { id: 'uma-kr', gameId: 'uma', regionLabel: '韩服', timezone: 'Asia/Seoul' },
      ],
      sources: [
        { id: 'uma-cn:gacha', serverId: 'uma-cn', kind: 'gacha', trust: 'official', label: '官方公告' },
        { id: 'uma-tw:gacha', serverId: 'uma-tw', kind: 'gacha', trust: 'official', label: '官方公告' },
        { id: 'uma-kr:gacha', serverId: 'uma-kr', kind: 'gacha', trust: 'official', label: '官方公告' },
      ],
    });
    const summaries = [
      { id: 'uma-cn', name: '闪耀！优俊少女', icon: 'https://example.test/icons/uma-cn.png' },
      { id: 'uma-tw', name: '赛马娘·繁中服' },
      // uma-kr 缺 summary → 回退 games[].title
    ];
    const runtime = await createPluginCollectionRuntime({ registry, engine: { listGames: async () => summaries } });
    const byId = new Map(runtime.catalog.map((entry) => [entry.gameServerId, entry]));
    assert.equal(byId.get('uma-cn')?.gameName, '闪耀！优俊少女');
    assert.equal(byId.get('uma-tw')?.gameName, '赛马娘·繁中服', '「繁中服」不在剥离后缀内，保持原样');
    assert.equal(byId.get('uma-kr')?.gameName, '赛马娘', 'summary 缺失 → 插件 games[].title');
    assert.equal(byId.get('uma-cn')?.serverCode, 'cn');
    assert.equal(byId.get('uma-tw')?.serverCode, 'tw');
    assert.equal(byId.get('uma-kr')?.serverCode, 'kr');
    assert.equal(byId.get('uma-kr')?.timezone, 'Asia/Seoul');
    assert.equal(byId.get('uma-cn')?.coreEntryId, 'uma-cn');
    assert.equal(byId.get('uma-cn')?.iconUrl, 'https://example.test/icons/uma-cn.png');
    assert.equal(byId.get('uma-tw')?.iconUrl, null, 'summary 存在但无 icon → iconUrl=null');
    assert.equal('iconUrl' in byId.get('uma-kr'), false, 'summary 缺失时不带 iconUrl 字段');
  });
});

describe('collection-runtime：来源级 collector 归属与装配', () => {
  it('每个来源解析到正确 ref；core 归一为 gacha-calendar-core', async () => {
    const { runtime } = await buildRuntime();
    const expected = {
      'wuwa:gacha': 'gacha-calendar-core',
      'wuwa:event': 'wuwa-event-override',
      'hl:event': 'gacha-calendar-core',
      'hl:gacha': 'hl-gacha-override',
      'bstar-cn:gacha': 'custom-bstar',
      'bstar-cn:event': 'custom-bstar',
    };
    for (const [sourceKey, ref] of Object.entries(expected)) {
      assert.equal(runtime.collectorRefs.get(sourceKey), ref, `${sourceKey} → ${ref}`);
    }
    assert.deepEqual(runtime.collectorForSource('wuwa:event'), { kind: 'custom', ref: 'wuwa-event-override' });
    assert.deepEqual(runtime.collectorForSource('wuwa:gacha'), { kind: 'core', ref: 'gacha-calendar-core' });
    assert.equal(runtime.collectorForSource('no:such'), undefined);
    assert.equal(runtime.sourceCollectors.get('hl:gacha')?.ref, 'hl-gacha-override');
  });

  it('来源级 collector 来自注册表声明', () => {
    const registry = customCollectorRegistry();
    const of = (serverId, sourceId) => registry.listSources(serverId).find((s) => s.id === sourceId)?.collector;
    assert.equal(of('wuwa', 'wuwa:gacha')?.ref, 'gacha-calendar-core');
    assert.equal(of('wuwa', 'wuwa:event')?.ref, 'wuwa-event-override');
    assert.equal(of('hl', 'hl:event'), undefined, 'core 来源可缺省 collector（运行时回退 core）');
    assert.equal(of('hl', 'hl:gacha')?.ref, 'hl-gacha-override');
    assert.equal(of('bstar-cn', 'bstar-cn:gacha')?.ref, 'custom-bstar');
  });

  it('customEntries 仅含 1 个 bstar 整区服 provider；recordOverrides 含 wuwa / hl 各一', async () => {
    const { runtime } = await buildRuntime();
    assert.equal(runtime.customEntries.length, 1);
    assert.equal(runtime.customEntries[0].entry.gameServerId, 'bstar-cn');
    assert.equal(typeof runtime.customEntries[0].refresh, 'function');

    assert.equal(runtime.recordOverrides.length, 2);
    const byServer = new Map(runtime.recordOverrides.map((o) => [o.gameServerId, o]));
    assert.deepEqual([...byServer.keys()].sort(), ['hl', 'wuwa']);
    assert.equal(byServer.get('wuwa')?.side, 'event');
    assert.equal(byServer.get('hl')?.side, 'gacha');
  });

  it('collectorFactories 可覆盖默认工厂（custom-bstar → none）', async () => {
    const { runtime } = await buildRuntime({ collectorFactories: { 'custom-bstar': () => ({ kind: 'none' }) } });
    assert.equal(runtime.customEntries.length, 0);
    assert.equal(runtime.recordOverrides.length, 2);
  });

  it('collectorFactories 可扩展自定义 ref（record-override 生效）', async () => {
    const registry = new PluginRegistry();
    registry.register({
      id: 'ghost',
      contractVersion: CONTRACT,
      games: [{ id: 'ghost', title: '幽灵' }],
      servers: [{ id: 'ghost-cn', gameId: 'ghost', regionLabel: '国服', timezone: 'Asia/Shanghai' }],
      sources: [{
        id: 'ghost-cn:event', serverId: 'ghost-cn', kind: 'official', trust: 'official', label: '官方公告',
        collector: { kind: 'custom', ref: 'custom-demo' },
      }],
    });
    const demoOverride = { gameServerId: 'ghost-cn', side: 'event', refresh: async (rec) => rec };
    const runtime = await createPluginCollectionRuntime({
      registry,
      engine: emptyEngine,
      collectorFactories: { 'custom-demo': () => ({ kind: 'record-override', override: demoOverride }) },
    });
    assert.equal(runtime.recordOverrides.length, 1);
    assert.equal(runtime.recordOverrides[0], demoOverride);
    assert.equal(runtime.collectorRefs.get('ghost-cn:event'), 'custom-demo');
  });
});

describe('collection-runtime：失败路径', () => {
  it('未知 collector ref 抛 UnknownCollectorError（带 ref 与 sourceKey）', async () => {
    const registry = new PluginRegistry();
    registry.register({
      id: 'ghost',
      contractVersion: CONTRACT,
      games: [{ id: 'ghost', title: '幽灵' }],
      servers: [{ id: 'ghost-cn', gameId: 'ghost', regionLabel: '国服', timezone: 'Asia/Shanghai' }],
      sources: [{
        id: 'ghost-cn:event', serverId: 'ghost-cn', kind: 'official', trust: 'official', label: '官方公告',
        collector: { kind: 'custom', ref: 'no-such-collector' },
      }],
    });
    await assert.rejects(
      () => createPluginCollectionRuntime({ registry, engine: emptyEngine }),
      (err) => err.code === 'UNKNOWN_COLLECTOR' && err.ref === 'no-such-collector' && err.sourceKey === 'ghost-cn:event',
    );
  });

  it('来源 id 不以 :gacha / :event 结尾 → 抛 InvalidSourceSideError', async () => {
    const registry = new PluginRegistry();
    registry.register({
      id: 'bad-side',
      contractVersion: CONTRACT,
      games: [{ id: 'ghost', title: '幽灵' }],
      servers: [{ id: 'ghost-cn', gameId: 'ghost', regionLabel: '国服', timezone: 'Asia/Shanghai' }],
      sources: [{ id: 'ghost-cn:official', serverId: 'ghost-cn', kind: 'official', trust: 'official', label: '官方公告' }],
    });
    await assert.rejects(
      () => createPluginCollectionRuntime({ registry, engine: emptyEngine }),
      (err) => err.code === 'INVALID_SOURCE_SIDE' && err.sourceKey === 'ghost-cn:official',
    );
  });
});

describe('collection-runtime：与 /api/v1/plugins 同一份注册表', () => {
  it('runtime.serverIds 与 catalog 顺序一致，也与 pluginCatalog 的区服集合一致', async () => {
    const { registry, runtime } = await buildRuntime();
    assert.deepEqual(runtime.serverIds, runtime.catalog.map((e) => e.gameServerId));
    const snapshot = pluginCatalog(registry);
    assert.deepEqual([...runtime.serverIds].sort(), snapshot.servers.map((s) => s.id).sort());
    assert.deepEqual([...new Set(runtime.catalog.map((e) => e.gameId))].sort(), snapshot.games.map((g) => g.id).sort());
  });

  it('生产与手动两条入口都走统一 runtime（P9/P10 由 plugin-runtime 统一装配）', () => {
    const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
    const index = read('../../../apps/server/src/index.ts');
    const pluginRuntime = read('../../../apps/server/src/plugin-runtime.ts');
    const syncOnce = read('../../../scripts/sync-once.ts');
    for (const source of [index, syncOnce]) assert.match(source, /buildPluginRuntime/);
    assert.match(pluginRuntime, /createPluginCollectionRuntime/);
    assert.match(pluginRuntime, /createPluginCollectionRuntime\(\{/);
    assert.match(pluginRuntime, /transport: options\.transport/);
    assert.match(pluginRuntime, /createOfficialRegistry/);
    for (const source of [index, pluginRuntime, syncOnce]) {
      assert.doesNotMatch(source, /buildCatalog/);
      assert.doesNotMatch(source, /createBstarProvider/);
      assert.doesNotMatch(source, /createSyncRecordOverrides/);
    }
    for (const source of [index, syncOnce]) {
      assert.match(source, /runtime\.catalog/);
      assert.match(source, /runtime\.customEntries/);
      assert.match(source, /runtime\.recordOverrides/);
    }
  });
});
