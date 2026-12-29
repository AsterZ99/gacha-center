// SQLite 版「写接口幂等」仓库 —— 与 MariaDB src/repositories/idempotency.ts 同名同结构、同状态机。
//
// 状态约定（idempotency_keys 表，不参与业务语义）：
//   status_code = 0  → 已占位、处理器执行中（并发第二个请求看到 in_progress）
//   status_code > 0  → 已完成，response_json 为第一次结果
//   status_code < 0  → 执行结果未知（业务异常/回读失败：可能已提交），保留占位供对账，禁止自动重试执行
// 过期行可被重新占位（24h TTL）。
//
// 方言差异：`key` 是保留字，SQLite 用双引号标识符；`INSERT IGNORE` → `ON CONFLICT DO NOTHING`；
// 时刻列存 UTC ISO8601 文本，过期比较用定长 ISO 字典序（= 时间序）。
import type { AsyncDatabase } from '../connection.ts';
import { isoToMs, toIso } from '../connection.ts';
import type { IdempotencyBegin, IdempotencyRecord } from '../../repositories/idempotency.ts';

export type { IdempotencyBegin, IdempotencyRecord };

const TTL_HOURS = 24;

function parseResponse(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}

interface IdemDbRow {
  request_hash: string;
  status_code: number;
  response_json: unknown;
  expires_at: string;
}

async function readRecord(db: AsyncDatabase, key: string): Promise<{ record: IdempotencyRecord; expiresAt: number } | null> {
  const row = await db.prepare(
    'SELECT request_hash, status_code, response_json, expires_at FROM idempotency_keys WHERE "key" = ?',
  ).get<IdemDbRow>(key);
  if (!row) return null;
  return {
    record: {
      requestHash: row.request_hash,
      statusCode: Number(row.status_code),
      responseJson: parseResponse(row.response_json),
    },
    expiresAt: isoToMs(row.expires_at) ?? 0,
  };
}

/**
 * 原子占位。返回：
 *   fresh       → 由本请求执行处理器
 *   replay      → 已完成：复放第一次结果
 *   conflict    → 同 key 但 payload 不同
 *   in_progress → 同 key 的另一个请求正在执行
 *   unknown     → 上次执行结果未知，禁止自动重试
 */
export async function beginIdempotency(
  db: AsyncDatabase,
  input: { key: string; requestHash: string; now: number },
): Promise<IdempotencyBegin> {
  const expiresIso = toIso(input.now + TTL_HOURS * 3600_000);
  const nowIsoText = toIso(input.now);
  // 只有「本次 INSERT 成功」或「原子接管历史占位成功」的请求才允许返回 fresh：
  // 读空行只会 `continue` 重试 INSERT，最终只有一个请求成为真正的占位者。
  for (let attempt = 0; attempt < 4; attempt++) {
    const insert = await db.prepare(
      `INSERT INTO idempotency_keys ("key", request_hash, status_code, response_json, created_at, expires_at)
       VALUES (?, ?, 0, 'null', ?, ?)
       ON CONFLICT("key") DO NOTHING`,
    ).run(input.key, input.requestHash, nowIsoText, expiresIso);
    if (insert.changes === 1) return { kind: 'fresh' };

    const existing = await readRecord(db, input.key);
    if (!existing) continue;                       // 占位被并发释放：重试 INSERT，不得直接 fresh
    if (existing.record.statusCode < 0) return { kind: 'unknown' };
    if (existing.expiresAt <= input.now) {
      if (existing.record.statusCode === 0) return { kind: 'unknown' };   // 提交状态不明，绝不自动放行
      // 已完成记录到期：原子重占（WHERE 同时校验过期与 status>0，避免覆盖并发写入的 unknown/新占位）
      const reclaim = await db.prepare(
        `UPDATE idempotency_keys
            SET request_hash = ?, status_code = 0, response_json = 'null', created_at = ?, expires_at = ?
          WHERE "key" = ? AND expires_at <= ? AND status_code > 0`,
      ).run(input.requestHash, nowIsoText, expiresIso, input.key, nowIsoText);
      if (reclaim.changes === 1) return { kind: 'fresh' };
      continue;                                                     // 竞态：重新读取后再分类
    }
    if (existing.record.requestHash !== input.requestHash) return { kind: 'conflict' };
    if (existing.record.statusCode === 0) return { kind: 'in_progress' };
    return { kind: 'replay', record: existing.record };
  }
  // 极端竞态（4 次都未能占位/分类）：保守拒绝执行，等客户端用同 key 重试。
  return { kind: 'in_progress' };
}

export async function completeIdempotency(
  db: AsyncDatabase,
  input: { key: string; statusCode: number; responseJson: unknown; now: number },
): Promise<void> {
  await db.prepare(
    `UPDATE idempotency_keys
        SET status_code = ?, response_json = ?, expires_at = ?
      WHERE "key" = ? AND status_code = 0`,
  ).run(input.statusCode, JSON.stringify(input.responseJson ?? null),
    toIso(input.now + TTL_HOURS * 3600_000), input.key);
}

/** 处理器失败/非 2xx：释放占位，允许客户端带同 key 重试。 */
export async function abortIdempotency(db: AsyncDatabase, key: string): Promise<void> {
  await db.prepare('DELETE FROM idempotency_keys WHERE "key" = ? AND status_code = 0').run(key);
}

export async function purgeExpiredIdempotency(db: AsyncDatabase, now: number = Date.now()): Promise<number> {
  // 只清理**已完成**的过期记录（24h 幂等窗口结束）。
  // unknown（<0）与 status=0（可能已提交/执行中）都必须人工对账后删除，自动清理会放行重复执行。
  const res = await db.prepare(
    'DELETE FROM idempotency_keys WHERE expires_at <= ? AND status_code > 0',
  ).run(toIso(now));
  return res.changes;
}

/**
 * 标记「执行结果未知」：业务处理器抛错但可能已提交（典型：INSERT 成功后回读失败）。
 * 保留占位（status_code=-1），同一 key 的重试会得到 409 idempotency_uncertain，绝不自动重执行；
 * 由运维/对账确认实际写入后手工清除该 key（DELETE）后再允许客户端重试。
 */
export async function markIdempotencyUnknown(
  db: AsyncDatabase,
  input: { key: string; message: string; now: number },
): Promise<void> {
  await db.prepare(
    `UPDATE idempotency_keys
        SET status_code = -1, response_json = ?, expires_at = ?
      WHERE "key" = ? AND status_code = 0`,
  ).run(JSON.stringify({ error: 'uncertain', message: input.message }),
    toIso(input.now + TTL_HOURS * 3600_000), input.key);
}
