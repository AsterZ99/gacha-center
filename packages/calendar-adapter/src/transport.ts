// Gacha Center — core 的 Node 侧 transport 适配器（v3：条目级共享截止时间）
//
// core 契约：
//   transport.fetchRaw(url, opts)                      -> WHATWG Response
//   transport.fetchViaProxy(url, {referer, headers, body}) -> 目标站原始 body 字符串
//
// ADR-006（重试预算）+ 2026-11-23 复核补强：
//   · 每请求最多 3 次总尝试（首 + 2 重试）
//   · 429 优先遵守 Retry-After；5xx 与可重试网络错误用 ≈400/1200ms 退避；其它 4xx 立即结束
//   · **同一条目内的所有 HTTP 请求（含读体、退避等待）共享同一个 25s 截止时间**
//     —— 通过 `withEntry(fn)` 建立条目作用域（AsyncLocalStorage），而不是"每个 HTTP 调用各起一份 25s"
//   · 条目截止时间到点 → 不再发起任何新请求；在途请求由 AbortSignal 打断（不留后台请求）
//   · 预算耗尽 → 抛 retry_exhausted / budget_exhausted（上层记该侧 down，保留旧数据）
//   · 调用方 AbortSignal 与单次尝试超时经 AbortSignal.any 合并：请求前已取消 → 直接 aborted
//     （不发请求、不重试）；读取中取消 → 由合并信号打断 res.text()/res.json()
//
// 为了可测试，fetch / sleep / now 都可注入（确定性测试不需要真网络）。

import { AsyncLocalStorage } from 'node:async_hooks';

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/131.0.0.0 Safari/537.36 GachaCenter/0.1';

/** 错误码：预算类 / 重试类 / HTTP 状态 / 网络层。 */
export type TransportErrorCode =
  | 'budget_exhausted'
  | 'retry_exhausted'
  | 'retry_after_over_budget'
  | 'aborted'
  | `http_${number}`
  | 'network_error';

/** TransportError 上随错误一起带出的上下文（不同 code 携带的字段不同）。 */
export interface TransportErrorExtra {
  url?: string | URL;
  host?: string;
  attempt?: number;
  attempts?: number;
  status?: number;
  entryId?: string;
  retryAfterMs?: number;
  remainingMs?: number;
  cause?: unknown;
}

export class TransportError extends Error {
  declare code: TransportErrorCode;   // budget_exhausted | retry_exhausted | retry_after_over_budget | http_<code> | network_error
  declare url?: string | URL;
  declare host?: string;
  declare attempt?: number;
  declare attempts?: number;
  declare status?: number;
  declare entryId?: string;
  declare retryAfterMs?: number;
  declare remainingMs?: number;
  declare cause?: unknown;

  constructor(code: TransportErrorCode, message: string, extra: TransportErrorExtra = {}) {
    super(message);
    this.name = 'TransportError';
    this.code = code;
    Object.assign(this, extra);
  }
}

/** Retry-After 解析：秒数或 HTTP 日期；无法解析返回 null。 */
export function parseRetryAfter(value: string | number | null | undefined, nowMs: number): number | null {
  if (value == null) return null;
  const s = String(value).trim();
  if (s === '') return null;
  if (/^\d+$/.test(s)) return Number(s) * 1000;
  const t = Date.parse(s);
  if (Number.isNaN(t)) return null;
  return Math.max(0, t - nowMs);
}

/** 请求头入参：兼容 `Headers`、普通对象与 `[key, value][]`（即 RequestInit.headers）。 */
export type HeaderInput = NonNullable<RequestInit['headers']>;

function mergeHeaders(input?: HeaderInput | null): Record<string, string> {
  const out: Record<string, string> = { 'user-agent': DEFAULT_UA, accept: 'application/json, text/plain, */*' };
  if (!input) return out;
  // 运行时与旧 JS 完全一致：Headers 走 forEach，其余（含数组形式）走 Object.entries
  const headersLike = input as Headers;
  const entries: Array<[unknown, unknown]> =
    typeof headersLike.forEach === 'function' && !Array.isArray(input)
      ? (() => { const a: Array<[unknown, unknown]> = []; headersLike.forEach((v, k) => a.push([k, v])); return a; })()
      : Object.entries(input as Record<string, unknown>);
  for (const [k, v] of entries) {
    if (v === undefined || v === null) continue;
    out[String(k).toLowerCase()] = String(v);
  }
  return out;
}

const RETRYABLE_NETWORK = new Set([
  'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
]);

/** 一次尝试的埋点记录（onRequest 逐条回调，stats 也按它归桶）。 */
export interface RequestRecord {
  kind: 'raw' | 'proxy';
  url: string | URL;
  host: string;
  attempt: number;
  ok: boolean;
  status: number;
  ms: number;
  code: string;
  entryId: string;
}

/** transport 的计数器（健康度按"游戏 × 侧"统计，不看单次结果）。 */
export interface TransportStats {
  calls: number;
  attempts: number;
  retries: number;
  exhausted: number;
  notRetryable: number;
  retryAfterWaits: number;
  entries: number;
  byHost: Record<string, number>;
  byCode: Record<string, number>;
}

/** 条目作用域里存的形状：同一条目内所有请求共享 deadline。 */
export interface EntryScope {
  deadline: number;
  entryId: string;
  startedAt: number;
}

/** 建立条目作用域时可选的元信息。 */
export interface EntryMeta {
  entryId?: string;
  budgetMs?: number;
}

export interface ProxyFetchOptions {
  referer?: string;
  headers?: HeaderInput;
  body?: string | null;
  /** 调用方取消信号（与单次尝试超时合并）。 */
  signal?: AbortSignal;
}

/** 网络层错误的已知形状（只用于取 code/name/message，不做运行时校验）。 */
interface ErrorLike {
  name?: string;
  message?: string;
  code?: string;
  cause?: unknown;
}

/** createNodeTransport 的可注入选项（测试用假实现，生产用默认值）。 */
export interface NodeTransportOptions {
  /** 单次网络操作上限（默认 45s） */
  timeoutMs?: number;
  /** 条目总预算：该条目所有请求+读体+退避共用（默认 25s） */
  entryBudgetMs?: number;
  /** 单请求总尝试次数（默认 3） */
  maxAttempts?: number;
  /** 退避序列（默认 [400, 1200]） */
  backoffMs?: readonly number[];
  /** 注入 fetch（测试用） */
  fetchImpl?: typeof fetch;
  /** 注入 sleep（测试用，确定性） */
  sleep?: (ms: number) => Promise<void>;
  /** 注入时钟（测试用） */
  now?: () => number;
  /** 每次**尝试**一行埋点 */
  onRequest?: (record: RequestRecord) => void;
}

/** transport 的对外形状（core 只依赖 fetchRaw / fetchViaProxy）。 */
export interface NodeTransport {
  stats: TransportStats;
  withEntry<T>(fn: () => Promise<T>, meta?: EntryMeta): Promise<T>;
  fetchRaw(url: string | URL, init?: RequestInit): Promise<Response>;
  fetchViaProxy(url: string | URL, options?: ProxyFetchOptions): Promise<string>;
}

export function createNodeTransport(opts: NodeTransportOptions = {}): NodeTransport {
  const timeoutMs = opts.timeoutMs ?? 45_000;
  const entryBudgetMs = opts.entryBudgetMs ?? 25_000;
  const maxAttempts = Math.max(1, opts.maxAttempts ?? 3);
  const backoffMs: readonly number[] = opts.backoffMs ?? [400, 1200];
  const fetchImpl = opts.fetchImpl ?? fetch;
  const sleep: (ms: number) => Promise<void> = opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const now: () => number = opts.now ?? (() => Date.now());
  const onRequest: (record: RequestRecord) => void = opts.onRequest ?? (() => {});

  /**
   * 可取消的退避等待：只监听调用方 signal（init.signal）。
   * caller abort → 立即以 TransportError('aborted') reject（不等 wait 结束、不发下一次请求）。
   * sleep 正常完成 → 摘掉 listener 后 resolve。
   * 单次尝试超时（AbortSignal.timeout 的合并信号）不在这里监听：超时语义保持原样，
   * 到点后仍由后续的条目预算检查决定是否 budget_exhausted。
   */
  function sleepAbortable(
    ms: number,
    signal: AbortSignal | undefined,
    ctx: { url: string | URL; host: string; attempt: number; entryId: string },
  ): Promise<void> {
    if (!signal) return sleep(ms);
    if (signal.aborted) {
      return Promise.reject(new TransportError('aborted', `退避 ${ms}ms 前调用方信号已取消：${ctx.host}`, ctx));
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        reject(new TransportError('aborted', `退避 ${ms}ms 期间调用方信号已取消：${ctx.host}`, ctx));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      let waitPromise: Promise<void>;
      try {
        waitPromise = Promise.resolve(sleep(ms));
      } catch (e) {
        signal.removeEventListener('abort', onAbort);
        reject(e);
        return;
      }
      waitPromise.then(
        () => { signal.removeEventListener('abort', onAbort); resolve(); },
        (e) => { signal.removeEventListener('abort', onAbort); reject(e); },
      );
    });
  }

  /** 条目作用域：{ deadline, entryId } —— 同一条目内所有请求共享 deadline。 */
  const als = new AsyncLocalStorage<EntryScope>();

  const stats: TransportStats = {
    calls: 0, attempts: 0, retries: 0, exhausted: 0, notRetryable: 0,
    retryAfterWaits: 0, entries: 0, byHost: {}, byCode: {},
  };

  const note = (rec: RequestRecord): void => {
    stats.attempts++;
    const bucket = rec.ok ? 'ok' : `err_${rec.code}`;
    stats.byCode[bucket] = (stats.byCode[bucket] || 0) + 1;
    onRequest(rec);
  };

  /** 当前作用域的截止时间：条目作用域内共享；否则退化成本次请求自带预算。 */
  function deadlineFor(): number {
    const store = als.getStore();
    return store ? store.deadline : now() + entryBudgetMs;
  }

  /**
   * 在一个「条目」作用域里执行 fn：本条目内所有 transport 调用共享 25s 截止时间。
   * 嵌套调用直接复用外层作用域（不会重置预算）。
   */
  function withEntry<T>(fn: () => Promise<T>, meta: EntryMeta = {}): Promise<T> {
    if (als.getStore()) return fn();                       // 嵌套：继承外层截止时间
    stats.entries++;
    const deadline = now() + (meta.budgetMs ?? entryBudgetMs);
    return als.run({ deadline, entryId: meta.entryId ?? '', startedAt: now() }, fn);
  }

  async function request(kind: 'raw' | 'proxy', url: string | URL, init: RequestInit): Promise<Response> {
    stats.calls++;
    let host = '(invalid)';
    try { host = new URL(url).hostname; } catch { /* ignore */ }
    stats.byHost[host] = (stats.byHost[host] || 0) + 1;

    const deadline = deadlineFor();
    const entryId = als.getStore()?.entryId ?? '';
    const callerSignal = init.signal ?? undefined;
    let lastErr: TransportError | null = null;

    // 调用方信号已取消：不得调用 fetchImpl / 不得发请求，也不得进入重试或退避。
    if (callerSignal?.aborted) {
      throw new TransportError('aborted', `调用方信号已取消，未发出请求：${host}`, { url, host, entryId });
    }

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      // 退避等待期间调用方取消：不再发起下一次尝试。
      if (callerSignal?.aborted) {
        throw new TransportError('aborted', `调用方信号已取消，第 ${attempt} 次尝试前中止：${host}`, { url, host, attempt, entryId });
      }

      const remaining = deadline - now();
      if (remaining <= 0) {
        // 条目预算已耗尽：**不再发起任何新请求**（这是"没有后台请求继续跑"的保证）
        stats.exhausted++;
        throw new TransportError('budget_exhausted',
          `条目预算耗尽（${entryBudgetMs}ms），第 ${attempt} 次尝试前中止：${host}`, { url, host, attempt, entryId });
      }

      const t0 = now();
      try {
        // 调用方信号（若有）与本次尝试超时合并；任一触发都会打断在途请求与响应体读取。
        const timeoutSignal = AbortSignal.timeout(Math.min(timeoutMs, remaining));
        const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
        const res = await fetchImpl(url, {
          ...init,
          redirect: 'follow',
          signal,
        });

        if (res.ok) {
          note({ kind, url, host, attempt, ok: true, status: res.status, ms: now() - t0, code: '', entryId });
          return res;
        }

        if (res.status === 429) {
          const waitMs = parseRetryAfter(res.headers?.get?.('retry-after'), now());
          const left = deadline - now();
          if (waitMs != null && waitMs > left) {
            stats.exhausted++;
            note({ kind, url, host, attempt, ok: false, status: 429, ms: now() - t0, code: 'retry_after_over_budget', entryId });
            throw new TransportError('retry_after_over_budget',
              `429 的 Retry-After=${Math.round(waitMs / 1000)}s 超出条目剩余预算 ${Math.round(left / 1000)}s，本轮不重试：${host}`,
              { url, host, attempt, status: 429, retryAfterMs: waitMs, remainingMs: left, entryId });
          }
          lastErr = new TransportError('http_429', `HTTP 429（${host}）`, { url, host, attempt, status: 429 });
        } else if (res.status >= 500) {
          lastErr = new TransportError(`http_${res.status}`, `HTTP ${res.status}（${host}）`, { url, host, attempt, status: res.status });
        } else {
          stats.notRetryable++;
          note({ kind, url, host, attempt, ok: false, status: res.status, ms: now() - t0, code: `http_${res.status}`, entryId });
          throw new TransportError(`http_${res.status}`, `HTTP ${res.status}（${host}），4xx 不重试`, { url, host, attempt, status: res.status });
        }

        note({ kind, url, host, attempt, ok: false, status: res.status, ms: now() - t0, code: lastErr.code, entryId });

        if (attempt === maxAttempts) break;

        const wait = res.status === 429
          ? (parseRetryAfter(res.headers?.get?.('retry-after'), now()) ?? backoffMs[Math.min(attempt - 1, backoffMs.length - 1)])
          : backoffMs[Math.min(attempt - 1, backoffMs.length - 1)];
        if (res.status === 429) stats.retryAfterWaits++;
        if (wait > deadline - now()) {
          stats.exhausted++;
          throw new TransportError('budget_exhausted',
            `等待 ${wait}ms 将超出条目预算，本轮中止：${host}`, { url, host, attempt, status: res.status, entryId });
        }
        stats.retries++;
        await sleepAbortable(wait, callerSignal, { url, host, attempt, entryId });
      } catch (e) {
        if (e instanceof TransportError) throw e;
        const err = e as ErrorLike;
        const code = (err.cause as { code?: string } | null | undefined)?.code || err.code || '';
        // 调用方取消：不可重试的取消（不能像 transport 超时那样重试 3 次）。
        if (callerSignal?.aborted) {
          stats.notRetryable++;
          note({ kind, url, host, attempt, ok: false, status: 0, ms: now() - t0, code: 'aborted', entryId });
          throw new TransportError('aborted', `调用方信号已取消：${host}`, { url, host, attempt, cause: e });
        }
        const retryable = err.name === 'TimeoutError' || err.name === 'AbortError' || RETRYABLE_NETWORK.has(code);
        note({ kind, url, host, attempt, ok: false, status: 0, ms: now() - t0, code: code || err.name || 'network_error', entryId });
        if (!retryable || attempt === maxAttempts) {
          stats.notRetryable++;
          throw new TransportError('network_error', `网络错误：${code || err.message || e}（${host}）`, { url, host, attempt, cause: e });
        }
        const wait = backoffMs[Math.min(attempt - 1, backoffMs.length - 1)];
        if (wait > deadline - now()) {
          stats.exhausted++;
          throw new TransportError('budget_exhausted', `退避 ${wait}ms 超出条目预算：${host}`, { url, host, attempt, cause: e });
        }
        stats.retries++;
        await sleepAbortable(wait, callerSignal, { url, host, attempt, entryId });
      }
    }

    stats.exhausted++;
    throw new TransportError('retry_exhausted',
      `重试预算耗尽（${maxAttempts} 次尝试）：${host}／${lastErr?.message || ''}`, { url, host, attempts: maxAttempts, entryId });
  }

  return {
    stats,
    withEntry,
    async fetchRaw(url, init = {}) {
      return request('raw', url, {
        method: init.method || 'GET',
        headers: mergeHeaders(init.headers),
        body: init.body,
        signal: init.signal ?? undefined,
      });
    },
    async fetchViaProxy(url, { referer, headers, body, signal } = {}) {
      const h = mergeHeaders(headers);
      if (referer) h.referer = referer;
      const res = await request('proxy', url, { method: body == null ? 'GET' : 'POST', headers: h, body, signal });
      if (!res.ok) throw new TransportError(`http_${res.status}`, `HTTP ${res.status}（proxy）`, { url, status: res.status });
      // 读体也受条目截止时间与调用方信号约束（signal 由 fetch 传递；超时/取消即 abort）
      try {
        return await res.text();
      } catch (e) {
        if (signal?.aborted) {
          throw new TransportError('aborted', `调用方信号在读取响应体时取消：${url}`, { url, cause: e });
        }
        throw e;
      }
    },
  };
}
