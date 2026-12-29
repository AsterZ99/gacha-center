// 写接口幂等仓库（AGENTS §5）—— **先占位后执行**，避免并发同键请求各执行一次。
//
// 状态约定（schema_migrations 之外的表，不参与业务语义）：
//   status_code = 0  → 已占位、处理器执行中（并发第二个请求看到 in_progress）
//   status_code > 0  → 已完成，response_json 为第一次结果
//   status_code < 0  → 执行结果未知（业务异常/回读失败：可能已提交），保留占位供对账，禁止自动重试执行
// 过期行可被重新占位（24h TTL）。
import type { DbClient } from '../connection.ts';

export interface IdempotencyRecord {
  requestHash: string;
  statusCode: number;
  responseJson: unknown;
}

export type IdempotencyBegin =
  | { kind: 'fresh' }
  | { kind: 'replay'; record: IdempotencyRecord }
  | { kind: 'conflict' }
  | { kind: 'in_progress' }
  | { kind: 'unknown' };

const TTL_HOURS = 24;

function parseResponse(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}

async function readRecord(db: DbClient, key: string): Promise<{ record: IdempotencyRecord; expiresAt: number } | null> {
  const [rows] = await db.query(
    'SELECT request_hash, status_code, response_json, expires_at FROM idempotency_keys WHERE `key` = ?',
    [key],
  );
  const row = (rows as Array<{ request_hash: string; status_code: number; response_json: unknown; expires_at: Date }>)[0];
  if (!row) return null;
  return {
    record: {
      requestHash: row.request_hash,
      statusCode: Number(row.status_code),
      responseJson: parseResponse(row.response_json),
    },
    expiresAt: row.expires_at.getTime(),
  };
}

/**
 * 原子占位。返回：
 *   fresh       → 由本请求执行处理器
 *   replay      → 已完成：复放第一次结果
 *   conflict    → 同 key 但 payload 不同
 *   in_progress → 同 key 的另一个请求正在执行
 */
export async function beginIdempotency(
  db: DbClient,
  input: { key: string; requestHash: string; now: number },
): Promise<IdempotencyBegin> {
  const expires = new Date(input.now + TTL_HOURS * 3600_000);
  // 只有「本次 INSERT 成功」或「原子接管历史占位成功」的请求才允许返回 fresh（复审 6）：
  // 旧实现插入失败后若读到空行（占位刚被 abort 释放）直接返回 fresh → A 释放后 B、C 可同时 fresh。
  // 现在读空行只会 `continue` 重试 INSERT，最终只有一个请求成为真正的占位者。
  for (let attempt = 0; attempt < 4; attempt++) {
    const [insert] = await db.query(
      `INSERT IGNORE INTO idempotency_keys (\`key\`, request_hash, status_code, response_json, created_at, expires_at)
       VALUES (?, ?, 0, 'null', UTC_TIMESTAMP(3), ?)`,
      [input.key, input.requestHash, expires],
    );
    if (Number((insert as { affectedRows: number }).affectedRows) === 1) return { kind: 'fresh' };

    const existing = await readRecord(db, input.key);
    if (!existing) continue;                       // 占位被并发释放：重试 INSERT，不得直接 fresh
    if (existing.record.statusCode < 0) return { kind: 'unknown' };
    if (existing.expiresAt <= input.now) {
      if (existing.record.statusCode === 0) return { kind: 'unknown' };   // 提交状态不明，绝不自动放行
      // 已完成记录到期：原子重占（WHERE 同时校验过期与 status>0，避免覆盖并发写入的 unknown/新占位）
      const [reclaim] = await db.query(
        `UPDATE idempotency_keys
            SET request_hash = ?, status_code = 0, response_json = 'null', created_at = UTC_TIMESTAMP(3), expires_at = ?
          WHERE \`key\` = ? AND expires_at <= ? AND status_code > 0`,
        [input.requestHash, expires, input.key, new Date(input.now)],
      );
      if (Number((reclaim as { affectedRows: number }).affectedRows) === 1) return { kind: 'fresh' };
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
  db: DbClient,
  input: { key: string; statusCode: number; responseJson: unknown; now: number },
): Promise<void> {
  await db.query(
    `UPDATE idempotency_keys
        SET status_code = ?, response_json = ?, expires_at = ?
      WHERE \`key\` = ? AND status_code = 0`,
    [input.statusCode, JSON.stringify(input.responseJson ?? null), new Date(input.now + TTL_HOURS * 3600_000), input.key],
  );
}

/** 处理器失败/非 2xx：释放占位，允许客户端带同 key 重试。 */
export async function abortIdempotency(db: DbClient, key: string): Promise<void> {
  await db.query('DELETE FROM idempotency_keys WHERE `key` = ? AND status_code = 0', [key]);
}

export async function purgeExpiredIdempotency(db: DbClient, now: number = Date.now()): Promise<number> {
  // 只清理**已完成**的过期记录（24h 幂等窗口结束）。
  // unknown（<0）与 status=0（可能已提交/执行中）都必须人工对账后删除，自动清理会放行重复执行。
  const [res] = await db.query(
    'DELETE FROM idempotency_keys WHERE expires_at <= ? AND status_code > 0',
    [new Date(now)],
  );
  return Number((res as { affectedRows: number }).affectedRows);
}


/**
 * 标记「执行结果未知」：业务处理器抛错但可能已提交（典型：INSERT 成功后回读失败）。
 * 保留占位（status_code=-1），同一 key 的重试会得到 409 idempotency_uncertain，绝不自动重执行；
 * 由运维/对账确认实际写入后手工清除该 key（DELETE）后再允许客户端重试。
 */
export async function markIdempotencyUnknown(
  db: DbClient,
  input: { key: string; message: string; now: number },
): Promise<void> {
  await db.query(
    `UPDATE idempotency_keys
        SET status_code = -1, response_json = ?, expires_at = ?
      WHERE \`key\` = ? AND status_code = 0`,
    [JSON.stringify({ error: 'uncertain', message: input.message }), new Date(input.now + TTL_HOURS * 3600_000), input.key],
  );
}
