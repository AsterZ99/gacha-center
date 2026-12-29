// SQLite SyncStore 契约（真实 SQLite + migrateUpSqlite）：
// ensureCatalog 幂等 + 回读实际 sourceId；beginRun/finishRun；commitEntry 落库（upsert/审计/
// stale/health/run items）；loadExisting 含 needs_review/ended 与稳定身份字段。
// 迁移子集：0001/0002/0003（events 基础与人审字段）+ 0032（sync_runs/sync_run_items/source_health/event_changes）
// + 0041（sync_runs.shared_request_count）。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqlite, toAsyncDatabase, toIso, nowIso } from '../src/sqlite/connection.ts';
import { migrateUpSqlite, SQLITE_MIGRATIONS_DIR } from '../src/sqlite/migrate.ts';
import { SqliteSyncStore, sourceIdOf } from '../src/sqlite/sync-store.ts';

const BASE = Date.parse('2026-12-01T00:00:00.000Z');
const HOUR = 3600 * 1000;

function migrateSubset(db, versions) {
  const dir = mkdtempSync(join(tmpdir(), 'gc-sqlite-sync-'));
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

const ENTRY = {
  gameServerId: 'hsr-cn', gameId: 'hsr', gameName: '崩坏：星穹铁道',
  serverLabel: '国服', serverCode: 'cn', timezone: 'Asia/Shanghai', coreEntryId: 'hsr',
  sources: [
    { side: 'gacha', sourceKey: 'gacha-k', label: '卡池来源', url: 'https://example.com/gacha', trust: 'official' },
    { side: 'event', sourceKey: 'event-k', label: '活动来源', url: null, trust: 'official' },
  ],
};

let contentSeq = 0;
function plannedEvent(o = {}) {
  return {
    gameServerId: o.gameServerId ?? 'hsr-cn',
    kind: o.kind ?? 'event',
    title: o.title ?? '活动一',
    titleNorm: o.titleNorm ?? '活动一',
    startsAt: o.startsAt ?? BASE,
    endsAt: o.endsAt ?? BASE + 48 * HOUR,
    category: o.category ?? null,
    sourceKey: o.sourceKey ?? 'event-k',
    sourceNamespace: o.sourceNamespace ?? null,
    noticeId: o.noticeId ?? null,
    itemId: o.itemId ?? null,
    stableId: o.stableId ?? null,
    startsConfidence: o.startsConfidence ?? 'exact',
    endsConfidence: o.endsConfidence ?? 'exact',
    contentHash: o.contentHash ?? `ch-${++contentSeq}`,
    status: o.status ?? 'scheduled',
    needsReview: o.needsReview ?? false,
    subtitle: o.subtitle ?? null,
    rawTimeText: o.rawTimeText ?? null,
    sourceTrust: o.sourceTrust ?? 'official',
  };
}

function sideOutcome(side, status, sourceId) {
  return { side, status, itemsCount: 1, requestCount: 2, durationMs: 10, error: null, sourceId };
}

describe('sqlite sync store', () => {
  it('ensureCatalog：幂等登记 games/servers/sources，返回 `${server}:${side}`→sourceId', async () => {
    const { db, store } = makeStore();
    const m1 = await store.ensureCatalog([ENTRY]);
    assert.equal(m1.get('hsr-cn:gacha'), sourceIdOf('hsr-cn', 'gacha', 'gacha-k'));
    assert.equal(m1.get('hsr-cn:event'), sourceIdOf('hsr-cn', 'event', 'event-k'));

    const counts = () => ({
      games: Number(db.prepare('SELECT COUNT(*) AS n FROM games').get().n),
      servers: Number(db.prepare('SELECT COUNT(*) AS n FROM game_servers').get().n),
      sources: Number(db.prepare('SELECT COUNT(*) AS n FROM sources').get().n),
    });
    assert.deepEqual(counts(), { games: 1, servers: 1, sources: 2 });
    const m2 = await store.ensureCatalog([ENTRY]);
    assert.deepEqual(counts(), { games: 1, servers: 1, sources: 2 });
    assert.equal(m2.get('hsr-cn:gacha'), m1.get('hsr-cn:gacha'));
  });

  it('ensureCatalog：命中历史/种子来源行时回读**实际 id**（不返回计算 id）', async () => {
    const { db, adb, store } = makeStore();
    await store.ensureCatalog([ENTRY]); // 建出 hsr-cn 区服
    const now = nowIso();
    db.prepare('INSERT INTO sources (id,game_server_id,side,source_key,label,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
      .run('manual-seed', 'hsr-cn', 'event', 'seed-k', '种子来源', now, now);
    const m = await store.ensureCatalog([{
      ...ENTRY,
      sources: [{ side: 'event', sourceKey: 'seed-k', label: '新标签', url: null, trust: 'community' }],
    }]);
    assert.equal(m.get('hsr-cn:event'), 'manual-seed');
    const row = db.prepare('SELECT label, trust FROM sources WHERE id = ?').get('manual-seed');
    assert.equal(row.label, '新标签');
    assert.equal(row.trust, 'community');
  });

  it('beginRun / finishRun：轮次记账落库并可更新状态与计数', async () => {
    const { db, store } = makeStore();
    const runId = await store.beginRun({ trigger: 'cron', startedAt: BASE, coreVersion: '0.14.1', serversTotal: 3 });
    assert.ok(runId > 0);
    let run = db.prepare('SELECT status, servers_total, core_version FROM sync_runs WHERE id = ?').get(runId);
    assert.equal(run.status, 'running');
    assert.equal(Number(run.servers_total), 3);
    assert.equal(run.core_version, '0.14.1');

    await store.finishRun({
      runId, status: 'partial', finishedAt: BASE + 5000, durationMs: 5000,
      counts: { ok: 2, nomatch: 1, down: 1 }, errorSummary: [{ gameServerId: 'x', error: 'boom' }],
    });
    run = db.prepare('SELECT status, ok_count, nomatch_count, down_count, duration_ms, error_summary FROM sync_runs WHERE id = ?').get(runId);
    assert.equal(run.status, 'partial');
    assert.equal(Number(run.ok_count), 2);
    assert.equal(Number(run.nomatch_count), 1);
    assert.equal(Number(run.down_count), 1);
    assert.equal(Number(run.duration_ms), 5000);
    assert.deepEqual(JSON.parse(run.error_summary), [{ gameServerId: 'x', error: 'boom' }]);
  });

  it('commitEntry：create 落 events + created 审计 + run item + health', async () => {
    const { db, store } = makeStore();
    const ids = await store.ensureCatalog([ENTRY]);
    const gachaId = ids.get('hsr-cn:gacha');
    const runId = await store.beginRun({ trigger: 'manual', startedAt: BASE, coreVersion: '0.14.1', serversTotal: 1 });

    await store.commitEntry({
      runId, entry: ENTRY, at: BASE,
      sides: [sideOutcome('gacha', 'ok', gachaId)],
      upserts: [{
        sourceId: gachaId, sourceKey: 'gacha-k', side: 'gacha',
        plan: { action: 'create', event: plannedEvent({ kind: 'gacha', title: '卡池一', titleNorm: '卡池一' }),
          changes: [{ changeType: 'created', field: 'title', from: null, to: '卡池一' }] },
      }],
      stale: [{ sourceId: gachaId, isStale: false }],
      health: [{ sourceId: gachaId, status: 'ok', at: BASE }],
    });

    const ev = db.prepare('SELECT id, title, source_id, is_stale, starts_at FROM events WHERE title = ?').get('卡池一');
    assert.ok(ev, '应创建事件');
    assert.equal(ev.source_id, gachaId);
    assert.equal(Number(ev.is_stale), 0);
    assert.equal(ev.starts_at, toIso(BASE));

    const created = db.prepare("SELECT COUNT(*) AS n FROM event_changes WHERE event_id = ? AND change_type = 'created'").get(ev.id);
    assert.equal(Number(created.n), 1);
    const item = db.prepare('SELECT status, items_count FROM sync_run_items WHERE sync_run_id = ? AND side = ?').get(runId, 'gacha');
    assert.equal(item.status, 'ok');
    assert.equal(Number(item.items_count), 1);
    const health = db.prepare('SELECT last_status, fail_streak FROM source_health WHERE source_id = ?').get(gachaId);
    assert.equal(health.last_status, 'ok');
    assert.equal(Number(health.fail_streak), 0);
  });

  it('commitEntry：update 改期 + review_version 递增', async () => {
    const { db, store } = makeStore();
    const ids = await store.ensureCatalog([ENTRY]);
    const gachaId = ids.get('hsr-cn:gacha');
    const runId = await store.beginRun({ trigger: 'manual', startedAt: BASE, coreVersion: '0.14.1', serversTotal: 1 });
    const base = plannedEvent({ kind: 'gacha', title: '卡池二', titleNorm: '卡池二' });
    await store.commitEntry({
      runId, entry: ENTRY, at: BASE, sides: [sideOutcome('gacha', 'ok', gachaId)],
      upserts: [{ sourceId: gachaId, sourceKey: 'gacha-k', side: 'gacha', plan: { action: 'create', event: base, changes: [] } }],
      stale: [], health: [{ sourceId: gachaId, status: 'ok', at: BASE }],
    });
    const before = db.prepare('SELECT id, review_version, ends_at FROM events WHERE title = ?').get('卡池二');
    const moved = plannedEvent({ kind: 'gacha', title: '卡池二', titleNorm: '卡池二', endsAt: BASE + 96 * HOUR, contentHash: before.contentHash });
    await store.commitEntry({
      runId, entry: ENTRY, at: BASE + HOUR, sides: [sideOutcome('gacha', 'ok', gachaId)],
      upserts: [{ sourceId: gachaId, sourceKey: 'gacha-k', side: 'gacha', plan: {
        action: 'update', targetId: Number(before.id), event: { ...moved, id: Number(before.id) },
        changes: [{ changeType: 'rescheduled', field: 'endsAt', from: BASE + 48 * HOUR, to: BASE + 96 * HOUR }],
      } }],
      stale: [], health: [{ sourceId: gachaId, status: 'ok', at: BASE + HOUR }],
    });
    const after = db.prepare('SELECT review_version, ends_at FROM events WHERE id = ?').get(before.id);
    assert.equal(after.ends_at, toIso(BASE + 96 * HOUR));
    assert.equal(Number(after.review_version), Number(before.review_version) + 1);
    const change = db.prepare("SELECT COUNT(*) AS n FROM event_changes WHERE event_id = ? AND change_type = 'rescheduled'").get(before.id);
    assert.equal(Number(change.n), 1);
  });

  it('commitEntry：断源只标 stale + 审计，不删数据；恢复清 stale + restored 审计；health 连续失败计数', async () => {
    const { db, store } = makeStore();
    const ids = await store.ensureCatalog([ENTRY]);
    const gachaId = ids.get('hsr-cn:gacha');
    const runId = await store.beginRun({ trigger: 'manual', startedAt: BASE, coreVersion: '0.14.1', serversTotal: 1 });
    await store.commitEntry({
      runId, entry: ENTRY, at: BASE, sides: [sideOutcome('gacha', 'ok', gachaId)],
      upserts: [{ sourceId: gachaId, sourceKey: 'gacha-k', side: 'gacha', plan: { action: 'create', event: plannedEvent({ kind: 'gacha', title: '卡池三', titleNorm: '卡池三' }), changes: [] } }],
      stale: [], health: [{ sourceId: gachaId, status: 'ok', at: BASE }],
    });
    const ev = db.prepare('SELECT id FROM events WHERE title = ?').get('卡池三');

    // 断源
    await store.commitEntry({
      runId, entry: ENTRY, at: BASE + HOUR, sides: [sideOutcome('gacha', 'down', gachaId)],
      upserts: [], stale: [{ sourceId: gachaId, isStale: true }],
      health: [{ sourceId: gachaId, status: 'down', at: BASE + HOUR, error: 'net down' }],
    });
    assert.equal(Number(db.prepare('SELECT is_stale FROM events WHERE id = ?').get(ev.id).is_stale), 1);
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM events').get().n), 1, '断源不得删除事件');
    assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM event_changes WHERE event_id = ? AND change_type = 'source_failed'").get(ev.id).n), 1);
    let h = db.prepare('SELECT last_status, fail_streak FROM source_health WHERE source_id = ?').get(gachaId);
    assert.equal(h.last_status, 'down');
    assert.equal(Number(h.fail_streak), 1);

    // 再断一轮：fail_streak 累加
    await store.commitEntry({
      runId, entry: ENTRY, at: BASE + 2 * HOUR, sides: [sideOutcome('gacha', 'down', gachaId)],
      upserts: [], stale: [{ sourceId: gachaId, isStale: true }],
      health: [{ sourceId: gachaId, status: 'down', at: BASE + 2 * HOUR, error: 'still down' }],
    });
    h = db.prepare('SELECT fail_streak FROM source_health WHERE source_id = ?').get(gachaId);
    assert.equal(Number(h.fail_streak), 2);

    // 恢复
    await store.commitEntry({
      runId, entry: ENTRY, at: BASE + 3 * HOUR, sides: [sideOutcome('gacha', 'ok', gachaId)],
      upserts: [], stale: [{ sourceId: gachaId, isStale: false }],
      health: [{ sourceId: gachaId, status: 'ok', at: BASE + 3 * HOUR }],
    });
    assert.equal(Number(db.prepare('SELECT is_stale FROM events WHERE id = ?').get(ev.id).is_stale), 0);
    assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM event_changes WHERE event_id = ? AND change_type = 'restored'").get(ev.id).n), 1);
    h = db.prepare('SELECT last_status, fail_streak, last_ok_at FROM source_health WHERE source_id = ?').get(gachaId);
    assert.equal(h.last_status, 'ok');
    assert.equal(Number(h.fail_streak), 0);
    assert.equal(h.last_ok_at, toIso(BASE + 3 * HOUR));
  });

  it('loadExisting：返回 needs_review / ended 与稳定身份字段', async () => {
    const { db, store } = makeStore();
    const ids = await store.ensureCatalog([ENTRY]);
    const eventId = ids.get('hsr-cn:event');
    const runId = await store.beginRun({ trigger: 'manual', startedAt: BASE, coreVersion: '0.14.1', serversTotal: 1 });
    await store.commitEntry({
      runId, entry: ENTRY, at: BASE, sides: [sideOutcome('event', 'ok', eventId)],
      upserts: [
        { sourceId: eventId, sourceKey: 'event-k', side: 'event', plan: { action: 'create',
          event: plannedEvent({ title: '待核对活动', titleNorm: '待核对活动', needsReview: true,
            sourceNamespace: 'official', noticeId: 'n-9', itemId: 'i-9', stableId: 'sid-9' }), changes: [] } },
        { sourceId: eventId, sourceKey: 'event-k', side: 'event', plan: { action: 'create',
          event: plannedEvent({ title: '已结束活动', titleNorm: '已结束活动', status: 'ended',
            startsAt: BASE - 100 * HOUR, endsAt: BASE - 50 * HOUR }), changes: [] } },
      ],
      stale: [], health: [{ sourceId: eventId, status: 'ok', at: BASE }],
    });

    const existing = await store.loadExisting('hsr-cn');
    assert.equal(existing.length, 2);
    const review = existing.find((e) => e.title === '待核对活动');
    assert.equal(review.needsReview, true);
    assert.equal(review.sourceNamespace, 'official');
    assert.equal(review.noticeId, 'n-9');
    assert.equal(review.itemId, 'i-9');
    // stableId 由 (区服+命名空间+公告+子项) 派生的 sha1，非存储列
    assert.match(String(review.stableId), /^[0-9a-f]{40}$/);
    assert.equal(review.sourceKey, 'event-k');
    const ended = existing.find((e) => e.title === '已结束活动');
    assert.equal(ended.status, 'ended');
    assert.equal(ended.needsReview, false);
    assert.equal(existing.every((e) => e.gameServerId === 'hsr-cn'), true);
  });
});
