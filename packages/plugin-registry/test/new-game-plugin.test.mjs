// 「新增一款游戏时，只提交插件及其测试」验收（P4）。
//
// 在测试里**只新增**一个假游戏插件（id `demo-game`、区服 `demo-cn`、两侧来源、config、theme），
// 注册到 PluginRegistry，验证平台各面无需任何硬编码分支即可识别它：
//   · 设置页：pluginCatalog.registry 的 plugins 快照带出 config / theme / 来源；
//   · 游戏详情：pluginCatalog.games / servers 含该游戏与区服（serverIds 聚合）；
//   · 采集健康：createPluginCollectionRuntime + syncAll 能跑通并把来源 health 写进 InMemorySyncStore；
//   · Hermes 查询：serverId 进入 syncAll targetIds，store.events 的 gameServerId 可按它查到；
//   · 平台源码里不存在针对 demo-game 的硬编码分支（grep 式断言）。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InMemorySyncStore, syncAll } from '@gacha-center/calendar-adapter';
import {
  PLUGIN_CONTRACT_VERSION,
  PluginRegistry,
  createPluginCollectionRuntime,
  pluginCatalog,
  toSyncTargets,
} from '../src/index.ts';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const T0 = Date.parse('2026-11-30T08:00:00+08:00');

/** 只在测试里新增的假游戏插件：不改平台源码，只提交这一份声明。 */
function demoGamePlugin() {
  return {
    id: 'demo-game',
    contractVersion: PLUGIN_CONTRACT_VERSION,
    games: [{ id: 'demo-game', title: '示例游戏', aliases: ['Demo Game'] }],
    servers: [{ id: 'demo-cn', gameId: 'demo-game', regionLabel: '国服', timezone: 'Asia/Shanghai' }],
    sources: [
      { id: 'demo-cn:gacha', serverId: 'demo-cn', kind: 'gacha', trust: 'official', label: '官方公告' },
      { id: 'demo-cn:event', serverId: 'demo-cn', kind: 'official', trust: 'official', label: '官方公告' },
    ],
    config: [
      { id: 'source:demo-cn:gacha', label: '采集卡池公告', type: 'boolean', defaultValue: true, description: '服务端偏好并参与采集过滤' },
      { id: 'source:demo-cn:event', label: '采集活动公告', type: 'boolean', defaultValue: true, description: '服务端偏好并参与采集过滤' },
      {
        id: 'recurring-preset',
        label: '周期任务预设',
        type: 'select',
        defaultValue: 'demo-default',
        options: [{ value: 'demo-default', label: '默认' }],
      },
    ],
    theme: {
      brandColor: '#123456',
      iconUrl: '/api/v1/plugin-assets/wuwa/game-icons/wuwa.png',
      backgroundUrl: '/api/v1/plugin-assets/wuwa/game-themes/wuwa.jpg',
      crop: { x: 0, y: 0.1, width: 1, height: 0.8 },
    },
    recurringTasks: [{ id: 'demo-daily', label: '每日任务', cadence: 'daily' }],
    monthlyCards: [{ id: 'demo-monthly', label: '月卡（30 天）', durationDays: 30 }],
  };
}

function demoEngine() {
  const state = { refreshCalls: 0 };
  return {
    state,
    engine: {
      async listGames() {
        return [{ id: 'demo-cn', name: '示例游戏', icon: 'https://example.test/icons/demo.png' }];
      },
      async refresh() {
        state.refreshCalls++;
        return {
          schemaVersion: 1,
          refreshedAt: 0,
          games: {
            'demo-cn': {
              gacha: [{
                title: '限定卡池「示例」',
                startTs: Date.parse('2026-11-20T10:00:00+08:00'),
                endTs: Date.parse('2026-12-03T09:59:00+08:00'),
                tz: 'Asia/Shanghai',
                raw: '2026/11/20 10:00 ~ 2026/12/03 09:59',
              }],
              events: [{
                title: '版本活动「示例」',
                startTs: Date.parse('2026-11-25T10:00:00+08:00'),
                endTs: Date.parse('2026-12-10T03:59:00+08:00'),
                tz: 'Asia/Shanghai',
                raw: '2026/11/25 10:00 ~ 2026/12/10 03:59',
              }],
              gachaFail: null,
              eventFail: null,
            },
          },
        };
      },
    },
  };
}

describe('新增游戏只加插件：设置页 / 游戏详情', () => {
  it('pluginCatalog 的 plugins 快照包含 config / theme / 来源，无需平台改动', () => {
    const registry = new PluginRegistry();
    registry.register(demoGamePlugin());

    const snapshot = pluginCatalog(registry);
    const entry = snapshot.plugins.find((p) => p.id === 'demo-game');
    assert.ok(entry, 'plugins 快照应含新插件');
    assert.deepEqual(entry.games.map((g) => g.id), ['demo-game']);
    assert.deepEqual(entry.servers.map((s) => s.id), ['demo-cn']);
    assert.deepEqual(entry.sources.map((s) => s.id).sort(), ['demo-cn:event', 'demo-cn:gacha']);
    assert.equal(entry.sources.find((s) => s.id === 'demo-cn:event')?.trust, 'official');
    assert.ok(entry.config?.some((f) => f.id === 'source:demo-cn:gacha' && f.type === 'boolean'));
    assert.equal(entry.theme?.brandColor, '#123456');
    assert.equal(entry.theme?.iconUrl, '/api/v1/plugin-assets/wuwa/game-icons/wuwa.png');
    assert.ok(entry.recurringTasks?.length);
    assert.ok(entry.monthlyCards?.length);
  });

  it('games / servers 快照（serverIds 聚合）含新游戏与区服', () => {
    const registry = new PluginRegistry();
    registry.register(demoGamePlugin());

    const snapshot = pluginCatalog(registry);
    const game = snapshot.games.find((g) => g.id === 'demo-game');
    assert.ok(game, 'games 快照应含新游戏');
    assert.equal(game.title, '示例游戏');
    assert.deepEqual(game.serverIds, ['demo-cn'], 'serverIds 应聚合到新游戏');

    const server = snapshot.servers.find((s) => s.id === 'demo-cn');
    assert.ok(server, 'servers 快照应含新区服');
    assert.equal(server.gameId, 'demo-game');
    assert.equal(server.pluginId, 'demo-game');
    assert.equal(server.timezone, 'Asia/Shanghai');
    assert.deepEqual(snapshot.sources.map((s) => s.id).sort(), ['demo-cn:event', 'demo-cn:gacha']);
    assert.deepEqual(toSyncTargets(registry, ['demo-cn']), ['demo-cn']);
  });
});

describe('新增游戏只加插件：采集健康 / Hermes 查询', () => {
  it('createPluginCollectionRuntime + syncAll 跑通，来源 health 写进 InMemorySyncStore', async () => {
    const registry = new PluginRegistry();
    registry.register(demoGamePlugin());
    const { engine, state } = demoEngine();
    const runtime = await createPluginCollectionRuntime({ registry, engine, now: () => T0 });

    // 目录完全由插件声明派生；默认采集器回退 core（gacha-calendar-core）。
    const entry = runtime.catalog.find((e) => e.gameServerId === 'demo-cn');
    assert.ok(entry, 'runtime.catalog 应含 demo-cn');
    assert.equal(entry.gameName, '示例游戏');
    assert.equal(entry.timezone, 'Asia/Shanghai');
    assert.equal(runtime.collectorRefs.get('demo-cn:gacha'), 'gacha-calendar-core');
    assert.equal(runtime.collectorRefs.get('demo-cn:event'), 'gacha-calendar-core');
    assert.deepEqual(runtime.serverIds, ['demo-cn']);

    const store = new InMemorySyncStore();
    const report = await syncAll({
      engine,
      store,
      now: () => T0,
      targetIds: toSyncTargets(registry, ['demo-cn']),
      trigger: 'manual',
      log: () => {},
      entries: runtime.catalog,
      customEntries: runtime.customEntries,
      recordOverrides: runtime.recordOverrides,
    });

    assert.equal(state.refreshCalls, 1);
    assert.deepEqual(report.counts, { ok: 2, nomatch: 0, down: 0 });
    assert.equal(store.health.get('src:demo-cn:gacha')?.status, 'ok');
    assert.equal(store.health.get('src:demo-cn:event')?.status, 'ok');
    assert.equal(store.health.get('src:demo-cn:gacha')?.at, T0);
    assert.equal(store.rowsOf('demo-cn').length, 2);
  });

  it('Hermes 查询：targetIds 进入 syncAll，store.events 的 gameServerId 可按 demo-cn 查到', async () => {
    const registry = new PluginRegistry();
    registry.register(demoGamePlugin());
    const { engine } = demoEngine();
    const runtime = await createPluginCollectionRuntime({ registry, engine, now: () => T0 });
    const store = new InMemorySyncStore();

    const targets = toSyncTargets(registry, ['demo-cn']);
    assert.deepEqual(targets, ['demo-cn'], 'catalog 的 serverId 进入 syncAll targetIds');
    await syncAll({
      engine, store, now: () => T0, targetIds: targets, trigger: 'manual', log: () => {},
      entries: runtime.catalog, customEntries: runtime.customEntries, recordOverrides: runtime.recordOverrides,
    });

    // listEvents 契约按 gameServerId 过滤（这里用 InMemorySyncStore 的行做同构筛选）。
    const listed = store.events.filter((e) => e.gameServerId === 'demo-cn');
    assert.equal(listed.length, 2);
    assert.ok(listed.every((e) => e.gameServerId === 'demo-cn'));
    assert.ok(listed.some((e) => e.title === '限定卡池「示例」'));
    assert.ok(listed.some((e) => e.title === '版本活动「示例」'));
    assert.deepEqual([...new Set(store.events.map((e) => e.gameServerId))], ['demo-cn']);
  });
});

describe('新增游戏只加插件：平台源码无 demo-game 硬编码分支', () => {
  it('平台源码（packages/*/src、apps/*/src、scripts）不出现 demo-game / demo-cn', () => {
    const roots = [
      'packages/plugin-registry/src',
      'packages/calendar-adapter/src',
      'packages/shared/src',
      'packages/database/src',
      'apps/server/src',
      'apps/web/src',
      'scripts',
    ];
    const files = [];
    const walk = (dir) => {
      for (const name of readdirSync(dir)) {
        const abs = join(dir, name);
        const st = statSync(abs);
        if (st.isDirectory()) walk(abs);
        else if (/\.(ts|mjs|js|vue|json)$/.test(name)) files.push(abs);
      }
    };
    for (const rel of roots) walk(join(REPO_ROOT, rel));

    const hits = files.filter((abs) => {
      const text = readFileSync(abs, 'utf8');
      return text.includes('demo-game') || text.includes('demo-cn');
    });
    assert.deepEqual(hits, [], `平台源码不得针对 demo-game 有硬编码分支：${hits.join(', ')}`);
    assert.ok(files.length > 0, '扫描应覆盖到平台源码文件');
  });
});
