// ADR-006 的确定性测试：不碰网络、不依赖真实时间。
// 覆盖：重试次数 / 预算耗尽 / 429 等待超预算 / 普通 4xx 不重试（9 项）
//     + 条目作用域共享截止时间 / 超时后不再发请求 / 并发条目互不影响 / 嵌套继承（4 项）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNodeTransport, parseRetryAfter, TransportError } from '../src/transport.ts';

/** 造一个假的 Response（core 只用 ok/status/headers/text/json）。 */
function fakeRes(status, body = '{}', headers = {}) {
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => h[String(k).toLowerCase()] ?? null },
    async text() { return body; },
    async json() { return JSON.parse(body); },
  };
}

const errWithCode = (code) => Object.assign(new Error(code), { code });

/**
 * 统一测试脚手架：
 *  · steps：按调用序号的脚本（Response | Error | (n)=>Response）
 *  · plan：按 URL 的脚本 { advanceMs, res, error }（用于条目预算类测试）
 *  · 假时钟 + 假 sleep，全部确定性
 */
function harness({ steps = [fakeRes(200)], plan = null, opts = {} } = {}) {
  let t = 0;
  const slept = [];
  const calls = [];
  const fetchImpl = async (url) => {
    const idx = calls.length;
    calls.push({ url, at: t });
    if (plan && plan[url]) {
      const p = plan[url];
      if (p.advanceMs) t += p.advanceMs;
      if (p.error) throw p.error;
      return p.res ?? fakeRes(200);
    }
    const step = typeof steps[Math.min(idx, steps.length - 1)] === 'function'
      ? steps[Math.min(idx, steps.length - 1)](idx)
      : steps[Math.min(idx, steps.length - 1)];
    if (step instanceof Error) throw step;
    return step;
  };
  const transport = createNodeTransport({
    ...opts,
    fetchImpl,
    now: () => t,
    sleep: async (ms) => { slept.push(ms); t += ms; },
  });
  return { transport, calls, slept, clock: () => t };
}

// ───────────────────────── 单请求预算 ─────────────────────────

test('① 首试成功 → 1 次尝试、0 重试', async () => {
  const { transport, calls, slept } = harness({ steps: [fakeRes(200)] });
  const res = await transport.fetchRaw('https://a.test/x');
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(transport.stats.attempts, 1);
  assert.equal(transport.stats.retries, 0);
  assert.deepEqual(slept, []);
});

test('② 5xx 两次后成功 → 3 次尝试、退避 400/1200ms', async () => {
  const { transport, calls, slept, clock } = harness({ steps: [fakeRes(500), fakeRes(503), fakeRes(200)] });
  const res = await transport.fetchRaw('https://a.test/x');
  assert.equal(res.status, 200);
  assert.equal(calls.length, 3);
  assert.deepEqual(slept, [400, 1200]);
  assert.equal(clock(), 1600);
  assert.equal(transport.stats.retries, 2);
});

test('③ 5xx 用尽 3 次尝试 → retry_exhausted（不是无限重试）', async () => {
  const { transport, calls } = harness({ steps: [fakeRes(500)] });
  await assert.rejects(() => transport.fetchRaw('https://a.test/x'), (e) => e.code === 'retry_exhausted');
  assert.equal(calls.length, 3, '必须是 3 次而不是无限');
  assert.equal(transport.stats.exhausted, 1);
});

test('④ 429 + Retry-After 在预算内 → 按该值等待后再试', async () => {
  const { transport, calls, slept, clock } = harness({ steps: [fakeRes(429, '{}', { 'retry-after': '10' }), fakeRes(200)] });
  const res = await transport.fetchRaw('https://a.test/x');
  assert.equal(res.status, 200);
  assert.deepEqual(slept, [10000]);
  assert.equal(clock(), 10000);
  assert.equal(transport.stats.retryAfterWaits, 1);
  assert.equal(calls.length, 2);
});

test('⑤ 429 的 Retry-After 超出剩余预算 → 立即结束，不等待、不重试', async () => {
  const { transport, calls, slept } = harness({ steps: [fakeRes(429, '{}', { 'retry-after': '30' })], opts: { entryBudgetMs: 25_000 } });
  await assert.rejects(() => transport.fetchRaw('https://a.test/x'), (e) => e.code === 'retry_after_over_budget');
  assert.equal(calls.length, 1, '不得再打一次');
  assert.deepEqual(slept, [], '不得 sleep');
});

test('⑥ 普通 4xx（404）→ 一次即结束，不重试', async () => {
  const { transport, calls, slept } = harness({ steps: [fakeRes(404)] });
  await assert.rejects(() => transport.fetchRaw('https://a.test/x'), (e) => e.code === 'http_404');
  assert.equal(calls.length, 1);
  assert.deepEqual(slept, []);
  assert.equal(transport.stats.notRetryable, 1);
});

test('⑦ 退避将超出条目预算 → budget_exhausted', async () => {
  const { transport, calls } = harness({ steps: [fakeRes(500)], opts: { entryBudgetMs: 500 } });
  await assert.rejects(() => transport.fetchRaw('https://a.test/x'), (e) => e.code === 'budget_exhausted');
  assert.equal(calls.length, 2, '第 1 次(400ms 退避)后剩余 100ms，第 2 次失败即中止');
});

test('⑧ 可重试网络错误重试；不可重试错误直接抛', async () => {
  const ok = harness({ steps: [errWithCode('ECONNRESET'), fakeRes(200)] });
  assert.equal((await ok.transport.fetchRaw('https://a.test/x')).status, 200);
  assert.equal(ok.calls.length, 2);

  const bad = harness({ steps: [errWithCode('CERT_HAS_EXPIRED')] });
  await assert.rejects(() => bad.transport.fetchRaw('https://a.test/y'), (e) => e.code === 'network_error');
  assert.equal(bad.calls.length, 1, '证书错误不该重试');
});

test('⑨ parseRetryAfter：秒数 / HTTP 日期 / 非法值', () => {
  const now = Date.parse('2026-11-23T12:00:00Z');
  assert.equal(parseRetryAfter('30', now), 30_000);
  assert.equal(parseRetryAfter('Mon, 23 Nov 2026 12:00:20 GMT', now), 20_000);
  assert.equal(parseRetryAfter('garbage', now), null);
  assert.equal(parseRetryAfter(null, now), null);
});

// ─────────────────── 条目作用域（2026-11-23 复核补强） ───────────────────

test('⑩ 同一条目内连续请求共享同一个 25s 截止时间（不重新起算）', async () => {
  // 第一次请求耗掉 24.9s，第二次只剩 100ms —— 仍然必须能发（预算未耗尽）
  const plan = {
    'https://a.test/1': { advanceMs: 24_900, res: fakeRes(200) },
    'https://a.test/2': { advanceMs: 200, res: fakeRes(200) },
    'https://a.test/3': { res: fakeRes(200) },
  };
  const { transport, calls } = harness({ plan });
  await transport.withEntry(async () => {
    await transport.fetchRaw('https://a.test/1');
    await transport.fetchRaw('https://a.test/2');   // 100ms 剩余 → 仍可发
    // 此时已用掉 25.1s > 25s → 第三次必须直接中止
    await assert.rejects(() => transport.fetchRaw('https://a.test/3'), (e) => e.code === 'budget_exhausted');
  }, { entryId: 'hsr:event' });

  assert.equal(calls.length, 2, '超时后不得再发第 3 个请求（不留后台请求）');
  assert.equal(transport.stats.entries, 1);
});

test('⑪ 条目截止时间已过 → 请求在发出前即中止（无后台请求）', async () => {
  const plan = { 'https://a.test/slow': { advanceMs: 26_000, res: fakeRes(200) } };
  const { transport, calls } = harness({ plan });
  await transport.withEntry(async () => {
    await transport.fetchRaw('https://a.test/slow');      // 单次请求自身成功，但已耗掉 26s
    await assert.rejects(() => transport.fetchRaw('https://a.test/next'), (e) => e.code === 'budget_exhausted');
  });
  assert.equal(calls.length, 1, '第二个请求不得落到网络上');
});

test('⑫ 并发条目互不影响（各自 25s 预算）', async () => {
  const plan = {
    'https://a.test/a1': { advanceMs: 24_000, res: fakeRes(200) },
    'https://a.test/a2': { res: fakeRes(200) },
    'https://a.test/b1': { res: fakeRes(200) },
  };
  const { transport, calls } = harness({ plan });
  await Promise.all([
    transport.withEntry(async () => {
      await transport.fetchRaw('https://a.test/a1');
      await transport.fetchRaw('https://a.test/a2');      // A 剩 1s → 可发
    }, { entryId: 'A' }),
    transport.withEntry(async () => {
      await transport.fetchRaw('https://a.test/b1');      // B 独立预算 → 可发
    }, { entryId: 'B' }),
  ]);
  assert.equal(calls.length, 3);
  assert.equal(transport.stats.entries, 2);
});

test('⑬ 嵌套 withEntry 继承外层截止时间（不会重置预算）', async () => {
  const plan = {
    'https://a.test/outer': { advanceMs: 24_500, res: fakeRes(200) },
    'https://a.test/inner': { advanceMs: 600, res: fakeRes(200) },
  };
  const { transport, calls } = harness({ plan });
  await transport.withEntry(async () => {
    await transport.fetchRaw('https://a.test/outer');
    await transport.withEntry(async () => {
      await transport.fetchRaw('https://a.test/inner');   // 剩 500ms → 可发（模拟耗时 600ms 越界）
    });
    // 累计 25.1s → 已越界
    await assert.rejects(() => transport.fetchRaw('https://a.test/after'), (e) => e.code === 'budget_exhausted');
  });
  assert.equal(calls.length, 2);
  assert.equal(transport.stats.entries, 1, '嵌套不得新增条目作用域');
});