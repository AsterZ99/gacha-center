import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ContractVersionError,
  DuplicatePluginError,
  DuplicateServerError,
  DuplicateSourceError,
  InvalidPluginError,
  InvalidTimezoneError,
  PLUGIN_CONTRACT_VERSION,
  PluginRegistry,
  UnknownServerError,
  UnknownServerReferenceError,
  isIanaTimezone,
} from '../src/index.ts';

const CONTRACT = PLUGIN_CONTRACT_VERSION;

function plugin(overrides = {}) {
  return {
    id: 'p1',
    contractVersion: CONTRACT,
    games: [{ id: 'g1', title: '游戏一' }],
    servers: [{ id: 's1', gameId: 'g1', regionLabel: '国服', timezone: 'Asia/Shanghai' }],
    sources: [{ id: 'a', serverId: 's1', kind: 'official', trust: 'official', label: '官方公告' }],
    ...overrides,
  };
}

describe('contract / plugin registry 校验', () => {
  it('拒绝契约版本不符，且不落半成品', () => {
    const registry = new PluginRegistry();
    assert.throws(
      () => registry.register(plugin({ id: 'bad', contractVersion: CONTRACT + 1 })),
      (err) => err instanceof ContractVersionError && err.code === 'CONTRACT_VERSION_MISMATCH',
    );
    assert.equal(registry.listPlugins().length, 0);
    assert.equal(registry.listServers().length, 0);
  });

  it('拒绝重复 plugin id，且不覆盖已有插件', () => {
    const registry = new PluginRegistry();
    registry.register(plugin());
    assert.throws(
      () => registry.register(plugin({ sources: [{ id: 'b', serverId: 's1', kind: 'gacha', trust: 'official', label: 'x' }] })),
      (err) => err instanceof DuplicatePluginError && err.code === 'DUPLICATE_PLUGIN',
    );
    assert.equal(registry.listPlugins().length, 1);
    assert.deepEqual(registry.listSources().map((s) => s.id), ['a']);
  });

  it('拒绝跨插件的重复 server id，且保留先注册者', () => {
    const registry = new PluginRegistry();
    registry.register(plugin({ id: 'first' }));
    assert.throws(
      () => registry.register(plugin({ id: 'second', sources: [] })),
      (err) => err instanceof DuplicateServerError && err.code === 'DUPLICATE_SERVER' && err.details.ownerPluginId === 'first',
    );
    assert.equal(registry.getServer('s1')?.pluginId, 'first');
    assert.equal(registry.listPlugins().length, 1);
  });

  it('拒绝同一插件内部重复 server id', () => {
    const registry = new PluginRegistry();
    const dup = plugin({
      servers: [
        { id: 's1', gameId: 'g1', regionLabel: '国服', timezone: 'Asia/Shanghai' },
        { id: 's1', gameId: 'g1', regionLabel: '国服', timezone: 'Asia/Shanghai' },
      ],
    });
    assert.throws(() => registry.register(dup), DuplicateServerError);
    assert.equal(registry.listPlugins().length, 0);
  });

  it('拒绝内部重复 source id 与非法结构', () => {
    const registry = new PluginRegistry();
    const dupSource = plugin({
      sources: [
        { id: 'a', serverId: 's1', kind: 'official', trust: 'official', label: 'a' },
        { id: 'a', serverId: 's1', kind: 'gacha', trust: 'official', label: 'a' },
      ],
    });
    assert.throws(() => registry.register(dupSource), DuplicateSourceError);
    assert.throws(() => registry.register(plugin({ id: 'no-games', games: undefined })), InvalidPluginError);
    assert.throws(() => registry.register(plugin({ id: 'dup-game', games: [{ id: 'g1', title: 'x' }, { id: 'g1', title: 'y' }] })), InvalidPluginError);
    assert.equal(registry.listPlugins().length, 0);
  });

  it('拒绝 source 引用不存在的 server', () => {
    const registry = new PluginRegistry();
    assert.throws(
      () => registry.register(plugin({ sources: [{ id: 'a', serverId: 'ghost', kind: 'official', trust: 'official', label: 'x' }] })),
      (err) => err instanceof UnknownServerReferenceError && err.code === 'UNKNOWN_SERVER_REFERENCE',
    );
    assert.equal(registry.listPlugins().length, 0);
  });

  it('拒绝非法 IANA 时区', () => {
    const registry = new PluginRegistry();
    for (const timezone of ['Asia/Shanghai+8', 'Mars/Olympus', '', 'not-a-zone']) {
      assert.throws(
        () => registry.register(plugin({ id: `tz-${timezone}`, servers: [{ id: 's1', gameId: 'g1', regionLabel: 'x', timezone }] })),
        (err) => err instanceof InvalidTimezoneError && err.code === 'INVALID_TIMEZONE',
      );
    }
    assert.equal(registry.listPlugins().length, 0);
  });

  it('isIanaTimezone 只接受可识别的 IANA 名称', () => {
    assert.equal(isIanaTimezone('Asia/Shanghai'), true);
    assert.equal(isIanaTimezone('Asia/Tokyo'), true);
    assert.equal(isIanaTimezone('UTC'), true);
    assert.equal(isIanaTimezone('Asia/Shanghai+8'), false);
    assert.equal(isIanaTimezone(''), false);
    assert.equal(isIanaTimezone('nonsense'), false);
  });

  it('接受周期任务 / 月卡 / 主题 / 采集器声明', () => {
    const registry = new PluginRegistry();
    registry.register(plugin({
      recurringTasks: [{ id: 'weekly-boss', label: '周本', cadence: 'weekly', reminderOffsetsMinutes: [60] }],
      monthlyCards: [{ id: 'monthly', label: '月卡', durationDays: 30, renewBeforeDays: 3 }],
      theme: { brandColor: '#3366ff', iconUrl: 'https://example.test/icon.png', crop: { x: 0, y: 0, width: 1, height: 0.5 } },
      collector: { kind: 'custom', ref: 'demo' },
    }));
    const stored = registry.getPlugin('p1');
    assert.equal(stored?.monthlyCards?.[0].durationDays, 30);
    assert.equal(stored?.theme?.brandColor, '#3366ff');
    assert.equal(stored?.collector?.ref, 'demo');
  });
});

describe('采集范围解析', () => {
  function multiServerRegistry() {
    const registry = new PluginRegistry();
    registry.register({
      id: 'multi',
      contractVersion: CONTRACT,
      games: [
        { id: 'g1', title: '游戏一' },
        { id: 'g2', title: '游戏二' },
      ],
      servers: [
        { id: 'cn', gameId: 'g1', regionLabel: '国服', timezone: 'Asia/Shanghai' },
        { id: 'jp', gameId: 'g2', regionLabel: '日服', timezone: 'Asia/Tokyo' },
      ],
      sources: [
        { id: 'cn:official', serverId: 'cn', kind: 'official', trust: 'official', label: '官方公告' },
        { id: 'cn:gacha', serverId: 'cn', kind: 'gacha', trust: 'community', label: 'BWiki', dateOnly: true },
        { id: 'jp:wiki', serverId: 'jp', kind: 'wiki', trust: 'community', label: 'GameKee' },
      ],
    });
    return registry;
  }

  it('resolveCollectionPlan 按区服映射归属插件与来源', () => {
    const registry = multiServerRegistry();
    const plan = registry.resolveCollectionPlan({ serverIds: ['cn', 'jp'] });
    assert.equal(plan.length, 2);
    assert.deepEqual(plan[0], {
      serverId: 'cn',
      pluginId: 'multi',
      sources: [
        { id: 'cn:official', serverId: 'cn', kind: 'official', trust: 'official', label: '官方公告' },
        { id: 'cn:gacha', serverId: 'cn', kind: 'gacha', trust: 'community', label: 'BWiki', dateOnly: true },
      ],
    });
    assert.deepEqual(plan[1].sources.map((s) => s.id), ['jp:wiki']);
  });

  it('未知 serverId 抛 UnknownServerError，不返回部分计划', () => {
    const registry = multiServerRegistry();
    assert.throws(
      () => registry.resolveCollectionPlan({ serverIds: ['cn', 'ghost'] }),
      (err) => err instanceof UnknownServerError && err.code === 'UNKNOWN_SERVER' && err.details.serverId === 'ghost',
    );
  });

  it('gaps 返回缺失的 server 集合', () => {
    const registry = multiServerRegistry();
    const missing = registry.gaps({ requiredServerIds: ['cn', 'ghost-a', 'ghost-b'] });
    assert.ok(missing instanceof Set);
    assert.equal(missing.size, 2);
    assert.equal(missing.has('ghost-a'), true);
    assert.equal(missing.has('ghost-b'), true);
    assert.equal(missing.has('cn'), false);
  });

  it('listServers / listSources / getServer 反映真实注册内容', () => {
    const registry = multiServerRegistry();
    assert.deepEqual(registry.listServers().map((s) => `${s.id}@${s.timezone}`).sort(), ['cn@Asia/Shanghai', 'jp@Asia/Tokyo']);
    assert.equal(registry.listSources('jp').length, 1);
    assert.equal(registry.listSources().length, 3);
    assert.equal(registry.getServer('cn')?.gameId, 'g1');
    assert.equal(registry.getServer('nope'), undefined);
  });
});
