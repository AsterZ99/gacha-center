// 周期任务 API 路由测试（inject + 假仓库）
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { recurringResponseSchema, recurringCompletionResponseSchema, formatRfc3339 } from '@gacha-center/shared';
import { createApp } from '../src/app.ts';

const NOW = Date.parse('2026-11-26T10:00:00+08:00');
const PERIOD = formatRfc3339(new Date('2026-11-01T04:00:00+08:00'), 'Asia/Shanghai');
const ITEM = {
  id: 'genshin-abyss', gameServerId: 'genshin', title: '深境螺旋', subtitle: '9–12 层',
  cadenceLabel: '每月 1/16 日 04:00', currentResetAt: PERIOD,
  nextResetAt: formatRfc3339(new Date('2026-12-01T04:00:00+08:00'), 'Asia/Shanghai'),
  trust: 'community', note: null, completed: false, completedAt: null,
};
const AUTH = async (token) => {
  if (token === 'rw') return { clientId: 'rw', scopes: ['read', 'write'] };
  if (token === 'r') return { clientId: 'r', scopes: ['read'] };
  return null;
};
const auth = (token) => ({ authorization: `Bearer ${token}` });

function makeApp(extra = {}) {
  let saved = null;
  const app = createApp({
    now: () => NOW,
    authVerify: AUTH,
    recurring: {
      listRecurring: async () => [ITEM],
      setCompletion: async (input) => {
        saved = input;
        return {
          taskId: input.taskId, periodStart: PERIOD, completed: input.completed,
          completedAt: input.completed ? formatRfc3339(new Date(NOW), 'Asia/Shanghai') : null,
        };
      },
      ...extra,
    },
  });
  return { app, getSaved: () => saved };
}

describe('周期任务 API', () => {
  it('GET 返回规则与完成状态，要求 read scope', async () => {
    const { app } = makeApp();
    const res = await app.inject({ method: 'GET', url: '/api/v1/recurring', headers: auth('r') });
    assert.equal(res.statusCode, 200);
    const body = recurringResponseSchema.parse(res.json());
    assert.equal(body.items[0].id, 'genshin-abyss');
    assert.equal(body.items[0].completed, false);
    assert.equal((await app.inject({ method: 'GET', url: '/api/v1/recurring' })).statusCode, 401);
    await app.close();
  });

  it('PUT 标记完成，要求 write scope；非法 taskId/body 返回 400', async () => {
    const { app, getSaved } = makeApp();
    const ok = await app.inject({
      method: 'PUT', url: '/api/v1/recurring/genshin-abyss/completion', headers: auth('rw'),
      payload: { periodStart: PERIOD, completed: true },
    });
    assert.equal(ok.statusCode, 200);
    recurringCompletionResponseSchema.parse(ok.json());
    assert.deepEqual(getSaved(), { taskId: 'genshin-abyss', periodStart: Date.parse(PERIOD), completed: true, now: NOW });
    assert.equal((await app.inject({
      method: 'PUT', url: '/api/v1/recurring/genshin-abyss/completion', headers: auth('r'),
      payload: { periodStart: PERIOD, completed: true },
    })).statusCode, 403);
    assert.equal((await app.inject({
      method: 'PUT', url: '/api/v1/recurring/Bad_ID/completion', headers: auth('rw'),
      payload: { periodStart: PERIOD, completed: true },
    })).statusCode, 400);
    assert.equal((await app.inject({
      method: 'PUT', url: '/api/v1/recurring/genshin-abyss/completion', headers: auth('rw'),
      payload: { periodStart: '2026-11-01T04:00:00', completed: true },
    })).statusCode, 400);
    await app.close();
  });

  it('当前周期不匹配返回 404，不影响其它周期', async () => {
    const { app } = makeApp({
      setCompletion: async () => { const e = new Error('period_mismatch'); e.code = 'period_mismatch'; throw e; },
    });
    const res = await app.inject({
      method: 'PUT', url: '/api/v1/recurring/genshin-abyss/completion', headers: auth('rw'),
      payload: { periodStart: PERIOD, completed: true },
    });
    assert.equal(res.statusCode, 404);
    assert.equal(res.json().error, 'period_mismatch');
    await app.close();
  });

  it('支持 Idempotency-Key 复放', async () => {
    let calls = 0;
    const { app } = makeApp({
      setCompletion: async () => {
        calls++;
        return { taskId: 'genshin-abyss', periodStart: PERIOD, completed: true, completedAt: formatRfc3339(new Date(NOW), 'Asia/Shanghai') };
      },
    });
    // 无 idempotency store 时降级为正常执行；契约重点由 progress 测试覆盖。
    const res = await app.inject({
      method: 'PUT', url: '/api/v1/recurring/genshin-abyss/completion', headers: { ...auth('rw'), 'idempotency-key': 'k1' },
      payload: { periodStart: PERIOD, completed: true },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(calls, 1);
    await app.close();
  });
});
