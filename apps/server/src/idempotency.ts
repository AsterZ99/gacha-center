// 写接口幂等（AGENTS §5 / docs/api.md §3.4）
//   · 无 Idempotency-Key → 正常执行
//   · 原子占位（begin）→ 执行 → 完成（complete）；失败/非 2xx 释放占位（abort）
//   · 同 key + 同 payload 已完成 → 复放第一次结果，响应头 Idempotent-Replayed: true
//   · 同 key + 异 payload → 409 idempotency_conflict
//   · 同 key 正在执行 → 409 idempotency_in_progress（不可重复执行；客户端稍后用同 key 重试）
import { createHash } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';

export interface IdempotencyReplay {
  statusCode: number;
  responseJson: unknown;
}

export type IdempotencyBeginResult =
  | { kind: 'fresh' }
  | { kind: 'replay'; record: IdempotencyReplay }
  | { kind: 'conflict' }
  | { kind: 'in_progress' }
  | { kind: 'unknown' };

export interface IdempotencyStore {
  begin(input: { key: string; requestHash: string; now: number }): Promise<IdempotencyBeginResult>;
  complete(input: { key: string; statusCode: number; responseJson: unknown; now: number }): Promise<void>;
  /** 业务异常（可能已提交）：保留占位并标记 unknown，禁止同 key 重试再执行；需对账后人工清除。 */
  unknown(key: string, input: { message: string; now: number }): Promise<void>;
  abort(key: string): Promise<void>;
}

export interface HandlerResult {
  statusCode: number;
  body: unknown;
}

const hashBody = (body: unknown): string =>
  createHash('sha256').update(JSON.stringify(body ?? null), 'utf8').digest('hex');

const conflict = (reply: FastifyReply, error: string, message: string) =>
  reply.code(409).send({ error, message });

/**
 * 包裹一个写处理器。**占位发生在执行之前**，并发同键请求只有一个会真正执行。
 */
export async function withIdempotency(
  request: FastifyRequest,
  reply: FastifyReply,
  store: IdempotencyStore | undefined,
  handler: () => Promise<HandlerResult>,
): Promise<FastifyReply> {
  const rawKey = request.headers['idempotency-key'];
  const key = Array.isArray(rawKey) ? rawKey[0] : rawKey;
  if (!key || !store) {
    const result = await handler();
    return reply.code(result.statusCode).send(result.body);
  }
  if (key.length > 191) {
    return reply.code(400).send({ error: 'validation_failed', message: 'Idempotency-Key 过长（≤191）' });
  }

  const now = Date.now();
  const requestHash = hashBody(request.body);
  const begun = await store.begin({ key, requestHash, now });
  if (begun.kind === 'conflict') {
    return conflict(reply, 'idempotency_conflict', '同一个 Idempotency-Key 被用于不同 payload');
  }
  if (begun.kind === 'in_progress') {
    return conflict(reply, 'idempotency_in_progress', '同 key 的请求正在处理中，请稍后带同 key 重试');
  }
  if (begun.kind === 'unknown') {
    return conflict(reply, 'idempotency_uncertain', '该 key 的上一次执行结果未知（可能已提交）；已保留占位，请对账后再重试');
  }
  if (begun.kind === 'replay') {
    reply.header('Idempotent-Replayed', 'true');
    return reply.code(begun.record.statusCode).send(begun.record.responseJson);
  }

  try {
    const result = await handler();
    if (result.statusCode >= 200 && result.statusCode < 300) {
      // 业务已提交：结果写入失败**绝不能** abort 占位 —— 否则同 key 重试会再次执行（复审反例）。
      // 重试若干次；仍失败则保留占位（status=0=in_progress），同 key 重试只会得到 409，不会重复写。
      const recorded = await completeWithRetry(store, {
        key, statusCode: result.statusCode, responseJson: result.body, now,
      }, request);
      if (!recorded) {
        // 复审反例：只保留 status=0 时，24h 后「过期接管」会放行同 key 重复执行。
        // 结果写不回同样属于"提交状态不明"：尽最大努力标 unknown（永不自动接管）；若 DB 仍不可用则保持 0 并暴露 header。
        await store.unknown(key, { message: '幂等结果写入失败（业务已提交）', now }).catch(() => {});
        reply.header('Idempotency-Recorded', 'false');
      }
    } else {
      await store.abort(key);                      // 4xx：业务未生效，允许同 key 重试
    }
    return reply.code(result.statusCode).send(result.body);
  } catch (error) {
    // 业务处理器抛错时**不能假设未提交**（典型：INSERT 成功后回读失败）。
    // 保留占位并标记 unknown：同 key 重试得到 409 idempotency_uncertain，避免重复执行；人工对账后清 key。
    await store.unknown(key, {
      message: error instanceof Error ? error.message : String(error), now,
    }).catch(() => {});
    throw error;
  }
}

/** 幂等结果写入重试：短暂 DB 抖动不应把"已提交的业务"变成可重放窗口。 */
async function completeWithRetry(
  store: IdempotencyStore,
  input: { key: string; statusCode: number; responseJson: unknown; now: number },
  request: FastifyRequest,
): Promise<boolean> {
  const delays = [0, 50, 200];
  for (let i = 0; i < delays.length; i++) {
    if (delays[i]) await new Promise((resolve) => setTimeout(resolve, delays[i]));
    try {
      await store.complete(input);
      return true;
    } catch (e) {
      request.log.error({ err: e, attempt: i + 1 }, '幂等结果写入失败（保留占位，稍后可人工/巡检补齐）');
    }
  }
  return false;
}
