// 迁移执行器与 preflight 的纯函数单测（不连库；真库验收见 scripts/verify-db.mjs）
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  splitSqlStatements, checksumOf, listMigrationFiles, planMigrations,
} from '../src/migrate.ts';
import {
  assertDatabaseName, assertNotPrivilegedUser, assertServerVersion, assertCharset, assertGrantsScoped,
  PreflightError,
} from '../src/preflight.ts';
import { parseDatabaseUrl, configFromEnv, loadDbConfig, DbConfigError } from '../src/connection.ts';

describe('splitSqlStatements', () => {
  it('去掉整行 -- 注释、空语句与多余空白', () => {
    const sql = `-- 头部注释
CREATE TABLE a (id int);

-- 中间注释
CREATE TABLE b (id int);
`;
    const stmts = splitSqlStatements(sql);
    assert.deepEqual(stmts, ['CREATE TABLE a (id int)', 'CREATE TABLE b (id int)']);
  });

  it('保留行内 -- 以外内容；空输入返回空数组', () => {
    assert.deepEqual(splitSqlStatements(''), []);
    assert.deepEqual(splitSqlStatements('-- 只有注释\n\n'), []);
  });

  it('SET FOREIGN_KEY_CHECKS 会作为独立语句保留（down 脚本依赖）', () => {
    const stmts = splitSqlStatements('SET FOREIGN_KEY_CHECKS = 0;\nDROP TABLE `a`;\nSET FOREIGN_KEY_CHECKS = 1;');
    assert.equal(stmts.length, 3);
    assert.equal(stmts[0], 'SET FOREIGN_KEY_CHECKS = 0');
  });
});

describe('checksumOf', () => {
  it('对 CRLF/LF 归一化后稳定（Windows 编辑不触发假 drift）', () => {
    assert.equal(checksumOf('a\r\nb\r\n'), checksumOf('a\nb\n'));
    assert.notEqual(checksumOf('a'), checksumOf('b'));
  });
});

describe('listMigrationFiles', () => {
  const names = ['0000_init.up.sql', '0000_init.down.sql', '0001_more.up.sql'];
  it('缺少 down 成对文件 → abort', () => {
    assert.throws(() => listMigrationFiles(names), (e) => e instanceof PreflightError && e.code === 'migration_missing_pair');
  });

  it('合法成对 → 按 version 排序，忽略非迁移文件', () => {
    const files = listMigrationFiles([...names, '0001_more.down.sql', 'README.md'], '/m');
    assert.deepEqual(files.map((f) => f.version), ['0000', '0001']);
    assert.ok(files[0].upPath.endsWith('0000_init.up.sql'));
  });

  it('up/down 文件名不一致 → abort', () => {
    assert.throws(
      () => listMigrationFiles(['0000_init.up.sql', '0000_other.down.sql'], '/m'),
      (e) => e instanceof PreflightError && e.code === 'migration_name_mismatch',
    );
  });
});

describe('planMigrations', () => {
  const files = listMigrationFiles(['0000_init.up.sql', '0000_init.down.sql'], '/m');
  it('已应用版本被跳过（二次运行 no-op 的基础）', () => {
    const { pending } = planMigrations(files, [{ version: '0000', name: 'init', checksum: 'x' }], { '0000': 'x' });
    assert.deepEqual(pending, []);
  });

  it('未应用版本进入 pending', () => {
    const { pending } = planMigrations(files, [], {});
    assert.equal(pending.length, 1);
    assert.equal(pending[0].version, '0000');
  });

  it('已应用文件的 checksum 变化 → abort（不得偷偷改历史迁移）', () => {
    assert.throws(
      () => planMigrations(files, [{ version: '0000', name: 'init', checksum: 'old' }], { '0000': 'new' }),
      (e) => e instanceof PreflightError && e.code === 'checksum_drift',
    );
  });

  it('库里有仓库中不存在的版本 → abort', () => {
    assert.throws(
      () => planMigrations(files, [{ version: '9999', name: 'ghost', checksum: 'x' }], {}),
      (e) => e instanceof PreflightError && e.code === 'unknown_applied_migration',
    );
  });
});

describe('preflight 断言（ADR-015 连错库 / root / 最小权限）', () => {
  it('库名不一致必须 abort', () => {
    assert.throws(() => assertDatabaseName('hermes_prod', 'gacha_center_dev'),
      (e) => e instanceof PreflightError && e.code === 'wrong_database');
    assert.throws(() => assertDatabaseName(null, 'gacha_center_dev'),
      (e) => e instanceof PreflightError && e.code === 'no_database');
    assert.doesNotThrow(() => assertDatabaseName('gacha_center_dev', 'gacha_center_dev'));
  });

  it('root 一律拒绝，专用账号放行', () => {
    assert.throws(() => assertNotPrivilegedUser('root@192.0.2.10'),
      (e) => e instanceof PreflightError && e.code === 'privileged_user');
    assert.doesNotThrow(() => assertNotPrivilegedUser('gc_app@%'));
    assert.doesNotThrow(() => assertNotPrivilegedUser('gc_migrate@%'));
  });

  it('版本下限 10.5', () => {
    assert.doesNotThrow(() => assertServerVersion('13.0.2-MariaDB-ubu2604'));
    assert.doesNotThrow(() => assertServerVersion('10.5.1-MariaDB'));
    assert.throws(() => assertServerVersion('10.4.9-MariaDB'),
      (e) => e instanceof PreflightError && e.code === 'unsupported_version');
    assert.throws(() => assertServerVersion('nonsense'),
      (e) => e instanceof PreflightError && e.code === 'unknown_version');
  });

  it('字符集必须是 utf8mb4', () => {
    assert.doesNotThrow(() => assertCharset('utf8mb4'));
    assert.throws(() => assertCharset('utf8'), (e) => e instanceof PreflightError && e.code === 'wrong_charset');
  });

  it('全局权限拒绝；必须有目标库授权', () => {
    const ok = [
      'GRANT USAGE ON *.* TO `gc_app`@`%`',
      'GRANT SELECT, INSERT, UPDATE, DELETE ON `gacha_center_dev`.* TO `gc_app`@`%`',
    ];
    assert.doesNotThrow(() => assertGrantsScoped(ok, 'gacha_center_dev'));
    assert.throws(() => assertGrantsScoped([
      'GRANT ALL PRIVILEGES ON *.* TO `gc_app`@`%`',
      'GRANT SELECT ON `gacha_center_dev`.* TO `gc_app`@`%`',
    ], 'gacha_center_dev'), (e) => e instanceof PreflightError && e.code === 'overbroad_grant');
    assert.throws(() => assertGrantsScoped(['GRANT USAGE ON *.* TO `gc_app`@`%`'], 'gacha_center_dev'),
      (e) => e instanceof PreflightError && e.code === 'no_scoped_grant');
  });
});

describe('连接配置（不得内置生产连接串）', () => {
  it('parseDatabaseUrl 解析并还原 URL-encode 的密码', () => {
    const pw = ['p', '@', 's', 's', '/', 'w', 'o', 'r', 'd'].join('');
    const cfg = parseDatabaseUrl(`mysql://gc_migrate:${encodeURIComponent(pw)}@db.local:3307/gacha_center_dev`);
    assert.equal(cfg.host, 'db.local');
    assert.equal(cfg.port, 3307);
    assert.equal(cfg.user, 'gc_migrate');
    assert.equal(cfg.password, pw);
    assert.equal(cfg.database, 'gacha_center_dev');
  });

  it('非 mysql 协议 / 缺库名 → abort', () => {
    assert.throws(() => parseDatabaseUrl('postgres://x@y/z'), (e) => e instanceof DbConfigError);
    assert.throws(() => parseDatabaseUrl('mysql://x@y/'), (e) => e instanceof DbConfigError);
  });

  it('没有环境变量时不得猜默认值（宁可直接失败）', () => {
    assert.throws(() => configFromEnv('app', {}), (e) => e instanceof DbConfigError && e.code === 'missing_env');
  });

  it('migrate 角色优先 MIGRATION_DATABASE_URL（不得拿运行账号跑 DDL）', () => {
    const mk = (user, pass) => `mysql://${user}:${pass}@db.local:3306/gacha_center_dev`;
    const env = {
      DATABASE_URL: mk('gc_app', 'app-pw'),
      MIGRATION_DATABASE_URL: mk('gc_migrate', 'mig-pw'),
    };
    assert.equal(loadDbConfig('migrate', env).user, 'gc_migrate');
    assert.equal(loadDbConfig('app', env).user, 'gc_app');
  });

  it('按角色选择账号：app 用 gc_app，migrate 用 gc_migrate', () => {
    const env = {
      GC_DEV_DB_HOST: 'h', GC_DEV_DB_PORT: '3306', GC_DEV_DB_NAME: 'gacha_center_dev',
      GC_DEV_DB_APP_USER: 'gc_app', GC_DEV_DB_APP_PASSWORD: 'a',
      GC_DEV_DB_MIGRATE_USER: 'gc_migrate', GC_DEV_DB_MIGRATE_PASSWORD: 'm',
    };
    assert.equal(configFromEnv('app', env).user, 'gc_app');
    assert.equal(configFromEnv('migrate', env).user, 'gc_migrate');
  });
});
