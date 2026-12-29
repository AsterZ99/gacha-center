// 鉴权与写接口幂等的框架级测试（不依赖具体业务路由）
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.ts';
import { withIdempotency } from '../src/idempotency.ts';

const NOW = Date.parse('2026-11-25T10:00:00+08:00');
const verifier = (scopesByToken) => async (token) => scopesByToken[token]
  ? { clientId: token, scopes: scopesByToken[token] }
  : null;

const detailed = async () => ({
  status: 'ok', db: 'ok', sync: { lastRunAt: null, lastStatus: 'none', lastOkAt: null },
  counts: { events: 34, staleEvents: 0, needsReview: 1, pendingReminders: 0 },
});

function appWithAuth(scopesByToken) {
  return createApp({ now: () => NOW, authVerify: verifier(scopesByToken), healthDetailed: detailed });
}

describe('Bearer 鉴权', () => {
  it('公开端点无需 token：/health、/openapi.json、/api/v1/capabilities', async () => {
    const app = appWithAuth({});
    for (const url of ['/health', '/openapi.json', '/api/v1/capabilities']) {
      const res = await app.inject({ method: 'GET', url });
      assert.equal(res.statusCode, 200, `${url} 应公开`);
    }
    await app.close();
  });

  it('受保护端点：缺 token → 401，token 无效 → 401', async () => {
    const app = appWithAuth({ good: ['read'] });
    assert.equal((await app.inject({ method: 'GET', url: '/health/detailed' })).statusCode, 401);
    assert.equal((await app.inject({ method: 'GET', url: '/health/detailed', headers: { authorization: 'Bearer nope' } })).statusCode, 401);
    await app.close();
  });

  it('scope 不足 → 403；具备 read → 200', async () => {
    const app = appWithAuth({ reader: ['read'], nobody: [] });
    assert.equal((await app.inject({ method: 'GET', url: '/health/detailed', headers: { authorization: 'Bearer nobody' } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/health/detailed', headers: { authorization: 'Bearer reader' } })).statusCode, 200);
    await app.close();
  });

  it('admin scope 视为拥有全部权限', async () => {
    const app = appWithAuth({ boss: ['admin'] });
    assert.equal((await app.inject({ method: 'GET', url: '/health/detailed', headers: { authorization: 'Bearer boss' } })).statusCode, 200);
    await app.close();
  });
});

function memoryStore() {
  const map = new Map();
  return {
    map,
    begin: async ({ key, requestHash }) => {
      const existing = map.get(key);
      if (existing) {
        if (existing.requestHash !== requestHash) return { kind: 'conflict' };
        if (existing.statusCode < 0) return { kind: 'unknown' };
        if (existing.statusCode === 0) return { kind: 'in_progress' };
        return { kind: 'replay', record: { statusCode: existing.statusCode, responseJson: existing.responseJson } };
      }
      map.set(key, { requestHash, statusCode: 0, responseJson: null });
      return { kind: 'fresh' };
    },
    complete: async ({ key, statusCode, responseJson }) => {
      const existing = map.get(key);
      if (existing) Object.assign(existing, { statusCode, responseJson });
    },
    unknown: async (key, input) => {
      const existing = map.get(key);
      if (existing && existing.statusCode === 0) {
        Object.assign(existing, { statusCode: -1, responseJson: { error: 'uncertain', message: input?.message ?? '' } });
      }
    },
    abort: async (key) => {
      const existing = map.get(key);
      if (existing && existing.statusCode === 0) map.delete(key);
    },
    size: () => map.size,
  };
}

describe('请求体解析错误', () => {
  it('JSON content-type + 空 body → 400（不再误报 500）', async () => {
    const app = createApp({ now: () => NOW, authVerify: verifier({ r: ['read'] }) });
    app.delete('/test/no-body', async () => ({ ok: true }));
    const res = await app.inject({
      method: 'DELETE',
      url: '/test/no-body',
      headers: { authorization: 'Bearer r', 'content-type': 'application/json' },
    });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().error, 'validation_failed');
    await app.close();
  });
});

describe('Idempotency-Key（写接口）', () => {
  function build(store) {
    const app = createApp({ now: () => NOW, authVerify: verifier({ w: ['write'] }), idempotency: store });
    let calls = 0;
    app.post('/test/write', async (request, reply) => withIdempotency(request, reply, store, async () => {
      calls++;
      return { statusCode: 201, body: { calls, echo: request.body } };
    }));
    return { app, calls: () => calls };
  }

  it('无 key → 每次执行；同 key 同 payload → 复放且标记 Idempotent-Replayed', async () => {
    const store = memoryStore();
    const { app, calls } = build(store);
    const headers = { authorization: 'Bearer w' };
    assert.equal((await app.inject({ method: 'POST', url: '/test/write', headers, payload: { a: 1 } })).statusCode, 201);
    assert.equal((await app.inject({ method: 'POST', url: '/test/write', headers, payload: { a: 1 } })).statusCode, 201);
    assert.equal(calls(), 2);

    const key = { ...headers, 'idempotency-key': 'k-1' };
    const first = await app.inject({ method: 'POST', url: '/test/write', headers: key, payload: { a: 1 } });
    const replay = await app.inject({ method: 'POST', url: '/test/write', headers: key, payload: { a: 1 } });
    assert.equal(first.statusCode, 201);
    assert.equal(replay.statusCode, 201);
    assert.equal(replay.headers['idempotent-replayed'], 'true');
    assert.equal(replay.json().calls, first.json().calls, '复放应返回第一次结果的快照');
    assert.equal(calls(), 3, '复放不得重复执行处理器');
    await app.close();
  });

  it('并发同键同 payload：只执行一次，另一个得到 in_progress（审计回归）', async () => {
    const store = memoryStore();
    let calls = 0;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const app = createApp({ now: () => NOW, authVerify: verifier({ w: ['write'] }), idempotency: store });
    app.post('/test/slow', async (request, reply) => withIdempotency(request, reply, store, async () => {
      calls++;
      await gate;                                  // 第一个请求卡在处理器里
      return { statusCode: 201, body: { calls } };
    }));
    const headers = { authorization: 'Bearer w', 'idempotency-key': 'k-concurrent' };
    const first = app.inject({ method: 'POST', url: '/test/slow', headers, payload: { a: 1 } });
    // 等待第一个请求真正进入处理器
    for (let i = 0; i < 50 && calls === 0; i++) await new Promise((r) => setTimeout(r, 5));
    const second = await app.inject({ method: 'POST', url: '/test/slow', headers, payload: { a: 1 } });
    assert.equal(second.statusCode, 409);
    assert.equal(second.json().error, 'idempotency_in_progress');
    release();
    const firstRes = await first;
    assert.equal(firstRes.statusCode, 201);
    assert.equal(calls, 1, '并发同键只能执行一次');
    const replay = await app.inject({ method: 'POST', url: '/test/slow', headers, payload: { a: 1 } });
    assert.equal(replay.statusCode, 201);
    assert.equal(replay.headers['idempotent-replayed'], 'true');
    await app.close();
  });

  it('结果写入失败：保留占位、返回业务结果；同 key 重试 409 而不是再次执行（复审反例）', async () => {
    const store = memoryStore();
    store.complete = async () => { throw new Error('idempotency storage down'); };
    let calls = 0;
    const app = createApp({ now: () => NOW, authVerify: verifier({ w: ['write'] }), idempotency: store });
    app.post('/test/complete-fail', async (request, reply) => withIdempotency(request, reply, store, async () => {
      calls++;
      return { statusCode: 201, body: { calls } };
    }));
    const headers = { authorization: 'Bearer w', 'idempotency-key': 'k-complete-fail' };
    const first = await app.inject({ method: 'POST', url: '/test/complete-fail', headers, payload: { a: 1 } });
    assert.equal(first.statusCode, 201, '业务已成功，必须返回 2xx 而不是 500');
    assert.equal(first.headers['idempotency-recorded'], 'false');
    assert.equal(calls, 1);
    const retry = await app.inject({ method: 'POST', url: '/test/complete-fail', headers, payload: { a: 1 } });
    assert.equal(retry.statusCode, 409);
    assert.equal(retry.json().error, 'idempotency_uncertain', '结果写不回应标记 unknown，而不是可重试 in_progress');
    assert.equal(calls, 1, '同 key 重试不得再次执行');
    assert.equal(store.map.get('k-complete-fail')?.statusCode, -1);
    await app.close();
  });

  it('业务抛错（可能已提交）→ 保留 unknown 占位；同 key 重试 409 且不重复执行（复审反例）', async () => {
    const store = memoryStore();
    let calls = 0;
    const app = createApp({ now: () => NOW, authVerify: verifier({ w: ['write'] }), idempotency: store });
    app.post('/test/commit-then-throw', async (request, reply) => withIdempotency(request, reply, store, async () => {
      calls++;
      throw new Error('INSERT 成功但回读失败');
    }));
    const headers = { authorization: 'Bearer w', 'idempotency-key': 'k-commit-then-throw' };
    const first = await app.inject({ method: 'POST', url: '/test/commit-then-throw', headers, payload: { a: 1 } });
    assert.equal(first.statusCode, 500);
    assert.equal(calls, 1);
    const retry = await app.inject({ method: 'POST', url: '/test/commit-then-throw', headers, payload: { a: 1 } });
    assert.equal(retry.statusCode, 409);
    assert.equal(retry.json().error, 'idempotency_uncertain');
    assert.equal(calls, 1, '提交状态不明时不得再次执行');
    assert.equal(store.map.get('k-commit-then-throw')?.statusCode, -1);
    await app.close();
  });

  it('结果与 unknown 都写不回（status=0）→ 同 key 重试 409，且不得再执行（复审 5A）', async () => {
    const store = memoryStore();
    store.complete = async () => { throw new Error('results DB down'); };
    store.unknown = async () => { throw new Error('results DB down'); };
    let calls = 0;
    const app = createApp({ now: () => NOW, authVerify: verifier({ w: ['write'] }), idempotency: store });
    app.post('/test/all-write-fail', async (request, reply) => withIdempotency(request, reply, store, async () => {
      calls++;
      return { statusCode: 201, body: { calls } };
    }));
    const headers = { authorization: 'Bearer w', 'idempotency-key': 'k-all-write-fail' };
    const first = await app.inject({ method: 'POST', url: '/test/all-write-fail', headers, payload: { a: 1 } });
    assert.equal(first.statusCode, 201);
    assert.equal(first.headers['idempotency-recorded'], 'false');
    assert.equal(calls, 1);
    assert.equal(store.map.get('k-all-write-fail')?.statusCode, 0, '占位保持 status=0（既非完成也非 unknown）');
    const retry = await app.inject({ method: 'POST', url: '/test/all-write-fail', headers, payload: { a: 1 } });
    assert.equal(retry.statusCode, 409);
    assert.equal(retry.json().error, 'idempotency_in_progress');
    assert.equal(calls, 1, 'status=0 的占位不得触发再次执行');
    await app.close();
  });

  it('同 key 异 payload → 409 idempotency_conflict', async () => {
    const store = memoryStore();
    const { app } = build(store);
    const headers = { authorization: 'Bearer w', 'idempotency-key': 'k-2' };
    await app.inject({ method: 'POST', url: '/test/write', headers, payload: { a: 1 } });
    const res = await app.inject({ method: 'POST', url: '/test/write', headers, payload: { a: 2 } });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error, 'idempotency_conflict');
    await app.close();
  });
});
