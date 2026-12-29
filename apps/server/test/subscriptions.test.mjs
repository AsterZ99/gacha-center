// 月卡路由单测（fastify.inject + 假仓库，无需真库/端口）
//
// 覆盖（task-3 / ADR-009）：
//   · GET 列表：daysRemaining 按**区服 IANA 时区**的今天算，含 0 与已过期（负数）
//   · POST 创建 / PATCH 修改 / POST 续费（renewedOn 缺省补区服今天）/ GET 续费历史
//   · 400 校验、404 不存在、401 无 token、403 scope 不足、503 仓库未接入
//   · 写接口幂等复放（同 key 同 payload 不重复执行 + Idempotent-Replayed 头）
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  errorResponseSchema, renewalListResponseSchema, renewalResponseSchema,
  subscriptionDtoSchema, subscriptionListResponseSchema,
} from '@gacha-center/shared';
import { createApp } from '../src/app.ts';

// 固定时钟：2026-11-25T10:00+08:00 = 2026-11-25T02:00Z
const NOW = Date.parse('2026-11-25T10:00:00+08:00');

const AUTH = async (token) => {
  if (token === 'full') return { clientId: 'full', scopes: ['read', 'write', 'reminders', 'admin'] };
  if (token === 'reader') return { clientId: 'reader', scopes: ['read'] };
  if (token === 'writer') return { clientId: 'writer', scopes: ['write'] };
  return null;
};
const FULL = { authorization: 'Bearer full' };
const READER = { authorization: 'Bearer reader' };
const WRITER = { authorization: 'Bearer writer' };

const DAY = 86_400_000;
const addDays = (dateOnly, days) => {
  const [y, m, d] = dateOnly.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d) + days * DAY).toISOString().slice(0, 10);
};

/** 一条基础月卡（字段与 @gacha-center/database SubscriptionRow 结构一致）。 */
function subscription(over = {}) {
  return {
    id: 1,
    userId: 'me',
    gameServerId: 'hsr',
    timezone: 'Asia/Shanghai',
    accountLabel: '主号',
    planName: '列车补给凭证',
    planType: 'monthly_card',
    startsOn: '2026-11-02',
    expiresOn: '2026-11-30',
    stackRule: 'extend_from_expiry',
    remindEnabled: true,
    remindDaysBefore: [7, 3, 1],
    channels: ['feishu'],
    status: 'active',
    note: null,
    createdAt: Date.parse('2026-11-01T00:00:00+08:00'),
    updatedAt: Date.parse('2026-11-02T00:00:00+08:00'),
    ...over,
  };
}

function makeRepo(initial = []) {
  const state = { subs: [...initial], renewals: new Map() };
  const calls = { list: 0, get: 0, create: 0, patch: 0, renew: 0, renewals: 0 };
  const repo = {
    listSubscriptions: async (options = {}) => {
      calls.list++;
      assert.equal(options.userId, 'me');
      return state.subs;
    },
    getSubscription: async (id, options = {}) => {
      calls.get++;
      assert.equal(options.userId, 'me');
      return state.subs.find((s) => s.id === Number(id)) ?? null;
    },
    createSubscription: async (input) => {
      calls.create++;
      const row = subscription({
        id: state.subs.length + 1,
        gameServerId: input.gameServerId,
        timezone: input.gameServerId === 'ba-global' ? 'UTC' : 'Asia/Shanghai',
        accountLabel: input.accountLabel ?? null,
        planName: input.planName,
        planType: input.planType ?? 'monthly_card',
        startsOn: input.startsOn ?? null,
        expiresOn: input.expiresOn,
        stackRule: input.stackRule ?? 'extend_from_expiry',
        remindEnabled: input.remindEnabled ?? true,
        remindDaysBefore: input.remindDaysBefore ?? null,
        channels: input.channels ?? null,
        status: 'active',
        note: input.note ?? null,
        createdAt: NOW,
        updatedAt: NOW,
      });
      state.subs.push(row);
      return row;
    },
    patchSubscription: async (id, patch, options = {}) => {
      calls.patch++;
      assert.equal(options.userId, 'me');
      const row = state.subs.find((s) => s.id === Number(id));
      if (!row) return null;
      Object.assign(row, patch);
      row.updatedAt = NOW;
      return row;
    },
    renewSubscription: async (id, input, options = {}) => {
      calls.renew++;
      assert.equal(options.userId, 'me');
      assert.equal(typeof options.now, 'number');
      const row = state.subs.find((s) => s.id === Number(id));
      if (!row) return null;
      const daysAdded = input.daysAdded ?? 30;
      const fromToday = row.stackRule === 'extend_from_today' || row.stackRule === 'reset';
      const expiresAfter = addDays(fromToday ? input.renewedOn : row.expiresOn, daysAdded);
      const renewal = {
        id: (state.renewals.get(row.id)?.length ?? 0) + 1,
        subscriptionId: row.id,
        renewedOn: input.renewedOn,
        daysAdded,
        expiresBefore: row.expiresOn,
        expiresAfter,
        amount: input.amount ?? null,
        currency: input.currency ?? null,
        source: 'manual',
        note: input.note ?? null,
        createdAt: NOW,
      };
      state.renewals.set(row.id, [...(state.renewals.get(row.id) ?? []), renewal]);
      row.expiresOn = expiresAfter;
      row.status = 'active';
      row.updatedAt = NOW;
      return { subscription: row, renewal };
    },
    listRenewals: async (id) => {
      calls.renewals++;
      // 真仓库按 renewed_on DESC, id DESC；假仓库同样排序，避免测试依赖插入顺序。
      return [...(state.renewals.get(Number(id)) ?? [])]
        .sort((a, b) => (a.renewedOn === b.renewedOn ? b.id - a.id : a.renewedOn < b.renewedOn ? 1 : -1));
    },
  };
  return { repo, state, calls };
}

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

function makeApp(initial = [], extra = {}) {
  const { repo, state, calls } = makeRepo(initial);
  const app = createApp({
    now: () => NOW,
    authVerify: AUTH,
    // 路由的 now 来自 subscriptions 自己的 deps（app.ts 只注入 idempotency），见 app.ts §registerSubscriptionRoutes
    subscriptions: { ...repo, now: () => NOW },
    ...extra,
  });
  return { app, repo, state, calls };
}

// ───────────────────────────── 列表 ─────────────────────────────

describe('GET /api/v1/subscriptions', () => {
  it('daysRemaining 按区服时区算：剩余 5 / 今天到期 0 / 已过期 -1', async () => {
    const { app } = makeApp([
      subscription({ id: 1, timezone: 'Asia/Shanghai', expiresOn: '2026-11-30' }), // 本地 11-25 → 5
      subscription({
        id: 2, gameServerId: 'ba-global', timezone: 'UTC',
        createdAt: Date.parse('2026-11-01T00:00:00Z'), updatedAt: Date.parse('2026-11-01T00:00:00Z'),
        expiresOn: '2026-11-24', // UTC 今天仍是 11-25 → 已过期 1 天
      }),
      subscription({ id: 3, timezone: 'Asia/Shanghai', expiresOn: '2026-11-25' }), // 今天到期 → 0
    ]);
    const res = await app.inject({ method: 'GET', url: '/api/v1/subscriptions', headers: FULL });
    assert.equal(res.statusCode, 200);
    const body = subscriptionListResponseSchema.parse(res.json());
    assert.deepEqual(body.items.map((i) => i.daysRemaining), [5, -1, 0]);
    assert.equal(body.items[0].nextReminderStage, null);
    assert.equal(body.items[0].timezone, undefined, 'DTO 不含 timezone（shared schema 无该字段）');
    assert.equal(body.items[0].createdAt, '2026-11-01T00:00:00+08:00');
    assert.equal(body.items[1].createdAt, '2026-11-01T00:00:00+00:00');
    assert.equal(body.items[0].remindEnabled, true);
    assert.deepEqual(body.items[0].remindDaysBefore, [7, 3, 1]);
    await app.close();
  });

  it('缺 token → 401；有 token 但缺 read scope → 403', async () => {
    const { app } = makeApp([subscription()]);
    assert.equal((await app.inject({ method: 'GET', url: '/api/v1/subscriptions' })).statusCode, 401);
    assert.equal((await app.inject({
      method: 'GET', url: '/api/v1/subscriptions', headers: WRITER,
    })).statusCode, 403);
    await app.close();
  });

  it('仓库未接入 → 503（不返回假数据）', async () => {
    const app = createApp({ now: () => NOW, authVerify: AUTH, subscriptions: {} });
    const res = await app.inject({ method: 'GET', url: '/api/v1/subscriptions', headers: FULL });
    assert.equal(res.statusCode, 503);
    assert.equal(errorResponseSchema.parse(res.json()).error, 'dependency_unavailable');
    await app.close();
  });
});

// ───────────────────────────── 创建 ─────────────────────────────

describe('POST /api/v1/subscriptions', () => {
  it('201 + 直接订阅 DTO；仓库收到 zod 解析后的字段', async () => {
    const { app, calls } = makeApp();
    const res = await app.inject({
      method: 'POST', url: '/api/v1/subscriptions', headers: FULL,
      payload: {
        gameServerId: 'hsr', planName: '列车补给凭证', expiresOn: '2026-12-31',
        startsOn: '2026-12-01', remindDaysBefore: [7, 3, 1], note: '双十一续的',
      },
    });
    assert.equal(res.statusCode, 201);
    const dto = subscriptionDtoSchema.parse(res.json());
    assert.equal(dto.gameServerId, 'hsr');
    assert.equal(dto.expiresOn, '2026-12-31');
    assert.equal(dto.planType, 'monthly_card');
    assert.equal(dto.status, 'active');
    assert.equal(dto.daysRemaining, 36); // 11-25 → 12-31
    assert.equal(calls.create, 1);
    await app.close();
  });

  it('非法 body（缺 expiresOn / 日期格式错 / 未知 stackRule）→ 400', async () => {
    const { app, calls } = makeApp();
    for (const payload of [
      { gameServerId: 'hsr', planName: 'x' },
      { gameServerId: 'hsr', planName: 'x', expiresOn: '2026/12/31' },
      { gameServerId: 'hsr', planName: 'x', expiresOn: '2026-12-31', stackRule: 'nope' },
    ]) {
      const res = await app.inject({
        method: 'POST', url: '/api/v1/subscriptions', headers: FULL, payload,
      });
      assert.equal(res.statusCode, 400, JSON.stringify(payload));
      assert.equal(errorResponseSchema.parse(res.json()).error, 'validation_failed');
    }
    assert.equal(calls.create, 0);
    await app.close();
  });

  it('401 / 403（read 身份不能创建）', async () => {
    const { app } = makeApp();
    const payload = { gameServerId: 'hsr', planName: 'x', expiresOn: '2026-12-31' };
    assert.equal((await app.inject({ method: 'POST', url: '/api/v1/subscriptions', payload })).statusCode, 401);
    assert.equal((await app.inject({
      method: 'POST', url: '/api/v1/subscriptions', headers: READER, payload,
    })).statusCode, 403);
    await app.close();
  });

  it('幂等：同 key 同 payload 复放不重复创建；同 key 异 payload → 409', async () => {
    const { app, calls } = makeApp();
    const store = memoryStore();
    const repo2 = makeRepo().repo;
    const app2 = createApp({
      now: () => NOW, authVerify: AUTH, subscriptions: { ...repo2, now: () => NOW }, idempotency: store,
    });
    const headers = { ...FULL, 'Idempotency-Key': 'create-1' };
    const payload = { gameServerId: 'hsr', planName: '列车补给凭证', expiresOn: '2026-12-31' };
    const first = await app2.inject({ method: 'POST', url: '/api/v1/subscriptions', headers, payload });
    const replay = await app2.inject({ method: 'POST', url: '/api/v1/subscriptions', headers, payload });
    assert.equal(first.statusCode, 201);
    assert.equal(replay.statusCode, 201);
    assert.equal(replay.headers['idempotent-replayed'], 'true');
    assert.deepEqual(replay.json(), first.json());
    assert.equal(store.size(), 1);

    const conflict = await app2.inject({
      method: 'POST', url: '/api/v1/subscriptions', headers,
      payload: { ...payload, planName: '另一个名字' },
    });
    assert.equal(conflict.statusCode, 409);
    assert.equal(errorResponseSchema.parse(conflict.json()).error, 'idempotency_conflict');
    await app.close();
    await app2.close();
    void calls;
  });
});

// ───────────────────────────── 修改 ─────────────────────────────

describe('PATCH /api/v1/subscriptions/:id', () => {
  it('200：只改给定字段（到期日 + 提醒开关）', async () => {
    const { app, state, calls } = makeApp([subscription({ id: 7 })]);
    const res = await app.inject({
      method: 'PATCH', url: '/api/v1/subscriptions/7', headers: FULL,
      payload: { expiresOn: '2026-12-05', remindEnabled: false, note: '延长 5 天' },
    });
    assert.equal(res.statusCode, 200);
    const dto = subscriptionDtoSchema.parse(res.json());
    assert.equal(dto.expiresOn, '2026-12-05');
    assert.equal(dto.remindEnabled, false);
    assert.equal(dto.note, '延长 5 天');
    assert.equal(state.subs[0].planName, '列车补给凭证', '未给字段保持原值');
    assert.equal(calls.patch, 1);
    await app.close();
  });

  it('不存在 → 404；非法 id → 400；非法 body → 400；read 身份 → 403', async () => {
    const { app } = makeApp([subscription({ id: 1 })]);
    const notFound = await app.inject({
      method: 'PATCH', url: '/api/v1/subscriptions/999', headers: FULL, payload: { note: 'x' },
    });
    assert.equal(notFound.statusCode, 404);
    assert.equal(errorResponseSchema.parse(notFound.json()).error, 'not_found');

    assert.equal((await app.inject({
      method: 'PATCH', url: '/api/v1/subscriptions/abc', headers: FULL, payload: { note: 'x' },
    })).statusCode, 400);
    assert.equal((await app.inject({
      method: 'PATCH', url: '/api/v1/subscriptions/1', headers: FULL, payload: { status: 'weird' },
    })).statusCode, 400);
    assert.equal((await app.inject({
      method: 'PATCH', url: '/api/v1/subscriptions/1', headers: READER, payload: { note: 'x' },
    })).statusCode, 403);
    await app.close();
  });
});

// ───────────────────────────── 续费 ─────────────────────────────

describe('POST /api/v1/subscriptions/:id/renewals', () => {
  it('renewedOn 缺省 → 补齐区服时区的今天；返回 subscription + renewal', async () => {
    const { app, state, calls } = makeApp([subscription({ id: 2, expiresOn: '2026-11-30' })]);
    const res = await app.inject({
      method: 'POST', url: '/api/v1/subscriptions/2/renewals', headers: FULL,
      payload: { daysAdded: 30 },
    });
    assert.equal(res.statusCode, 200);
    const body = renewalResponseSchema.parse(res.json());
    assert.equal(body.renewal.renewedOn, '2026-11-25', '区服 Asia/Shanghai 的今天');
    assert.equal(body.renewal.expiresBefore, '2026-11-30');
    assert.equal(body.renewal.expiresAfter, '2026-12-30');
    assert.equal(body.renewal.daysAdded, 30);
    assert.equal(body.renewal.source, 'manual');
    assert.equal(body.subscription.expiresOn, '2026-12-30');
    assert.equal(body.subscription.daysRemaining, 35);
    assert.equal(state.subs[0].expiresOn, '2026-12-30');
    assert.equal(calls.renew, 1);
    await app.close();
  });

  it('UTC 区服：renewedOn 按 UTC 今天补；显式 renewedOn 原样透传', async () => {
    const { app, state } = makeApp([subscription({
      id: 4, gameServerId: 'ba-global', timezone: 'UTC', expiresOn: '2026-11-20',
    })]);
    const implicit = await app.inject({
      method: 'POST', url: '/api/v1/subscriptions/4/renewals', headers: FULL, payload: {},
    });
    assert.equal(implicit.statusCode, 200);
    assert.equal(renewalResponseSchema.parse(implicit.json()).renewal.renewedOn, '2026-11-25');
    assert.equal(state.subs[0].expiresOn, '2026-12-20', 'extend_from_expiry：已过期也顺延 30 天');

    const explicit = await app.inject({
      method: 'POST', url: '/api/v1/subscriptions/4/renewals', headers: FULL,
      payload: { daysAdded: 10, renewedOn: '2026-11-23', amount: 30, currency: 'CNY' },
    });
    const body = renewalResponseSchema.parse(explicit.json());
    assert.equal(body.renewal.renewedOn, '2026-11-23');
    assert.equal(body.renewal.expiresAfter, '2026-12-30');
    assert.equal(body.renewal.amount, 30);
    assert.equal(body.renewal.currency, 'CNY');
    await app.close();
  });

  it('不存在 → 404；非法 body → 400；缺 write scope → 403', async () => {
    const { app } = makeApp([subscription({ id: 1 })]);
    assert.equal((await app.inject({
      method: 'POST', url: '/api/v1/subscriptions/999/renewals', headers: FULL, payload: {},
    })).statusCode, 404);
    assert.equal((await app.inject({
      method: 'POST', url: '/api/v1/subscriptions/1/renewals', headers: FULL,
      payload: { daysAdded: 0 },
    })).statusCode, 400);
    assert.equal((await app.inject({
      method: 'POST', url: '/api/v1/subscriptions/1/renewals', headers: READER, payload: {},
    })).statusCode, 403);
    await app.close();
  });

  it('幂等复放：同 key 不重复加天数（renew 只执行一次）', async () => {
    const { app, repo, calls } = makeApp([subscription({ id: 3, expiresOn: '2026-11-30' })]);
    const store = memoryStore();
    const app2 = createApp({
      now: () => NOW, authVerify: AUTH, subscriptions: { ...repo, now: () => NOW }, idempotency: store,
    });
    const headers = { ...FULL, 'Idempotency-Key': 'renew-3-2026-11-25' };
    const first = await app2.inject({
      method: 'POST', url: '/api/v1/subscriptions/3/renewals', headers, payload: { daysAdded: 30 },
    });
    const replay = await app2.inject({
      method: 'POST', url: '/api/v1/subscriptions/3/renewals', headers, payload: { daysAdded: 30 },
    });
    assert.equal(first.statusCode, 200);
    assert.equal(replay.headers['idempotent-replayed'], 'true');
    assert.equal(renewalResponseSchema.parse(replay.json()).subscription.expiresOn, '2026-12-30');
    assert.equal(calls.renew, 1, '复放不得再续一次');
    await app.close();
    await app2.close();
  });
});

// ───────────────────────────── 续费历史 ─────────────────────────────

describe('GET /api/v1/subscriptions/:id/renewals', () => {
  it('200：按区服时区输出 createdAt；不存在 → 404', async () => {
    const { app, repo, state } = makeApp([subscription({ id: 5 })]);
    await repo.renewSubscription(5, { daysAdded: 30, renewedOn: '2026-11-25' }, { userId: 'me', now: NOW });
    await repo.renewSubscription(5, { daysAdded: 30, renewedOn: '2026-11-26' }, { userId: 'me', now: NOW });
    const res = await app.inject({
      method: 'GET', url: '/api/v1/subscriptions/5/renewals', headers: FULL,
    });
    assert.equal(res.statusCode, 200);
    const body = renewalListResponseSchema.parse(res.json());
    assert.equal(body.items.length, 2);
    assert.equal(body.items[0].renewedOn, '2026-11-26', '仓库按 renewed_on DESC 返回');
    assert.match(body.items[0].createdAt, /\+08:00$/);
    assert.equal(state.renewals.get(5).length, 2);

    assert.equal((await app.inject({
      method: 'GET', url: '/api/v1/subscriptions/999/renewals', headers: FULL,
    })).statusCode, 404);
    assert.equal((await app.inject({
      method: 'GET', url: '/api/v1/subscriptions/5/renewals', headers: WRITER,
    })).statusCode, 403);
    await app.close();
  });
});