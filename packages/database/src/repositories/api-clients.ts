// API 客户端仓库：只存 token 的 sha256，明文只在创建时返回一次（docs/api.md §5 / ADR-007）。
import { createHash, randomBytes } from 'node:crypto';
import type { DbClient } from '../connection.ts';
import { isPool, withTransaction } from '../connection.ts';

export interface ApiClientRow {
  id: string;
  name: string;
  scopes: string[];
  enabled: boolean;
  lastUsedAt: number | null;
  createdAt: number;
}

interface ApiClientDbRow {
  id: string;
  name: string;
  scopes: string | string[];
  enabled: number;
  last_used_at: Date | null;
  created_at: Date;
}

export const hashToken = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex');

/** 客户端创建入参；`id` / `token` 仅测试用于构造可控碰撞（生产不传）。 */
export interface ApiClientCreateInput {
  name: string;
  scopes: string[];
  id?: string;
  token?: string;
}

/** token 生成/归一：不传随机 32 字节 base64url；传入时取 sha256 值作为 token（仍为 64 位十六进制）。 */
function normalizeToken(token: string | undefined): string {
  if (!token) return randomBytes(32).toString('base64url');
  return hashToken(token);
}

export interface AtomicCreateResult {
  /** false = 已有客户端（requireEmpty 不满足），本次未写入任何行。 */
  completed: boolean;
  clients: Array<{ client: ApiClientRow; token: string }>;
}

function mapClient(row: ApiClientDbRow): ApiClientRow {
  let scopes: string[] = [];
  try {
    scopes = Array.isArray(row.scopes) ? row.scopes : JSON.parse(String(row.scopes ?? '[]'));
  } catch {
    scopes = [];
  }
  return {
    id: row.id,
    name: row.name,
    scopes: scopes.map(String),
    enabled: Number(row.enabled) === 1,
    lastUsedAt: row.last_used_at ? row.last_used_at.getTime() : null,
    createdAt: row.created_at.getTime(),
  };
}

export async function createApiClient(
  conn: DbClient,
  input: ApiClientCreateInput,
): Promise<{ client: ApiClientRow; token: string }> {
  const token = normalizeToken(input.token);
  const id = input.id ?? randomBytes(12).toString('hex');
  await conn.query(
    `INSERT INTO api_clients (id, name, token_hash, scopes, enabled, created_at)
     VALUES (?, ?, ?, ?, 1, UTC_TIMESTAMP(3))`,
    [id, input.name, hashToken(token), JSON.stringify(input.scopes)],
  );
  const client: ApiClientRow = {
    id, name: input.name, scopes: [...input.scopes], enabled: true, lastUsedAt: null, createdAt: Date.now(),
  };
  return { client, token };
}

/** 首次设置互斥命名锁（连接级 GET_LOCK，在事务完成/回滚后于同一连接 RELEASE_LOCK）。 */
const SETUP_LOCK_NAME = 'gacha_center_setup';
const SETUP_LOCK_TIMEOUT_SECONDS = 10;

/**
 * 首次设置原子批量创建（D4，MariaDB 侧）：
 *   · 在独占连接上 `GET_LOCK('gacha_center_setup', 10)` 取得跨进程/跨连接互斥；
 *   · 同一事务内 COUNT 检查「api_clients 为空」（`requireEmpty`）→ 逐个 INSERT → COMMIT；
 *     COUNT 行先 `FOR UPDATE` 串行化，命名锁兜底并发首装；
 *   · 任一插入失败 → 整批 ROLLBACK（不落任何行、不返回 token）；锁在 `onDone` 释放。
 *   · 命名锁等待超时/出错 → 抛 `SetupConcurrencyError`（调用方可重试）。
 */
export class SetupConcurrencyError extends Error {
  readonly code = 'setup_concurrency_busy';
  constructor(message: string) {
    super(message);
    this.name = 'SetupConcurrencyError';
  }
}

export async function createApiClientsAtomic(
  db: DbClient,
  inputs: ApiClientCreateInput[],
  options: { requireEmpty?: boolean } = {},
): Promise<AtomicCreateResult> {
  const requireEmpty = options.requireEmpty ?? true;
  // 互斥锁必须在**独占连接**上获取、事务在同一连接上执行并在收尾时释放（连接池时取一条专用连接；
  // 单连接句柄直接复用自身）。锁与事务同一会话，onDone 在 COMMIT/ROLLBACK 之后、归还连接之前 RELEASE_LOCK。
  const lockDb: DbClient = isPool(db) ? await db.getConnection() : db;
  try {
    const [lockRows] = await lockDb.query(
      'SELECT GET_LOCK(?, ?) AS got',
      [SETUP_LOCK_NAME, SETUP_LOCK_TIMEOUT_SECONDS],
    );
    const got = Number((lockRows as Array<{ got: number | null }>)[0]?.got ?? 0);
    if (got !== 1) throw new SetupConcurrencyError('首次设置并发互斥锁等待超时，请重试');
    return await withTransaction(lockDb, async (tx) => {
      if (requireEmpty) {
        const [countRows] = await tx.query('SELECT COUNT(*) AS n FROM api_clients FOR UPDATE');
        if (Number((countRows as Array<{ n: number }>)[0]?.n ?? 0) > 0) {
          return { completed: false, clients: [] } as AtomicCreateResult;
        }
      }
      const clients: Array<{ client: ApiClientRow; token: string }> = [];
      for (const input of inputs) {
        const token = normalizeToken(input.token);
        const id = input.id ?? randomBytes(12).toString('hex');
        await tx.query(
          `INSERT INTO api_clients (id, name, token_hash, scopes, enabled, created_at)
           VALUES (?, ?, ?, ?, 1, UTC_TIMESTAMP(3))`,
          [id, input.name, hashToken(token), JSON.stringify(input.scopes)],
        );
        clients.push({
          client: { id, name: input.name, scopes: [...input.scopes], enabled: true, lastUsedAt: null, createdAt: Date.now() },
          token,
        });
      }
      return { completed: true, clients } as AtomicCreateResult;
    }, {
      onDone: async (conn) => {
        await conn.query('SELECT RELEASE_LOCK(?)', [SETUP_LOCK_NAME]);
      },
    });
  } finally {
    if (lockDb !== db) {
      const pooled = lockDb as unknown as { release: () => void };
      pooled.release();
    }
  }
}

export async function findApiClientByTokenHash(conn: DbClient, tokenHash: string): Promise<ApiClientRow | null> {
  const [rows] = await conn.query(
    `SELECT id, name, scopes, enabled, last_used_at, created_at
       FROM api_clients WHERE token_hash = ? AND enabled = 1`,
    [tokenHash],
  );
  const row = (rows as ApiClientDbRow[])[0];
  return row ? mapClient(row) : null;
}

export async function touchApiClient(conn: DbClient, id: string): Promise<void> {
  await conn.query('UPDATE api_clients SET last_used_at = UTC_TIMESTAMP(3) WHERE id = ?', [id]);
}

export async function listApiClients(conn: DbClient): Promise<ApiClientRow[]> {
  const [rows] = await conn.query(
    'SELECT id, name, scopes, enabled, last_used_at, created_at FROM api_clients ORDER BY created_at',
  );
  return (rows as ApiClientDbRow[]).map(mapClient);
}

export async function setApiClientEnabled(conn: DbClient, id: string, enabled: boolean): Promise<boolean> {
  const [res] = await conn.query('UPDATE api_clients SET enabled = ? WHERE id = ?', [enabled ? 1 : 0, id]);
  return Number((res as { affectedRows: number }).affectedRows) === 1;
}
