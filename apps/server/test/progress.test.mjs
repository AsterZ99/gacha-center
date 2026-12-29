// 个人进度路由单测（fastify.inject，无需真库/端口）——M2-A
//
// 覆盖（docs/api.md §2.3 + packages/shared/src/m2.ts）：
//   · 五态写入/读回（progressDtoSchema / todoResponseSchema）
//   · completed_at / reward_claimed_at 时间戳语义（与 repositories/progress.ts 注释一致）
//   · GET /api/v1/todos 默认过滤（未完成两态）与 status / gameServerId / limit 覆盖
//   · 404（事件不存在）、400（非法 :id / body / query）、401/403（scope）
//   · Idempotency-Key 同 key 同 payload 复放、同 key 异 payload → 409
//   · 缺省仓库函数 ⇒ 不注册对应路由（不返回假数据）
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  errorResponseSchema, formatRfc3339, progressDtoSchema, todoResponseSchema,
} from '@gacha-center/shared';
import { createApp } from '../src/app.ts';

const NOW = Date.parse('2026-11-25T10:00:00+08:00');
const TZ = 'Asia/Shanghai';
const rfc = (ms) => formatRfc3339(new Date(ms), TZ);

const EVENT_ROWS = [
  {
    id: 101, gameServerId: 'hsr', kind: 'gacha', title: '「铭心之萃」角色活动跃迁', subtitle: '银狼',
    category: null, startsAt: Date.parse('2026-11-11T10:00:00+08:00'), endsAt: Date.parse('2026-12-02T11:59:00+08:00'),
    startsConfidence: 'inferred', endsConfidence: 'exact', needsReview: false, status: 'active',
    rawTimeText: '2026/11/11 版本更新后 ~ 2026/12/02 11:59', stale: false, timezone: TZ,
    sourceLabel: '官方公告', sourceUrl: 'https://example.com/hsr', sourceTrust: 'official',
  },
  {
    id: 102, gameServerId: 'hl', kind: 'event', title: '主线打捞支援', subtitle: null,
    category: '常规活动', startsAt: Date.parse('2026-11-19T07:00:00+08:00'), endsAt: Date.parse('2026-12-03T15:59:00+08:00'),
    startsConfidence: 'inferred', endsConfidence: 'exact', needsReview: false, status: 'active',
    rawTimeText: '11月19日维护后 ~ 12月3日维护', stale: false, timezone: TZ,
    sourceLabel: '官网公告', sourceUrl: 'https://example.com/hl', sourceTrust: 'official',
  },
  {
    id: 103, gameServerId: 'ba-global', kind: 'event', title: 'Global Event', subtitle: null,
    category: null, startsAt: null, endsAt: null, startsConfidence: 'unknown', endsConfidence: 'unknown',
    needsReview: true, status: 'active', rawTimeText: 'TBA', stale: true, timezone: 'UTC',
    sourceLabel: 'GameKee', sourceUrl: 'https://example.com/ba', sourceTrust: 'community',
  },
];

const verifier = (scopesByToken) => async (token) => (scopesByToken[token]
  ? { clientId: token, scopes: scopesByToken[token] }
  : null);

const AUTH = verifier({ full: ['read', 'write'], read: ['read'], write: ['write'] });
const authHeader = { authorization: 'Bearer full' };

const DEFAULT_TODO_STATUSES = ['not_started', 'in_progress'];

// ── 假仓库：内存进度表，语义与 packages/database/src/repositories/progress.ts 一致 ──
function makeProgressStore(clock) {
  const rows = new Map();
  let nextId = 1;
  const keyOf = (userId, eventId) => `${userId}:${eventId}`;
  return {
    upsert({ userId = 'me', eventId, status, note }) {
      const t = clock.t;
      const key = keyOf(userId, eventId);
      let row = rows.get(key);
      if (!row) {
        row = {
          id: nextId++, userId, eventId, status,
          completedAt: null, rewardClaimedAt: null, note: null, updatedAt: t,
        };
        rows.set(key, row);
      }
      row.status = status;
      if (status === 'completed') {
        row.completedAt = t; // 重新标记完成会刷新完成时刻（行仍唯一）
      } else if (status === 'reward_claimed') {
        if (row.completedAt == null) row.completedAt = t; // 领奖隐含完成，缺失才补
        if (row.rewardClaimedAt == null) row.rewardClaimedAt = t; // 已有领奖时刻不动
      } else if (status === 'not_started' || status === 'in_progress') {
        row.completedAt = null;
        row.rewardClaimedAt = null;
      }
      if (note !== undefined) row.note = note ?? null;
      row.updatedAt = t;
      return { ...row };
    },
    get({ userId = 'me', eventId }) {
      const row = rows.get(keyOf(userId, eventId));
      return row ? { ...row } : null;
    },
    delete({ userId = 'me', eventId }) {
      return rows.delete(keyOf(userId, eventId));
    },
    count() {
      return rows.size;
    },
  };
}

function fakeListTodos(events, store) {
  return async ({ userId = 'me', statuses, gameServerIds, limit }) => {
    const wanted = statuses?.length ? statuses : DEFAULT_TODO_STATUSES;
    return events
      .map((e) => {
        const progress = store.get({ userId, eventId: e.id });
        return { ...e, progress, effectiveStatus: progress ? progress.status : 'not_started' };
      })
      .filter((r) => wanted.includes(r.effectiveStatus))
      .filter((r) => !gameServerIds || gameServerIds.includes(r.gameServerId))
      .sort((a, b) => {
        const an = a.endsAt == null;
        const bn = b.endsAt == null;
        if (an !== bn) return an ? 1 : -1;
        if (a.endsAt !== b.endsAt) return a.endsAt - b.endsAt;
        return a.id - b.id;
      })
      .slice(0, limit)
      .map(({ effectiveStatus, ...rest }) => {
        void effectiveStatus;
        return rest;
      });
  };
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

function setup({ progressOverrides, appOverrides } = {}) {
  const clock = { t: NOW };
  const store = makeProgressStore(clock);
  const events = EVENT_ROWS.map((e) => ({ ...e }));
  const calls = { upsert: 0, delete: 0, todos: [] };
  const idempotency = memoryStore();

  const progress = {
    now: () => clock.t,
    getProgress: async (input) => store.get(input),
    upsertProgress: async (input) => { calls.upsert++; return store.upsert(input); },
    deleteProgress: async (input) => { calls.delete++; return store.delete(input); },
    eventExists: async (eventId) => events.some((e) => e.id === eventId),
    listTodos: async (input) => { calls.todos.push(input); return fakeListTodos(events, store)(input); },
    ...progressOverrides,
  };

  const app = createApp({
    now: () => clock.t,
    authVerify: AUTH,
    idempotency,
    progress,
    ...appOverrides,
  });

  const advance = (ms = 1000) => { clock.t += ms; return clock.t; };
  const post = (eventId, body, headers = {}) => app.inject({
    method: 'POST',
    url: `/api/v1/events/${eventId}/progress`,
    headers: { ...authHeader, ...headers },
    payload: body,
  });
  const del = (eventId, headers = {}) => app.inject({
    method: 'DELETE',
    url: `/api/v1/events/${eventId}/progress`,
    headers: { ...authHeader, ...headers },
  });
  const todos = (query = '', headers = authHeader) => app.inject({
    method: 'GET',
    url: `/api/v1/todos${query}`,
    headers,
  });

  return { app, clock, advance, store, calls, events, idempotency, post, del, todos };
}

describe('POST /api/v1/events/:id/progress —— 五态', () => {
  it('五态都能写入并读回：响应符合 progressDtoSchema，todos?status= 能读回同一状态', async () => {
    const { app, advance, store, post, todos } = setup();
    for (const status of ['not_started', 'in_progress', 'completed', 'reward_claimed', 'ignored']) {
      advance();
      const res = await post(101, { status });
      assert.equal(res.statusCode, 200, `${status} 应 200`);
      const dto = progressDtoSchema.parse(res.json());
      assert.equal(dto.eventId, 101);
      assert.equal(dto.status, status);
      assert.match(dto.updatedAt, /\+08:00$/);

      const list = todoResponseSchema.parse((await todos(`?status=${status}`)).json());
      const item = list.items.find((i) => i.id === 101);
      assert.ok(item, `status=${status} 应能通过 /todos?status= 读回`);
      assert.equal(item.progress.status, status);
    }
    assert.equal(store.count(), 1, '五态切换始终只占 1 行（unique user_id+event_id）');
    await app.close();
  });

  it('completed_at / reward_claimed_at 语义：完成置位、领奖补齐且不覆盖、回退清空', async () => {
    const { app, advance, post } = setup();

    // 未完成两态不产生时间戳
    advance();
    let dto = progressDtoSchema.parse((await post(101, { status: 'in_progress' })).json());
    assert.equal(dto.completedAt, null);
    assert.equal(dto.rewardClaimedAt, null);

    // 完成 → completed_at 置为服务端当前时刻
    const completedAt = advance(60_000);
    dto = progressDtoSchema.parse((await post(101, { status: 'completed' })).json());
    assert.equal(dto.completedAt, rfc(completedAt));
    assert.equal(dto.rewardClaimedAt, null);

    // 领奖 → reward_claimed_at 补齐；completed_at 保持第一次的完成时刻
    const claimedAt = advance(10_000);
    dto = progressDtoSchema.parse((await post(101, { status: 'reward_claimed' })).json());
    assert.equal(dto.rewardClaimedAt, rfc(claimedAt));
    assert.equal(dto.completedAt, rfc(completedAt), '领奖不得覆盖已有完成时刻');

    // 重复领奖 → 已有领奖时刻不动（保持/补齐）
    advance();
    dto = progressDtoSchema.parse((await post(101, { status: 'reward_claimed' })).json());
    assert.equal(dto.rewardClaimedAt, rfc(claimedAt));

    // ignored 是终态但不是回退：时间戳保留
    advance();
    dto = progressDtoSchema.parse((await post(101, { status: 'ignored' })).json());
    assert.equal(dto.completedAt, rfc(completedAt));
    assert.equal(dto.rewardClaimedAt, rfc(claimedAt));

    // 回到未完成 → 两个时间戳清空
    advance();
    dto = progressDtoSchema.parse((await post(101, { status: 'in_progress' })).json());
    assert.equal(dto.completedAt, null);
    assert.equal(dto.rewardClaimedAt, null);

    // 重新完成 → 完成时刻刷新；not_started → 再次清空
    const again = advance(120_000);
    dto = progressDtoSchema.parse((await post(101, { status: 'completed' })).json());
    assert.equal(dto.completedAt, rfc(again));
    dto = progressDtoSchema.parse((await post(101, { status: 'not_started' })).json());
    assert.equal(dto.completedAt, null);
    assert.equal(dto.rewardClaimedAt, null);
    await app.close();
  });

  it('备注：省略 note 时保留原备注，显式传 note 时更新', async () => {
    const { app, advance, post } = setup();
    advance();
    let dto = progressDtoSchema.parse((await post(101, { status: 'in_progress', note: '差最后 3 个材料' })).json());
    assert.equal(dto.note, '差最后 3 个材料');

    advance();
    dto = progressDtoSchema.parse((await post(101, { status: 'completed' })).json());
    assert.equal(dto.note, '差最后 3 个材料', '省略 note 不得清空');

    advance();
    dto = progressDtoSchema.parse((await post(101, { status: 'completed', note: '已领' })).json());
    assert.equal(dto.note, '已领');
    await app.close();
  });
});

describe('GET /api/v1/todos', () => {
  it('默认只看未完成（not_started/in_progress），按结束时间排序、无进度行 = not_started', async () => {
    const { app, advance, post, todos, calls } = setup();
    await post(101, { status: 'in_progress' });

    const res = await todos();
    assert.equal(res.statusCode, 200);
    const body = todoResponseSchema.parse(res.json());
    assert.match(body.generatedAt, /\+08:00$/);
    assert.equal(body.generatedAt, rfc(NOW));
    assert.deepEqual(body.items.map((i) => i.id), [101, 102, 103], '结束时间升序，NULL 排最后');
    assert.equal(body.items[0].progress.status, 'in_progress');
    assert.equal(body.items[1].progress, null, '无进度行 → progress=null（语义 not_started）');
    assert.equal(calls.todos.at(-1).statuses, undefined, '缺省 status 交给仓库默认未完成两态');
    assert.equal(calls.todos.at(-1).userId, 'me');

    // 标记完成后默认列表剔除
    advance();
    await post(102, { status: 'completed' });
    const after = todoResponseSchema.parse((await todos()).json());
    assert.deepEqual(after.items.map((i) => i.id), [101, 103]);
    await app.close();
  });

  it('status 覆盖（单值/多值）、gameServerId 过滤、limit 截断', async () => {
    const { app, advance, post, todos } = setup();
    advance();
    await post(101, { status: 'in_progress' });
    advance();
    await post(102, { status: 'completed' });

    const completed = todoResponseSchema.parse((await todos('?status=completed')).json());
    assert.deepEqual(completed.items.map((i) => i.id), [102]);
    assert.equal(completed.items[0].progress.status, 'completed');
    assert.ok(completed.items[0].progress.completedAt);

    const multi = todoResponseSchema.parse((await todos('?status=completed&status=in_progress')).json());
    assert.deepEqual(multi.items.map((i) => i.id), [101, 102]);

    const single = todoResponseSchema.parse((await todos('?gameServerId=ba-global')).json());
    assert.deepEqual(single.items.map((i) => i.id), [103]);

    const limited = todoResponseSchema.parse((await todos('?limit=1')).json());
    assert.deepEqual(limited.items.map((i) => i.id), [101]);
    await app.close();
  });

  it('事件 DTO 字段齐全（时区/remainingMinutes/source/progress 通过 todoResponseSchema）', async () => {
    const { app, post, todos } = setup();
    await post(101, { status: 'in_progress' });
    const body = todoResponseSchema.parse((await todos('?gameServerId=hsr')).json());
    const item = body.items[0];
    assert.equal(item.timezone, 'Asia/Shanghai');
    assert.match(item.startsAt, /\+08:00$/);
    assert.equal(item.remainingMinutes, Math.floor((Date.parse('2026-12-02T11:59:00+08:00') - NOW) / 60_000));
    assert.equal(item.source.trust, 'official');
    assert.equal(item.stale, false);
    assert.equal(item.progress.eventId, 101);
    await app.close();
  });

  it('非法 query → 400 validation_failed', async () => {
    const { app, todos } = setup();
    for (const query of ['?limit=0', '?limit=999', '?status=bogus']) {
      const res = await todos(query);
      assert.equal(res.statusCode, 400, `${query} 应 400`);
      assert.equal(errorResponseSchema.parse(res.json()).error, 'validation_failed');
    }
    await app.close();
  });
});

describe('DELETE /api/v1/events/:id/progress', () => {
  it('删除生效：{eventId, deleted}；重复删除 deleted=false；事件不存在 404', async () => {
    const { app, advance, post, del, todos, calls } = setup();
    advance();
    await post(101, { status: 'completed' });

    const first = await del(101);
    assert.equal(first.statusCode, 200);
    assert.deepEqual(first.json(), { eventId: 101, deleted: true });
    assert.equal(calls.delete, 1);

    const second = await del(101);
    assert.equal(second.statusCode, 200);
    assert.deepEqual(second.json(), { eventId: 101, deleted: false }, '重复删除幂等返回 false');

    const missing = await del(999);
    assert.equal(missing.statusCode, 404);
    assert.equal(errorResponseSchema.parse(missing.json()).error, 'not_found');

    const cleared = todoResponseSchema.parse((await todos()).json());
    assert.equal(cleared.items.find((i) => i.id === 101).progress, null, '删除后回到 not_started');
    await app.close();
  });
});

describe('错误与鉴权', () => {
  it('事件不存在 → POST 404 not_found（错误体符合 schema）', async () => {
    const { app, post } = setup();
    const res = await post(999, { status: 'in_progress' });
    assert.equal(res.statusCode, 404);
    assert.equal(errorResponseSchema.parse(res.json()).error, 'not_found');
    await app.close();
  });

  it(':id 非正整数 → 400 validation_failed', async () => {
    const { app, post, del } = setup();
    for (const id of ['abc', '0', '-1', '1.5', '01', '1e3']) {
      const res = await post(id, { status: 'in_progress' });
      assert.equal(res.statusCode, 400, `POST id=${id} 应 400`);
      assert.equal(errorResponseSchema.parse(res.json()).error, 'validation_failed');
      const d = await del(id);
      assert.equal(d.statusCode, 400, `DELETE id=${id} 应 400`);
    }
    await app.close();
  });

  it('body 非法（未知五态/超长 note）→ 400 validation_failed', async () => {
    const { app, post } = setup();
    for (const body of [{ status: 'done' }, {}, { status: 'in_progress', note: 'x'.repeat(513) }]) {
      const res = await post(101, body);
      assert.equal(res.statusCode, 400);
      const err = errorResponseSchema.parse(res.json());
      assert.equal(err.error, 'validation_failed');
      assert.ok(Array.isArray(err.details));
    }
    await app.close();
  });

  it('缺 token → 401；scope 不足 → 403（todos 要 read，进度写要 write）', async () => {
    const { app, post, del, todos } = setup();
    assert.equal((await app.inject({ method: 'GET', url: '/api/v1/todos' })).statusCode, 401);
    assert.equal((await app.inject({
      method: 'POST', url: '/api/v1/events/101/progress', payload: { status: 'in_progress' },
    })).statusCode, 401);

    const readOnly = { authorization: 'Bearer read' };
    const writeOnly = { authorization: 'Bearer write' };
    assert.equal((await post(101, { status: 'in_progress' }, readOnly)).statusCode, 403);
    assert.equal((await del(101, readOnly)).statusCode, 403);
    assert.equal((await todos('', writeOnly)).statusCode, 403);
    assert.equal((await todos('', readOnly)).statusCode, 200);
    assert.equal((await post(101, { status: 'in_progress' }, writeOnly)).statusCode, 200);
    await app.close();
  });
});

describe('Idempotency-Key（写接口）', () => {
  it('同 key 同 payload → 复放第一次结果，不重复 upsert，标记 Idempotent-Replayed', async () => {
    const { app, advance, post, calls } = setup();
    advance();
    const headers = { 'idempotency-key': 'progress-101-completed' };
    const payload = { status: 'completed', note: '领奖' };

    const first = await post(101, payload, headers);
    assert.equal(first.statusCode, 200);
    assert.equal(first.headers['idempotent-replayed'], undefined);

    advance(60_000); // 时间前进：复放必须返回第一次的结果，而不是重新计算
    const replay = await post(101, payload, headers);
    assert.equal(replay.statusCode, 200);
    assert.equal(replay.headers['idempotent-replayed'], 'true');
    assert.deepEqual(replay.json(), first.json());
    assert.equal(calls.upsert, 1, '复放不得再次执行 upsert');
    await app.close();
  });

  it('同 key 异 payload → 409 idempotency_conflict', async () => {
    const { app, post } = setup();
    const headers = { 'idempotency-key': 'k-conflict' };
    assert.equal((await post(101, { status: 'in_progress' }, headers)).statusCode, 200);
    const res = await post(101, { status: 'completed' }, headers);
    assert.equal(res.statusCode, 409);
    assert.equal(errorResponseSchema.parse(res.json()).error, 'idempotency_conflict');
    await app.close();
  });

  it('无 key → 每次执行（写接口幂等是可选增强）', async () => {
    const { app, advance, post, calls } = setup();
    advance();
    await post(101, { status: 'in_progress' });
    advance();
    await post(101, { status: 'in_progress' });
    assert.equal(calls.upsert, 2);
    await app.close();
  });
});

describe('缺省仓库函数 / 空壳兼容', () => {
  it('progress:{} → 三路由都不注册（404，而非假数据或 500）', async () => {
    const app = createApp({ now: () => NOW, authVerify: AUTH, progress: {} });
    assert.equal((await app.inject({ method: 'GET', url: '/api/v1/todos', headers: authHeader })).statusCode, 404);
    assert.equal((await app.inject({
      method: 'POST', url: '/api/v1/events/101/progress', headers: authHeader, payload: { status: 'in_progress' },
    })).statusCode, 404);
    assert.equal((await app.inject({
      method: 'DELETE', url: '/api/v1/events/101/progress', headers: authHeader,
    })).statusCode, 404);
    await app.close();
  });

  it('只注入 listTodos → 只注册 GET /todos（缺函数不静默降级）', async () => {
    const rows = [{ ...EVENT_ROWS[0], progress: null }];
    const app = createApp({
      now: () => NOW,
      authVerify: AUTH,
      progress: { listTodos: async () => rows },
    });
    const res = await app.inject({ method: 'GET', url: '/api/v1/todos', headers: authHeader });
    assert.equal(res.statusCode, 200);
    todoResponseSchema.parse(res.json());
    assert.equal((await app.inject({
      method: 'POST', url: '/api/v1/events/101/progress', headers: authHeader, payload: { status: 'in_progress' },
    })).statusCode, 404);
    await app.close();
  });

  it('仓库抛错 → 503 dependency_unavailable（不返回 500/假数据）', async () => {
    const { app, todos, post } = setup({
      progressOverrides: {
        listTodos: async () => { throw new Error('db down'); },
        upsertProgress: async () => { throw new Error('db down'); },
      },
    });
    const list = await todos();
    assert.equal(list.statusCode, 503);
    assert.equal(errorResponseSchema.parse(list.json()).error, 'dependency_unavailable');
    const write = await post(101, { status: 'in_progress' });
    assert.equal(write.statusCode, 503);
    assert.equal(errorResponseSchema.parse(write.json()).error, 'dependency_unavailable');
    await app.close();
  });
});