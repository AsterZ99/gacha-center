// SQLite 待办仓库（listTodos / countTodos）—— 与 MariaDB 版同语义，真实 SQLite 验证。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  openSqlite,
  migrateUpSqlite,
  toAsyncDatabase,
  listTodos,
  countTodos,
  upsertProgress,
  nowIso,
  toIso,
} from '../src/sqlite/index.ts';

const HOUR = 3600 * 1000;
const NOW = Date.now();

function makeDb() {
  const db = openSqlite(':memory:');
  migrateUpSqlite(db);
  const now = nowIso();
  db.prepare('INSERT INTO games (id,name,created_at,updated_at) VALUES (?,?,?,?)').run('g1', 'Game1', now, now);
  db.prepare('INSERT INTO game_servers (id,game_id,code,label,timezone,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
    .run('s1', 'g1', 'cn', '国服', 'Asia/Shanghai', now, now);
  db.prepare('INSERT INTO game_servers (id,game_id,code,label,timezone,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
    .run('s2', 'g1', 'jp', '日服', 'Asia/Tokyo', now, now);
  const adb = toAsyncDatabase(db);
  return { db, adb };
}

let seq = 0;
function insertEvent(db, serverId, o = {}) {
  const now = nowIso();
  const r = db.prepare(
    `INSERT INTO events
      (game_server_id, kind, external_key, title, title_norm, starts_at, ends_at,
       starts_confidence, ends_confidence, status, needs_review, source_trust,
       content_hash, is_stale, first_seen_at, last_seen_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    serverId, o.kind ?? 'event', o.externalKey ?? `ek-${++seq}`, o.title ?? '标题', o.titleNorm ?? '标题',
    o.startsAt != null ? toIso(o.startsAt) : null, o.endsAt != null ? toIso(o.endsAt) : null,
    'exact', 'exact', 'active', o.needsReview ? 1 : 0, 'official',
    o.contentHash ?? `h-${++seq}`, 0, now, now, now,
  );
  return Number(r.lastInsertRowid);
}

describe('sqlite listTodos / countTodos', () => {
  it('默认排除卡池与已完成，包含待核对与无进度行；未来优先、刚结束次之、无结束最后', async () => {
    const { db, adb } = makeDb();
    const eReview = insertEvent(db, 's1', { title: '待核对', endsAt: NOW + 0.5 * HOUR, needsReview: true });
    const eFuture1 = insertEvent(db, 's1', { title: '未来1', endsAt: NOW + 1 * HOUR });
    const eS2 = insertEvent(db, 's2', { title: '日服未来', endsAt: NOW + 1 * HOUR });
    const eFuture2 = insertEvent(db, 's1', { title: '未来2', endsAt: NOW + 2 * HOUR });
    const ePast = insertEvent(db, 's1', { title: '已结束', endsAt: NOW - 1 * HOUR });
    const eOpen = insertEvent(db, 's1', { title: '无结束', endsAt: null });
    const eGacha = insertEvent(db, 's1', { title: '卡池', kind: 'gacha', endsAt: NOW + 1 * HOUR });
    const eDone = insertEvent(db, 's1', { title: '已完成', endsAt: NOW + 1 * HOUR });
    await upsertProgress(adb, { eventId: eDone, status: 'completed' });

    const todos = await listTodos(adb, { userId: 'me' });
    const ids = todos.map((t) => t.id);
    assert.ok(ids.includes(eReview), '默认包含待核对');
    assert.ok(ids.includes(eFuture1) && ids.includes(eFuture2), '默认包含未完成待办');
    assert.ok(!ids.includes(eGacha), '卡池不是待办');
    assert.ok(!ids.includes(eDone), '已完成不在默认待办');

    assert.equal(ids[0], eReview, '最早到期（未来）排最前');
    assert.equal(ids[ids.length - 1], eOpen, '无结束时间排最后');
    assert.ok(ids.indexOf(eFuture1) < ids.indexOf(eFuture2), '未来按临近优先');
    assert.ok(ids.indexOf(eFuture2) < ids.indexOf(ePast), '刚结束的排在无结束前、未来后');
    assert.equal(await countTodos(adb, { userId: 'me' }), todos.length);
  });

  it('includeNeedsReview=false 排除待核对', async () => {
    const { db, adb } = makeDb();
    const normal = insertEvent(db, 's1', { endsAt: NOW + HOUR });
    const review = insertEvent(db, 's1', { endsAt: NOW + HOUR, needsReview: true });
    const ids = (await listTodos(adb, { userId: 'me', includeNeedsReview: false })).map((t) => t.id);
    assert.ok(ids.includes(normal));
    assert.ok(!ids.includes(review));
    assert.equal(await countTodos(adb, { userId: 'me', includeNeedsReview: false }), ids.length);
  });

  it('gameServerIds 过滤不跨区服混用', async () => {
    const { db, adb } = makeDb();
    const s1e = insertEvent(db, 's1', { endsAt: NOW + HOUR });
    const s2e = insertEvent(db, 's2', { endsAt: NOW + HOUR });
    const ids = (await listTodos(adb, { userId: 'me', gameServerIds: ['s2'] })).map((t) => t.id);
    assert.ok(ids.includes(s2e));
    assert.ok(!ids.includes(s1e));
  });

  it('statuses=completed 只返回已完成（不再把无进度行当 not_started）', async () => {
    const { db, adb } = makeDb();
    insertEvent(db, 's1', { endsAt: NOW + HOUR });
    const done = insertEvent(db, 's1', { endsAt: NOW + HOUR });
    await upsertProgress(adb, { eventId: done, status: 'completed' });
    const rows = await listTodos(adb, { userId: 'me', statuses: ['completed'] });
    assert.deepEqual(rows.map((t) => t.id), [done]);
    assert.equal(rows[0].progress.status, 'completed');
  });

  it('limit/offset 生效，limit 限制在 1..500', async () => {
    const { db, adb } = makeDb();
    for (let i = 0; i < 3; i++) insertEvent(db, 's1', { endsAt: NOW + (i + 1) * HOUR });
    assert.equal((await listTodos(adb, { userId: 'me', limit: 2 })).length, 2);
    assert.equal((await listTodos(adb, { userId: 'me', limit: 2, offset: 2 })).length, 1);
    assert.equal((await listTodos(adb, { userId: 'me', limit: 0 })).length, 1);
  });
});
