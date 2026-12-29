// SQLite 连接与事务（node:sqlite 同步 API 的薄封装）。
//
// 设计要点（对齐 ADR-005 / MariaDB `timezone='Z'` 语义）：
//   · 所有 *时刻* 列一律存 UTC ISO8601 文本（`YYYY-MM-DDTHH:MM:SS.sssZ`），读写都按 UTC；
//     这种定长格式的字典序 = 时间序，因此可直接用于 ORDER BY / 区间比较。
//   · 布尔用 INTEGER（0/1），日期级字段不属于本切片。
//   · 文件库默认 WAL（读写并发 + 一致性备份）；内存库无法 WAL，自动跳过。
//   · foreign_keys=ON、busy_timeout 一律显式设置。
//
// 事务：`withSqliteTransaction` 用 BEGIN IMMEDIATE / COMMIT / ROLLBACK；检测到嵌套时改用
// SAVEPOINT（内层回滚不影响外层）。同步实现，另提供 `AsyncDatabase` 把同步 API 包成 Promise，
// 以便与 MariaDB 仓库共享的 async 契约对齐。
//
// **并发隔离（关键）**：`AsyncDatabase` 的所有操作共用同一 `DatabaseSync` 连接，而 SQLite 的事务
// 是连接级的。若只按「连接」判断嵌套，两个并发顶层请求 B 会被误当成 A 的嵌套保存点：A 回滚时
// 会把 B 已成功返回的写入一并撤销。因此按连接维护共享状态（WeakMap）：
//   · 异步互斥队列 `gate`：顶层事务与不在任何事务上下文里的普通语句都必须先入队，保证它们不会
//     穿插进另一个进行中的事务（`BEGIN`/`COMMIT` 之间不允许夹带别的请求的语句）；
//   · `AsyncLocalStorage<Set<DatabaseSync>>`：标记当前异步上下文处于哪些连接的事务内。
//     在事务上下文里的语句（含嵌套 `transaction`）直接执行，不等待队列（避免死锁）；真正嵌套
//     用 SAVEPOINT。不同顶层请求的异步上下文彼此独立，永远不会互为保存点。
import { AsyncLocalStorage } from 'node:async_hooks';
import { DatabaseSync } from 'node:sqlite';

export type SqliteDatabase = DatabaseSync;

/** 可作为 SQLite 绑定值的 JS 类型。 */
export type SqliteValue = null | number | bigint | string | Uint8Array;

export interface OpenSqliteOptions {
  /** busy_timeout 毫秒（默认 5000） */
  busyTimeoutMs?: number;
  /** 只读打开（只读库不会设置 WAL） */
  readonly?: boolean;
  /** 是否开启 WAL；默认仅文件库开启，`:memory:` 自动跳过 */
  wal?: boolean;
}

/** 打开一个 SQLite 库；默认内存库。返回原始 `DatabaseSync` 句柄。 */
export function openSqlite(path = ':memory:', options: OpenSqliteOptions = {}): DatabaseSync {
  const busyTimeoutMs = Math.max(0, Math.trunc(options.busyTimeoutMs ?? 5000));
  const db = new DatabaseSync(path, {
    readOnly: options.readonly ?? false,
    // constructor 的 timeout 即 busy_timeout；下面再显式 PRAGMA 一次，确保语义可见。
    timeout: busyTimeoutMs,
  });
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
  const isMemory = path === ':memory:' || path === '';
  if (!isMemory && !(options.readonly ?? false) && options.wal !== false) {
    db.exec('PRAGMA journal_mode = WAL');
  }
  return db;
}

// ───────────────────────────── 时间（UTC ISO8601） ─────────────────────────────

/** 当前时刻的 UTC ISO8601 文本（毫秒精度，定长）。 */
export function nowIso(): string {
  return new Date().toISOString();
}

/** epoch ms / Date → UTC ISO8601 文本。 */
export function toIso(value: number | Date): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

/** UTC ISO8601 文本 → epoch ms；NULL/空返回 null。 */
export function isoToMs(value: string | null | undefined): number | null {
  if (value == null || value === '') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

// ───────────────────────────── 事务 ─────────────────────────────

const txDepth = new WeakMap<object, number>();

/** 单连接的异步隔离状态：互斥队列 + 当前异步上下文的事务标记（仅 AsyncDatabase 使用）。 */
interface SqliteAsyncState {
  /** 最近一次入队任务的完成 promise（断链后不保留拒绝值）；初始已 resolve。 */
  tail: Promise<void>;
  /** 进行中的顶层事务/操作数（调试/观测用；互斥由 tail 链保证）。 */
  active: number;
}

const asyncStates = new WeakMap<object, SqliteAsyncState>();
const txContext = new AsyncLocalStorage<Set<object>>();

function asyncStateOf(db: object): SqliteAsyncState {
  let state = asyncStates.get(db);
  if (!state) {
    state = { tail: Promise.resolve(), active: 0 };
    asyncStates.set(db, state);
  }
  return state;
}

/** 当前异步上下文是否已处于该连接的顶层事务内（是 → 直接执行，不能等待队列）。 */
function inTxContext(db: object): boolean {
  return txContext.getStore()?.has(db) ?? false;
}

/** 进入该连接的互斥队列：前一个任务完成后（无论成功失败）才执行 fn，且互斥直到 fn 完成。 */
function runExclusive<T>(db: object, fn: () => Promise<T> | T): Promise<T> {
  const state = asyncStateOf(db);
  const previous = state.tail;
  let release!: () => void;
  state.tail = new Promise<void>((resolve) => { release = resolve; });
  state.active += 1;
  return previous.then(async () => {
    try {
      return await fn();
    } finally {
      state.active -= 1;
      release();
    }
  });
}

/** 在「该连接处于事务上下文」的异步上下文中执行 fn（供顶层事务包裹整段业务逻辑）。 */
function runInTxContext<T>(db: object, fn: () => Promise<T> | T): Promise<T> {
  const next = new Set(txContext.getStore() ?? []);
  next.add(db);
  return txContext.run(next, async () => fn());
}

let savepointSeq = 0;

/**
 * 在 SQLite 连接上跑事务。
 * · 顶层：BEGIN IMMEDIATE / COMMIT，异常 ROLLBACK。
 * · 嵌套：SAVEPOINT / RELEASE，异常 ROLLBACK TO + RELEASE（内层回滚不连累外层）。
 * 注意：fn 必须同步执行完所有数据库操作；异步操作请用 `AsyncDatabase.transaction`。
 */
export function withSqliteTransaction<T>(db: DatabaseSync, fn: (db: DatabaseSync) => T): T {
  const depth = txDepth.get(db) ?? 0;
  if (depth === 0) {
    db.exec('BEGIN IMMEDIATE');
    txDepth.set(db, 1);
    try {
      const result = fn(db);
      db.exec('COMMIT');
      return result;
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* 已回滚/无事务 */ }
      throw e;
    } finally {
      txDepth.delete(db);
    }
  }

  const sp = `sp_${++savepointSeq}`;
  db.exec(`SAVEPOINT ${sp}`);
  try {
    const result = fn(db);
    db.exec(`RELEASE SAVEPOINT ${sp}`);
    return result;
  } catch (e) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
      db.exec(`RELEASE SAVEPOINT ${sp}`);
    } catch { /* 尽力回滚 */ }
    throw e;
  }
}

/**
 * 异步版事务（`AsyncDatabase.transaction` 的底层实现）。
 *   · 不在该连接的异步事务上下文中 → 进入互斥队列 → 在事务上下文中 BEGIN IMMEDIATE … COMMIT/ROLLBACK；
 *     两个并发顶层事务因此严格串行，B 不会成为 A 的嵌套保存点，A 回滚不会撤销 B 的写入。
 *   · 已在该连接的异步事务上下文中（嵌套） → SAVEPOINT/RELEASE，内层回滚只回滚内层。
 */
export function withSqliteTransactionAsync<T>(
  db: DatabaseSync,
  fn: (db: DatabaseSync) => Promise<T> | T,
): Promise<T> {
  if (inTxContext(db)) return runSavepointAsync(db, fn);
  return runExclusive(db, async () => {
    if (inTxContext(db)) return runSavepointAsync(db, fn); // 理论上不可达：互斥保证无并发上下文
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = await runInTxContext(db, async () => await fn(db));
      db.exec('COMMIT');
      return result;
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* 已回滚/无事务 */ }
      throw e;
    }
  });
}

async function runSavepointAsync<T>(
  db: DatabaseSync,
  fn: (db: DatabaseSync) => Promise<T> | T,
): Promise<T> {
  const depth = txDepth.get(db) ?? 0;
  const sp = `sp_${++savepointSeq}`;
  txDepth.set(db, depth + 1);
  db.exec(`SAVEPOINT ${sp}`);
  try {
    const result = await runInTxContext(db, async () => await fn(db));
    db.exec(`RELEASE SAVEPOINT ${sp}`);
    return result;
  } catch (e) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
      db.exec(`RELEASE SAVEPOINT ${sp}`);
    } catch { /* 尽力回滚 */ }
    throw e;
  } finally {
    if (depth === 0) txDepth.delete(db);
    else txDepth.set(db, depth);
  }
}

// ───────────────────────────── Async 薄封装 ─────────────────────────────

export interface AsyncStatementResult {
  changes: number;
  lastInsertRowid: number;
}

export interface AsyncStatement {
  get<T = Record<string, unknown>>(...params: SqliteValue[]): Promise<T | undefined>;
  all<T = Record<string, unknown>>(...params: SqliteValue[]): Promise<T[]>;
  run(...params: SqliteValue[]): Promise<AsyncStatementResult>;
}

export interface AsyncDatabase {
  /** 底层同步句柄（迁移/备份/PRAGMA 需要） */
  readonly raw: DatabaseSync;
  prepare(sql: string): AsyncStatement;
  exec(sql: string): Promise<void>;
  transaction<T>(fn: (tx: AsyncDatabase) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/**
 * 把同步 `DatabaseSync` 包成 async 接口（仓库契约统一返回 Promise）。
 *
 * 并发语义：普通语句在「不在本连接事务上下文中」时也走互斥队列，因此不会夹进另一请求的
 * `BEGIN … COMMIT` 之间；在事务上下文中的语句直接执行（同一顶层事务内串行 await）。
 */
export function toAsyncDatabase(db: DatabaseSync): AsyncDatabase {
  /** 普通操作统一入口：事务上下文内直接执行；否则进入该连接的互斥队列。 */
  const runOp = <T>(op: () => T | Promise<T>): Promise<T> =>
    inTxContext(db) ? Promise.resolve(op()) : runExclusive(db, op);

  const wrap: AsyncDatabase = {
    raw: db,
    prepare(sql: string): AsyncStatement {
      const stmt = db.prepare(sql);
      return {
        async get<T = Record<string, unknown>>(...params: SqliteValue[]): Promise<T | undefined> {
          return runOp(() => stmt.get(...params) as T | undefined);
        },
        async all<T = Record<string, unknown>>(...params: SqliteValue[]): Promise<T[]> {
          return runOp(() => stmt.all(...params) as T[]);
        },
        async run(...params: SqliteValue[]): Promise<AsyncStatementResult> {
          return runOp(() => {
            const r = stmt.run(...params);
            return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
          });
        },
      };
    },
    async exec(sql: string): Promise<void> {
      await runOp(() => { db.exec(sql); });
    },
    async transaction<T>(fn: (tx: AsyncDatabase) => Promise<T>): Promise<T> {
      return withSqliteTransactionAsync(db, () => fn(wrap));
    },
    async close(): Promise<void> {
      // 等所有在途操作结束后再关闭，避免关掉后仍有语句执行。
      await runExclusive(db, () => { db.close(); });
    },
  };
  return wrap;
}

/** 关闭原始句柄（幂等：已关闭再关不抛）。 */
export function closeSqlite(db: DatabaseSync): void {
  try { db.close(); } catch { /* 已关闭 */ }
}
