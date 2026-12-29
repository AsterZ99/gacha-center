// SQLite 核心：连接 / 事务 / 迁移幂等与 checksum 漂移 / 一致性备份恢复。真实 SQLite 上跑。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  openSqlite,
  withSqliteTransaction,
  toAsyncDatabase,
  nowIso,
  initSqliteSchema,
  migrateUpSqlite,
  migrateDownSqlite,
  appliedSqliteMigrations,
  SqliteMigrationError,
  backupSqlite,
  restoreSqlite,
  verifySqliteIntegrity,
} from '../src/sqlite/index.ts';

function withTmp(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'gc-sqlite-core-'));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  try {
    const result = fn(dir);
    if (result && typeof result.then === 'function') return result.finally(cleanup);
    cleanup();
    return result;
  } catch (e) {
    cleanup();
    throw e;
  }
}

function seedBasic(db) {
  const now = nowIso();
  db.prepare('INSERT INTO games (id,name,created_at,updated_at) VALUES (?,?,?,?)').run('g1', 'Game1', now, now);
  db.prepare('INSERT INTO game_servers (id,game_id,code,label,timezone,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
    .run('s1', 'g1', 'cn', '国服', 'Asia/Shanghai', now, now);
  db.prepare('INSERT INTO sources (id,game_server_id,side,source_key,label,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
    .run('src1', 's1', 'event', 'k1', '来源1', now, now);
  db.prepare('INSERT INTO events (game_server_id,kind,external_key,title,title_norm,starts_at,ends_at,content_hash,first_seen_at,last_seen_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run('s1', 'event', 'ek1', '标题1', '标题1', now, now, 'h1', now, now, now);
}

describe('sqlite connection / transaction', () => {
  it('内存库：foreign_keys 开启、busy_timeout 生效', () => {
    const db = openSqlite(':memory:', { busyTimeoutMs: 1234 });
    try {
      assert.equal(Number(db.prepare('PRAGMA foreign_keys').get().foreign_keys), 1);
      const bt = db.prepare('PRAGMA busy_timeout').get();
      assert.equal(Number(Object.values(bt)[0]), 1234);
    } finally {
      db.close();
    }
  });

  it('文件库：journal_mode=WAL', () => withTmp((dir) => {
    const db = openSqlite(join(dir, 'wal.sqlite'));
    try {
      const mode = db.prepare('PRAGMA journal_mode').get().journal_mode;
      assert.equal(String(mode).toLowerCase(), 'wal');
    } finally {
      db.close();
    }
  }));

  it('事务提交生效；抛异常则整体回滚', () => {
    const db = openSqlite(':memory:');
    try {
      db.exec('CREATE TABLE t (a INTEGER)');
      withSqliteTransaction(db, (tx) => { tx.prepare('INSERT INTO t (a) VALUES (?)').run(1); });
      assert.equal(Number(db.prepare('SELECT COUNT(*) AS c FROM t').get().c), 1);
      assert.throws(
        () => withSqliteTransaction(db, (tx) => {
          tx.prepare('INSERT INTO t (a) VALUES (?)').run(2);
          throw new Error('boom');
        }),
        /boom/,
      );
      assert.equal(Number(db.prepare('SELECT COUNT(*) AS c FROM t').get().c), 1);
    } finally {
      db.close();
    }
  });

  it('嵌套事务用保存点：内层回滚不影响外层已写入的行', () => {
    const db = openSqlite(':memory:');
    try {
      db.exec('CREATE TABLE t (a INTEGER)');
      withSqliteTransaction(db, (tx) => {
        tx.prepare('INSERT INTO t (a) VALUES (?)').run(1);
        assert.throws(() => withSqliteTransaction(tx, (inner) => {
          inner.prepare('INSERT INTO t (a) VALUES (?)').run(2);
          throw new Error('inner');
        }), /inner/);
        tx.prepare('INSERT INTO t (a) VALUES (?)').run(3);
      });
      const vals = db.prepare('SELECT a FROM t ORDER BY a').all().map((r) => Number(r.a));
      assert.deepEqual(vals, [1, 3]);
    } finally {
      db.close();
    }
  });

  it('AsyncDatabase 把同步 API 包成 Promise，事务异常回滚', async () => {
    const db = openSqlite(':memory:');
    try {
      db.exec('CREATE TABLE t (a INTEGER)');
      const adb = toAsyncDatabase(db);
      await adb.transaction(async (tx) => { await tx.prepare('INSERT INTO t (a) VALUES (?)').run(5); });
      assert.equal(Number((await adb.prepare('SELECT a FROM t').get()).a), 5);
      await assert.rejects(() => adb.transaction(async (tx) => {
        await tx.prepare('INSERT INTO t (a) VALUES (?)').run(6);
        throw new Error('x');
      }), /x/);
      assert.equal(Number((await adb.prepare('SELECT COUNT(*) AS c FROM t').get()).c), 1);
      await adb.close();
    } finally {
      try { db.close(); } catch { /* already closed */ }
    }
  });
});

describe('sqlite migrate', () => {
  it('首次应用全部迁移；二次运行为 no-op', () => withTmp((dir) => {
    const db = openSqlite(join(dir, 'm.sqlite'));
    try {
      const r1 = migrateUpSqlite(db);
      assert.equal(r1.noop, false);
      assert.ok(r1.applied.length >= 6, `applied=${r1.applied.join(',')}`);
      const r2 = migrateUpSqlite(db);
      assert.equal(r2.noop, true);
      assert.deepEqual(r2.applied, []);
      const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
      for (const t of ['games', 'game_servers', 'sources', 'events', 'user_preferences', 'game_subscriptions', 'event_progress', 'schema_migrations']) {
        assert.ok(names.includes(t), `missing table ${t}`);
      }
    } finally {
      db.close();
    }
  }));

  it('已应用迁移的 checksum 漂移被拒绝', () => withTmp((dir) => {
    const mdir = join(dir, 'migrations');
    mkdirSync(mdir);
    writeFileSync(join(mdir, '0001_t.up.sql'), 'CREATE TABLE t (a INTEGER);');
    writeFileSync(join(mdir, '0001_t.down.sql'), 'DROP TABLE t;');
    const db = openSqlite(':memory:');
    try {
      const r = migrateUpSqlite(db, { migrationsDir: mdir });
      assert.deepEqual(r.applied, ['0001']);
      // 修改已应用文件 → checksum 漂移
      writeFileSync(join(mdir, '0001_t.up.sql'), 'CREATE TABLE t (a INTEGER, b TEXT);');
      assert.throws(
        () => migrateUpSqlite(db, { migrationsDir: mdir }),
        (e) => e instanceof SqliteMigrationError && e.code === 'checksum_drift',
      );
    } finally {
      db.close();
    }
  }));

  it('migrate down 回滚最近一个迁移并删除记账', () => {
    const db = openSqlite(':memory:');
    try {
      const up = migrateUpSqlite(db);
      const last = up.applied[up.applied.length - 1];
      const down = migrateDownSqlite(db, 1);
      assert.deepEqual(down.rolledBack, [last]);
      assert.ok(!appliedSqliteMigrations(db).some((m) => m.version === last));
    } finally {
      db.close();
    }
  });

  it('initSqliteSchema 与迁移得到的列集合一致', () => {
    const a = openSqlite(':memory:');
    const b = openSqlite(':memory:');
    try {
      initSqliteSchema(a);
      migrateUpSqlite(b);
      for (const t of ['games', 'game_servers', 'sources', 'events', 'user_preferences', 'game_subscriptions', 'event_progress']) {
        const ca = a.prepare(`PRAGMA table_info(${t})`).all().map((r) => r.name).sort();
        const cb = b.prepare(`PRAGMA table_info(${t})`).all().map((r) => r.name).sort();
        assert.deepEqual(ca, cb, `columns of ${t}`);
      }
    } finally {
      a.close();
      b.close();
    }
  });
});

describe('sqlite backup / restore', () => {
  it('一致性备份可打开；恢复后数据与备份时刻一致', () => withTmp(async (dir) => {
    const srcPath = join(dir, 'src.sqlite');
    const bakPath = join(dir, 'bak.sqlite');
    const dstPath = join(dir, 'dst.sqlite');
    const db = openSqlite(srcPath);
    try {
      initSqliteSchema(db);
      seedBasic(db);
      await backupSqlite(db, bakPath);
      // 备份后继续写源库，不应影响已生成的备份
      const now = nowIso();
      db.prepare('INSERT INTO games (id,name,created_at,updated_at) VALUES (?,?,?,?)').run('g2', 'Game2', now, now);
      assert.equal(Number(db.prepare('SELECT COUNT(*) AS c FROM games').get().c), 2);

      const b = openSqlite(bakPath, { readonly: true });
      try {
        assert.equal(Number(b.prepare('SELECT COUNT(*) AS c FROM games').get().c), 1);
      } finally {
        b.close();
      }

      await restoreSqlite(bakPath, dstPath);
      assert.equal(verifySqliteIntegrity(dstPath).ok, true);
      const d = openSqlite(dstPath, { readonly: true });
      try {
        assert.equal(Number(d.prepare('SELECT COUNT(*) AS c FROM games').get().c), 1);
        assert.equal(Number(d.prepare('SELECT COUNT(*) AS c FROM events').get().c), 1);
      } finally {
        d.close();
      }
    } finally {
      db.close();
    }
  }));
});
