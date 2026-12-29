// 应用后端选择 + SQLite 默认后端契约（ADR-019 / GC_DB_BACKEND 显式化）。
// 全部跑在真实 SQLite 临时文件上；不连任何 MariaDB。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DatabaseBackendConfigError,
  openAppBackend,
  resolveDatabaseBackendConfig,
  sqlite,
} from '../src/index.ts';

async function tempDir() {
  return mkdtemp(join(tmpdir(), 'gc-backend-'));
}

describe('resolveDatabaseBackendConfig', () => {
  it('未配置数据库环境变量 → SQLite（默认 DATA_DIR/_local/gacha.sqlite）', () => {
    const cfg = resolveDatabaseBackendConfig({});
    assert.equal(cfg.kind, 'sqlite');
    assert.equal(cfg.dataDir, join(process.cwd(), '_local'));
    assert.equal(cfg.sqlitePath, join(process.cwd(), '_local', 'gacha.sqlite'));
  });

  it('DATA_DIR / SQLITE_PATH 覆盖 SQLite 路径', () => {
    const withData = resolveDatabaseBackendConfig({ DATA_DIR: '/tmp/gc-data' });
    assert.deepEqual(withData, { kind: 'sqlite', dataDir: '/tmp/gc-data', sqlitePath: '/tmp/gc-data/gacha.sqlite' });
    const withPath = resolveDatabaseBackendConfig({ DATA_DIR: '/tmp/gc-data', SQLITE_PATH: '/tmp/other.sqlite' });
    assert.equal(withPath.sqlitePath, '/tmp/other.sqlite');
  });

  it('DATABASE_URL 非空 → MariaDB，期望库名从 URL 取', () => {
    const cfg = resolveDatabaseBackendConfig({ DATABASE_URL: 'mysql://u:p@db.local:3306/gacha_dev' });
    assert.deepEqual(cfg, { kind: 'mariadb', expectedDb: 'gacha_dev' });
  });

  it('GC_DEV_DB_* 四项齐全 → MariaDB；缺一项 → 抛 database_config_incomplete（不再回退 SQLite）', () => {
    const full = {
      GC_DEV_DB_HOST: 'db', GC_DEV_DB_NAME: 'gacha_dev',
      GC_DEV_DB_APP_USER: 'gc_app', GC_DEV_DB_APP_PASSWORD: 'pw',
    };
    assert.deepEqual(resolveDatabaseBackendConfig(full), { kind: 'mariadb', expectedDb: 'gacha_dev' });
    const missing = { ...full, GC_DEV_DB_APP_PASSWORD: undefined };
    assert.throws(
      () => resolveDatabaseBackendConfig(missing),
      (e) => e instanceof DatabaseBackendConfigError
        && e.code === 'database_config_incomplete'
        && e.variables.includes('GC_DEV_DB_APP_PASSWORD')
        && !/pw|gacha_dev|gc_app|\bdb\b/.test(e.message),
      '缺一项应报配置不完整，消息只含变量名',
    );
  });

  it('GC_EXPECTED_DB_NAME 优先作为 MariaDB 期望库名', () => {
    const cfg = resolveDatabaseBackendConfig({
      GC_EXPECTED_DB_NAME: 'expected_db', GC_DEV_DB_HOST: 'db', GC_DEV_DB_NAME: 'gacha_dev',
      GC_DEV_DB_APP_USER: 'u', GC_DEV_DB_APP_PASSWORD: 'p',
    });
    assert.deepEqual(cfg, { kind: 'mariadb', expectedDb: 'expected_db' });
  });

  it('显式 GC_DB_BACKEND=mariadb（大小写/空白不敏感）缺项 → 类型化配置错误，不打开 SQLite', async () => {
    for (const value of ['mariadb', ' MariaDB ']) {
      assert.throws(
        () => resolveDatabaseBackendConfig({ GC_DB_BACKEND: value, GC_DEV_DB_HOST: 'db', GC_DEV_DB_NAME: 'gacha_dev', GC_DEV_DB_APP_USER: 'gc_app' }),
        (e) => e instanceof DatabaseBackendConfigError
          && e.code === 'database_config_incomplete'
          && e.variables.includes('GC_DEV_DB_APP_PASSWORD')
          && !/gacha_dev|gc_app/.test(e.message),
      );
      // 只有 DATABASE_URL 也视为完整
      assert.deepEqual(
        resolveDatabaseBackendConfig({ GC_DB_BACKEND: value, DATABASE_URL: 'mysql://u:p@db.local:3306/gacha_dev' }),
        { kind: 'mariadb', expectedDb: 'gacha_dev' },
      );
      // 显式 mariadb 但完全没有连接配置 → 缺全部四项
      assert.throws(
        () => resolveDatabaseBackendConfig({ GC_DB_BACKEND: value }),
        (e) => e instanceof DatabaseBackendConfigError
          && e.code === 'database_config_incomplete'
          && e.variables.length === 4,
      );
    }
  });

  it('显式 GC_DB_BACKEND=sqlite：无 MariaDB 变量 → SQLite；与 MariaDB 变量冲突 → 报错', () => {
    assert.equal(resolveDatabaseBackendConfig({ GC_DB_BACKEND: 'sqlite', DATA_DIR: '/tmp/d' }).kind, 'sqlite');
    assert.equal(resolveDatabaseBackendConfig({ GC_DB_BACKEND: ' SQLite ' }).kind, 'sqlite');
    for (const maria of [
      { DATABASE_URL: 'mysql://u:p@db.local:3306/gacha_dev' },
      { GC_EXPECTED_DB_NAME: 'gacha_dev' },
      { GC_DEV_DB_HOST: 'db' },
      { MIGRATION_DATABASE_URL: 'mysql://u:p@db.local:3306/gacha_dev' },
    ]) {
      assert.throws(
        () => resolveDatabaseBackendConfig({ GC_DB_BACKEND: 'sqlite', ...maria }),
        (e) => e instanceof DatabaseBackendConfigError
          && e.code === 'database_backend_conflict'
          && e.variables.length > 0,
        `sqlite 与 ${Object.keys(maria)[0]} 冲突应报错`,
      );
    }
  });

  it('未设置 GC_DB_BACKEND 但只有部分 GC_DEV_DB_* → 抛 database_config_incomplete（仍视为 MariaDB 意图）', () => {
    assert.throws(
      () => resolveDatabaseBackendConfig({ GC_DEV_DB_HOST: 'db', GC_DEV_DB_NAME: 'gacha_dev', GC_DEV_DB_APP_USER: 'gc_app' }),
      (e) => e instanceof DatabaseBackendConfigError
        && e.code === 'database_config_incomplete'
        && e.variables.length === 1 && e.variables[0] === 'GC_DEV_DB_APP_PASSWORD'
        && !/pw/g.test(e.message),
    );
    // 空的/空白变量不算「存在」
    assert.equal(
      resolveDatabaseBackendConfig({ GC_DEV_DB_HOST: '  ', DATABASE_URL: '', GC_EXPECTED_DB_NAME: '' }).kind,
      'sqlite',
    );
  });

  it('GC_DB_BACKEND 非法值 → database_backend_invalid（不猜默认）', () => {
    assert.throws(
      () => resolveDatabaseBackendConfig({ GC_DB_BACKEND: 'postgres' }),
      (e) => e instanceof DatabaseBackendConfigError && e.code === 'database_backend_invalid' && e.variables[0] === 'GC_DB_BACKEND',
    );
  });
});

describe('openAppBackend（SQLite）', () => {
  it('首次打开自动建库并应用 migrations；客户端持久化到文件', async () => {
    const dir = await tempDir();
    const sqlitePath = join(dir, 'gacha.sqlite');
    try {
      const backend = await openAppBackend({ DATA_DIR: dir, SQLITE_PATH: sqlitePath });
      assert.equal(backend.kind, 'sqlite');
      assert.equal(existsSync(sqlitePath), true, 'SQLite 文件应已生成');

      const created = await backend.auth.createApiClient({ name: 'web', scopes: ['read', 'write'] });
      assert.equal(typeof created.token, 'string');
      assert.equal(await backend.auth.countApiClients(), 1);
      await backend.close();

      // 重新打开同一路径：迁移幂等 + 数据仍在
      const reopened = await openAppBackend({ DATA_DIR: dir, SQLITE_PATH: sqlitePath });
      const clients = await reopened.auth.listApiClients();
      assert.equal(clients.length, 1);
      assert.equal(clients[0].name, 'web');
      assert.deepEqual(clients[0].scopes, ['read', 'write']);
      assert.ok(await reopened.ping());
      await reopened.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('createSyncStore 暴露采集存储方法（beginRun/finishRun）', async () => {
    const dir = await tempDir();
    const sqlitePath = join(dir, 'gacha.sqlite');
    const backend = await openAppBackend({ DATA_DIR: dir, SQLITE_PATH: sqlitePath });
    try {
      const store = backend.createSyncStore();
      assert.equal(typeof store.beginRun, 'function');
      assert.equal(typeof store.ensureCatalog, 'function');
      const runId = await store.beginRun({ trigger: 'manual', startedAt: Date.now(), coreVersion: 'test', serversTotal: 0 });
      assert.ok(Number.isInteger(runId) && runId > 0);
      await store.finishRun({
        runId, status: 'ok', finishedAt: Date.now(), durationMs: 1,
        counts: { ok: 0, nomatch: 0, down: 0 },
      });
    } finally {
      await backend.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('listTodos/countTodos 可用，默认排除卡池', async () => {
    const dir = await tempDir();
    const sqlitePath = join(dir, 'gacha.sqlite');
    const backend = await openAppBackend({ DATA_DIR: dir, SQLITE_PATH: sqlitePath });
    try {
      const cfg = resolveDatabaseBackendConfig({ DATA_DIR: dir, SQLITE_PATH: sqlitePath });
      const raw = sqlite.openSqlite(cfg.sqlitePath);
      const now = new Date().toISOString();
      const future = new Date(Date.now() + 3 * 3600_000).toISOString();
      raw.prepare('INSERT INTO games (id,name,created_at,updated_at) VALUES (?,?,?,?)').run('g1', 'Game', now, now);
      raw.prepare('INSERT INTO game_servers (id,game_id,code,label,timezone,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
        .run('s1', 'g1', 'cn', '国服', 'Asia/Shanghai', now, now);
      const ins = raw.prepare(
        `INSERT INTO events (game_server_id, kind, external_key, title, title_norm, ends_at,
           starts_confidence, ends_confidence, status, needs_review, source_trust, content_hash,
           is_stale, first_seen_at, last_seen_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      );
      ins.run('s1', 'event', 'ek-event', '活动', '活动', future, 'exact', 'exact', 'active', 0, 'official', 'h1', 0, now, now, now);
      ins.run('s1', 'gacha', 'ek-gacha', '卡池', '卡池', future, 'exact', 'exact', 'active', 0, 'official', 'h2', 0, now, now, now);
      raw.close();

      const todos = await backend.listTodos({ userId: 'me' });
      assert.equal(todos.length, 1, '默认待办应排除 gacha');
      assert.equal(todos[0].title, '活动');
      assert.equal(await backend.countTodos({ userId: 'me' }), 1);
    } finally {
      await backend.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('openAppBackend：配置不完整时抛错且**不创建 SQLite 文件**（显式 mariadb 缺密码 / 部分 GC_DEV_DB_*）', async () => {
    for (const env of [
      { GC_DB_BACKEND: 'mariadb', GC_DEV_DB_HOST: 'db', GC_DEV_DB_NAME: 'gacha_dev', GC_DEV_DB_APP_USER: 'gc_app' },
      { GC_DEV_DB_HOST: 'db', GC_DEV_DB_NAME: 'gacha_dev', GC_DEV_DB_APP_USER: 'gc_app' },
      { GC_DB_BACKEND: 'bogus' },
    ]) {
      const dir = await tempDir();
      try {
        const sqlitePath = join(dir, 'gacha.sqlite');
        await assert.rejects(
          () => openAppBackend({ ...env, DATA_DIR: dir, SQLITE_PATH: sqlitePath }),
          (e) => e instanceof DatabaseBackendConfigError,
        );
        assert.equal(existsSync(sqlitePath), false, '配置失败不得生成 SQLite 库文件');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  it('完整 MariaDB env（GC_DB_BACKEND=mariadb + GC_DEV_DB_* 齐全）被识别为 mariadb（不实际连接）', () => {
    const cfg = resolveDatabaseBackendConfig({
      GC_DB_BACKEND: 'mariadb',
      GC_DEV_DB_HOST: 'db.local', GC_DEV_DB_NAME: 'gacha_dev',
      GC_DEV_DB_APP_USER: 'gc_app', GC_DEV_DB_APP_PASSWORD: 'secret',
      GC_EXPECTED_DB_NAME: 'gacha_dev',
    });
    assert.deepEqual(cfg, { kind: 'mariadb', expectedDb: 'gacha_dev' });
  });

  it('SQLite 后端 auth.createSetupClients 原子批量创建：首次成功、二次 completed=false', async () => {
    const dir = await tempDir();
    const sqlitePath = join(dir, 'gacha.sqlite');
    const backend = await openAppBackend({ DATA_DIR: dir, SQLITE_PATH: sqlitePath });
    try {
      const first = await backend.auth.createSetupClients([
        { name: 'web', scopes: ['read', 'write'] },
        { name: 'agent', scopes: ['reminders'] },
      ]);
      assert.equal(first.completed, true);
      assert.equal(first.clients.length, 2);
      assert.ok(first.clients[0].token.length > 0);
      const second = await backend.auth.createSetupClients([{ name: 'x', scopes: ['read'] }]);
      assert.equal(second.completed, false);
      assert.deepEqual(second.clients, []);
      assert.equal(await backend.auth.countApiClients(), 2);
    } finally {
      await backend.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
