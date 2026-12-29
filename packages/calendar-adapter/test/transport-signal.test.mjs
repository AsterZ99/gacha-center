// P3 · 采集器自己的取消信号必须传下去：调用方 AbortSignal 与 transport 单次超时合并。
// 覆盖：请求前已取消（fetchRaw / fetchViaProxy → fetchImpl 0 次、sleep 0）· 请求中取消不重试
//     · 退避等待中取消（429 Retry-After / 网络错误 → 立即 aborted，不等退避结束）
//     · 读取中取消（res.text() / res.json() / fetchViaProxy）· 未取消与既有超时行为不受影响。
// 全部确定性（假时钟、假 fetch、假 sleep；AbortSignal.timeout 用例只用极短真实计时）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { createNodeTransport, TransportError } from '../src/transport.ts';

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

/**
 * 响应体读取挂在 signal 上的 Response 样式对象：
 * abort 之前 text()/json() 一直 pending，abort 后以 signal.reason 拒绝。
 */
function signalAwareRes(signal, body = '{"ok":true}') {
  const wait = () => new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    text() { return wait(); },
    json() { return wait().then((v) => JSON.parse(v)); },
  };
}

// ───────────────────────── 请求前已取消 ─────────────────────────

test('P3-① 请求前已取消 · fetchRaw：fetchImpl 0 次、不重试、aborted', async () => {
  const ac = new AbortController();
  ac.abort();
  let calls = 0;
  const slept = [];
  const transport = createNodeTransport({
    fetchImpl: async () => { calls++; return fakeRes(200); },
    sleep: async (ms) => { slept.push(ms); },
    now: () => 0,
  });

  await assert.rejects(
    () => transport.fetchRaw('https://a.test/x', { signal: ac.signal }),
    (e) => e instanceof TransportError && e.code === 'aborted',
  );
  assert.equal(calls, 0, 'fetchImpl 不得被调用');
  assert.deepEqual(slept, [], '不得进入退避/重试');
  assert.equal(transport.stats.attempts, 0, '没有发生任何尝试');
});

test('P3-② 请求前已取消 · fetchViaProxy：fetchImpl 0 次、不重试、aborted', async () => {
  const ac = new AbortController();
  ac.abort();
  let calls = 0;
  const slept = [];
  const transport = createNodeTransport({
    fetchImpl: async () => { calls++; return fakeRes(200); },
    sleep: async (ms) => { slept.push(ms); },
    now: () => 0,
  });

  await assert.rejects(
    () => transport.fetchViaProxy('https://a.test/x', { signal: ac.signal }),
    (e) => e instanceof TransportError && e.code === 'aborted',
  );
  assert.equal(calls, 0, 'fetchImpl 不得被调用');
  assert.deepEqual(slept, [], '不得进入退避/重试');
});

// ───────────────────────── 请求中取消 → 不可重试 ─────────────────────────

test('P3-③ fetch 进行中 caller 取消 → 只 1 次尝试、不重试、aborted', async () => {
  const ac = new AbortController();
  let calls = 0;
  const slept = [];
  const seen = [];
  const transport = createNodeTransport({
    fetchImpl: (url, init) => {
      calls++;
      seen.push(init.signal);
      return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
      });
    },
    sleep: async (ms) => { slept.push(ms); },
    now: () => 0,
  });

  const p = transport.fetchRaw('https://a.test/x', { signal: ac.signal });
  ac.abort();
  await assert.rejects(p, (e) => e instanceof TransportError && e.code === 'aborted');

  assert.equal(calls, 1, '取消不得当超时重试 3 次');
  assert.deepEqual(slept, [], '不得退避');
  assert.equal(seen.length, 1);
  assert.notEqual(seen[0], ac.signal, '传给 fetchImpl 的是合并后的信号，不是原信号');
  assert.ok(seen[0] instanceof AbortSignal);
  assert.equal(seen[0].aborted, true);
  assert.equal(transport.stats.notRetryable, 1);
});

test('P3-④ 退避等待中 caller 取消 → 不再发起下一次尝试', async () => {
  const ac = new AbortController();
  let calls = 0;
  const slept = [];
  const transport = createNodeTransport({
    fetchImpl: async () => {
      calls++;
      return fakeRes(500);   // 第一次 5xx → 正常情况下会退避后重试
    },
    sleep: async (ms) => { slept.push(ms); ac.abort(); },
    now: () => 0,
  });

  await assert.rejects(
    () => transport.fetchRaw('https://a.test/x', { signal: ac.signal }),
    (e) => e instanceof TransportError && e.code === 'aborted',
  );
  assert.equal(calls, 1, '退避期间已取消 → 第 2 次尝试不得落到 fetchImpl');
  assert.deepEqual(slept, [400]);
});

// ───────────────────────── 读取中取消 ─────────────────────────

test('P3-⑤ 读取中取消 · fetchRaw res.text() 拒绝（由合并信号打断）', async () => {
  const ac = new AbortController();
  let calls = 0;
  const transport = createNodeTransport({
    fetchImpl: async (url, init) => { calls++; return signalAwareRes(init.signal); },
    now: () => 0,
  });

  const res = await transport.fetchRaw('https://a.test/x', { signal: ac.signal });
  assert.equal(res.status, 200);
  const body = res.text();
  ac.abort();
  await assert.rejects(body, (e) => e.name === 'AbortError');
  assert.equal(calls, 1);
});

test('P3-⑥ 读取中取消 · fetchRaw res.json() 拒绝', async () => {
  const ac = new AbortController();
  const transport = createNodeTransport({
    fetchImpl: async (url, init) => signalAwareRes(init.signal),
    now: () => 0,
  });

  const res = await transport.fetchRaw('https://a.test/x', { signal: ac.signal });
  const body = res.json();
  ac.abort();
  await assert.rejects(body, (e) => e.name === 'AbortError');
});

test('P3-⑦ 读取中取消 · fetchViaProxy 拒绝（aborted）', async () => {
  const ac = new AbortController();
  let calls = 0;
  const transport = createNodeTransport({
    fetchImpl: async (url, init) => { calls++; return signalAwareRes(init.signal); },
    now: () => 0,
  });

  const p = transport.fetchViaProxy('https://a.test/x', { signal: ac.signal });
  await new Promise((r) => setImmediate(r));   // 让 fetchViaProxy 走到 await res.text()
  ac.abort();
  await assert.rejects(p, (e) => e instanceof TransportError && e.code === 'aborted');
  assert.equal(calls, 1);
});

// ───────────────────────── 未取消与超时旧行为 ─────────────────────────

test('P3-⑧ 未取消的调用方信号不影响正常请求（仍是合并信号）', async () => {
  const ac = new AbortController();
  let seen;
  const transport = createNodeTransport({
    fetchImpl: async (url, init) => { seen = init.signal; return fakeRes(200); },
    now: () => 0,
  });

  const res = await transport.fetchRaw('https://a.test/x', { signal: ac.signal });
  assert.equal(res.status, 200);
  assert.ok(seen instanceof AbortSignal);
  assert.equal(seen.aborted, false);
  assert.equal(transport.stats.attempts, 1);
});

test('P3-⑨ 适配器传入的 AbortSignal.timeout 现在有效路径：到期 reject（不是条目预算）', async () => {
  let calls = 0;
  const slept = [];
  const transport = createNodeTransport({
    fetchImpl: (url, init) => {
      calls++;
      return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
      });
    },
    sleep: async (ms) => { slept.push(ms); },
  });

  // 模拟 wuwa-event / hl-gacha / custom-bstar 传入的 AbortSignal.timeout(20_000)，这里用 10ms。
  await assert.rejects(
    () => transport.fetchRaw('https://a.test/x', { signal: AbortSignal.timeout(10) }),
    (e) => e instanceof TransportError && e.code === 'aborted',
  );
  assert.equal(calls, 1, 'caller 超时是取消，不得重试');
  assert.deepEqual(slept, []);
});

// ───────────────────────── 退避等待中取消 → 立即返回 ─────────────────────────

/** 提出一个永不 resolve 的 sleep，并通告「已进入退避等待」。 */
function neverResolvingSleep(slept) {
  let markStarted;
  const started = new Promise((r) => { markStarted = r; });
  const sleep = (ms) => { slept.push(ms); markStarted(); return new Promise(() => {}); };
  return { sleep, started };
}

/** 在 timeoutMs 内看 p 是否 settled；settled 时返回 { kind: 'rejected', e } 等。 */
function settleWithin(p, timeoutMs) {
  return Promise.race([
    p.then(() => ({ kind: 'resolved' }), (e) => ({ kind: 'rejected', e })),
    new Promise((r) => setTimeout(() => r({ kind: 'timeout' }), timeoutMs)),
  ]);
}

test('P3-⑩ 429 + Retry-After: 15 退避中 caller 取消 → 立即 aborted（不等退避结束）', async () => {
  const ac = new AbortController();
  let calls = 0;
  const slept = [];
  const { sleep, started } = neverResolvingSleep(slept);
  const transport = createNodeTransport({
    fetchImpl: async () => { calls++; return fakeRes(429, '{}', { 'retry-after': '15' }); },
    sleep,
    now: () => 0,
  });

  const p = transport.fetchRaw('https://a.test/x', { signal: ac.signal });
  await started;                              // 已进入 15s 退避等待（sleep 永不 resolve）
  assert.equal(calls, 1);
  assert.deepEqual(slept, [15000], '429 的 Retry-After: 15 应转为 15000ms 的退避');

  const t0 = Date.now();
  ac.abort();
  const outcome = await settleWithin(p, 500);
  const elapsed = Date.now() - t0;

  assert.equal(outcome.kind, 'rejected', '取消后必须立刻 settle（不能等 15s 退避结束）');
  assert.ok(outcome.e instanceof TransportError);
  assert.equal(outcome.e.code, 'aborted');
  assert.ok(elapsed < 200, `取消后应立即返回（实际 ${elapsed}ms）`);
  assert.equal(calls, 1, '取消后不得发起第 2 次请求');
  assert.equal(transport.stats.attempts, 1, '只记录第一次尝试');
});

test('P3-⑪ 可重试网络错误退避中 caller 取消 → 立即 aborted（不等退避结束）', async () => {
  const ac = new AbortController();
  let calls = 0;
  const slept = [];
  const { sleep, started } = neverResolvingSleep(slept);
  const transport = createNodeTransport({
    fetchImpl: async () => { calls++; throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); },
    sleep,
    now: () => 0,
  });

  const p = transport.fetchRaw('https://a.test/x', { signal: ac.signal });
  await started;                              // 已进入网络错误退避等待
  assert.deepEqual(slept, [400]);

  const t0 = Date.now();
  ac.abort();
  const outcome = await settleWithin(p, 500);
  const elapsed = Date.now() - t0;

  assert.equal(outcome.kind, 'rejected', '取消后必须立刻 settle（不能等 400ms 退避结束）');
  assert.ok(outcome.e instanceof TransportError);
  assert.equal(outcome.e.code, 'aborted');
  assert.ok(elapsed < 200, `取消后应立即返回（实际 ${elapsed}ms）`);
  assert.equal(calls, 1, '取消后不得发起第 2 次请求');
  assert.equal(transport.stats.attempts, 1, '只记录第一次尝试');
});

test('P3-⑫ 退避正常完成 → abort listener 已摘掉，未取消的 429 重试照常成功', async () => {
  const ac = new AbortController();
  let calls = 0;
  const slept = [];
  const transport = createNodeTransport({
    fetchImpl: async () => {
      calls++;
      return calls === 1 ? fakeRes(429, '{}', { 'retry-after': '1' }) : fakeRes(200);
    },
    sleep: async (ms) => { slept.push(ms); },
    now: () => 0,
  });

  const res = await transport.fetchRaw('https://a.test/x', { signal: ac.signal });
  assert.equal(res.status, 200);
  assert.equal(calls, 2);
  assert.deepEqual(slept, [1000]);
  assert.equal(getEventListeners(ac.signal, 'abort').length, 0, '正常完成后必须摘掉 listener');
});
