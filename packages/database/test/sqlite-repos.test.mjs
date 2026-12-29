// SQLite 仓库契约：preferences（冲突/版本）、progress（五态/删除）、events（窗口/stale/needsReview）。
// 全部跑在真实 SQLite（:memory:）上，验证与 MariaDB 版语义一致。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  openSqlite,
  initSqliteSchema,
  toAsyncDatabase,
  nowIso,
  toIso,
  getGamePreferences,
  putGamePreferences,
  PreferencesConflictError,
  UnknownGameServerError,
  getProgress,
  upsertProgress,
  deleteProgress,
  listEvents,
  countEvents,
} from '../src/sqlite/index.ts';

const BASE = Date.parse('2026-03-01T00:00:00.000Z');
const HOUR = 3600 * 1000;

function makeDb() {
  const db = openSqlite(':memory:');
  initSqliteSchema(db);
  const now = nowIso();
  db.prepare('INSERT INTO games (id,name,created_at,updated_at) VALUES (?,?,?,?)').run('g1', 'Game1', now, now);
  db.prepare('INSERT INTO games (id,name,created_at,updated_at) VALUES (?,?,?,?)').run('g2', 'Game2', now, now);
  db.prepare('INSERT INTO game_servers (id,game_id,code,label,timezone,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
    .run('s1', 'g1', 'cn', '国服', 'Asia/Shanghai', now, now);
  db.prepare('INSERT INTO game_servers (id,game_id,code,label,timezone,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
    .run('s2', 'g2', 'jp', '日服', 'Asia/Tokyo', now, now);
  db.prepare('INSERT INTO sources (id,game_server_id,side,source_key,label,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
    .run('src1', 's1', 'event', 'k1', '来源1', now, now);
  return { db, adb: toAsyncDatabase(db) };
}

let seq = 0;
function insertEvent(db, serverId, o = {}) {
  const now = nowIso();
  const r = db.prepare(
    `INSERT INTO events
      (game_server_id, kind, external_key, title, title_norm, starts_at, ends_at,
       starts_confidence, ends_confidence, status, needs_review, source_id, source_trust,
       content_hash, is_stale, first_seen_at, last_seen_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    serverId, o.kind ?? 'event', o.externalKey ?? `ek-${++seq}`, o.title ?? '标题', o.titleNorm ?? '标题',
    o.startsAt != null ? toIso(o.startsAt) : null, o.endsAt != null ? toIso(o.endsAt) : null,
    'exact', 'exact', o.status ?? 'active', o.needsReview ? 1 : 0, o.sourceId ?? null, 'official',
    o.contentHash ?? `h-${++seq}`, o.stale ? 1 : 0, now, now, now,
  );
  return Number(r.lastInsertRowid);
}

describe('sqlite preferences repo', () => {
  it('首次创建 version=1，返回事务内快照；重复 ID 去重', async () => {
    const { adb } = makeDb();
    const row = await putGamePreferences(adb, {
      followedServerIds: ['s1', 's1'], syncScope: 'followed',
      showForeignServers: true, onboardingDone: true, expectedVersion: null, userId: 'me',
    });
    assert.equal(row.version, 1);
    assert.deepEqual(row.followedServerIds, ['s1']);
    assert.equal(row.syncScope, 'followed');
    assert.equal(row.showForeignServers, true);
    assert.equal(row.onboardingDone, true);
    assert.equal(typeof row.updatedAt, 'number');
    assert.deepEqual(row.sourceToggles, {});
  });

  it('按 expectedVersion 递增，连续写入版本不重复', async () => {
    const { adb } = makeDb();
    const a = await putGamePreferences(adb, { followedServerIds: ['s1'], showForeignServers: true, onboardingDone: true, expectedVersion: null });
    assert.equal(a.version, 1);
    const b = await putGamePreferences(adb, { followedServerIds: ['s1'], showForeignServers: true, onboardingDone: true, expectedVersion: 1 });
    assert.equal(b.version, 2);
    const c = await putGamePreferences(adb, { followedServerIds: ['s2'], showForeignServers: false, onboardingDone: true, expectedVersion: 2 });
    assert.equal(c.version, 3);
    assert.deepEqual(c.followedServerIds, ['s2']);
  });

  it('省略 syncScope 时保留库中 followed 设置', async () => {
    const { adb } = makeDb();
    await putGamePreferences(adb, { followedServerIds: ['s1'], syncScope: 'followed', showForeignServers: false, onboardingDone: true, expectedVersion: null });
    const row = await putGamePreferences(adb, { followedServerIds: ['s1'], showForeignServers: false, onboardingDone: true, expectedVersion: 1 });
    assert.equal(row.syncScope, 'followed');
  });

  it('旧版本冲突抛 PreferencesConflictError(currentVersion)，且不写入', async () => {
    const { adb } = makeDb();
    await putGamePreferences(adb, { followedServerIds: ['s1'], showForeignServers: false, onboardingDone: true, expectedVersion: null });
    await assert.rejects(
      () => putGamePreferences(adb, { followedServerIds: ['s2'], showForeignServers: true, onboardingDone: true, expectedVersion: 7 }),
      (e) => e instanceof PreferencesConflictError && e.currentVersion === 1,
    );
    const read = await getGamePreferences(adb);
    assert.equal(read.version, 1);
    assert.deepEqual(read.followedServerIds, ['s1']);
  });

  it('关注未知区服抛 UnknownGameServerError，且不写任何数据', async () => {
    const { adb } = makeDb();
    await assert.rejects(
      () => putGamePreferences(adb, { followedServerIds: ['nope'], showForeignServers: true, onboardingDone: true, expectedVersion: null }),
      (e) => e instanceof UnknownGameServerError && e.serverIds.includes('nope'),
    );
    const read = await getGamePreferences(adb);
    assert.equal(read.version, null);
    assert.deepEqual(read.followedServerIds, []);
  });

  it('取消关注只置 is_followed=0，保留行', async () => {
    const { db, adb } = makeDb();
    await putGamePreferences(adb, { followedServerIds: ['s1', 's2'], showForeignServers: true, onboardingDone: true, expectedVersion: null });
    const row = await putGamePreferences(adb, { followedServerIds: ['s1'], showForeignServers: true, onboardingDone: true, expectedVersion: 1 });
    assert.deepEqual(row.followedServerIds, ['s1']);
    const kept = db.prepare('SELECT is_followed FROM game_subscriptions WHERE user_id = ? AND game_server_id = ?').get('me', 's2');
    assert.ok(kept, 's2 行应保留');
    assert.equal(Number(kept.is_followed), 0);
  });

  it('sourceToggles：默认空对象、提供时按 JSON 落库并回读', async () => {
    const { db, adb } = makeDb();
    const created = await putGamePreferences(adb, { followedServerIds: ['s1'], showForeignServers: true, onboardingDone: true, expectedVersion: null });
    assert.deepEqual(created.sourceToggles, {});

    const row = await putGamePreferences(adb, {
      followedServerIds: ['s1'], showForeignServers: true, onboardingDone: true, expectedVersion: 1,
      sourceToggles: { 's1:event': false, 's2:gacha': true },
    });
    assert.deepEqual(row.sourceToggles, { 's1:event': false, 's2:gacha': true });
    const stored = db.prepare('SELECT source_toggles FROM user_preferences WHERE user_id = ?').get('me');
    assert.deepEqual(JSON.parse(stored.source_toggles), { 's1:event': false, 's2:gacha': true });
  });

  it('sourceToggles：省略时保留已有开关，非法 JSON 读作 {}', async () => {
    const { db, adb } = makeDb();
    await putGamePreferences(adb, {
      followedServerIds: ['s1'], showForeignServers: true, onboardingDone: true, expectedVersion: null,
      sourceToggles: { 's1:event': false },
    });
    const kept = await putGamePreferences(adb, { followedServerIds: ['s1'], showForeignServers: false, onboardingDone: true, expectedVersion: 1 });
    assert.deepEqual(kept.sourceToggles, { 's1:event': false });

    db.prepare('UPDATE user_preferences SET source_toggles = ? WHERE user_id = ?').run('not-json', 'me');
    const read = await getGamePreferences(adb);
    assert.deepEqual(read.sourceToggles, {});
  });
});

describe('sqlite progress repo', () => {
  it('五态 upsert：completed/reward_claimed/ignored/回退语义', async () => {
    const { db, adb } = makeDb();
    const eid = insertEvent(db, 's1');

    let p = await upsertProgress(adb, { eventId: eid, status: 'in_progress' });
    assert.equal(p.status, 'in_progress');
    assert.equal(p.completedAt, null);
    assert.equal(p.rewardClaimedAt, null);

    p = await upsertProgress(adb, { eventId: eid, status: 'completed' });
    assert.equal(p.status, 'completed');
    assert.equal(typeof p.completedAt, 'number');
    const completedAt = p.completedAt;
    assert.equal(p.rewardClaimedAt, null);

    p = await upsertProgress(adb, { eventId: eid, status: 'reward_claimed' });
    assert.equal(p.completedAt, completedAt, 'completed_at 保留原完成时刻');
    assert.equal(typeof p.rewardClaimedAt, 'number');
    const rewardAt = p.rewardClaimedAt;

    p = await upsertProgress(adb, { eventId: eid, status: 'ignored' });
    assert.equal(p.completedAt, completedAt, 'ignored 保留 completed_at');
    assert.equal(p.rewardClaimedAt, rewardAt, 'ignored 保留 reward_claimed_at');

    p = await upsertProgress(adb, { eventId: eid, status: 'in_progress' });
    assert.equal(p.completedAt, null, '回退清空 completed_at');
    assert.equal(p.rewardClaimedAt, null, '回退清空 reward_claimed_at');
  });

  it('note：省略保留、传 null 清空', async () => {
    const { db, adb } = makeDb();
    const eid = insertEvent(db, 's1');
    let p = await upsertProgress(adb, { eventId: eid, status: 'in_progress', note: '备注A' });
    assert.equal(p.note, '备注A');
    p = await upsertProgress(adb, { eventId: eid, status: 'in_progress' });
    assert.equal(p.note, '备注A', '省略 note 保留原值');
    p = await upsertProgress(adb, { eventId: eid, status: 'in_progress', note: null });
    assert.equal(p.note, null, '传 null 清空');
  });

  it('getProgress 无行返回 null；delete 幂等', async () => {
    const { db, adb } = makeDb();
    const eid = insertEvent(db, 's1');
    assert.equal(await getProgress(adb, { eventId: eid }), null);
    await upsertProgress(adb, { eventId: eid, status: 'completed' });
    assert.equal((await getProgress(adb, { eventId: eid })).status, 'completed');
    assert.equal(await deleteProgress(adb, { eventId: eid }), true);
    assert.equal(await deleteProgress(adb, { eventId: eid }), false);
    assert.equal(await getProgress(adb, { eventId: eid }), null);
  });
});

describe('sqlite events repo', () => {
  it('时间窗求交 + 边界包含（ends_at 恰等于 from 仍命中）', async () => {
    const { db, adb } = makeDb();
    const eA = insertEvent(db, 's1', { startsAt: BASE - HOUR, endsAt: BASE + HOUR });
    const eB = insertEvent(db, 's1', { startsAt: BASE + 5 * HOUR, endsAt: BASE + 6 * HOUR });
    const eC = insertEvent(db, 's1', { startsAt: BASE - 3 * HOUR, endsAt: BASE }); // ends == from 边界
    const rows = await listEvents(adb, { from: BASE, to: BASE + 2 * HOUR, limit: 100 });
    const ids = rows.map((r) => r.id);
    assert.ok(ids.includes(eA), '窗口重叠应命中');
    assert.ok(ids.includes(eC), 'ends_at == from 边界应命中');
    assert.ok(!ids.includes(eB), '窗口不重叠应排除');
  });

  it('stale 默认隐藏，includeStale 显式带上', async () => {
    const { db, adb } = makeDb();
    const fresh = insertEvent(db, 's1', { title: 'fresh' });
    const stale = insertEvent(db, 's1', { title: 'stale', stale: true });
    const def = (await listEvents(adb, {})).map((r) => r.id);
    assert.ok(def.includes(fresh));
    assert.ok(!def.includes(stale));
    const withStale = (await listEvents(adb, { includeStale: true })).map((r) => r.id);
    assert.ok(withStale.includes(stale));
  });

  it('needsReview 默认包含，includeNeedsReview=false 时隐藏', async () => {
    const { db, adb } = makeDb();
    const normal = insertEvent(db, 's1', { title: 'n' });
    const review = insertEvent(db, 's1', { title: 'r', needsReview: true });
    const def = (await listEvents(adb, {})).map((r) => r.id);
    assert.ok(def.includes(review), '默认应包含待核对');
    const filtered = (await listEvents(adb, { includeNeedsReview: false })).map((r) => r.id);
    assert.ok(!filtered.includes(review));
    assert.ok(filtered.includes(normal));
  });

  it('ends_at NULL 排最后', async () => {
    const { db, adb } = makeDb();
    const dated = insertEvent(db, 's1', { startsAt: BASE, endsAt: BASE + HOUR });
    const open = insertEvent(db, 's1', { startsAt: null, endsAt: null });
    const rows = await listEvents(adb, {});
    assert.equal(rows.length, 2);
    assert.equal(rows[0].id, dated);
    assert.equal(rows[1].id, open);
    assert.equal(rows[1].endsAt, null);
  });

  it('进度关联到事件行；countEvents 与 listEvents 数量一致', async () => {
    const { db, adb } = makeDb();
    const eid = insertEvent(db, 's1', { startsAt: BASE, endsAt: BASE + HOUR });
    await upsertProgress(adb, { eventId: eid, status: 'completed', note: 'done' });
    const rows = await listEvents(adb, {});
    const hit = rows.find((r) => r.id === eid);
    assert.ok(hit);
    assert.equal(hit.progress.status, 'completed');
    assert.equal(hit.progress.note, 'done');
    assert.equal(typeof hit.progress.completedAt, 'number');
    assert.equal(await countEvents(adb, {}), rows.length);
  });

  it('按 gameServerIds 过滤（不跨区服混用）', async () => {
    const { db, adb } = makeDb();
    const s1e = insertEvent(db, 's1', { title: 's1-event' });
    const s2e = insertEvent(db, 's2', { title: 's2-event' });
    const rows = await listEvents(adb, { gameServerIds: ['s1'] });
    const ids = rows.map((r) => r.id);
    assert.ok(ids.includes(s1e));
    assert.ok(!ids.includes(s2e));
  });
});
