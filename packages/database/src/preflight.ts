// 迁移/连接前自检（ADR-002 / ADR-015）：版本、库名、字符集、账号与授权范围。
// 任一不满足 → abort（fail-fast 好过带病运行）。**只读**：本模块不写任何数据。
import type { Connection } from 'mysql2/promise';

export class PreflightError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'PreflightError';
    this.code = code;
  }
}

export interface PreflightReport {
  database: string;
  serverVersion: string;
  charset: string;
  collation: string;
  currentUser: string;
  sessionTimezone: string;
  grants: string[];
}

/** 连错库必须 abort —— 这是 ADR-015 的硬要求，不是提示。 */
export function assertDatabaseName(actual: string | null | undefined, expected: string): void {
  if (!actual) throw new PreflightError('no_database', '连接没有选中任何库（DATABASE_URL 缺库名？）');
  if (actual !== expected) {
    throw new PreflightError('wrong_database',
      `拒绝在错误的库上操作：当前库名 "${actual}"，期望 "${expected}"（ADR-015：只允许本项目隔离库）`);
  }
}

/** root 只由管理员用于一次性建库；应用与迁移入口一律拒绝。 */
export function assertNotPrivilegedUser(currentUser: string): void {
  const name = String(currentUser || '').split('@')[0];
  if (name === 'root') {
    throw new PreflightError('privileged_user',
      '当前连接使用 root。ADR-015 要求应用/迁移使用专用账号（gc_app / gc_migrate），root 只用于一次性 bootstrap');
  }
}

/** MariaDB ≥ 10.5（项目最低要求；文档见 docs/database.md）。 */
export function assertServerVersion(version: string, minMajor = 10, minMinor = 5): void {
  const m = /^(\d+)\.(\d+)/.exec(String(version || ''));
  if (!m) throw new PreflightError('unknown_version', `无法解析 MariaDB 版本："${version}"`);
  const major = Number(m[1]);
  const minor = Number(m[2]);
  if (major < minMajor || (major === minMajor && minor < minMinor)) {
    throw new PreflightError('unsupported_version',
      `MariaDB 版本过低：${version}（需要 ≥ ${minMajor}.${minMinor}）`);
  }
}

/** 库/表/连接必须 utf8mb4（中文 + emoji + 书名号）。 */
export function assertCharset(charset: string | null | undefined): void {
  if (charset !== 'utf8mb4') {
    throw new PreflightError('wrong_charset', `库字符集必须是 utf8mb4，实际 "${charset}"`);
  }
}

/**
 * 授权范围自检：除 `USAGE ON *.*` 外，不允许任何 `ON *.*` 的全局权限；
 * 且必须至少有一条针对目标库的授权（防止"连上了但什么都不能做"）。
 */
export function assertGrantsScoped(grants: string[], expectedDb: string): void {
  if (!Array.isArray(grants) || grants.length === 0) {
    throw new PreflightError('no_grants', 'SHOW GRANTS 为空，无法确认权限范围');
  }
  for (const g of grants) {
    const line = String(g);
    const onGlobal = /\bON\s+\*\.\*/i.test(line);
    if (onGlobal && !/^GRANT\s+USAGE\s+ON\s+\*\.\*/i.test(line.trim())) {
      throw new PreflightError('overbroad_grant',
        `账号拥有全局权限（违反最小权限，ADR-015）：${line.slice(0, 120)}`);
    }
  }
  const scoped = grants.some((g) => g.includes(`\`${expectedDb}\`.`) || g.includes(`${expectedDb}.*`));
  if (!scoped) {
    throw new PreflightError('no_scoped_grant', `账号没有被授予目标库 "${expectedDb}" 的任何权限`);
  }
}

export async function runPreflight(conn: Connection, expectedDb: string): Promise<PreflightReport> {
  const [dbRows] = await conn.query('SELECT DATABASE() AS db, VERSION() AS v, CURRENT_USER() AS u, @@session.time_zone AS tz');
  const dbRow = (dbRows as Array<{ db: string | null; v: string; u: string; tz: string }>)[0];
  assertDatabaseName(dbRow?.db, expectedDb);
  assertNotPrivilegedUser(dbRow?.u ?? '');
  assertServerVersion(dbRow?.v ?? '');

  const [schemaRows] = await conn.query(
    'SELECT DEFAULT_CHARACTER_SET_NAME AS cs, DEFAULT_COLLATION_NAME AS coll FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?',
    [expectedDb],
  );
  const schemaRow = (schemaRows as Array<{ cs: string; coll: string }>)[0];
  assertCharset(schemaRow?.cs);

  const [grantRows] = await conn.query('SHOW GRANTS');
  const grants = (grantRows as Array<Record<string, string>>).map((r) => Object.values(r)[0] ?? '');
  assertGrantsScoped(grants, expectedDb);

  return {
    database: dbRow.db as string,
    serverVersion: dbRow.v,
    charset: schemaRow.cs,
    collation: schemaRow.coll,
    currentUser: dbRow.u,
    sessionTimezone: dbRow.tz,
    grants,
  };
}