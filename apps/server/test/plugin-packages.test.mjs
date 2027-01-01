// P9：官方插件包（genshin / wuwa）接管生产注册表与采集 runtime，并完成一次同步入库。
import { describe, it } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { BSTAR_ENTRY, buildCatalog, createCoreEngine } from '@gacha-center/calendar-adapter';
import { InMemorySyncStore, planUpsert, syncAll, materializeReminders, materializeRecurringReminders } from '@gacha-center/calendar-adapter';
import { fetchHsrEventItems } from '@gacha-center/plugin-hsr';
import { openAppBackend } from '@gacha-center/database';
import { recurringTasksFromRegistry } from '@gacha-center/plugin-registry';
import { occurrences } from '@gacha-center/shared';
import { buildPluginRuntime } from '../src/plugin-runtime.ts';

const NOW = Date.parse('2026-11-30T00:00:00Z');
const T = (iso) => Date.parse(iso);

const realEngine = createCoreEngine({
  transport: {}, storage: { get: async () => undefined, set: async () => {} }, now: () => NOW,
});

const engine = {
  async listGames() { return realEngine.listGames(); },
  async refresh() {
    return {
      schemaVersion: 1,
      games: {
        genshin: {
          gacha: [{ title: '原神卡池', startTs: T('2026-11-20T04:00:00+08:00'), endTs: T('2026-12-10T18:00:00+08:00'), raw: '11-20 ~ 12-10' }],
          events: [{ title: '原神活动', startTs: T('2026-11-21T10:00:00+08:00'), endTs: T('2026-12-05T23:59:00+08:00'), raw: '11-21 ~ 12-05' }],
          gachaFail: null, eventFail: null,
        },
        wuwa: {
          gacha: [{ title: '鸣潮卡池', startTs: T('2026-11-20T04:00:00+08:00'), endTs: T('2026-12-10T18:00:00+08:00'), raw: '11-20 ~ 12-10' }],
          events: [], gachaFail: null, eventFail: { kind: 'nomatch' },
        },
      },
    };
  },
};

function fakeFetch(url) {
  return Promise.resolve({
    ok: true,
    json: async () => String(url).endsWith('entrypoint.json')
      ? { contentUrl: ['https://example.test/notice/'] }
      : { game: [{ id: '9001', tag: 5, tabTitle: '鸣潮官方活动', startTimeMs: T('2026-11-25T10:00:00+08:00'), endTimeMs: T('2026-12-04T03:59:00+08:00') }] },
  });
}

function fakeSilverFetch(url) {
  const u = String(url);
  if (u.includes('news_list')) {
    return Promise.resolve({ ok: true, json: async () => ({ code: 0, data: { list: [
      { id: '1', title: '「测试」限时剧目开场', category: 'events' },
      { id: '2', title: '「测试」活动说明', category: 'events' },
    ] } }) });
  }
  const id = new URL(u).searchParams.get('id');
  return Promise.resolve({ ok: true, json: async () => ({ code: 0, data: { id, content: id === '1'
    ? '◆ 服务器开放后 ~ 2027年1月4日 11:59:59（服务器时间）'
    : '◆ 2026年12月1日 10:00 - 2026年12月10日 23:59' } }) });
}

describe('P9 官方插件包生产路径', () => {
  it('genshin / wuwa / silver-palace 由外部插件包接管（主题资源走 plugin-assets），目录 63 区服', async () => {
    const { registry, runtime } = await buildPluginRuntime({ engine, now: () => NOW, fetchImpl: fakeFetch });
    const plugins = registry.listPlugins();
    assert.equal(plugins.length, 51);
    const genshin = registry.getPlugin('genshin');
    const wuwa = registry.getPlugin('wuwa');
    assert.ok(genshin);
    assert.ok(wuwa);
    assert.match(genshin.theme?.iconUrl ?? '', /^\/api\/v1\/plugin-assets\/genshin\//);
    assert.match(wuwa.theme?.backgroundUrl ?? '', /^\/api\/v1\/plugin-assets\/wuwa\//);
    assert.equal(runtime.catalog.length, 63);
    // 旧 50 包目录应与旧口径逐项一致；新增 silver-palace 单独校验。
    const legacyCatalog = [...buildCatalog(await engine.listGames()), BSTAR_ENTRY];
    const fingerprint = (catalog) => catalog.map((entry) => ({
      id: entry.gameServerId,
      gameId: entry.gameId,
      gameName: entry.gameName,
      serverLabel: entry.serverLabel,
      timezone: entry.timezone,
      sources: entry.sources.map((source) => source.sourceKey).sort(),
    })).sort((a, b) => a.id.localeCompare(b.id));
    const runtimeLegacy = runtime.catalog.filter((entry) => entry.gameId !== 'silver-palace');
    assert.deepEqual(fingerprint(runtimeLegacy), fingerprint(legacyCatalog));
    const silver = runtime.catalog.find((entry) => entry.gameId === 'silver-palace');
    assert.ok(silver);
    assert.equal(silver.gameServerId, 'silver-palace-cn');
    assert.equal(silver.sources.length, 2);
    assert.ok(plugins.every((plugin) => plugin.theme?.iconUrl?.startsWith('/api/v1/plugin-assets/')));
    assert.equal(runtime.recordOverrides.filter((o) => o.gameServerId === 'wuwa').length, 1);
  });

  it('HSR 同名但窗口不同的活动不共享稳定身份（标题哈希不得当公告 ID）', async () => {
    const wiki = `<p>活动时间</p><p>2026/12/01 04:00~</p><p>2026/12/10 03:59</p><p>「同名活动」</p><p>版本活动</p>
<p>2027/01/01 04:00~</p><p>2027/01/10 03:59</p><p>「同名活动」</p><p>版本活动</p>`;
    const fakeWikiFetch = (url) => {
      if (String(url).includes('getContentList')) {
        return Promise.resolve({ ok: true, json: async () => ({ retcode: 0, data: { list: [] } }) });
      }
      return Promise.resolve({ ok: true, json: async () => ({ parse: { text: wiki } }) });
    };
    const items = await fetchHsrEventItems(fakeWikiFetch, NOW);
    assert.equal(items.length, 2);
    assert.equal(items[0].noticeId, null);
    assert.equal(items[1].noticeId, null);
    const incoming = (item) => ({
      gameServerId: 'hsr', kind: 'event', title: item.title,
      startsAt: item.startTs, endsAt: item.endTs, sourceKey: 'hsr:event',
      sourceNamespace: item.sourceNamespace ?? null, noticeId: item.noticeId ?? null, itemId: item.itemId ?? null,
    });
    const first = planUpsert([], incoming(items[0]), { now: NOW });
    const second = planUpsert([first.event], incoming(items[1]), { now: NOW });
    assert.equal(first.action, 'create');
    assert.equal(second.action, 'create');
    assert.equal(first.event.stableId, null);
    assert.notEqual(first.event.externalKey, second.event.externalKey);
  });

  it('同步 silver-palace：SDK 整区服 EntryCollector 真实走 syncAll 并入库', async () => {
    const { runtime } = await buildPluginRuntime({ engine, now: () => NOW, fetchImpl: fakeSilverFetch });
    const store = new InMemorySyncStore();
    const entries = runtime.catalog.filter((entry) => entry.gameServerId === 'silver-palace-cn');
    const report = await syncAll({
      engine, store, entries, targetIds: ['silver-palace-cn'],
      customEntries: runtime.customEntries, recordOverrides: runtime.recordOverrides,
      now: () => NOW, prepareEntry: async () => {}, trigger: 'manual',
    });
    assert.ok(['ok', 'partial'].includes(report.status));
    const rows = store.rowsOf('silver-palace-cn');
    assert.ok(rows.some((row) => row.title.includes('限时剧目') && row.kind === 'gacha'));
    assert.ok(rows.some((row) => row.title.includes('活动说明') && row.kind === 'event'));
    assert.ok(store.health.has('src:silver-palace-cn:gacha'));
    assert.ok(store.health.has('src:silver-palace-cn:event'));
  });

  it('同步 genshin + wuwa：core gacha + SDK wuwa event 入库，健康/运行统计有记录', async () => {
    const { runtime } = await buildPluginRuntime({ engine, now: () => NOW, fetchImpl: fakeFetch });
    const store = new InMemorySyncStore();
    const entries = runtime.catalog.filter((entry) => ['genshin', 'wuwa'].includes(entry.gameServerId));
    const report = await syncAll({
      engine, store, entries, targetIds: ['genshin', 'wuwa'],
      customEntries: runtime.customEntries, recordOverrides: runtime.recordOverrides,
      now: () => NOW, prepareEntry: async () => {}, trigger: 'manual',
    });
    assert.ok(['ok', 'partial'].includes(report.status));
    const genshinRows = store.rowsOf('genshin');
    const wuwaRows = store.rowsOf('wuwa');
    assert.ok(genshinRows.some((row) => row.title === '原神卡池' && row.kind === 'gacha'));
    assert.ok(genshinRows.some((row) => row.title === '原神活动' && row.kind === 'event'));
    assert.ok(wuwaRows.some((row) => row.title === '鸣潮卡池' && row.kind === 'gacha'));
    assert.ok(wuwaRows.some((row) => row.title === '鸣潮官方活动' && row.kind === 'event'));
    // 运行与来源健康统计存在（不要求具体值，先证明生产同步路径经过 store）。
    assert.ok(store.runs.size >= 1);
    assert.ok(store.health.has('src:genshin:gacha'));
    assert.ok(store.health.has('src:wuwa:event'));
  });
});

describe('P9 官方插件包真实 SQLite 提醒链路', () => {
  it('同步 genshin/wuwa 后物化事件 + 周期提醒、写入并可读 upcoming', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'gc-p9-reminders-'));
    let backend;
    try {
      backend = await openAppBackend({ DATA_DIR: dataDir, GC_DB_BACKEND: 'sqlite' });
      const { registry, runtime } = await buildPluginRuntime({ engine, now: () => NOW, fetchImpl: fakeFetch });
      const store = backend.createSyncStore();
      const entries = runtime.catalog.filter((entry) => ['genshin', 'wuwa'].includes(entry.gameServerId));
      await syncAll({
        engine, store, entries, targetIds: ['genshin', 'wuwa'],
        customEntries: runtime.customEntries, recordOverrides: runtime.recordOverrides,
        now: () => NOW, prepareEntry: async () => {}, trigger: 'manual',
      });

      const input = await backend.loadMaterializeInput({ userId: 'me', now: NOW });
      const eventCandidates = materializeReminders({ ...input, now: NOW });
      const recurringTasks = recurringTasksFromRegistry(registry);
      const recurringCandidates = materializeRecurringReminders({
        tasks: occurrences(NOW, recurringTasks).map((item) => ({
          id: item.task.id,
          title: item.task.title,
          currentResetAt: item.currentResetAt,
          nextResetAt: item.nextResetAt,
          completed: false,
          reminderOffsetsMinutes: item.task.reminderOffsetsMinutes,
        })),
        rules: input.rules,
        now: NOW,
      });
      const candidates = [...eventCandidates, ...recurringCandidates];
      assert.ok(candidates.length > 0, '应有可物化的提醒候选');
      assert.ok(await backend.insertOccurrences('me', candidates) > 0);
      const upcoming = await backend.listUpcomingReminders({ userId: 'me', now: NOW });
      assert.ok(upcoming.length > 0, 'upcoming 应能读到已物化提醒');
    } finally {
      await backend?.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
