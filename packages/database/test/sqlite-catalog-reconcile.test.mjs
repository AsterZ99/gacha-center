// 目录启用状态对账（P2）：插件停用（注册表缩减）后，ensureCatalog 把已入库目录的启用状态对上账。
//
// 语义：
//   · 本次 entries 之外的已入库区服 → game_servers.enabled=0，其 sources.is_active=0（只标记，不删行）；
//   · 历史数据（events / subscriptions / user_preferences…）原样保留并仍可读；
//   · 再次 ensureCatalog 含该区服（全量）→ enabled=1 / is_active=1 恢复。
//
// 真实 SQLite（:memory:）+ migrateUpSqlite + 真实 core 目录（createCoreEngine → buildCatalog + BSTAR_ENTRY）。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { openSqlite, toAsyncDatabase } from '../src/sqlite/connection.ts';
import { migrateUpSqlite } from '../src/sqlite/migrate.ts';
import { SqliteSyncStore } from '../src/sqlite/sync-store.ts';
import { listCatalogGames } from '../src/sqlite/repositories/games.ts';
import { createSubscription, listSubscriptions } from '../src/sqlite/repositories/subscriptions.ts';
import { getGamePreferences, putGamePreferences } from '../src/sqlite/repositories/preferences.ts';
import { BSTAR_ENTRY, buildCatalog, createCoreEngine, syncAll } from '../../calendar-adapter/src/index.ts';
import {
  CATALOG_SUBSET_SERVER_IDS,
  seedWuwaEvent,
  serverOf,
  serversOf,
  sourceCountOf,
} from './catalog-reconcile-helpers.mjs';

const T0 = Date.parse('2026-11-30T08:00:00+08:00');
const SUBSET_SOURCE_COUNT = 6; // 3 区服 × 2 侧

let loadedCatalog;
async function loadCatalog() {
  loadedCatalog ??= (async () => {
    const engine = createCoreEngine({
      transport: {},
      storage: { get: async () => undefined, set: async () => {} },
      now: () => Date.now(),
    });
    // P10：不依赖已删除的 first-party 实现，直接用 core 目录 + BSTAR_ENTRY 构造 62 条目录。
    return [...buildCatalog(await engine.listGames()), BSTAR_ENTRY];
  })();
  return loadedCatalog;
}

function makeDb() {
  const db = openSqlite(':memory:');
  migrateUpSqlite(db);
  const adb = toAsyncDatabase(db);
  return { db, adb, store: new SqliteSyncStore(adb) };
}

describe('catalog 启用状态对账（ensureCatalog）', () => {
  it('全量 → 子集：非 subset 区服 enabled=false 且 sources 清空；历史数据保留；全量恢复', async () => {
    const full = await loadCatalog();
    assert.equal(full.length, 62);
    const subset = full.filter((e) => CATALOG_SUBSET_SERVER_IDS.includes(e.gameServerId));
    assert.equal(subset.length, 3);

    const { db, adb, store } = makeDb();
    const sourceIds = await store.ensureCatalog(full);
    assert.equal(sourceIds.size, 116);

    let games = await listCatalogGames(adb);
    assert.equal(games.flatMap((g) => g.servers).length, 62);
    assert.equal(games.flatMap((g) => g.servers).filter((s) => s.enabled).length, 62, '全量后 62 区服 enabled=true');
    assert.equal(sourceCountOf(games), 116, '116 个来源 is_active=1');

    // ── 停用前：给将被停用的 wuwa 挂上历史数据（事件 / 月卡订阅 / 关注偏好）──
    const wuwaEntry = full.find((e) => e.gameServerId === 'wuwa');
    const wuwaSourceId = sourceIds.get('wuwa:event');
    await seedWuwaEvent(store, wuwaEntry, wuwaSourceId, T0);
    const sub = await createSubscription(adb, { gameServerId: 'wuwa', planName: '月卡', expiresOn: '2026-12-31' });
    await putGamePreferences(adb, {
      followedServerIds: ['wuwa'], showForeignServers: false, onboardingDone: true, expectedVersion: null,
    });
    assert.equal((await store.loadExisting('wuwa')).length, 1);
    assert.equal((await listSubscriptions(adb, { userId: 'me' })).length, 1);

    // ── 注册表缩减：ensureCatalog(subset) → 非 subset 区服停用 ──
    await store.ensureCatalog(subset);
    games = await listCatalogGames(adb);
    const servers = serversOf(games);
    assert.equal(servers.length, 62, '停用不是删除：62 个区服仍全部存在');
    assert.equal(servers.filter((s) => s.enabled).length, 3, '只有 subset 的 3 个区服 enabled=true');
    assert.deepEqual(servers.filter((s) => s.enabled).map((s) => s.id).sort(), [...CATALOG_SUBSET_SERVER_IDS].sort());
    assert.equal(serverOf(games, 'wuwa').enabled, false, '鸣潮 enabled=false');
    assert.equal(serverOf(games, 'wuwa').sources.length, 0, '对应 sources.is_active=0 → 不再随目录返回');
    assert.equal(serverOf(games, 'genshin').enabled, true);
    assert.equal(sourceCountOf(games), SUBSET_SOURCE_COUNT);
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM game_servers WHERE enabled = 0').get().n), 59);
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM sources WHERE is_active = 0').get().n), 110);
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM sources WHERE is_active = 1').get().n), SUBSET_SOURCE_COUNT);

    // 幂等：再调一次 subset 状态不变
    await store.ensureCatalog(subset);
    assert.equal(serversOf(await listCatalogGames(adb)).filter((s) => s.enabled).length, 3);

    // ── 历史数据保留（不删不改、仍关联）──
    assert.equal((await store.loadExisting('wuwa')).length, 1, 'wuwa 的事件仍在');
    assert.equal((await store.loadExisting('wuwa'))[0].title, '停用前的事件');
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM events').get().n), 1, 'events 行数不变');
    const subs = await listSubscriptions(adb, { userId: 'me' });
    assert.equal(subs.length, 1, '月卡订阅仍在');
    assert.equal(subs[0].id, sub.id);
    assert.equal(subs[0].gameServerId, 'wuwa');
    const prefs = await getGamePreferences(adb, { userId: 'me' });
    assert.deepEqual(prefs.followedServerIds, ['wuwa'], '关注偏好仍在');

    // ── 恢复：全量 ensureCatalog → enabled=1 / is_active=1 回来 ──
    await store.ensureCatalog(full);
    games = await listCatalogGames(adb);
    assert.equal(serversOf(games).filter((s) => s.enabled).length, 62);
    assert.equal(serverOf(games, 'wuwa').enabled, true);
    assert.deepEqual(serverOf(games, 'wuwa').sources.map((s) => s.side).sort(), ['event', 'gacha']);
    assert.equal(sourceCountOf(games), 116);
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM sources WHERE is_active = 1').get().n), 116);
    assert.equal((await store.loadExisting('wuwa')).length, 1, '恢复后历史事件仍在');
    assert.equal((await listSubscriptions(adb, { userId: 'me' })).length, 1, '恢复后月卡仍在');
  });

  it('保留区服但移除其中一个来源：该来源 is_active=0、目录不再显示，历史事件保留，重新登记恢复', async () => {
    const full = await loadCatalog();
    assert.equal(full.length, 62);
    const { db, adb, store } = makeDb();
    const sourceIds = await store.ensureCatalog(full);
    assert.equal(sourceIds.size, 116);

    // 给将被移除的 wuwa:event 挂一条历史事件（来源仍有数据）
    const wuwaEntry = full.find((e) => e.gameServerId === 'wuwa');
    await seedWuwaEvent(store, wuwaEntry, sourceIds.get('wuwa:event'), T0);
    assert.equal((await store.loadExisting('wuwa')).length, 1);
    const eventsBefore = Number(db.prepare('SELECT COUNT(*) AS n FROM events').get().n);

    // 修改 entries：保留全部 62 区服，只把 wuwa 的 sources 截为仅剩 wuwa:gacha（移除 wuwa:event）。
    // 用新对象替换，避免污染 loadCatalog 缓存的原始 entries。
    const modified = full.map((e) =>
      e.gameServerId === 'wuwa'
        ? { ...e, sources: e.sources.filter((s) => s.sourceKey === 'wuwa:gacha') }
        : e,
    );
    await store.ensureCatalog(modified);

    const games = await listCatalogGames(adb);
    // server 级：wuwa 仍是启用区服，其它 62 区服 enabled 也不变
    assert.equal(serverOf(games, 'wuwa').enabled, true, 'wuwa 仍 enabled=true（只移除来源，不移除区服）');
    assert.equal(serversOf(games).filter((s) => s.enabled).length, 62, '62 个区服仍全部 enabled=true');
    // source 级：目录里 wuwa 只剩 gacha 一条来源
    assert.deepEqual(serverOf(games, 'wuwa').sources.map((s) => s.sourceKey), ['wuwa:gacha'], '目录 wuwa sources 只剩 gacha');
    assert.equal(sourceCountOf(games), 115, '116 → 115 个 is_active=1 来源');
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM sources WHERE is_active = 1').get().n), 115);
    // wuwa:event 行仍在（只置 is_active=0，不删行）
    const eventSourceRow = db.prepare(
      'SELECT is_active FROM sources WHERE game_server_id = ? AND source_key = ?',
    ).get('wuwa', 'wuwa:event');
    assert.ok(eventSourceRow, 'wuwa:event 来源行仍存在（未删除）');
    assert.equal(Number(eventSourceRow.is_active), 0, 'wuwa:event is_active=0');
    // 历史数据保留：事件仍可读、行数不变
    assert.equal((await store.loadExisting('wuwa')).length, 1, '被移除来源上的历史事件仍在');
    assert.equal((await store.loadExisting('wuwa'))[0].title, '停用前的事件');
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM events').get().n), eventsBefore, 'events 行数不变');

    // 重新登记含 wuwa:event 的全量 entries → 来源恢复 is_active=1
    await store.ensureCatalog(full);
    const restored = await listCatalogGames(adb);
    assert.deepEqual(serverOf(restored, 'wuwa').sources.map((s) => s.sourceKey).sort(), ['wuwa:event', 'wuwa:gacha']);
    assert.equal(sourceCountOf(restored), 116, '115 → 116：两个来源回来');
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM sources WHERE is_active = 1').get().n), 116);
    assert.equal((await store.loadExisting('wuwa')).length, 1, '恢复后历史事件仍在');
  });

  it('ensureCatalog([])：安全停用全部区服（不得拼出 NOT IN () 语法错）', async () => {
    const full = await loadCatalog();
    const { db, adb, store } = makeDb();
    await store.ensureCatalog(full);
    const out = await store.ensureCatalog([]);
    assert.equal(out.size, 0);
    const games = await listCatalogGames(adb);
    assert.equal(serversOf(games).length, 62, '区服仍存在（未删除）');
    assert.equal(serversOf(games).every((s) => s.enabled === false), true);
    assert.equal(sourceCountOf(games), 0);
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM game_servers WHERE enabled = 0').get().n), 62);
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM sources WHERE is_active = 1').get().n), 0);
  });

  it('syncAll 的 targetIds 子集不会把范围外区服误停用（ensureCatalog 用过滤前的全量目录）', async () => {
    const full = await loadCatalog();
    const { adb, store } = makeDb();
    await store.ensureCatalog(full);
    const engine = {
      async listGames() { return []; },
      async refresh() {
        return {
          schemaVersion: 1, refreshedAt: T0,
          games: { wuwa: { gacha: [], events: [], gachaFail: null, eventFail: null } },
        };
      },
    };
    await syncAll({
      engine, store, entries: full, targetIds: ['wuwa'],
      now: () => T0, prepareEntry: async () => {}, log: () => {},
    });
    const games = await listCatalogGames(adb);
    assert.equal(serversOf(games).filter((s) => s.enabled).length, 62, 'targetIds 只是本轮采集范围，不得停用其它区服');
    assert.equal(serverOf(games, 'wuwa').enabled, true);
    assert.equal(serverOf(games, 'wuwa').sources.length, 2);
  });
});
