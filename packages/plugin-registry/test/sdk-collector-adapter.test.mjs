// P8：SDK 采集器 → plugin-registry 采集执行入口的边界适配回归。
// 样板均来自 packages/plugin-sdk（只依赖 SDK），核心只通过 createSdkCollectorFactories 接线。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PluginRegistry, createPluginCollectionRuntime, createSdkCollectorFactories, createSdkCollectorFactory } from '../src/index.ts';
import { wuwaPluginModule } from '../../plugin-sdk/examples/wuwa-plugin.ts';
import { genshinPluginModule } from '../../plugin-sdk/examples/genshin-plugin.ts';

const NOW = Date.parse('2026-11-30T00:00:00Z');

function makeRegistry() {
  const registry = new PluginRegistry();
  registry.register(wuwaPluginModule.plugin);
  registry.register(genshinPluginModule.plugin);
  return registry;
}

const engine = {
  async listGames() {
    return [
      { id: 'wuwa', name: '鸣潮·国服' },
      { id: 'genshin', name: '原神·国服' },
    ];
  },
};

function fakeFetch(url) {
  return Promise.resolve({
    ok: true,
    json: async () => String(url).endsWith('entrypoint.json')
      ? { contentUrl: ['https://example.test/notice/'] }
      : {
        game: [{
          id: '1', tag: 5, tabTitle: '限时活动',
          startTimeMs: NOW + 3600_000, endTimeMs: NOW + 86400_000,
        }],
      },
  });
}

describe('P8 SDK 采集器边界适配', () => {
  it('鸣潮样板：SDK 采集器加载为 record-override（side=event），其它 source 仍走 core', async () => {
    const runtime = await createPluginCollectionRuntime({
      registry: makeRegistry(), engine, fetchImpl: fakeFetch, now: () => NOW,
      collectorFactories: createSdkCollectorFactories(wuwaPluginModule.collectors),
    });
    assert.equal(runtime.collectorForSource('wuwa:event')?.kind, 'custom');
    assert.equal(runtime.collectorForSource('wuwa:event')?.ref, 'wuwa-event-override');
    assert.equal(runtime.collectorForSource('wuwa:gacha')?.kind, 'core');
    const ov = runtime.recordOverrides.find((o) => o.gameServerId === 'wuwa');
    assert.ok(ov);
    assert.equal(ov.side, 'event');
    const rec = await ov.refresh({ gacha: [{ title: '卡池保持' }], events: [] }, runtime.catalog.find((e) => e.gameServerId === 'wuwa'));
    assert.deepEqual(rec.gacha, [{ title: '卡池保持' }]);
    assert.equal(rec.events[0].title, '限时活动');
    assert.equal(rec.eventFail, null);
  });

  it('原神样板：无自定义 collector——source 全部走 core；不含 recordOverride / customEntry', async () => {
    const registry = new PluginRegistry();
    registry.register(genshinPluginModule.plugin);
    const runtime = await createPluginCollectionRuntime({
      registry, engine, now: () => NOW,
      collectorFactories: createSdkCollectorFactories(wuwaPluginModule.collectors),
    });
    assert.equal(runtime.recordOverrides.length, 0);
    assert.equal(runtime.customEntries.length, 0);
    assert.equal(runtime.collectorForSource('genshin:gacha')?.kind, 'core');
    assert.equal(runtime.collectorForSource('genshin:event')?.kind, 'core');
    assert.equal(runtime.catalog.length, 1);
    assert.equal(runtime.catalog[0].gameServerId, 'genshin');
  });

  it('collect 抛错 → 该侧 down（另一侧保持）；空 items → nomatch', async () => {
    const [factory] = Object.values(createSdkCollectorFactories(wuwaPluginModule.collectors));
    const ctx = { fetchImpl: async () => { throw new Error('boom'); }, now: () => NOW };
    const binding = factory(ctx);
    assert.equal(binding.kind, 'record-override');
    const rec = await binding.override.refresh({ gacha: [{ title: 'g' }], events: [] });
    assert.equal(rec.eventFail.kind, 'down');
    assert.deepEqual(rec.gacha, [{ title: 'g' }]);

    const nomatchFactory = createSdkCollectorFactories([{
      ...wuwaPluginModule.collectors[0],
      collect: async () => ({ items: [] }),
    }])['wuwa-event-override'];
    const nm = await nomatchFactory({ fetchImpl: fakeFetch, now: () => NOW });
    const rec2 = await nm.override.refresh({});
    assert.equal(rec2.eventFail.kind, 'nomatch');
  });

  it('重复 SDK collector id 应抛错（不接受半覆盖）', () => {
    assert.throws(() => createSdkCollectorFactories([wuwaPluginModule.collectors[0], wuwaPluginModule.collectors[0]]), /重复/);
  });
});

describe('P8 采集器绑定一致性校验（ref / gameServerId / side）', () => {
  const baseGenshin = genshinPluginModule.plugin;
  function cloneGenshinWithCollector(collector) {
    return {
      ...baseGenshin,
      sources: baseGenshin.sources.map((source) => source.id === 'genshin:gacha'
        ? { ...source, collector }
        : source),
    };
  }
  async function load(plugin, collectorFactories) {
    const registry = new PluginRegistry();
    registry.register(plugin);
    return createPluginCollectionRuntime({
      registry, engine, now: () => NOW, fetchImpl: fakeFetch, collectorFactories,
    });
  }

  it('审查复现：原神 gacha 来源绑定到星穹铁道/活动侧 SDK 采集器 → 拒绝装配', async () => {
    const plugin = cloneGenshinWithCollector({ kind: 'custom', ref: 'wuwa-event-override' });
    const factories = createSdkCollectorFactories(wuwaPluginModule.collectors);
    await assert.rejects(
      () => load(plugin, factories),
      (error) => {
        assert.equal(error.code, 'COLLECTOR_BINDING_MISMATCH');
        assert.equal(error.sourceKey, 'genshin:gacha');
        assert.equal(error.expected.gameServerId, 'genshin');
        assert.equal(error.expected.side, 'gacha');
        assert.ok(error.mismatches.some((m) => m.includes('gameServerId')));
        assert.ok(error.mismatches.some((m) => m.includes('side')));
        return true;
      },
    );
  });

  it('仅 side 不一致：同区服同 ref 但声明为 event 的采集器绑到 gacha 来源 → 拒绝', async () => {
    const def = {
      id: 'genshin-gacha-wrong-side', gameServerId: 'genshin', side: 'event',
      collect: async () => ({ items: [] }),
    };
    const plugin = cloneGenshinWithCollector({ kind: 'custom', ref: def.id });
    await assert.rejects(
      () => load(plugin, createSdkCollectorFactories([def])),
      (error) => error.code === 'COLLECTOR_BINDING_MISMATCH'
        && error.mismatches.length === 1 && error.mismatches[0].includes('side'),
    );
  });

  it('仅 gameServerId 不一致：声明为其他区服的采集器绑到本区服来源 → 拒绝', async () => {
    const def = {
      id: 'other-server-gacha', gameServerId: 'hsr', side: 'gacha',
      collect: async () => ({ items: [] }),
    };
    const plugin = cloneGenshinWithCollector({ kind: 'custom', ref: def.id });
    await assert.rejects(
      () => load(plugin, createSdkCollectorFactories([def])),
      (error) => error.code === 'COLLECTOR_BINDING_MISMATCH'
        && error.mismatches.length === 1 && error.mismatches[0].includes('gameServerId'),
    );
  });

  it('仅 ref 不一致：工厂元数据 ref 与 source collector.ref 不同 → 拒绝', async () => {
    const def = {
      id: 'genshin-gacha-override', gameServerId: 'genshin', side: 'gacha',
      collect: async () => ({ items: [] }),
    };
    // 故意把元数据 ref=genshin-gacha-override 的工厂挂在另一个 ref 键下。
    const factory = createSdkCollectorFactory(def);
    const plugin = cloneGenshinWithCollector({ kind: 'custom', ref: 'genshin:gacha' });
    await assert.rejects(
      () => load(plugin, { 'genshin:gacha': factory }),
      (error) => error.code === 'COLLECTOR_BINDING_MISMATCH'
        && error.mismatches.length === 1 && error.mismatches[0].includes('ref'),
    );
  });
});

describe('P8 旧式工厂无 binding 元数据时也要校验实际返回值', () => {
  const baseGenshin = genshinPluginModule.plugin;
  function genshinWithCustomRef(ref) {
    return {
      ...baseGenshin,
      sources: baseGenshin.sources.map((source) => source.id === 'genshin:gacha'
        ? { ...source, collector: { kind: 'custom', ref } }
        : source),
    };
  }
  function genshinOnlyGachaRef(ref) {
    return {
      ...baseGenshin,
      sources: baseGenshin.sources
        .filter((source) => source.id === 'genshin:gacha')
        .map((source) => ({ ...source, collector: { kind: 'custom', ref } })),
    };
  }
  function runtimeFor(collectorFactories, plugin = genshinWithCustomRef('legacy-genshin-gacha')) {
    const registry = new PluginRegistry();
    registry.register(plugin);
    return createPluginCollectionRuntime({
      registry, engine, now: () => NOW, fetchImpl: fakeFetch, collectorFactories,
    });
  }
  const legacyFactory = (override) => () => ({ kind: 'record-override', override });

  it('旧式工厂返回其他区服/其他侧 → 拒绝装配（无 metadata 也拦截）', async () => {
    const factory = legacyFactory({
      gameServerId: 'hsr', side: 'event',
      refresh: async (rec) => rec,
    });
    await assert.rejects(
      () => runtimeFor({ 'legacy-genshin-gacha': factory }),
      (error) => {
        assert.equal(error.code, 'COLLECTOR_BINDING_MISMATCH');
        assert.ok(error.mismatches.some((m) => m.includes('gameServerId')));
        assert.ok(error.mismatches.some((m) => m.includes('side')));
        return true;
      },
    );
  });

  it('旧式工厂只错 side（同区服）→ 拒绝装配', async () => {
    const factory = legacyFactory({
      gameServerId: 'genshin', side: 'event',
      refresh: async (rec) => rec,
    });
    await assert.rejects(
      () => runtimeFor({ 'legacy-genshin-gacha': factory }),
      (error) => error.code === 'COLLECTOR_BINDING_MISMATCH'
        && error.mismatches.some((m) => m.includes('side')),
    );
  });

  it('旧式单侧工厂返回正确区服/侧（ref 只覆盖 gacha）→ 放行', async () => {
    const factory = legacyFactory({
      gameServerId: 'genshin', side: 'gacha',
      refresh: async (rec) => rec,
    });
    const runtime = await runtimeFor({ 'legacy-genshin-gacha': factory }, genshinOnlyGachaRef('legacy-genshin-gacha'));
    assert.equal(runtime.recordOverrides.length, 1);
    assert.equal(runtime.recordOverrides[0].gameServerId, 'genshin');
    assert.equal(runtime.recordOverrides[0].side, 'gacha');
  });

  it('旧式工厂不声明 side、仅绑定单独的 gacha 来源 → 拒绝（不允许隐式整区服）', async () => {
    const factory = legacyFactory({
      gameServerId: 'genshin',
      refresh: async (rec) => rec,
    });
    await assert.rejects(
      () => runtimeFor({ 'legacy-genshin-gacha': factory }, genshinOnlyGachaRef('legacy-genshin-gacha')),
      (error) => error.code === 'COLLECTOR_BINDING_MISMATCH'
        && error.mismatches.some((m) => m.includes('coverage')),
    );
  });

  it('旧式整区服工厂声明 coverage:"all" 但仅绑定 gacha 来源 → 拒绝', async () => {
    const factory = legacyFactory({
      gameServerId: 'genshin', coverage: 'all',
      refresh: async (rec) => rec,
    });
    await assert.rejects(
      () => runtimeFor({ 'legacy-genshin-gacha': factory }),
      (error) => error.code === 'COLLECTOR_BINDING_MISMATCH'
        && error.mismatches.some((m) => m.includes('未覆盖来源侧')),
    );
  });

  it('旧式整区服工厂声明 coverage:"all" 且覆盖 gacha+event → 放行', async () => {
    const factory = legacyFactory({
      gameServerId: 'genshin', coverage: 'all',
      refresh: async (rec) => rec,
    });
    const plugin = {
      ...baseGenshin,
      sources: baseGenshin.sources.map((source) => ({ ...source, collector: { kind: 'custom', ref: 'legacy-all' } })),
    };
    const runtime = await runtimeFor({ 'legacy-all': factory }, plugin);
    assert.equal(runtime.recordOverrides.length, 1);
    assert.equal(runtime.recordOverrides[0].gameServerId, 'genshin');
    assert.equal(runtime.recordOverrides[0].side, undefined);
    assert.equal(runtime.recordOverrides[0].coverage, 'all');
  });

  it('旧式 custom-entry provider 的 entry.gameServerId 错误 → 拒绝装配', async () => {
    const provider = {
      entry: { gameServerId: 'hsr', gameId: 'hsr', gameName: '星穹铁道', serverLabel: '国服', serverCode: 'cn', timezone: 'Asia/Shanghai', coreEntryId: 'hsr', sources: [] },
      refresh: async () => ({ gacha: [], events: [] }),
    };
    const factory = () => ({ kind: 'custom-entry', provider });
    // custom-entry 必须覆盖整区服（所有 source 同一个 ref），否则会先触发“不能混用”保护。
    const plugin = {
      ...baseGenshin,
      sources: baseGenshin.sources.map((source) => ({ ...source, collector: { kind: 'custom', ref: 'legacy-genshin-gacha' } })),
    };
    const registry = new PluginRegistry();
    registry.register(plugin);
    await assert.rejects(
      () => createPluginCollectionRuntime({
        registry, engine, now: () => NOW, fetchImpl: fakeFetch,
        collectorFactories: { 'legacy-genshin-gacha': factory },
      }),
      (error) => error.code === 'COLLECTOR_BINDING_MISMATCH'
        && error.mismatches.some((m) => m.includes('gameServerId')),
    );
  });
});
