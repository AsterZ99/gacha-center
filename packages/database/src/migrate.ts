// 迁移执行器：0000_init 起，每个迁移 = `<version>_<name>.up.sql` + `.down.sql` 成对（AGENTS §4）。
//
// 行为保证（M1 验收 ⑥）：
//   · 迁移前 preflight：库名必须等于期望值（连错库 abort）、账号不能是 root、版本/字符集/授权范围合规；
//   · 已应用的迁移按 version 记录在 `schema_migrations`，**二次运行 = no-op**；
//   · 迁移文件的 checksum 与库中记录不一致 → abort（防止"改了已应用的 SQL"）；
//   · 获取 GET_LOCK 防止并发迁移。
//
// 注意：MariaDB 的 DDL 会隐式提交，单条迁移**无法**整体回滚 —— 所以 down 脚本必须成对提供；
// 业务写入的事务回滚由 DML 测试（DML 事务）单独验证，两者不是一回事。
//
// CLI：
//   node src/migrate.ts up        # 应用未完成的迁移（幂等）
//   node src/migrate.ts status    # 列出文件与已应用版本
//   node src/migrate.ts down --yes [--steps N]   # 回滚（仅开发库；破坏性，需显式 --yes）
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Connection } from 'mysql2/promise';
import { loadDbConfig, openConnection } from './connection.ts';
import { PreflightError, runPreflight } from './preflight.ts';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
const LOCK_NAME = 'gacha_center_migrate';

export interface MigrationFile {
  version: string;
  name: string;
  upPath: string;
  downPath: string;
}

export interface AppliedMigration {
  version: string;
  name: string;
  checksum: string;
}

/** 把目录里的文件名解析成迁移列表（严格：版本唯一、up/down 必须成对）。 */
export function listMigrationFiles(fileNames: string[], dir = MIGRATIONS_DIR): MigrationFile[] {
  const byVersion = new Map<string, Partial<MigrationFile>>();
  for (const file of fileNames) {
    const m = /^(\d{4})_(.+)\.(up|down)\.sql$/.exec(file);
    if (!m) continue;
    const [, version, name, kind] = m;
    const entry = byVersion.get(version) ?? { version, name };
    if (entry.name !== name) {
      throw new PreflightError('migration_name_mismatch',
        `迁移 ${version} 的 up/down 文件名不一致：${entry.name} vs ${name}`);
    }
    entry[kind === 'up' ? 'upPath' : 'downPath'] = join(dir, file);
    byVersion.set(version, entry);
  }
  const files: MigrationFile[] = [];
  for (const [version, entry] of [...byVersion.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (!entry.upPath || !entry.downPath) {
      throw new PreflightError('migration_missing_pair',
        `迁移 ${version} 必须是 .up.sql + .down.sql 成对存在`);
    }
    files.push(entry as MigrationFile);
  }
  return files;
}

/** 计算待应用/已应用。checksum 不一致 = 有人改了已应用的文件 → abort。 */
export function planMigrations(
  files: MigrationFile[],
  applied: AppliedMigration[],
  checksumByVersion: Record<string, string>,
): { pending: MigrationFile[]; alreadyApplied: string[] } {
  const appliedMap = new Map(applied.map((a) => [a.version, a]));
  const pending: MigrationFile[] = [];
  for (const f of files) {
    const done = appliedMap.get(f.version);
    if (!done) { pending.push(f); continue; }
    const expected = checksumByVersion[f.version];
    if (expected && done.checksum !== expected) {
      throw new PreflightError('checksum_drift',
        `迁移 ${f.version} 的文件内容与该版本应用时不一致（checksum 变化），拒绝继续`);
    }
  }
  const known = new Set(files.map((f) => f.version));
  const unknown = applied.filter((a) => !known.has(a.version)).map((a) => a.version);
  if (unknown.length) {
    throw new PreflightError('unknown_applied_migration',
      `库中记录了仓库里不存在的迁移版本：${unknown.join(', ')}`);
  }
  return { pending, alreadyApplied: applied.map((a) => a.version) };
}

/** 拆分 SQL：去掉整行 `--` 注释与空语句。DDL 里没有字符串内分号（生成器保证）。 */
export function splitSqlStatements(sql: string): string[] {
  return String(sql)
    .split(/\r?\n/)
    .filter((line) => !/^\s*--/.test(line))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function checksumOf(text: string): string {
  return createHash('sha256').update(text.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

export async function ensureMigrationsTable(conn: Connection): Promise<void> {
  await conn.query(`
CREATE TABLE IF NOT EXISTS \`schema_migrations\` (
  \`version\` varchar(32) NOT NULL,
  \`name\` varchar(191) NOT NULL,
  \`checksum\` varchar(64) NOT NULL,
  \`applied_at\` datetime(3) NOT NULL,
  CONSTRAINT \`schema_migrations_version\` PRIMARY KEY (\`version\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}

async function readApplied(conn: Connection): Promise<AppliedMigration[]> {
  const [rows] = await conn.query('SELECT version, name, checksum FROM `schema_migrations` ORDER BY version');
  return (rows as Array<{ version: string; name: string; checksum: string }>).map((r) => ({
    version: r.version, name: r.name, checksum: r.checksum,
  }));
}

export interface MigrateResult {
  applied: string[];
  noop: boolean;
  report: Awaited<ReturnType<typeof runPreflight>>;
}

/** 应用所有未完成的迁移（幂等）。 */
export async function migrateUp(conn: Connection, expectedDb: string): Promise<MigrateResult> {
  const report = await runPreflight(conn, expectedDb);
  const [lockRows] = await conn.query('SELECT GET_LOCK(?, 15) AS ok', [LOCK_NAME]);
  if ((lockRows as Array<{ ok: number }>)[0]?.ok !== 1) {
    throw new PreflightError('migration_lock', '另一个迁移正在进行（GET_LOCK 超时）');
  }
  try {
    await ensureMigrationsTable(conn);
    const fileNames = await readdir(MIGRATIONS_DIR);
    const files = listMigrationFiles(fileNames);
    if (files.length === 0) throw new PreflightError('no_migrations', `迁移目录为空：${MIGRATIONS_DIR}`);
    const contents = Object.fromEntries(
      await Promise.all(files.map(async (f) => [f.version, await readFile(f.upPath, 'utf8')] as const)),
    );
    const checksumByVersion = Object.fromEntries(files.map((f) => [f.version, checksumOf(contents[f.version])]));
    const applied = await readApplied(conn);
    const { pending } = planMigrations(files, applied, checksumByVersion);

    for (const file of pending) {
      const statements = splitSqlStatements(contents[file.version]);
      for (const stmt of statements) {
        try {
          await conn.query(stmt);
        } catch (e) {
          throw new PreflightError('migration_failed',
            `迁移 ${file.version} 执行失败：${(e as Error).message.slice(0, 300)}`);
        }
      }
      await conn.query(
        'INSERT INTO `schema_migrations` (version, name, checksum, applied_at) VALUES (?, ?, ?, UTC_TIMESTAMP(3))',
        [file.version, file.name, checksumByVersion[file.version]],
      );
    }
    return { applied: pending.map((f) => f.version), noop: pending.length === 0, report };
  } finally {
    await conn.query('SELECT RELEASE_LOCK(?)', [LOCK_NAME]).catch(() => {});
  }
}

/** 回滚最近 N 个迁移（仅开发库；调用方必须显式确认）。 */
export async function migrateDown(conn: Connection, expectedDb: string, steps = 1): Promise<{ rolledBack: string[] }> {
  await runPreflight(conn, expectedDb);
  await ensureMigrationsTable(conn);
  const applied = await readApplied(conn);
  const targets = applied.slice(-Math.max(1, steps)).reverse();
  const fileNames = await readdir(MIGRATIONS_DIR);
  const files = new Map(listMigrationFiles(fileNames).map((f) => [f.version, f]));
  const rolledBack: string[] = [];
  for (const a of targets) {
    const file = files.get(a.version);
    if (!file) throw new PreflightError('unknown_applied_migration', `找不到 ${a.version} 的 down 脚本`);
    const sql = await readFile(file.downPath, 'utf8');
    for (const stmt of splitSqlStatements(sql)) {
      await conn.query(stmt);
    }
    await conn.query('DELETE FROM `schema_migrations` WHERE version = ?', [a.version]);
    rolledBack.push(a.version);
  }
  return { rolledBack };
}

// ───────────────────────────── CLI ─────────────────────────────

async function main(argv: string[]): Promise<number> {
  const cmd = argv[2] ?? 'up';
  const cfg = loadDbConfig('migrate');
  const conn = await openConnection('migrate');
  try {
    if (cmd === 'up') {
      const r = await migrateUp(conn, cfg.expectedDatabase);
      // 只打印状态摘要，不打印主机/账号/密码（ADR-015）
      console.log(r.noop
        ? '[migrate] 无待应用迁移（二次运行 no-op）'
        : `[migrate] 已应用：${r.applied.join(', ')}`);
      console.log(`[migrate] preflight ok：库=${r.report.database} charset=${r.report.charset} 版本=${r.report.serverVersion}`);
      return 0;
    }
    if (cmd === 'status') {
      const report = await runPreflight(conn, cfg.expectedDatabase);
      await ensureMigrationsTable(conn);
      const files = listMigrationFiles(await readdir(MIGRATIONS_DIR));
      const applied = new Set((await readApplied(conn)).map((a) => a.version));
      for (const f of files) console.log(`${applied.has(f.version) ? '✅' : '⬜'} ${f.version}_${f.name}`);
      console.log(`[status] 库=${report.database} charset=${report.charset} 版本=${report.serverVersion}`);
      return 0;
    }
    if (cmd === 'down') {
      const yes = argv.includes('--yes');
      const stepsIdx = argv.indexOf('--steps');
      const steps = stepsIdx > -1 ? Number(argv[stepsIdx + 1]) : 1;
      if (!yes) {
        console.error('[migrate] down 是破坏性操作（DROP TABLE），必须显式加 --yes；且只允许开发库');
        return 2;
      }
      const r = await migrateDown(conn, cfg.expectedDatabase, steps);
      console.log(`[migrate] 已回滚：${r.rolledBack.join(', ')}`);
      return 0;
    }
    console.error(`[migrate] 未知命令：${cmd}（可用：up / status / down --yes）`);
    return 2;
  } finally {
    await conn.end().catch(() => {});
  }
}

const isCli = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isCli) {
  main(process.argv)
    .then((code) => { process.exitCode = code; })
    .catch((e) => {
      // 失败一律可诊断，但不泄露连接串
      console.error(`[migrate] 失败：${(e as Error).message}`);
      process.exitCode = 1;
    });
}