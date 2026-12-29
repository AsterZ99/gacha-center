// 数据库连接配置：一律来自环境变量，**绝不内置默认生产连接串**（AGENTS §4 / ADR-002）。
//
// 角色分层（ADR-015）：
//   · app     → gc_app    : 仅 DML（运行时 API / sync 用）
//   · migrate → gc_migrate: 另含 DDL（只有迁移入口使用）
//
// 两种配置来源，优先 DATABASE_URL：
//   DATABASE_URL 用 mysql://USER:<PASSWORD>@db.example:3306/gacha_center_dev 格式。
//   或 dev-db.env 形态：GC_DEV_DB_HOST / PORT / NAME + GC_DEV_DB[_APP|_MIGRATE]_USER / PASSWORD
import mysql from 'mysql2/promise';

export type DbRole = 'app' | 'migrate';

export interface DbConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  /** 期望库名：迁移与连接自检用它做「连错库 abort」 */
  expectedDatabase: string;
}

export class DbConfigError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'DbConfigError';
    this.code = code;
  }
}

/** 解析 mysql:// URL（密码需 URL-encode）。 */
export function parseDatabaseUrl(raw: string, expectedDatabase = process.env.GC_EXPECTED_DB_NAME): DbConfig {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new DbConfigError('invalid_database_url', 'DATABASE_URL 不是合法 URL');
  }
  if (url.protocol !== 'mysql:') {
    throw new DbConfigError('invalid_database_url', `DATABASE_URL 协议必须是 mysql:，实际 ${url.protocol}`);
  }
  const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (!database) throw new DbConfigError('missing_database', 'DATABASE_URL 缺少库名');
  return {
    host: url.hostname,
    port: url.port ? Number(url.port) : 3306,
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database,
    expectedDatabase: expectedDatabase || database,
  };
}

/** 从 GC_DEV_DB_* 环境变量装配（开发/CI 形态）。 */
export function configFromEnv(role: DbRole, env: NodeJS.ProcessEnv = process.env): DbConfig {
  const host = env.GC_DEV_DB_HOST;
  const database = env.GC_DEV_DB_NAME;
  const user = role === 'migrate'
    ? env.GC_DEV_DB_MIGRATE_USER
    : env.GC_DEV_DB_APP_USER;
  const password = role === 'migrate'
    ? env.GC_DEV_DB_MIGRATE_PASSWORD
    : env.GC_DEV_DB_APP_PASSWORD;
  if (!host || !database || !user || password === undefined) {
    throw new DbConfigError('missing_env',
      '缺少数据库环境变量：需要 DATABASE_URL，或 GC_DEV_DB_HOST/PORT/NAME + 对应角色的 USER/PASSWORD');
  }
  return {
    host,
    port: Number(env.GC_DEV_DB_PORT || 3306),
    user,
    password,
    database,
    expectedDatabase: env.GC_EXPECTED_DB_NAME || database,
  };
}

/** migrate 角色优先 MIGRATION_DATABASE_URL：运行时 URL（gc_app）绝不能拿来跑 DDL（ADR-015）。 */
export function loadDbConfig(role: DbRole, env: NodeJS.ProcessEnv = process.env): DbConfig {
  if (role === 'migrate' && env.MIGRATION_DATABASE_URL) {
    return parseDatabaseUrl(env.MIGRATION_DATABASE_URL, env.GC_EXPECTED_DB_NAME);
  }
  if (env.DATABASE_URL) return parseDatabaseUrl(env.DATABASE_URL, env.GC_EXPECTED_DB_NAME);
  return configFromEnv(role, env);
}

/** 数据库句柄：单连接（CLI/迁移/探针）或连接池（服务运行时）。 */
export type DbClient = mysql.Connection | mysql.Pool;

export const isPool = (db: DbClient): db is mysql.Pool =>
  typeof (db as mysql.Pool).getConnection === 'function';

/** 服务运行时必须用连接池：API/提醒/采集并发时不能共用一条连接（审计：并发续费少记有效期）。 */
export async function openPool(role: DbRole, env?: NodeJS.ProcessEnv, options: { connectionLimit?: number } = {}): Promise<mysql.Pool> {
  const cfg = loadDbConfig(role, env);
  const pool = mysql.createPool({
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    password: cfg.password,
    database: cfg.database,
    charset: 'utf8mb4',
    timezone: 'Z',
    supportBigNumbers: true,
    bigNumberStrings: false,
    dateStrings: false,
    connectTimeout: 10_000,
    multipleStatements: false,
    waitForConnections: true,
    connectionLimit: options.connectionLimit ?? Number(env?.GC_DB_POOL_SIZE ?? 10),
    queueLimit: 0,
  });
  // 说明：不挂 pool.on('connection') 做 SET time_zone —— mysql2/promise 的 Pool 事件回调拿到的是
  // 回调式 Query 对象（对它 .catch 会触发 "not a promise" 异常，进而卡住连接获取）。
  // 本项目 SQL 一律显式用 UTC_TIMESTAMP(3)，客户端 timezone:'Z' 负责 DATETIME 读写换算，不依赖会话时区。
  return pool;
}

/**
 * 在一个**独占连接**上跑事务（连接池会自动取/还；单连接模式下复用自身）。
 * 事务内的所有查询必须用回调参数 conn，不能用外层 db —— 否则并发时会串到别的连接上。
 */
export async function withTransaction<T>(
  db: DbClient,
  fn: (conn: mysql.Connection) => Promise<T>,
  /** 连接归还前的收尾（如同一会话的 GET_LOCK 释放）；在提交/回滚之后、release 之前执行。 */
  opts?: { onDone?: (conn: mysql.Connection) => Promise<void> },
): Promise<T> {
  const finish = async (conn: mysql.Connection): Promise<void> => {
    if (opts?.onDone) await opts.onDone(conn).catch(() => { /* 收尾失败不改变事务结果 */ });
  };
  if (isPool(db)) {
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();
      try {
        const result = await fn(conn);
        await conn.commit();
        return result;
      } catch (e) {
        await conn.rollback().catch(() => {});
        throw e;
      } finally {
        await finish(conn);
      }
    } finally {
      conn.release();
    }
  }
  const conn = db as mysql.Connection;
  await conn.beginTransaction();
  try {
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    await finish(conn);
  }
}

export async function closeDb(db: DbClient): Promise<void> {
  await db.end().catch(() => {});
}

/** 打开连接。timezone='Z' ⇒ DATETIME(3) 一律按 UTC 读写（P5），展示层再按 IANA 转换。 */
export async function openConnection(role: DbRole, env?: NodeJS.ProcessEnv): Promise<mysql.Connection> {
  const cfg = loadDbConfig(role, env);
  const conn = await mysql.createConnection({
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    password: cfg.password,
    database: cfg.database,
    charset: 'utf8mb4',
    timezone: 'Z',
    supportBigNumbers: true,
    bigNumberStrings: false,
    dateStrings: false,
    connectTimeout: 10_000,
    multipleStatements: false,
  });
  // 会话时区固定 UTC：NOW()/TIMESTAMP 与 DATETIME(3) 的写入语义一致（docs/database.md P5）
  await conn.query("SET time_zone = '+00:00'");
  return conn;
}
