// 整区服共享请求数持久化（外部审查 P2）：
// `EntrySyncResult.sharedRequestCount` 过去只存在于本轮报告 —— sync_runs 只存逐侧 request_count，
// 整区服采集器服务的侧都写 0，历史记录漏掉 core / 蓝色星原等整区服采集器的请求量。
//
// 修复：`EntryCommit.sharedRequestCount` → 事务内累加 `sync_runs.shared_request_count`（运行级）。
// 一轮混合采集（真实 SQLite）：
//   · bstar（customEntry provider 整区服采集器）1 次 fetchRaw 服务两侧 → sharedRequestCount=1、两侧 requestCount=0；
//   · hsr（同区服 gacha override 1 次 + event override 2 次）→ sides requestCount 1/2；
//   · 报告各 entry sharedRequestCount 之和（1）== sync_runs.shared_request_count；
//     报告各 side requestCount 之和（3）== SUM(sync_run_items.request_count)；
//     总 attempts 4 == shared 1 + side 3。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqlite, toAsyncDatabase } from '../src/sqlite/connection.ts';
import { migrateUpSqlite, SQLITE_MIGRATIONS_DIR } from '../src/sqlite/migrate.ts';
import { SqliteSyncStore } from '../src/sqlite/sync-store.ts';
import { syncAll } from '../../calendar-adapter/src/sync.ts';
import { buildCatalog } from '../../calendar-adapter/src/normalize.ts';
import { createNodeTransport } from '../../calendar-adapter/src/transport.ts';

const T = (iso) => Date.parse(iso);
const NOW0 = T('2026-11-25T10:00:00+08:00');
const GAMES = [
  { id: 'hsr', name: '崩坏：星穹铁道', source: '官方公告', eventSource: 'Bwiki 活动一览' },
  { id: 'bstar', name: '蓝色星原', source: '官方公告', eventSource: '官方公告' },
];
const CATALOG = buildCatalog(GAMES);

function migrateSubset(db, versions) {
  const dir = mkdtempSync(join(tmpdir(), 'gc-sqlite-shared-'));
  try {
    for (const file of readdirSync(SQLITE_MIGRATIONS_DIR)) {
      if (versions.includes(file.slice(0, 4))) copyFileSync(join(SQLITE_MIGRATIONS_DIR, file), join(dir, file));
    }
    migrateUpSqlite(db, { migrationsDir: dir });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeStore() {
  const db = openSqlite(':memory:');
  migrateSubset(db, ['0001', '0002', '0003', '0032', '0041']);
  const adb = toAsyncDatabase(db);
  return { db, adb, store: new SqliteSyncStore(adb) };
}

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

function mixedCollectors(transport) {
  const bstarEntry = CATALOG.find((e) => e.gameServerId === 'bstar');
  const customEntries = [{
    entry: bstarEntry,
    async refresh() {
      await transport.fetchRaw('https://example.test/bstar-whole');
      return { gacha: [GACHA_ITEM], events: [EVENT_ITEM], gachaFail: null, eventFail: null };
    },
  }];
  const recordOverrides = [
    {
      gameServerId: 'hsr', side: 'gacha',
      async refresh(rec) {
        await transport.fetchRaw('https://example.test/hsr-gacha');
        return { ...rec, gacha: [GACHA_ITEM], gachaFail: null };
      },
    },
    {
      gameServerId: 'hsr', side: 'event',
      async refresh(rec) {
        await transport.fetchRaw('https://example.test/hsr-event-1');
        await transport.fetchRaw('https://example.test/hsr-event-2');
        return { ...rec, events: [EVENT_ITEM], eventFail: null };
      },
    },
  ];
  const engine = { async listGames() { return GAMES; }, async refresh() { throw new Error('不应调用 core engine.refresh'); } };
  return { customEntries, recordOverrides, engine };
}

function sharedRequestCountOf(db, runId) {
  return Number(db.prepare('SELECT shared_request_count FROM sync_runs WHERE id = ?').get(runId).shared_request_count);
}

function sumRunItemRequestCount(db, runId) {
  return Number(db.prepare(
    'SELECT COALESCE(SUM(request_count), 0) AS n FROM sync_run_items WHERE sync_run_id = ?',
  ).get(runId).n);
}

describe('整区服共享请求数持久化（P2）', () => {
  it('一轮混合采集：报告 sharedRequestCount 与 sync_runs.shared_request_count 一致', async () => {
    const transport = makeTransport();
    const { customEntries, recordOverrides, engine } = mixedCollectors(transport);
    const { db, store } = makeStore();

    const report = await syncAll({
      engine, store, transport, now: () => NOW0, trigger: 'manual', log: () => {},
      entries: CATALOG, targetIds: ['hsr', 'bstar'],
      customEntries, recordOverrides,
    });

    assert.equal(transport.stats.attempts, 4, '整区服 1 + gacha override 1 + event override 2');
    const bstar = report.entries.find((e) => e.gameServerId === 'bstar');
    assert.equal(bstar.sharedRequestCount, 1, '整区服采集器的 1 次请求记在 sharedRequestCount');
    assert.deepEqual(bstar.sides.map((s) => s.requestCount), [0, 0], '整区服服务的两侧 requestCount 记 0');

    const hsr = report.entries.find((e) => e.gameServerId === 'hsr');
    assert.equal(hsr.sharedRequestCount, undefined, '无整区服采集器 → 无共享请求');
    assert.equal(hsr.sides.find((s) => s.side === 'gacha').requestCount, 1);
    assert.equal(hsr.sides.find((s) => s.side === 'event').requestCount, 2);

    const sharedSum = report.entries.reduce((n, e) => n + (e.sharedRequestCount ?? 0), 0);
    const sideSum = report.entries.flatMap((e) => e.sides).reduce((n, s) => n + s.requestCount, 0);
    assert.equal(sharedSum, 1);
    assert.equal(sideSum, 3);

    // 报告 ↔ 落库总数一致
    assert.equal(sharedRequestCountOf(db, report.runId), sharedSum, 'sync_runs.shared_request_count == 报告 sharedRequestCount 之和');
    assert.equal(sumRunItemRequestCount(db, report.runId), sideSum, 'SUM(sync_run_items.request_count) == 报告 side requestCount 之和');
    assert.equal(sharedSum + sideSum, transport.stats.attempts, '总 attempts == shared + 逐侧之和');
  });

  it('无 shared 的 run：shared_request_count 默认 0', async () => {
    const transport = makeTransport();
    const { recordOverrides, engine } = mixedCollectors(transport);
    const { db, store } = makeStore();

    const report = await syncAll({
      engine, store, transport, now: () => NOW0, trigger: 'manual', log: () => {},
      entries: CATALOG, targetIds: ['hsr'], recordOverrides,
    });

    assert.equal(report.entries[0].sharedRequestCount, undefined);
    assert.equal(sharedRequestCountOf(db, report.runId), 0);
    assert.equal(sumRunItemRequestCount(db, report.runId), 3);
  });

  it('同一 run 多次 commit 的 sharedRequestCount 累加，不覆盖；缺省不改变', async () => {
    const { db, store } = makeStore();
    const entry = CATALOG.find((e) => e.gameServerId === 'hsr');
    const runId = await store.beginRun({ trigger: 'manual', startedAt: NOW0, coreVersion: '0.14.1', serversTotal: 1 });
    const base = { runId, entry, at: NOW0, sides: [], upserts: [], stale: [], health: [] };

    await store.commitEntry({ ...base, sharedRequestCount: 1 });
    assert.equal(sharedRequestCountOf(db, runId), 1);
    await store.commitEntry({ ...base, sharedRequestCount: 2 });
    assert.equal(sharedRequestCountOf(db, runId), 3, '第二次 commit 累加到 3（不覆盖为 2）');
    await store.commitEntry(base);
    assert.equal(sharedRequestCountOf(db, runId), 3, '不带 sharedRequestCount 的 commit 不改变累计值');
  });
});
