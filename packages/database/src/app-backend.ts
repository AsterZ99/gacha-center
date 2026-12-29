// 应用级「数据库后端」选择与统一仓库绑定（ADR-019）。
//
// 规则（显式优先；外部库配置**缺项即报错**，不回退 SQLite）：
//   · `GC_DB_BACKEND=mariadb`：必须配置完整 MariaDB 连接（DATABASE_URL 非空，或
//     GC_DEV_DB_HOST/NAME/APP_USER/APP_PASSWORD 四项齐全）；否则抛 `DatabaseBackendConfigError`
//     （`code='database_config_incomplete'`），**不创建/不打开** SQLite 库。
//   · `GC_DB_BACKEND=sqlite`：默认 SQLite（`DATA_DIR/gacha.sqlite`，可用 SQLITE_PATH 覆盖）；
//     若同时存在 MariaDB 相关变量 → 抛 `database_backend_conflict`（避免静默忽略外部库配置）。
//   · 未设置 `GC_DB_BACKEND`：存在**任何** MariaDB 相关变量（DATABASE_URL / MIGRATION_DATABASE_URL /
//     GC_EXPECTED_DB_NAME / GC_DEV_DB_*）→ 视为选择 MariaDB 并校验完整性；缺项抛
//     `database_config_incomplete`（不再回退 SQLite）；完全没有外部库配置 → SQLite。
//   · 「没有任何 MariaDB 配置的新装」才自动选 SQLite。
//   · MariaDB 连接/自检失败抛错，由入口决定退出。**绝不自动切换数据路径**。
//
// 服务端与 CLI 只依赖本文件的 `AppBackend`：一组「去掉连接首参」的仓库方法，MariaDB 与 SQLite
// 各提供一份实现，名字 / 语义 / 返回结构一致（AGENTS §4：apps/server 不直写 SQL）。
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import type { DbClient } from './connection.ts';
import { openPool } from './connection.ts';
import { runPreflight } from './preflight.ts';
import { openSqlite, toAsyncDatabase, type AsyncDatabase } from './sqlite/connection.ts';
import { migrateUpSqlite, SQLITE_MIGRATIONS_DIR } from './sqlite/migrate.ts';
import type { SyncStore } from './sync-store.ts';
import { MariaDbSyncStore } from './sync-store.ts';
import { SqliteSyncStore } from './sqlite/sync-store.ts';

import * as mariaApiClients from './repositories/api-clients.ts';
import * as mariaEvents from './repositories/events.ts';
import * as mariaGames from './repositories/games.ts';
import * as mariaPreferences from './repositories/preferences.ts';
import * as mariaRecurring from './repositories/recurring.ts';
import * as mariaReminders from './repositories/reminders.ts';
import * as mariaProgress from './repositories/progress.ts';
import * as mariaSubscriptions from './repositories/subscriptions.ts';
import * as mariaOps from './repositories/ops.ts';
import * as mariaCandidates from './repositories/candidates.ts';
import * as mariaIdempotency from './repositories/idempotency.ts';

import * as sqliteApiClients from './sqlite/repositories/api-clients.ts';
import * as sqliteEvents from './sqlite/repositories/events.ts';
import * as sqliteGames from './sqlite/repositories/games.ts';
import * as sqlitePreferences from './sqlite/repositories/preferences.ts';
import * as sqliteRecurring from './sqlite/repositories/recurring.ts';
import * as sqliteReminders from './sqlite/repositories/reminders.ts';
import * as sqliteProgress from './sqlite/repositories/progress.ts';
import * as sqliteSubscriptions from './sqlite/repositories/subscriptions.ts';
import * as sqliteOps from './sqlite/repositories/ops.ts';
import * as sqliteCandidates from './sqlite/repositories/candidates.ts';
import * as sqliteIdempotency from './sqlite/repositories/idempotency.ts';

// ───────────────────────────── 配置选择 ─────────────────────────────

export type AppBackendKind = 'sqlite' | 'mariadb';

export type AppBackendConfig =
  | { kind: 'sqlite'; dataDir: string; sqlitePath: string }
  | { kind: 'mariadb'; expectedDb: string };

/** 数据库后端配置错误码（`resolveDatabaseBackendConfig` 抛出；入口据此 fail-fast 退出）。 */
export type DatabaseBackendConfigErrorCode =
  | 'database_backend_invalid'
  | 'database_backend_conflict'
  | 'database_config_incomplete';

/**
 * 数据库后端配置错误（类型化，带 `code`）。
 * 错误消息只列**变量名**与处理建议，绝不包含任何变量值/密码/连接串。
 */
export class DatabaseBackendConfigError extends Error {
  readonly code: DatabaseBackendConfigErrorCode;
  /** 缺失或冲突的变量名（只含名字，不含值）。 */
  readonly variables: readonly string[];
  constructor(code: DatabaseBackendConfigErrorCode, message: string, variables: readonly string[] = []) {
    super(message);
    this.name = 'DatabaseBackendConfigError';
    this.code = code;
    this.variables = variables;
  }
}

function nonEmpty(value: string | undefined): boolean {
  return typeof value === 'string' && value.trim() !== '';
}

/** GC_DB_BACKEND 合法值（大小写不敏感、trim）。 */
const BACKEND_ENV = 'GC_DB_BACKEND';
const DEV_DB_REQUIRED = ['GC_DEV_DB_HOST', 'GC_DEV_DB_NAME', 'GC_DEV_DB_APP_USER', 'GC_DEV_DB_APP_PASSWORD'] as const;
/** 只要出现（非空）就视为「想要 MariaDB」的变量。 */
const MARIA_MARKERS = ['DATABASE_URL', 'MIGRATION_DATABASE_URL', 'GC_EXPECTED_DB_NAME'] as const;

/** 列出当前 env 里存在的 MariaDB 相关变量名（只返回名字，不含值）。 */
function mariaVariablesPresent(env: NodeJS.ProcessEnv): string[] {
  const found: string[] = [];
  for (const name of MARIA_MARKERS) {
    if (nonEmpty(env[name])) found.push(name);
  }
  for (const key of Object.keys(env)) {
    if (!key.startsWith('GC_DEV_DB_')) continue;
    if (nonEmpty(env[key])) found.push(key);
  }
  return [...new Set(found)].sort();
}

/** 校验 MariaDB 连接是否完整；不完整返回缺失变量名清单（只含名字）。 */
function missingMariaVariables(env: NodeJS.ProcessEnv): string[] {
  if (nonEmpty(env.DATABASE_URL)) return [];
  return DEV_DB_REQUIRED.filter((name) => !nonEmpty(env[name]));
}

/** 解析 MariaDB 期望库名（与 connection.ts 的 expectedDatabase 语义保持一致）。 */
function resolveExpectedDb(env: NodeJS.ProcessEnv): string {
  const explicit = env.GC_EXPECTED_DB_NAME?.trim();
  if (explicit) return explicit;
  const devName = env.GC_DEV_DB_NAME?.trim();
  if (devName) return devName;
  const url = env.DATABASE_URL?.trim();
  if (url) {
    try {
      const parsed = new URL(url);
      const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
      if (database) return database;
    } catch {
      // 非法 URL 交给 openPool / preflight 报错；此处不吞掉后续配置。
    }
  }
  return '';
}

function sqliteConfig(env: NodeJS.ProcessEnv): AppBackendConfig {
  const dataDir = env.DATA_DIR?.trim() || join(process.cwd(), '_local');
  const sqlitePath = env.SQLITE_PATH?.trim() || join(dataDir, 'gacha.sqlite');
  return { kind: 'sqlite', dataDir, sqlitePath };
}

/**
 * 决定使用哪个数据库后端（ADR-019）。
 *   · 显式配置（`GC_DB_BACKEND`）严格按声明执行；缺项/冲突抛 `DatabaseBackendConfigError`。
 *   · 未显式配置时：存在任何 MariaDB 变量 → MariaDB（并校验完整性，缺项报错）；否则 SQLite。
 */
export function resolveDatabaseBackendConfig(env: NodeJS.ProcessEnv = process.env): AppBackendConfig {
  const declaredRaw = env[BACKEND_ENV];
  const declared = declaredRaw?.trim().toLowerCase() ?? '';
  const presentMaria = mariaVariablesPresent(env);
  const missingMaria = missingMariaVariables(env);

  if (declared !== '' && declared !== 'sqlite' && declared !== 'mariadb') {
    throw new DatabaseBackendConfigError(
      'database_backend_invalid',
      `${BACKEND_ENV} 取值非法：只允许 "sqlite" 或 "mariadb"（大小写不敏感）`,
      [BACKEND_ENV],
    );
  }

  if (declared === 'sqlite') {
    if (presentMaria.length > 0) {
      throw new DatabaseBackendConfigError(
        'database_backend_conflict',
        `${BACKEND_ENV}=sqlite 与 MariaDB 配置变量冲突：请移除 MariaDB 变量（${presentMaria.join('、')}），` +
          '或改设 GC_DB_BACKEND=mariadb 并补齐连接配置',
        presentMaria,
      );
    }
    return sqliteConfig(env);
  }

  if (declared === 'mariadb') {
    if (missingMaria.length > 0) {
      throw new DatabaseBackendConfigError(
        'database_config_incomplete',
        `${BACKEND_ENV}=mariadb 但 MariaDB 连接配置不完整：缺少 ${missingMaria.join('、')}` +
          '（需要 DATABASE_URL，或 GC_DEV_DB_HOST、GC_DEV_DB_NAME、GC_DEV_DB_APP_USER、GC_DEV_DB_APP_PASSWORD 全部非空）；' +
          '拒绝启动，不会回退 SQLite',
        missingMaria,
      );
    }
    return { kind: 'mariadb', expectedDb: resolveExpectedDb(env) };
  }

  // 未显式声明 GC_DB_BACKEND：只有「完全没有外部库配置」才选 SQLite。
  if (presentMaria.length > 0) {
    if (missingMaria.length > 0) {
      throw new DatabaseBackendConfigError(
        'database_config_incomplete',
        `检测到 MariaDB 配置变量（${presentMaria.join('、')}），但连接配置不完整：缺少 ${missingMaria.join('、')}；` +
          `请补齐上述变量、设 ${BACKEND_ENV}=mariadb，或移除全部 MariaDB 变量以使用 SQLite；拒绝启动，不会自动回退`,
        missingMaria,
      );
    }
    return { kind: 'mariadb', expectedDb: resolveExpectedDb(env) };
  }
  return sqliteConfig(env);
}

// ───────────────────────────── 统一后端契约 ─────────────────────────────

// 从 MariaDB 仓库函数类型派生「去掉首参」的绑定签名，保证 MariaDB / SQLite 两侧接口一致。
type AnyFn = (...args: any[]) => any;
type Bound<F extends AnyFn> = F extends (first: any, ...rest: infer R) => infer Ret
  ? (...args: R) => Ret
  : never;

/** 首次设置要签发的客户端（名称 + 去重后的 scopes）。 */
export interface SetupClientSpec {
  name: string;
  scopes: string[];
}

/** 首次设置原子批量创建的结果（completed=false 表示已有客户端，本次未写入）。 */
export interface SetupClientsResult {
  completed: boolean;
  clients: Array<{ id: string; name: string; scopes: string[]; token: string }>;
}

export interface AppBackendAuth {
  /** 与仓库同实现：sha256（两侧一致）。 */
  hashToken: (token: string) => string;
  findApiClientByTokenHash: Bound<typeof mariaApiClients.findApiClientByTokenHash>;
  touchApiClient: Bound<typeof mariaApiClients.touchApiClient>;
  listApiClients: Bound<typeof mariaApiClients.listApiClients>;
  createApiClient: Bound<typeof mariaApiClients.createApiClient>;
  /** 首次设置判定用：客户端总数（= listApiClients().length）。 */
  countApiClients: () => Promise<number>;
  /**
   * 首次设置原子批量创建（D4）：单事务内「api_clients 为空」检查 + 逐条插入；
   * 任一失败整批回滚、不返回 token；并发下只有一个请求 completed=true。
   */
  createSetupClients: (clients: SetupClientSpec[]) => Promise<SetupClientsResult>;
}

export interface AppBackendRepositories {
  ping: Bound<typeof mariaOps.pingDb>;
  listEvents: Bound<typeof mariaEvents.listEvents>;
  countEvents: Bound<typeof mariaEvents.countEvents>;
  listCatalogGames: Bound<typeof mariaGames.listCatalogGames>;
  getGamePreferences: Bound<typeof mariaPreferences.getGamePreferences>;
  putGamePreferences: Bound<typeof mariaPreferences.putGamePreferences>;
  listRecurringCompletions: Bound<typeof mariaRecurring.listRecurringCompletions>;
  setRecurringCompletion: Bound<typeof mariaRecurring.setRecurringCompletion>;
  ensureDefaultRules: Bound<typeof mariaReminders.ensureDefaultRules>;
  loadMaterializeInput: Bound<typeof mariaReminders.loadMaterializeInput>;
  insertOccurrences: Bound<typeof mariaReminders.insertOccurrences>;
  listRules: Bound<typeof mariaReminders.listRules>;
  claimDue: Bound<typeof mariaReminders.claimDue>;
  ackOccurrence: Bound<typeof mariaReminders.ackOccurrence>;
  listUpcomingReminders: Bound<typeof mariaReminders.listUpcomingReminders>;
  countUpcomingReminders: Bound<typeof mariaReminders.countUpcomingReminders>;
  reminderBacklog: Bound<typeof mariaReminders.reminderBacklog>;
  upsertProgress: Bound<typeof mariaProgress.upsertProgress>;
  getProgress: Bound<typeof mariaProgress.getProgress>;
  deleteProgress: Bound<typeof mariaProgress.deleteProgress>;
  eventExists: Bound<typeof mariaProgress.eventExists>;
  listTodos: Bound<typeof mariaProgress.listTodos>;
  countTodos: Bound<typeof mariaProgress.countTodos>;
  listSubscriptions: Bound<typeof mariaSubscriptions.listSubscriptions>;
  getSubscription: Bound<typeof mariaSubscriptions.getSubscription>;
  createSubscription: Bound<typeof mariaSubscriptions.createSubscription>;
  patchSubscription: Bound<typeof mariaSubscriptions.patchSubscription>;
  renewSubscription: Bound<typeof mariaSubscriptions.renewSubscription>;
  listRenewals: Bound<typeof mariaSubscriptions.listRenewals>;
  getHealthDetailed: Bound<typeof mariaOps.getHealthDetailed>;
  getLastSyncActivity: Bound<typeof mariaOps.getLastSyncActivity>;
  getSyncStatus: Bound<typeof mariaOps.getSyncStatus>;
  listSourceAlerts: Bound<typeof mariaOps.listSourceAlerts>;
  createEventCandidate: Bound<typeof mariaCandidates.createEventCandidate>;
  listEventCandidates: Bound<typeof mariaCandidates.listEventCandidates>;
  countEventCandidates: Bound<typeof mariaCandidates.countEventCandidates>;
  getEventCandidate: Bound<typeof mariaCandidates.getEventCandidate>;
  reviewEventCandidate: Bound<typeof mariaCandidates.reviewEventCandidate>;
  beginIdempotency: Bound<typeof mariaIdempotency.beginIdempotency>;
  completeIdempotency: Bound<typeof mariaIdempotency.completeIdempotency>;
  markIdempotencyUnknown: Bound<typeof mariaIdempotency.markIdempotencyUnknown>;
  abortIdempotency: Bound<typeof mariaIdempotency.abortIdempotency>;
}

export interface AppBackend extends AppBackendRepositories {
  readonly kind: AppBackendKind;
  readonly auth: AppBackendAuth;
  /** 采集存储（MariaDB=MariaDbSyncStore，SQLite=SqliteSyncStore）。 */
  createSyncStore(): SyncStore;
  close(): Promise<void>;
}

/** 把「首参是连接句柄」的仓库函数绑成无首参版本。 */
function bindFirst<F extends AnyFn>(fn: F, db: unknown): Bound<F> {
  return ((...args: unknown[]) => (fn as AnyFn)(db, ...args)) as Bound<F>;
}

function mariadbBackend(pool: DbClient, expectedDb: string): AppBackend {
  const bind = <F extends AnyFn>(fn: F) => bindFirst(fn, pool);
  const listApiClients = bind(mariaApiClients.listApiClients);
  return {
    kind: 'mariadb',
    auth: {
      hashToken: mariaApiClients.hashToken,
      findApiClientByTokenHash: bind(mariaApiClients.findApiClientByTokenHash),
      touchApiClient: bind(mariaApiClients.touchApiClient),
      listApiClients,
      createApiClient: bind(mariaApiClients.createApiClient),
      countApiClients: async () => (await listApiClients()).length,
      createSetupClients: async (clients) => {
        const result = await mariaApiClients.createApiClientsAtomic(
          pool,
          clients.map((client) => ({ name: client.name, scopes: [...client.scopes] })),
        );
        return {
          completed: result.completed,
          clients: result.clients.map((c) => ({
            id: c.client.id, name: c.client.name, scopes: c.client.scopes, token: c.token,
          })),
        };
      },
    },
    ping: bind(mariaOps.pingDb),
    listEvents: bind(mariaEvents.listEvents),
    countEvents: bind(mariaEvents.countEvents),
    listCatalogGames: bind(mariaGames.listCatalogGames),
    getGamePreferences: bind(mariaPreferences.getGamePreferences),
    putGamePreferences: bind(mariaPreferences.putGamePreferences),
    listRecurringCompletions: bind(mariaRecurring.listRecurringCompletions),
    setRecurringCompletion: bind(mariaRecurring.setRecurringCompletion),
    ensureDefaultRules: bind(mariaReminders.ensureDefaultRules),
    loadMaterializeInput: bind(mariaReminders.loadMaterializeInput),
    insertOccurrences: bind(mariaReminders.insertOccurrences),
    listRules: bind(mariaReminders.listRules),
    claimDue: bind(mariaReminders.claimDue),
    ackOccurrence: bind(mariaReminders.ackOccurrence),
    listUpcomingReminders: bind(mariaReminders.listUpcomingReminders),
    countUpcomingReminders: bind(mariaReminders.countUpcomingReminders),
    reminderBacklog: bind(mariaReminders.reminderBacklog),
    upsertProgress: bind(mariaProgress.upsertProgress),
    getProgress: bind(mariaProgress.getProgress),
    deleteProgress: bind(mariaProgress.deleteProgress),
    eventExists: bind(mariaProgress.eventExists),
    listTodos: bind(mariaProgress.listTodos),
    countTodos: bind(mariaProgress.countTodos),
    listSubscriptions: bind(mariaSubscriptions.listSubscriptions),
    getSubscription: bind(mariaSubscriptions.getSubscription),
    createSubscription: bind(mariaSubscriptions.createSubscription),
    patchSubscription: bind(mariaSubscriptions.patchSubscription),
    renewSubscription: bind(mariaSubscriptions.renewSubscription),
    listRenewals: bind(mariaSubscriptions.listRenewals),
    getHealthDetailed: bind(mariaOps.getHealthDetailed),
    getLastSyncActivity: bind(mariaOps.getLastSyncActivity),
    getSyncStatus: bind(mariaOps.getSyncStatus),
    listSourceAlerts: bind(mariaOps.listSourceAlerts),
    createEventCandidate: bind(mariaCandidates.createEventCandidate),
    listEventCandidates: bind(mariaCandidates.listEventCandidates),
    countEventCandidates: bind(mariaCandidates.countEventCandidates),
    getEventCandidate: bind(mariaCandidates.getEventCandidate),
    reviewEventCandidate: bind(mariaCandidates.reviewEventCandidate),
    beginIdempotency: bind(mariaIdempotency.beginIdempotency),
    completeIdempotency: bind(mariaIdempotency.completeIdempotency),
    markIdempotencyUnknown: bind(mariaIdempotency.markIdempotencyUnknown),
    abortIdempotency: bind(mariaIdempotency.abortIdempotency),
    createSyncStore: () => new MariaDbSyncStore(pool, expectedDb),
    close: async () => { await pool.end().catch(() => { /* 已关闭 */ }); },
  };
}

function sqliteBackend(db: AsyncDatabase): AppBackend {
  const bind = <F extends AnyFn>(fn: F) => bindFirst(fn, db);
  const listApiClients = bind(sqliteApiClients.listApiClients);
  return {
    kind: 'sqlite',
    auth: {
      hashToken: sqliteApiClients.hashToken,
      findApiClientByTokenHash: bind(sqliteApiClients.findApiClientByTokenHash),
      touchApiClient: bind(sqliteApiClients.touchApiClient),
      listApiClients,
      createApiClient: bind(sqliteApiClients.createApiClient),
      countApiClients: async () => (await listApiClients()).length,
      createSetupClients: async (clients) => {
        const result = await sqliteApiClients.createApiClientsAtomic(
          db,
          clients.map((client) => ({ name: client.name, scopes: [...client.scopes] })),
        );
        return {
          completed: result.completed,
          clients: result.clients.map((c) => ({
            id: c.client.id, name: c.client.name, scopes: c.client.scopes, token: c.token,
          })),
        };
      },
    },
    ping: bind(sqliteOps.pingDb),
    listEvents: bind(sqliteEvents.listEvents),
    countEvents: bind(sqliteEvents.countEvents),
    listCatalogGames: bind(sqliteGames.listCatalogGames),
    getGamePreferences: bind(sqlitePreferences.getGamePreferences),
    putGamePreferences: bind(sqlitePreferences.putGamePreferences),
    listRecurringCompletions: bind(sqliteRecurring.listRecurringCompletions),
    setRecurringCompletion: bind(sqliteRecurring.setRecurringCompletion),
    ensureDefaultRules: bind(sqliteReminders.ensureDefaultRules),
    loadMaterializeInput: bind(sqliteReminders.loadMaterializeInput),
    insertOccurrences: bind(sqliteReminders.insertOccurrences),
    listRules: bind(sqliteReminders.listRules),
    claimDue: bind(sqliteReminders.claimDue),
    ackOccurrence: bind(sqliteReminders.ackOccurrence),
    listUpcomingReminders: bind(sqliteReminders.listUpcomingReminders),
    countUpcomingReminders: bind(sqliteReminders.countUpcomingReminders),
    reminderBacklog: bind(sqliteReminders.reminderBacklog),
    upsertProgress: bind(sqliteProgress.upsertProgress),
    getProgress: bind(sqliteProgress.getProgress),
    deleteProgress: bind(sqliteProgress.deleteProgress),
    eventExists: bind(sqliteProgress.eventExists),
    listTodos: bind(sqliteProgress.listTodos),
    countTodos: bind(sqliteProgress.countTodos),
    listSubscriptions: bind(sqliteSubscriptions.listSubscriptions),
    getSubscription: bind(sqliteSubscriptions.getSubscription),
    createSubscription: bind(sqliteSubscriptions.createSubscription),
    patchSubscription: bind(sqliteSubscriptions.patchSubscription),
    renewSubscription: bind(sqliteSubscriptions.renewSubscription),
    listRenewals: bind(sqliteSubscriptions.listRenewals),
    getHealthDetailed: bind(sqliteOps.getHealthDetailed),
    getLastSyncActivity: bind(sqliteOps.getLastSyncActivity),
    getSyncStatus: bind(sqliteOps.getSyncStatus),
    listSourceAlerts: bind(sqliteOps.listSourceAlerts),
    createEventCandidate: bind(sqliteCandidates.createEventCandidate),
    listEventCandidates: bind(sqliteCandidates.listEventCandidates),
    countEventCandidates: bind(sqliteCandidates.countEventCandidates),
    getEventCandidate: bind(sqliteCandidates.getEventCandidate),
    reviewEventCandidate: bind(sqliteCandidates.reviewEventCandidate),
    beginIdempotency: bind(sqliteIdempotency.beginIdempotency),
    completeIdempotency: bind(sqliteIdempotency.completeIdempotency),
    markIdempotencyUnknown: bind(sqliteIdempotency.markIdempotencyUnknown),
    abortIdempotency: bind(sqliteIdempotency.abortIdempotency),
    createSyncStore: () => new SqliteSyncStore(db),
    close: async () => { await db.close().catch(() => { /* 已关闭 */ }); },
  };
}

/**
 * 打开应用后端：
 *   · SQLite：建 dataDir → 打开库 → 应用 migrations（幂等；新装自动建库）→ async 包装。
 *   · MariaDB：openPool('app') + preflight；失败抛错（不自动迁移、不切换数据路径）。
 */
export async function openAppBackend(env: NodeJS.ProcessEnv = process.env): Promise<AppBackend> {
  const config = resolveDatabaseBackendConfig(env);
  if (config.kind === 'sqlite') {
    await mkdir(config.dataDir, { recursive: true });
    const db = openSqlite(config.sqlitePath);
    try {
      migrateUpSqlite(db, { migrationsDir: SQLITE_MIGRATIONS_DIR });
    } catch (error) {
      try { db.close(); } catch { /* 已关闭 */ }
      throw error;
    }
    return sqliteBackend(toAsyncDatabase(db));
  }

  const pool = await openPool('app', env);
  try {
    const probe = await pool.getConnection();
    try {
      await runPreflight(probe, config.expectedDb);
    } finally {
      probe.release();
    }
  } catch (error) {
    await pool.end().catch(() => { /* 已关闭 */ });
    throw error;
  }
  return mariadbBackend(pool, config.expectedDb);
}
