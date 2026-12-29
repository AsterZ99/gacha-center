// SQLite 迁移执行器（对应 MariaDB src/migrate.ts 的语义，但用 SQLite 方言）。
//
// 行为保证：
//   · 迁移文件 = `<version>_<name>.up.sql` + `.down.sql` 成对（AGENTS §4）；
//   · 已应用版本记录在 `schema_migrations`（version + name + checksum + applied_at），二次运行 = no-op；
//   · 已应用迁移的 checksum 漂移 → 抛 `SqliteMigrationError('checksum_drift')`，拒绝继续；
//   · 整个迁移批次在**一个事务**内执行（SQLite 的 DDL 可事务回滚，这一点强于 MariaDB）。
//
// 本执行器只维护 SQLite 自己的 migrations 目录，与 MariaDB 的 migrations 互不影响。
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { nowIso, openSqlite, withSqliteTransaction } from './connection.ts';

export const SQLITE_MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'migrations');

export class SqliteMigrationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'SqliteMigrationError';
    this.code = code;
  }
}

export interface SqliteMigrationFile {
  version: string;
  name: string;
  upPath: string;
  downPath: string;
}

export interface AppliedSqliteMigration {
  version: string;
  name: string;
  checksum: string;
}

/** 把目录里的文件名解析成迁移列表（严格：版本唯一、up/down 必须成对）。 */
export function listMigrationFiles(
  fileNames: string[],
  dir = SQLITE_MIGRATIONS_DIR,
): SqliteMigrationFile[] {
  const byVersion = new Map<string, Partial<SqliteMigrationFile>>();
  for (const file of fileNames) {
    const m = /^(\d{4})_(.+)\.(up|down)\.sql$/.exec(file);
    if (!m) continue;
    const [, version, name, kind] = m;
    const entry = byVersion.get(version) ?? { version, name };
    if (entry.name !== name) {
      throw new SqliteMigrationError('migration_name_mismatch',
        `迁移 ${version} 的 up/down 文件名不一致：${entry.name} vs ${name}`);
    }
    entry[kind === 'up' ? 'upPath' : 'downPath'] = join(dir, file);
    byVersion.set(version, entry);
  }
  const files: SqliteMigrationFile[] = [];
  for (const [version, entry] of [...byVersion.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (!entry.upPath || !entry.downPath) {
      throw new SqliteMigrationError('migration_missing_pair',
        `迁移 ${version} 必须是 .up.sql + .down.sql 成对存在`);
    }
    files.push(entry as SqliteMigrationFile);
  }
  return files;
}

export function checksumOf(text: string): string {
  return createHash('sha256').update(text.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

/** 拆分 SQL：去掉整行 `--` 注释与空语句。迁移 DDL 里没有字符串内分号。 */
export function splitSqlStatements(sql: string): string[] {
  return String(sql)
    .split(/\r?\n/)
    .filter((line) => !/^\s*--/.test(line))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function ensureSqliteMigrationsTable(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version TEXT NOT NULL PRIMARY KEY,
    name TEXT NOT NULL,
    checksum TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`);
}

function readApplied(db: DatabaseSync): AppliedSqliteMigration[] {
  const rows = db.prepare('SELECT version, name, checksum FROM schema_migrations ORDER BY version')
    .all() as Array<{ version: string; name: string; checksum: string }>;
  return rows.map((r) => ({ version: r.version, name: r.name, checksum: r.checksum }));
}

export interface PlanResult {
  pending: SqliteMigrationFile[];
  alreadyApplied: string[];
}

/** 计算待应用迁移；checksum 漂移或未知版本 → 抛错。 */
export function planMigrations(
  files: SqliteMigrationFile[],
  applied: AppliedSqliteMigration[],
  checksumByVersion: Record<string, string>,
): PlanResult {
  const appliedMap = new Map(applied.map((a) => [a.version, a]));
  const pending: SqliteMigrationFile[] = [];
  for (const f of files) {
    const done = appliedMap.get(f.version);
    if (!done) { pending.push(f); continue; }
    const expected = checksumByVersion[f.version];
    if (expected && done.checksum !== expected) {
      throw new SqliteMigrationError('checksum_drift',
        `迁移 ${f.version} 的文件内容与该版本应用时不一致（checksum 变化），拒绝继续`);
    }
  }
  const known = new Set(files.map((f) => f.version));
  const unknown = applied.filter((a) => !known.has(a.version)).map((a) => a.version);
  if (unknown.length) {
    throw new SqliteMigrationError('unknown_applied_migration',
      `库中记录了仓库里不存在的迁移版本：${unknown.join(', ')}`);
  }
  return { pending, alreadyApplied: applied.map((a) => a.version) };
}

export interface MigrateUpResult {
  applied: string[];
  noop: boolean;
}

/** 应用所有未完成的迁移（幂等）。整个批次在一个事务里执行。 */
export function migrateUpSqlite(
  db: DatabaseSync,
  options: { migrationsDir?: string } = {},
): MigrateUpResult {
  const dir = options.migrationsDir ?? SQLITE_MIGRATIONS_DIR;
  const files = listMigrationFiles(readdirSync(dir), dir);
  if (files.length === 0) {
    throw new SqliteMigrationError('no_migrations', `SQLite 迁移目录为空：${dir}`);
  }
  const contents: Record<string, string> = {};
  for (const f of files) contents[f.version] = readFileSync(f.upPath, 'utf8');
  const checksumByVersion: Record<string, string> = {};
  for (const f of files) checksumByVersion[f.version] = checksumOf(contents[f.version]);

  return withSqliteTransaction(db, (tx) => {
    ensureSqliteMigrationsTable(tx);
    const applied = readApplied(tx);
    const { pending } = planMigrations(files, applied, checksumByVersion);
    for (const file of pending) {
      for (const stmt of splitSqlStatements(contents[file.version])) {
        try {
          tx.exec(stmt);
        } catch (e) {
          throw new SqliteMigrationError('migration_failed',
            `迁移 ${file.version} 执行失败：${(e as Error).message.slice(0, 300)}`);
        }
      }
      tx.prepare('INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)')
        .run(file.version, file.name, checksumByVersion[file.version], nowIso());
    }
    return { applied: pending.map((f) => f.version), noop: pending.length === 0 };
  });
}

/** 回滚最近 N 个迁移（开发库用；DDL 在 SQLite 可回滚）。 */
export function migrateDownSqlite(
  db: DatabaseSync,
  steps = 1,
  options: { migrationsDir?: string } = {},
): { rolledBack: string[] } {
  const dir = options.migrationsDir ?? SQLITE_MIGRATIONS_DIR;
  const files = new Map(listMigrationFiles(readdirSync(dir), dir).map((f) => [f.version, f]));
  return withSqliteTransaction(db, (tx) => {
    ensureSqliteMigrationsTable(tx);
    const applied = readApplied(tx);
    const targets = applied.slice(-Math.max(1, steps)).reverse();
    const rolledBack: string[] = [];
    for (const a of targets) {
      const file = files.get(a.version);
      if (!file) throw new SqliteMigrationError('unknown_applied_migration', `找不到 ${a.version} 的 down 脚本`);
      for (const stmt of splitSqlStatements(readFileSync(file.downPath, 'utf8'))) {
        tx.exec(stmt);
      }
      tx.prepare('DELETE FROM schema_migrations WHERE version = ?').run(a.version);
      rolledBack.push(a.version);
    }
    return { rolledBack };
  });
}

/** 列出已应用版本（供测试/诊断）。 */
export function appliedSqliteMigrations(db: DatabaseSync): AppliedSqliteMigration[] {
  ensureSqliteMigrationsTable(db);
  return readApplied(db);
}

// ───────────────────────────── CLI（可选，仅手动运行） ─────────────────────────────

function isCli(): boolean {
  return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
}

if (isCli()) {
  const cmd = process.argv[2] ?? 'up';
  const path = process.env.SQLITE_PATH ?? ':memory:';
  const db = openSqlite(path);
  try {
    if (cmd === 'up') {
      const r = migrateUpSqlite(db);
      console.log(r.noop ? '[sqlite-migrate] 无待应用迁移（no-op）' : `[sqlite-migrate] 已应用：${r.applied.join(', ')}`);
    } else if (cmd === 'down') {
      const r = migrateDownSqlite(db);
      console.log(`[sqlite-migrate] 已回滚：${r.rolledBack.join(', ')}`);
    } else {
      console.error(`[sqlite-migrate] 未知命令：${cmd}（可用：up / down）`);
      process.exitCode = 2;
    }
  } finally {
    db.close();
  }
}
