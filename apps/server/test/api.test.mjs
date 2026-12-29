// Fastify 路由单测（fastify.inject，无需真库/端口）
// 覆盖：/health 脱敏、/api/v1/capabilities、/api/v1/events 的 DTO/时区/stale 过滤/参数校验、OpenAPI 形状
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  capabilitiesResponseSchema, candidateDtoSchema, candidateListResponseSchema, candidateReviewResponseSchema, errorResponseSchema, eventsResponseSchema,
  healthReadySchema, healthResponseSchema, opsAlertsResponseSchema, upcomingRemindersResponseSchema,
} from '@gacha-center/shared';
import { CandidateWriteAmbiguousError } from '@gacha-center/database';
import { createApp } from '../src/app.ts';

const NOW = Date.parse('2026-11-25T10:00:00+08:00');

const rows = [
  {
    id: 1, gameServerId: 'hsr', kind: 'gacha', title: '「铭心之萃•银狼LV.999」角色活动跃迁', subtitle: '银狼LV.999、星神★阿哈',
    category: null, startsAt: Date.parse('2026-11-11T10:00:00+08:00'), endsAt: Date.parse('2026-12-02T11:59:00+08:00'),
    startsConfidence: 'inferred', endsConfidence: 'exact', needsReview: false, status: 'active',
    rawTimeText: '2026/11/11 4.7版本更新后 ~ 2026/12/02 11:59', stale: false, timezone: 'Asia/Shanghai',
    sourceLabel: '官方公告', sourceUrl: 'https://example.com/hsr', sourceTrust: 'official',
  },
  {
    id: 2, gameServerId: 'hl', kind: 'event', title: '主线打捞支援', subtitle: null,
    category: '常规活动', startsAt: Date.parse('2026-11-19T07:00:00+08:00'), endsAt: Date.parse('2026-12-03T15:59:00+08:00'),
    startsConfidence: 'inferred', endsConfidence: 'exact', needsReview: false, status: 'active',
    rawTimeText: '11月19日维护后 ~ 12月3日维护', stale: false, timezone: 'Asia/Shanghai',
    sourceLabel: '官网公告', sourceUrl: 'https://example.com/hl', sourceTrust: 'official',
  },
  {
    id: 3, gameServerId: 'ba-global', kind: 'event', title: 'Global Event', subtitle: null,
    category: null, startsAt: null, endsAt: null, startsConfidence: 'unknown', endsConfidence: 'unknown',
    needsReview: true, status: 'active', rawTimeText: 'TBA', stale: true, timezone: 'UTC',
    sourceLabel: 'GameKee', sourceUrl: 'https://example.com/ba', sourceTrust: 'community',
  },
];

const AUTH = async (token) => (token === 'test-token'
  ? { clientId: 'test', scopes: ['read', 'write', 'reminders', 'review', 'admin'] }
  : null);
const AUTH_READ = async (token) => (token === 'read-token'
  ? { clientId: 'reader', scopes: ['read'] }
  : null);
const authHeader = { authorization: 'Bearer test-token' };

function makeApp(extra = {}) {
  const seen = [];
  const app = createApp({
    now: () => NOW,
    authVerify: AUTH,
    listEvents: async (opts) => {
      seen.push(opts);
      let out = rows;
      if (!opts.includeStale) out = out.filter((r) => !r.stale);
      if (opts.gameServerIds) out = out.filter((r) => opts.gameServerIds.includes(r.gameServerId));
      return out;
    },
    ...extra,
  });
  return { app, seen };
}

describe('GET /health', () => {
  it('只报状态：合法 schema，且不泄露库名/主机/账号', async () => {
    const { app } = makeApp();
    const res = await app.inject({ method: 'GET', url: '/health' });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    healthResponseSchema.parse(body);
    const raw = res.body.toLowerCase();
    for (const leak of ['gacha_center_dev', '192.168.', 'gc_app', 'mysql', '3306', 'password']) {
      assert.ok(!raw.includes(leak), `/health 泄露了 ${leak}`);
    }
    await app.close();
  });
});

describe('GET /health/ready（DB 就绪）', () => {
  it('DB 可用 → 200 ready/ok', async () => {
    const { app } = makeApp({ healthReady: async () => true });
    const res = await app.inject({ method: 'GET', url: '/health/ready' });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(healthReadySchema.parse(res.json()), { status: 'ready', db: 'ok' });
    await app.close();
  });
  it('DB 不可用/异常/未注入 → 503 not_ready（不再假健康）', async () => {
    for (const extra of [
      { healthReady: async () => false },
      { healthReady: async () => { throw new Error('db down'); } },
      {},
    ]) {
      const { app } = makeApp(extra);
      const res = await app.inject({ method: 'GET', url: '/health/ready' });
      assert.equal(res.statusCode, 503);
      assert.equal(res.json().status, 'not_ready');
      await app.close();
    }
  });
});

describe('GET /api/v1/ops/alerts（连续断源告警）', () => {
  it('failStreak ≥3 的源返回 warning/critical，空列表=无告警', async () => {
    const { app } = makeApp({
      ops: {
        alerts: async () => [
          { gameServerId: 'hsr', side: 'event', failStreak: 3, lastError: 'HTTP 567', lastCheckedAt: NOW },
          { gameServerId: 'zzz', side: 'gacha', failStreak: 5, lastError: 'timeout', lastCheckedAt: NOW },
        ],
      },
    });
    const res = await app.inject({ method: 'GET', url: '/api/v1/ops/alerts', headers: authHeader });
    assert.equal(res.statusCode, 200);
    const body = opsAlertsResponseSchema.parse(res.json());
    assert.equal(body.threshold, 3);
    assert.equal(body.items.length, 2);
    assert.equal(body.items[0].severity, 'warning');
    assert.equal(body.items[1].severity, 'critical');
    assert.equal(body.items[0].kind, 'source_down');
    await app.close();

    const empty = makeApp({ ops: { alerts: async () => [] } });
    const res2 = await empty.app.inject({ method: 'GET', url: '/api/v1/ops/alerts', headers: authHeader });
    assert.equal(res2.statusCode, 200);
    assert.deepEqual(opsAlertsResponseSchema.parse(res2.json()).items, []);
    await empty.app.close();
  });

  it('无 token → 401；带 read scope 可读', async () => {
    const { app } = makeApp({ ops: { alerts: async () => [] } });
    assert.equal((await app.inject({ method: 'GET', url: '/api/v1/ops/alerts' })).statusCode, 401);
    assert.equal((await app.inject({ method: 'GET', url: '/api/v1/ops/alerts', headers: authHeader })).statusCode, 200);
    await app.close();
  });
});

describe('M5 Agent 读/写接口', () => {
  const candidateRow = {
    id: 11, gameServerId: 'hsr', kind: 'event', title: '候选活动', subtitle: null,
    startsAt: Date.parse('2026-11-30T10:00:00+08:00'), endsAt: Date.parse('2026-12-05T03:59:00+08:00'),
    startsConfidence: 'exact', endsConfidence: 'exact', sourceUrl: 'https://example.com/post',
    sourceLabel: '社区 Wiki', sourceTrust: 'community', evidence: '截图 + 公告原文',
    sourceKey: 'community-wiki', sourceNamespace: 'wiki', sourceNoticeId: 'n-1', sourceItemId: 'item-1',
    status: 'pending', targetEventId: null, targetEvent: null, reviewNote: null,
    reviewedBy: null, reviewedAt: null,
    contentHash: 'x'.repeat(40), createdAt: NOW, updatedAt: NOW, version: NOW,
  };

  it('GET /reminders/upcoming 只读：返回 occurrenceId，无 claimToken', async () => {
    const { app } = makeApp({
      reminders: {
        upcoming: async () => [{
          occurrenceId: 7, targetType: 'event', targetId: 42, gameServerId: 'hsr',
          eventId: 42, subscriptionId: null, taskId: null,
          channel: 'feishu', stageKey: 'evt:end:1d', status: 'pending',
          priority: 'important', dueAt: NOW, title: '活动即将结束', message: '活动将于明天结束',
        }],
        countUpcoming: async () => 9,
      },
    });
    const res = await app.inject({ method: 'GET', url: '/api/v1/reminders/upcoming?windowHours=24&channel=feishu', headers: authHeader });
    assert.equal(res.statusCode, 200);
    const body = upcomingRemindersResponseSchema.parse(res.json());
    assert.equal(body.items[0].occurrenceId, 7);
    assert.equal('claimToken' in body.items[0], false);
    assert.equal(body.total, 9);
    assert.equal(body.hasMore, true);
    await app.close();
  });

  it('POST /event-candidates：201 创建 / 200 重复 / 400 非法 / 404 区服不存在', async () => {
    let created = true;
    const { app } = makeApp({
      candidates: {
        createCandidate: async (input) => ({ row: { ...candidateRow, ...input, contentHash: 'x'.repeat(40) }, created }),
        listCandidates: async () => [candidateRow],
        getCandidate: async (id) => (id === 11 ? candidateRow : null),
      },
    });
    const body = {
      gameServerId: 'hsr', kind: 'event', title: '候选活动',
      startsAt: '2026-11-30T10:00:00+08:00', endsAt: '2026-12-05T03:59:00+08:00',
      startsConfidence: 'exact', endsConfidence: 'exact',
      sourceUrl: 'https://example.com/post', sourceLabel: '社区 Wiki', sourceTrust: 'community',
      evidence: '截图 + 公告原文',
    };
    let res = await app.inject({ method: 'POST', url: '/api/v1/event-candidates', headers: authHeader, payload: body });
    assert.equal(res.statusCode, 201);
    candidateDtoSchema.parse(res.json());
    created = false;
    res = await app.inject({ method: 'POST', url: '/api/v1/event-candidates', headers: authHeader, payload: body });
    assert.equal(res.statusCode, 200);

    res = await app.inject({ method: 'POST', url: '/api/v1/event-candidates', headers: authHeader, payload: { ...body, sourceUrl: 'not-url' } });
    assert.equal(res.statusCode, 400);
    res = await app.inject({ method: 'POST', url: '/api/v1/event-candidates', headers: authHeader, payload: { ...body, sourceUrl: 'ftp://example.com/a' } });
    assert.equal(res.statusCode, 400);
    res = await app.inject({ method: 'POST', url: '/api/v1/event-candidates', headers: authHeader, payload: { ...body, startsAt: null, startsConfidence: 'exact' } });
    assert.equal(res.statusCode, 400);

    const missing = makeApp({ candidates: { createCandidate: async () => ({ row: candidateRow, created: false, serverNotFound: true }) } });
    res = await missing.app.inject({ method: 'POST', url: '/api/v1/event-candidates', headers: authHeader, payload: body });
    assert.equal(res.statusCode, 404);
    await missing.app.close();

    res = await app.inject({ method: 'GET', url: '/api/v1/event-candidates?status=pending', headers: authHeader });
    assert.equal(res.statusCode, 200);
    candidateListResponseSchema.parse(res.json());
    res = await app.inject({ method: 'GET', url: '/api/v1/event-candidates/11', headers: authHeader });
    assert.equal(res.statusCode, 200);
    await app.close();
  });

  it('候选目标无效 → 404/422（不再是 503）', async () => {
    const body = {
      gameServerId: 'hsr', kind: 'event', title: 'x',
      startsAt: '2026-11-30T10:00:00+08:00', startsConfidence: 'exact', endsConfidence: 'unknown',
      sourceUrl: 'https://example.com/a', sourceLabel: '社区', targetEventId: 99,
    };
    for (const [flags, code] of [[{ targetNotFound: true }, 404], [{ targetMismatch: true }, 422]]) {
      const { app } = makeApp({ candidates: { createCandidate: async () => ({ row: candidateRow, created: false, ...flags }) } });
      const res = await app.inject({ method: 'POST', url: '/api/v1/event-candidates', headers: authHeader, payload: body });
      assert.equal(res.statusCode, code);
      await app.close();
    }
  });

  it('写入后回读失败 → 幂等 unknown；同 key 重试 409，不再执行业务', async () => {
    let unknownCalled = 0;
    let begun = false;
    let executes = 0;
    const store = {
      begin: async () => (begun ? { kind: 'unknown' } : (begun = true, { kind: 'fresh' })),
      complete: async () => {},
      unknown: async () => { unknownCalled += 1; },
      abort: async () => {},
    };
    const { app } = makeApp({
      idempotency: store,
      candidates: { createCandidate: async () => { executes += 1; throw new CandidateWriteAmbiguousError('回读失败'); } },
    });
    const body = {
      gameServerId: 'hsr', kind: 'event', title: 'x',
      startsAt: '2026-11-30T10:00:00+08:00', startsConfidence: 'exact', endsConfidence: 'unknown',
      sourceUrl: 'https://example.com/a', sourceLabel: '社区',
    };
    const headers = { ...authHeader, 'idempotency-key': 'cand-key-1' };
    let res = await app.inject({ method: 'POST', url: '/api/v1/event-candidates', headers, payload: body });
    assert.equal(res.statusCode, 500);
    assert.equal(unknownCalled, 1);
    res = await app.inject({ method: 'POST', url: '/api/v1/event-candidates', headers, payload: body });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error, 'idempotency_uncertain');
    assert.equal(executes, 1, '同 key 不得再次执行业务');
    await app.close();
  });
});

describe('候选核对路由（review scope）', () => {
  const baseRow = {
    id: 11, gameServerId: 'hsr', kind: 'event', title: '候选活动', subtitle: null,
    startsAt: NOW, endsAt: NOW + 3600_000,
    startsConfidence: 'exact', endsConfidence: 'exact', sourceUrl: 'https://example.com/post',
    sourceLabel: '社区', sourceTrust: 'community', evidence: null,
    sourceKey: 'community-wiki', sourceNamespace: 'wiki', sourceNoticeId: 'n-1', sourceItemId: 'item-1',
    status: 'pending', targetEventId: 42, targetEvent: null, reviewNote: null, reviewedBy: null, reviewedAt: null,
    contentHash: 'x'.repeat(40), createdAt: NOW, updatedAt: NOW, version: NOW,
  };
  const reviewedRow = { ...baseRow, status: 'accepted', reviewedBy: 'reviewer', reviewedAt: NOW, targetEvent: {
    id: 42, title: '正式活动', startsAt: Date.parse('2026-11-30T10:00:00+08:00'), endsAt: Date.parse('2026-12-05T03:59:00+08:00'),
    startsConfidence: 'exact', endsConfidence: 'exact', status: 'active', externalKey: 'k', updatedAt: NOW, version: NOW,
  } };
  const reviewEvent = { id: 42, title: '正式活动', startsAt: NOW, endsAt: NOW + 1000, startsConfidence: 'inferred', endsConfidence: 'exact', status: 'active', externalKey: 'k', updatedAt: NOW };

  it('confirm 200：返回候选+更新后事件；reject 200；重复审核 409；新建候选 422', async () => {
    let outcome = { kind: 'ok', candidate: reviewedRow, event: reviewEvent };
    const { app } = makeApp({ candidates: { getCandidate: async () => reviewedRow, reviewCandidate: async () => outcome } });
    let res = await app.inject({ method: 'POST', url: '/api/v1/event-candidates/11/confirm', headers: authHeader, payload: { note: '核对通过', expectedTargetVersion: NOW } });
    assert.equal(res.statusCode, 200);
    const body = candidateReviewResponseSchema.parse(res.json());
    assert.equal(body.candidate.status, 'accepted');
    assert.equal(body.event.id, 42);

    outcome = { kind: 'ok', candidate: { ...reviewedRow, status: 'rejected' }, event: null };
    res = await app.inject({ method: 'POST', url: '/api/v1/event-candidates/11/reject', headers: authHeader, payload: {} });
    assert.equal(res.statusCode, 200);

    outcome = { kind: 'conflict', status: 'accepted' };
    res = await app.inject({ method: 'POST', url: '/api/v1/event-candidates/11/confirm', headers: authHeader, payload: { expectedTargetVersion: NOW } });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error, 'review_conflict');

    res = await app.inject({ method: 'POST', url: '/api/v1/event-candidates/11/confirm', headers: authHeader, payload: {} });
    assert.equal(res.statusCode, 400, '改期确认必须携带目标版本');

    outcome = { kind: 'matched_existing', eventId: 42, title: '正式活动' };
    res = await app.inject({ method: 'POST', url: '/api/v1/event-candidates/11/confirm', headers: authHeader, payload: { expectedTargetVersion: NOW } });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error, 'matched_existing');
    assert.equal(res.json().details.eventId, 42);

    outcome = { kind: 'identity_ambiguous', eventIds: [42, 43] };
    res = await app.inject({ method: 'POST', url: '/api/v1/event-candidates/11/confirm', headers: authHeader, payload: { expectedTargetVersion: NOW } });
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.json().details.eventIds, [42, 43]);

    outcome = { kind: 'identity_required' };
    res = await app.inject({ method: 'POST', url: '/api/v1/event-candidates/11/confirm', headers: authHeader, payload: { expectedTargetVersion: NOW } });
    assert.equal(res.statusCode, 422);
    assert.equal(res.json().error, 'identity_required');

    outcome = { kind: 'target_changed', currentUpdatedAt: NOW };
    res = await app.inject({ method: 'POST', url: '/api/v1/event-candidates/11/confirm', headers: authHeader, payload: { expectedTargetVersion: NOW - 1000 } });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error, 'target_changed');
    await app.close();
  });

  it('新活动 confirm 不要求版本，可创建正式事件', async () => {
    const pending = {
      ...baseRow, status: 'pending', targetEventId: null, targetEvent: null,
      sourceKey: 'community-wiki', sourceNamespace: 'wiki', sourceNoticeId: 'n-1', sourceItemId: 'item-1',
    };
    const created = { ...reviewedRow, targetEventId: 77, targetEvent: null };
    const outcome = { kind: 'ok', candidate: created, event: { ...reviewEvent, id: 77 } };
    const { app } = makeApp({ candidates: { getCandidate: async () => pending, reviewCandidate: async () => outcome } });
    const res = await app.inject({ method: 'POST', url: '/api/v1/event-candidates/11/confirm', headers: authHeader, payload: { note: '新建' } });
    assert.equal(res.statusCode, 200);
    assert.equal(candidateReviewResponseSchema.parse(res.json()).event.id, 77);
    await app.close();
  });

  it('缺 review scope → 403', async () => {
    const { app } = makeApp({
      authVerify: async (token) => (token === 'write-only' ? { clientId: 'w', scopes: ['write'] } : null),
      candidates: { reviewCandidate: async () => ({ kind: 'conflict', status: 'accepted' }) },
    });
    const res = await app.inject({ method: 'POST', url: '/api/v1/event-candidates/11/confirm', headers: { authorization: 'Bearer write-only' } });
    assert.equal(res.statusCode, 403);
    await app.close();
  });
});

describe('GET /api/v1/capabilities', () => {
  it('返回版本/特性开关/端点清单，符合 schema', async () => {
    const { app } = makeApp();
    const res = await app.inject({ method: 'GET', url: '/api/v1/capabilities' });
    assert.equal(res.statusCode, 200);
    const body = capabilitiesResponseSchema.parse(res.json());
    assert.equal(body.apiVersion, 'v1');
    assert.equal(body.features.auth, true);
    assert.equal(body.features.events, true);
    assert.equal(body.features.readOnly, false, 'M2 起有写接口');
    assert.ok(body.endpoints.some((e) => e.path === '/api/v1/events'));
    await app.close();
  });
});

describe('GET /api/v1/events', () => {
  it('返回 RFC3339 带偏移 + 每行 IANA 时区 + 服务端算 remainingMinutes', async () => {
    const { app } = makeApp();
    const res = await app.inject({ method: 'GET', url: '/api/v1/events?gameServerId=hsr', headers: authHeader });
    assert.equal(res.statusCode, 200);
    const body = eventsResponseSchema.parse(res.json());
    assert.equal(body.items.length, 1);
    const item = body.items[0];
    assert.equal(item.timezone, 'Asia/Shanghai');
    assert.match(item.startsAt, /\+08:00$/);
    assert.equal(item.startsAt, '2026-11-11T10:00:00+08:00');
    assert.equal(item.endsAt, '2026-12-02T11:59:00+08:00');
    assert.equal(item.remainingMinutes, 7 * 24 * 60 + 119); // 12-02 11:59 − 11-25 10:00 = 7d 1h59m
    assert.equal(item.startsConfidence, 'inferred');
    assert.equal(item.source.trust, 'official');
    await app.close();
  });

  it('UTC 区服按 UTC 输出偏移；startsAt 缺失时保持 null', async () => {
    const { app } = makeApp();
    const res = await app.inject({ method: 'GET', url: '/api/v1/events?includeStale=true&gameServerId=ba-global', headers: authHeader });
    const body = eventsResponseSchema.parse(res.json());
    const item = body.items[0];
    assert.equal(item.timezone, 'UTC');
    assert.equal(item.startsAt, null);
    assert.equal(item.startsConfidence, 'unknown');
    assert.equal(item.stale, true);
    assert.equal(item.needsReview, true);
    assert.equal(item.remainingMinutes, null);
    await app.close();
  });

  it('默认隐藏 stale，includeStale=true 才返回（stale 是本项目特有第四态）', async () => {
    const { app, seen } = makeApp();
    const without = eventsResponseSchema.parse((await app.inject({ method: 'GET', url: '/api/v1/events', headers: authHeader })).json());
    assert.equal(without.items.length, 2);
    const withStale = eventsResponseSchema.parse((await app.inject({ method: 'GET', url: '/api/v1/events?includeStale=true', headers: authHeader })).json());
    assert.equal(withStale.items.length, 3);
    assert.equal(seen.at(-1).includeStale, true);
    await app.close();
  });

  it('kind/endsFrom/endsTo 透传为同条件查询', async () => {
    const { app, seen } = makeApp();
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/events?kind=gacha&endsFrom=2026-12-01T00:00:00%2B08:00&endsTo=2026-12-06T00:00:00%2B08:00',
      headers: authHeader,
    });
    assert.equal(res.statusCode, 200);
    const last = seen.at(-1);
    assert.deepEqual(last.kinds, ['gacha']);
    assert.equal(last.endsFrom, Date.parse('2026-12-01T00:00:00+08:00'));
    assert.equal(last.endsTo, Date.parse('2026-12-06T00:00:00+08:00'));
    await app.close();
  });

  it('effectiveStatus 在查询时派生：已过 endsAt 不再显示 active', async () => {
    const ended = { ...rows[0], id: 99, status: 'active', endsAt: NOW - 60_000 };
    const { app } = makeApp({ listEvents: async () => [ended] });
    const res = await app.inject({ method: 'GET', url: '/api/v1/events', headers: authHeader });
    assert.equal(res.statusCode, 200);
    const body = eventsResponseSchema.parse(res.json());
    assert.equal(body.items[0].status, 'active');
    assert.equal(body.items[0].effectiveStatus, 'ended');
    assert.equal(body.items[0].remainingMinutes, null);
    await app.close();
  });

  it('total/hasMore 反映相同过滤条件下的总量，而不是当前页长度', async () => {
    const { app } = makeApp({ countEvents: async () => 42 });
    const res = await app.inject({ method: 'GET', url: '/api/v1/events?limit=1', headers: authHeader });
    assert.equal(res.statusCode, 200);
    const body = eventsResponseSchema.parse(res.json());
    assert.equal(body.total, 42);
    assert.equal(body.hasMore, true);
    await app.close();
  });

  it('非法参数 → 400 validation_failed（错误响应符合 schema）', async () => {
    const { app } = makeApp();
    const res = await app.inject({ method: 'GET', url: '/api/v1/events?from=not-a-date', headers: authHeader });
    assert.equal(res.statusCode, 400);
    const body = errorResponseSchema.parse(res.json());
    assert.equal(body.error, 'validation_failed');
    await app.close();
  });

  it('仓库未接入 → 503（不返回假数据）', async () => {
    const app = createApp({ now: () => NOW, authVerify: AUTH });
    const res = await app.inject({ method: 'GET', url: '/api/v1/events', headers: authHeader });
    assert.equal(res.statusCode, 503);
    errorResponseSchema.parse(res.json());
    await app.close();
  });
});

describe('GET /openapi.json', () => {
  it('OpenAPI 3.1，包含三个 M1 端点与 Event schema', async () => {
    const { app } = makeApp();
    const res = await app.inject({ method: 'GET', url: '/openapi.json' });
    assert.equal(res.statusCode, 200);
    const doc = res.json();
    assert.equal(doc.openapi, '3.1.0');
    assert.ok(doc.paths['/health'].get);
    assert.ok(doc.paths['/api/v1/capabilities'].get);
    assert.ok(doc.paths['/api/v1/events'].get);
    assert.ok(doc.components.schemas.Event);
    assert.ok(doc.components.schemas.EventsResponse);
    await app.close();
  });
});