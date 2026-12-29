// SQLite 版「API 客户端」仓库 —— 与 MariaDB src/repositories/api-clients.ts 同名同返回结构
// （类型从 MariaDB 版 `import type` 复用，运行时零依赖）。
//
// 只存 token 的 sha256（token_hash），明文只在创建时返回一次（docs/api.md §5 / ADR-007）。
// 方言差异：scopes 原 json → TEXT（JSON 数组字符串）；enabled 原 tinyint → INTEGER(0/1)；
// 时刻列（last_used_at / created_at）存 UTC ISO8601 文本，读回 epoch ms。
import { createHash, randomBytes } from 'node:crypto';
import type { AsyncDatabase } from '../connection.ts';
import { isoToMs, nowIso } from '../connection.ts';
import type { ApiClientRow } from '../../repositories/api-clients.ts';

export type { ApiClientRow };

export const hashToken = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex');

interface ApiClientDbRow {
  id: string;
  name: string;
  scopes: string | null;
  enabled: number;
  last_used_at: string | null;
  created_at: string;
}

function mapClient(row: ApiClientDbRow): ApiClientRow {
  let scopes: string[] = [];
  try {
    const parsed: unknown = JSON.parse(String(row.scopes ?? '[]'));
    scopes = Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    scopes = [];
  }
  return {
    id: row.id,
    name: row.name,
    scopes,
    enabled: Number(row.enabled) === 1,
    lastUsedAt: isoToMs(row.last_used_at),
    createdAt: isoToMs(row.created_at) ?? 0,
  };
}

/** 客户端创建入参；`id` / `token` 仅测试用于构造可控碰撞（生产不传）。 */
export interface ApiClientCreateInput {
  name: string;
  scopes: string[];
  id?: string;
  token?: string;
}

/** 归一化明文 token 为 64 位十六进制（保持 token 字符串本身不变，只把 hash 值用作 token）。 */
function normalizeToken(token: string | undefined): string {
  if (!token) return randomBytes(32).toString('base64url');
  return hashToken(token);
}

function materializeClient(
  id: string,
  input: { name: string; scopes: string[] },
  createdAt: string,
): ApiClientRow {
  return {
    id,
    name: input.name,
    scopes: [...input.scopes],
    enabled: true,
    lastUsedAt: null,
    createdAt: isoToMs(createdAt) ?? Date.now(),
  };
}

async function insertClientRow(
  db: AsyncDatabase,
  id: string,
  token: string,
  input: { name: string; scopes: string[] },
  createdAt: string,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO api_clients (id, name, token_hash, scopes, enabled, created_at)
       VALUES (?, ?, ?, ?, 1, ?)`,
    )
    .run(id, input.name, hashToken(token), JSON.stringify(input.scopes), createdAt);
}

export async function createApiClient(
  db: AsyncDatabase,
  input: ApiClientCreateInput,
): Promise<{ client: ApiClientRow; token: string }> {
  const token = normalizeToken(input.token);
  const id = input.id ?? randomBytes(12).toString('hex');
  const createdAt = nowIso();
  await insertClientRow(db, id, token, input, createdAt);
  return { client: materializeClient(id, input, createdAt), token };
}

export interface AtomicCreateResult {
  /** false = 已有客户端（或 requireEmpty 不满足），本次未写入任何行。 */
  completed: boolean;
  clients: Array<{ client: ApiClientRow; token: string }>;
}

/**
 * 首次设置原子批量创建（D4）：**单个事务**内检查「api_clients 为空」（`requireEmpty`）并逐个插入。
 *   · 任一插入失败（如 token 碰撞的唯一键冲突）→ 整批回滚，不落任何行、不返回 token；
 *   · 并发时由 `BEGIN IMMEDIATE` 写锁串行化：先到者提交后，后到者在事务内 COUNT>0 → completed=false。
 *   · 调用方拿到 `completed=false` 或异常时都不应写 `.setup-complete` 标记，可安全重试。
 */
export async function createApiClientsAtomic(
  db: AsyncDatabase,
  inputs: ApiClientCreateInput[],
  options: { requireEmpty?: boolean; now?: string } = {},
): Promise<AtomicCreateResult> {
  const requireEmpty = options.requireEmpty ?? true;
  return db.transaction(async (tx) => {
    if (requireEmpty) {
      const row = await tx.prepare('SELECT COUNT(*) AS n FROM api_clients').get<{ n: number }>();
      if (Number(row?.n ?? 0) > 0) return { completed: false, clients: [] };
    }
    const createdAt = options.now ?? nowIso();
    const clients: Array<{ client: ApiClientRow; token: string }> = [];
    for (const input of inputs) {
      const token = normalizeToken(input.token);
      const id = input.id ?? randomBytes(12).toString('hex');
      await insertClientRow(tx, id, token, input, createdAt);
      clients.push({ client: materializeClient(id, input, createdAt), token });
    }
    return { completed: true, clients };
  });
}

export async function findApiClientByTokenHash(db: AsyncDatabase, tokenHash: string): Promise<ApiClientRow | null> {
  const row = await db
    .prepare(
      `SELECT id, name, scopes, enabled, last_used_at, created_at
         FROM api_clients WHERE token_hash = ? AND enabled = 1`,
    )
    .get<ApiClientDbRow>(tokenHash);
  return row ? mapClient(row) : null;
}

export async function touchApiClient(db: AsyncDatabase, id: string): Promise<void> {
  await db.prepare('UPDATE api_clients SET last_used_at = ? WHERE id = ?').run(nowIso(), id);
}

export async function listApiClients(db: AsyncDatabase): Promise<ApiClientRow[]> {
  const rows = await db
    .prepare('SELECT id, name, scopes, enabled, last_used_at, created_at FROM api_clients ORDER BY created_at')
    .all<ApiClientDbRow>();
  return rows.map(mapClient);
}

export async function setApiClientEnabled(db: AsyncDatabase, id: string, enabled: boolean): Promise<boolean> {
  const res = await db
    .prepare('UPDATE api_clients SET enabled = ? WHERE id = ?')
    .run(enabled ? 1 : 0, id);
  return Number(res.changes) === 1;
}
