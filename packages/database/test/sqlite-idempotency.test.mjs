// SQLite 幂等仓库契约（真实 SQLite + migrateUpSqlite）：状态机与重放。
// 对齐 MariaDB src/repositories/idempotency.ts：fresh → complete → replay；abort 释放；
// unknown 保留占位拒自动重试；purge 只清已完成过期记录；过期 completed 原子重占。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqlite, toAsyncDatabase } from '../src/sqlite/connection.ts';
import { migrateUpSqlite, SQLITE_MIGRATIONS_DIR } from '../src/sqlite/migrate.ts';
import {
  beginIdempotency,
  completeIdempotency,
  abortIdempotency,
  markIdempotencyUnknown,
  purgeExpiredIdempotency,
} from '../src/sqlite/repositories/idempotency.ts';

const NOW = Date.parse('2026-11-24T02:00:00.000Z');
const HASH = 'a'.repeat(64);
const KEY = 'key-1';

function migrateSubset(db, versions) {
  const dir = mkdtempSync(join(tmpdir(), 'gc-sqlite-idem-'));
  try {
    for (const file of readdirSync(SQLITE_MIGRATIONS_DIR)) {
      if (versions.includes(file.slice(0, 4))) copyFileSync(join(SQLITE_MIGRATIONS_DIR, file), join(dir, file));
    }
    migrateUpSqlite(db, { migrationsDir: dir });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeDb() {
  const db = openSqlite(':memory:');
  migrateSubset(db, ['0031']);
  return { db, adb: toAsyncDatabase(db) };
}

describe('sqlite idempotency repo', () => {
  it('fresh 占位 → complete → 同键同 payload replay（返回首次结果）', async () => {
    const { adb } = makeDb();
    const begun = await beginIdempotency(adb, { key: KEY, requestHash: HASH, now: NOW });
    assert.equal(begun.kind, 'fresh');

    await completeIdempotency(adb, { key: KEY, statusCode: 201, responseJson: { ok: true, id: 7 }, now: NOW + 1000 });

    const replay = await beginIdempotency(adb, { key: KEY, requestHash: HASH, now: NOW + 2000 });
    assert.equal(replay.kind, 'replay');
    assert.equal(replay.record.statusCode, 201);
    assert.deepEqual(replay.record.responseJson, { ok: true, id: 7 });
  });

  it('同键异 payload → conflict；占位中 → in_progress', async () => {
    const { adb } = makeDb();
    assert.equal((await beginIdempotency(adb, { key: KEY, requestHash: HASH, now: NOW })).kind, 'fresh');
    assert.equal((await beginIdempotency(adb, { key: KEY, requestHash: HASH, now: NOW })).kind, 'in_progress');
    assert.equal((await beginIdempotency(adb, { key: KEY, requestHash: 'b'.repeat(64), now: NOW })).kind, 'conflict');
  });

  it('abort 只释放 status=0 的占位，之后可重新 fresh', async () => {
    const { adb } = makeDb();
    assert.equal((await beginIdempotency(adb, { key: KEY, requestHash: HASH, now: NOW })).kind, 'fresh');
    await abortIdempotency(adb, KEY);
    assert.equal((await beginIdempotency(adb, { key: KEY, requestHash: HASH, now: NOW })).kind, 'fresh');
  });

  it('markUnknown → 后续同键返回 unknown，绝不自动重执行', async () => {
    const { adb } = makeDb();
    assert.equal((await beginIdempotency(adb, { key: KEY, requestHash: HASH, now: NOW })).kind, 'fresh');
    await markIdempotencyUnknown(adb, { key: KEY, message: '回读失败', now: NOW });
    const again = await beginIdempotency(adb, { key: KEY, requestHash: HASH, now: NOW + 1000 });
    assert.equal(again.kind, 'unknown');
    // abort 不删除 unknown（只有 status=0）
    await abortIdempotency(adb, KEY);
    assert.equal((await beginIdempotency(adb, { key: KEY, requestHash: HASH, now: NOW + 2000 })).kind, 'unknown');
  });

  it('completed 过期 → 原子重占 fresh；status=0 过期 → unknown 不放行', async () => {
    const { adb } = makeDb();
    // completed 过期：写入一条已完成且 expires_at 已过期的行
    const expiredAt = new Date(NOW - 60_000).toISOString();
    adb.raw.prepare(
      `INSERT INTO idempotency_keys ("key",request_hash,status_code,response_json,created_at,expires_at)
       VALUES (?,?,?,?,?,?)`,
    ).run('done-expired', HASH, 200, '{"ok":1}', expiredAt, expiredAt);
    assert.equal((await beginIdempotency(adb, { key: 'done-expired', requestHash: HASH, now: NOW })).kind, 'fresh');

    // status=0 过期：提交状态不明 → unknown
    adb.raw.prepare(
      `INSERT INTO idempotency_keys ("key",request_hash,status_code,response_json,created_at,expires_at)
       VALUES (?,?,?,?,?,?)`,
    ).run('inprogress-expired', HASH, 0, 'null', expiredAt, expiredAt);
    assert.equal((await beginIdempotency(adb, { key: 'inprogress-expired', requestHash: HASH, now: NOW })).kind, 'unknown');
  });

  it('purgeExpiredIdempotency 只清已完成过期记录，保留 unknown 与 in-progress', async () => {
    const { adb } = makeDb();
    const expiredAt = new Date(NOW - 60_000).toISOString();
    const ins = adb.raw.prepare(
      `INSERT INTO idempotency_keys ("key",request_hash,status_code,response_json,created_at,expires_at)
       VALUES (?,?,?,?,?,?)`,
    );
    ins.run('done', HASH, 200, '{"ok":1}', expiredAt, expiredAt);
    ins.run('unknown', HASH, -1, '{"error":"uncertain"}', expiredAt, expiredAt);
    ins.run('running', HASH, 0, 'null', expiredAt, expiredAt);
    ins.run('future', HASH, 200, '{"ok":1}', new Date(NOW).toISOString(), new Date(NOW + 3600_000).toISOString());

    const purged = await purgeExpiredIdempotency(adb, NOW);
    assert.equal(purged, 1);
    const remaining = adb.raw.prepare('SELECT "key" AS k FROM idempotency_keys ORDER BY "key"').all().map((r) => r.k);
    assert.deepEqual(remaining, ['future', 'running', 'unknown']);
  });
});
