// Phase 0 PoC — Fastify + OpenAPI 的"契约先行"验证
//
// 目标不是完成业务，而是钉住三件事：
//   ① 路由与 DTO 能不能覆盖需求 §9-4 里列出的那批 Hermes 接口（一条不少）
//   ② OpenAPI 能不能**从同一份 schema 生成**（前端 / Hermes / 文档三处不各写一份）
//   ③ 提醒接口的幂等语义（claim/ack）能不能在一个纯 HTTP 契约里表达清楚
//
// 数据来自 poc/core-runner/out/refresh.json（真实抓取结果），仓库是内存版：
// 正式实现换 MariaDB + drizzle，路由与 DTO 不变。

import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import cors from '@fastify/cors';
import { toDtos, dueReminders, formatInZone } from './dto.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

// ── 种子数据：core 的 refresh 结果 ────────────────────────────────────────────────
const refresh = JSON.parse(await readFile(join(HERE, '..', 'core-runner', 'out', 'refresh.json'), 'utf8'));
const GAME_NAMES = Object.fromEntries(Object.entries(refresh.games).map(([id, g]) => [id, g.name]));
const NOW = Date.now();

let events = [];
for (const [gameServerId, entry] of Object.entries(refresh.games)) {
  events.push(...toDtos(entry, { gameServerId, sourceLabel: entry.name, now: NOW }));
}
// 只保留有实际内容的条目（隐藏条目在 core 里是空数组）
const activeGames = [...new Set(events.map((e) => e.gameServerId))];

// 个人数据（PoC 内存态）
const progress = new Map();       // eventId -> status
const subscriptions = [
  { id: 1, gameServerId: 'genshin', planName: '空月祝福', expiresOn: isoDate(NOW + 6 * 864e5), remindDaysBefore: [7, 3, 1], remindEnabled: true, channels: ['feishu', 'qq'] },
  { id: 2, gameServerId: 'hsr', planName: '列车补给凭证', expiresOn: isoDate(NOW + 1 * 864e5), remindDaysBefore: [7, 3, 1], remindEnabled: true, channels: ['feishu'] },
  { id: 3, gameServerId: 'wuwa', planName: '寰宇探秘', expiresOn: isoDate(NOW + 21 * 864e5), remindDaysBefore: [7, 3, 1], remindEnabled: false, channels: [] },
];
const occurrences = new Map();    // occurrenceId -> {status, claimToken, sentAt, ackedAt}
const renewals = [];

function isoDate(ms) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date(ms));
}
function daysUntil(dateStr) {
  const today = new Date(isoDate(Date.now()) + 'T00:00:00+08:00').getTime();
  const target = new Date(dateStr + 'T00:00:00+08:00').getTime();
  return Math.round((target - today) / 864e5);
}

// ── Fastify + OpenAPI ───────────────────────────────────────────────────────────
const app = Fastify({ logger: { level: 'warn' } });

await app.register(swagger, {
  openapi: {
    openapi: '3.1.0',
    info: {
      title: 'Gacha Center API',
      version: '0.0.0-phase0',
      description:
        '个人游戏活动 / 月卡管理中心 API。所有时间为带偏移的 ISO-8601；' +
        '`stale=true` 表示该行沿用上一轮数据（源站本轮抓取失败），消费方应降级展示而不是删除。',
    },
    servers: [{ url: 'http://localhost:8787' }],
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', description: 'API token（sha256 存库，见 api_clients）' },
      },
    },
    security: [{ bearerAuth: [] }],
  },
});
await app.register(swaggerUi, { routePrefix: '/docs' });
await app.register(cors, { origin: true });

const EventSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    gameServerId: { type: 'string' },
    kind: { type: 'string', enum: ['event', 'gacha'] },
    title: { type: 'string' },
    subtitle: { type: ['string', 'null'] },
    category: { type: ['string', 'null'] },
    startsAt: { type: ['string', 'null'], description: '带偏移 ISO-8601；null = 源站未给出（timeConfidence=unknown）' },
    endsAt: { type: ['string', 'null'] },
    timezone: { type: 'string' },
    timeConfidence: { type: 'string', enum: ['exact', 'inferred', 'unknown'] },
    status: { type: 'string', enum: ['scheduled', 'active', 'ended', 'cancelled', 'postponed'] },
    remainingMinutes: { type: ['integer', 'null'] },
    rawTimeText: { type: ['string', 'null'] },
    stale: { type: 'boolean' },
    progress: {
      type: ['object', 'null'],
      properties: { status: { type: 'string', enum: ['not_started', 'in_progress', 'completed', 'reward_claimed', 'ignored'] } },
    },
    source: {
      type: 'object',
      properties: { label: { type: ['string', 'null'] }, url: { type: ['string', 'null'] }, trust: { type: 'string' } },
    },
  },
};

const err = (description) => ({ description, type: 'object', properties: { error: { type: 'string' }, message: { type: 'string' } } });

// ── 运维 ───────────────────────────────────────────────────────────────────────
app.get('/health', {
  schema: {
    tags: ['ops'], summary: '健康检查（无需鉴权）',
    response: { 200: { type: 'object', properties: { status: { type: 'string' }, uptimeSeconds: { type: 'integer' }, version: { type: 'string' } } } },
  },
}, async () => ({ status: 'ok', uptimeSeconds: Math.round(process.uptime()), version: '0.0.0-phase0' }));

app.get('/api/v1/ops/sync-status', {
  schema: {
    tags: ['ops'], summary: '数据源同步状态 / 最后成功同步时间',
    response: {
      200: {
        type: 'object',
        properties: {
          lastSyncAt: { type: ['string', 'null'] },
          lastSyncStatus: { type: 'string' },
          games: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                gameServerId: { type: 'string' }, name: { type: 'string' },
                gachaOk: { type: 'boolean' }, eventOk: { type: 'boolean' },
                gachaStale: { type: 'boolean' }, eventStale: { type: 'boolean' },
                okAt: { type: ['string', 'null'] }, items: { type: 'integer' },
              },
            },
          },
        },
      },
    },
  },
}, async () => ({
  lastSyncAt: formatInZone(refresh.refreshedAt),
  lastSyncStatus: 'ok',
  games: Object.entries(refresh.games)
    .filter(([, g]) => (g.gacha?.length ?? 0) + (g.events?.length ?? 0) > 0 || g.gachaFail || g.eventFail)
    .map(([id, g]) => ({
      gameServerId: id, name: g.name,
      gachaOk: !g.gachaFail, eventOk: !g.eventFail,
      gachaStale: !!g.gachaStale, eventStale: !!g.eventStale,
      okAt: g.okAt ? formatInZone(g.okAt) : null,
      items: (g.gacha?.length ?? 0) + (g.events?.length ?? 0),
    })),
}));

// ── 游戏与日历 ─────────────────────────────────────────────────────────────────
app.get('/api/v1/games', {
  schema: {
    tags: ['games'], summary: '游戏/区服目录（含关注状态）',
    response: { 200: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' }, followed: { type: 'boolean' }, eventCount: { type: 'integer' } } } } },
  },
}, async () => activeGames.map((id) => ({
  id, name: GAME_NAMES[id] ?? id, followed: true,
  eventCount: events.filter((e) => e.gameServerId === id).length,
})));

const eventQuery = {
  type: 'object',
  properties: {
    gameServerId: { type: 'string' },
    kind: { type: 'string', enum: ['event', 'gacha'] },
    status: { type: 'string', enum: ['scheduled', 'active', 'ended'] },
    from: { type: 'string', format: 'date-time' },
    to: { type: 'string', format: 'date-time' },
    includeStale: { type: 'boolean', default: true },
  },
};

function filterEvents(q) {
  let list = events;
  if (q.gameServerId) list = list.filter((e) => e.gameServerId === q.gameServerId);
  if (q.kind) list = list.filter((e) => e.kind === q.kind);
  if (q.status) list = list.filter((e) => e.status === q.status);
  if (q.includeStale === false) list = list.filter((e) => !e.stale);
  if (q.from) { const t = Date.parse(q.from); list = list.filter((e) => (e.endsAtMs ?? 0) >= t); }
  if (q.to) { const t = Date.parse(q.to); list = list.filter((e) => (e.startsAtMs ?? 0) <= t); }
  return list
    .map((e) => ({ ...e, progress: progress.has(e.id) ? { status: progress.get(e.id) } : null }))
    .sort((a, b) => (a.endsAtMs ?? Infinity) - (b.endsAtMs ?? Infinity));
}

app.get('/api/v1/events', {
  schema: {
    tags: ['events'], summary: '活动/卡池列表（日历视图数据源）',
    querystring: eventQuery,
    response: { 200: { type: 'array', items: EventSchema } },
  },
}, async (req) => filterEvents(req.query));

app.get('/api/v1/events/upcoming', {
  schema: {
    tags: ['events'], summary: '未来 N 小时内结束/开始的事项（Hermes 简报主接口）',
    querystring: {
      type: 'object',
      properties: {
        withinHours: { type: 'integer', minimum: 1, maximum: 720, default: 168 },
        endingOnly: { type: 'boolean', default: true },
        onlyImportant: { type: 'boolean', default: false },
      },
    },
    response: {
      200: {
        type: 'object',
        properties: {
          generatedAt: { type: 'string' },
          windowHours: { type: 'integer' },
          counts: { type: 'object', properties: { ending: { type: 'integer' }, starting: { type: 'integer' } } },
          items: { type: 'array', items: EventSchema },
        },
      },
    },
  },
}, async (req) => {
  const hours = req.query.withinHours ?? 168;
  const now = Date.now();
  const horizon = now + hours * 3600_000;
  const ending = events.filter((e) => e.endsAtMs != null && e.endsAtMs > now && e.endsAtMs <= horizon);
  const starting = events.filter((e) => e.startsAtMs != null && e.startsAtMs > now && e.startsAtMs <= horizon);
  const items = (req.query.endingOnly === false ? [...ending, ...starting] : ending)
    .filter((e) => !['completed', 'reward_claimed', 'ignored'].includes(progress.get(e.id)))
    .sort((a, b) => (a.endsAtMs ?? a.startsAtMs) - (b.endsAtMs ?? b.startsAtMs))
    .map((e) => ({ ...e, progress: progress.has(e.id) ? { status: progress.get(e.id) } : null }));
  return {
    generatedAt: formatInZone(now), windowHours: hours,
    counts: { ending: ending.length, starting: starting.length }, items,
  };
});

app.post('/api/v1/events/:id/progress', {
  schema: {
    tags: ['progress'], summary: '更新个人完成状态（幂等，按 event id upsert）',
    params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    body: {
      type: 'object',
      required: ['status'],
      properties: {
        status: { type: 'string', enum: ['not_started', 'in_progress', 'completed', 'reward_claimed', 'ignored'] },
        note: { type: 'string', maxLength: 512 },
        idempotencyKey: { type: 'string', maxLength: 64 },
      },
    },
    response: {
      200: { type: 'object', properties: { eventId: { type: 'string' }, status: { type: 'string' }, updatedAt: { type: 'string' } } },
      404: err('活动不存在'),
    },
  },
}, async (req, reply) => {
  const { id } = req.params;
  if (!events.some((e) => e.id === id)) return reply.code(404).send({ error: 'not_found', message: `event ${id} 不存在` });
  progress.set(id, req.body.status);
  return { eventId: id, status: req.body.status, updatedAt: formatInZone(Date.now()) };
});

// ── 月卡 ───────────────────────────────────────────────────────────────────────
const SubscriptionSchema = {
  type: 'object',
  properties: {
    id: { type: 'integer' }, gameServerId: { type: 'string' }, planName: { type: 'string' },
    expiresOn: { type: 'string', format: 'date' }, daysRemaining: { type: 'integer' },
    remindEnabled: { type: 'boolean' }, remindDaysBefore: { type: 'array', items: { type: 'integer' } },
    nextReminderStage: { type: ['string', 'null'] },
  },
};

app.get('/api/v1/subscriptions', {
  schema: { tags: ['subscriptions'], summary: '月卡列表（含剩余天数）', response: { 200: { type: 'array', items: SubscriptionSchema } } },
}, async () => subscriptions.map((s) => {
  const daysRemaining = daysUntil(s.expiresOn);
  const stage = [...s.remindDaysBefore].sort((a, b) => b - a).find((d) => daysRemaining <= d);
  return { ...s, daysRemaining, nextReminderStage: s.remindEnabled && stage != null ? `sub:${stage}d` : null };
}));

app.post('/api/v1/subscriptions/:id/renewals', {
  schema: {
    tags: ['subscriptions'], summary: '登记续费（按 stackRule 计算新到期日）',
    params: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] },
    body: {
      type: 'object',
      required: ['daysAdded'],
      properties: { daysAdded: { type: 'integer', minimum: 1, maximum: 366 }, renewedOn: { type: 'string', format: 'date' }, note: { type: 'string' } },
    },
    response: {
      200: { type: 'object', properties: { subscriptionId: { type: 'integer' }, expiresBefore: { type: 'string' }, expiresAfter: { type: 'string' }, daysRemaining: { type: 'integer' } } },
      404: err('月卡不存在'),
    },
  },
}, async (req, reply) => {
  const sub = subscriptions.find((s) => s.id === Number(req.params.id));
  if (!sub) return reply.code(404).send({ error: 'not_found', message: 'subscription not found' });
  const before = sub.expiresOn;
  const base = Math.max(Date.now(), new Date(before + 'T00:00:00+08:00').getTime());
  sub.expiresOn = isoDate(base + req.body.daysAdded * 864e5);
  renewals.push({ subscriptionId: sub.id, renewedOn: req.body.renewedOn ?? isoDate(Date.now()), daysAdded: req.body.daysAdded, expiresBefore: before, expiresAfter: sub.expiresOn });
  return { subscriptionId: sub.id, expiresBefore: before, expiresAfter: sub.expiresOn, daysRemaining: daysUntil(sub.expiresOn) };
});

// ── 提醒（claim → 投递 → ack 三段式，Hermes 用同一套） ────────────────────────────
app.get('/api/v1/reminders/due', {
  schema: {
    tags: ['reminders'], summary: '领取待发提醒（确定性，不调 LLM）',
    querystring: { type: 'object', properties: { channel: { type: 'string', default: 'feishu' }, limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 } } },
    response: {
      200: {
        type: 'object',
        properties: {
          generatedAt: { type: 'string' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                occurrenceId: { type: 'string' }, targetType: { type: 'string' }, targetId: { type: 'string' },
                stageKey: { type: 'string' }, priority: { type: 'string' }, dueAt: { type: 'string' },
                claimToken: { type: 'string', description: '领取租约；ack 时必须原样回传' },
                title: { type: 'string' }, message: { type: 'string' },
              },
            },
          },
        },
      },
    },
  },
}, async (req) => {
  const channel = req.query.channel ?? 'feishu';
  const now = Date.now();
  const LEASE_MS = 60_000;   // 领取租约：60s 内别的调用方拿不到同一条（正式实现 = DB 条件更新 + FOR UPDATE）
  // 可领取 = 从未出现 / failed 可重试 / claim 已过期且仍未 sent；claiming 中或已 sent/acked 一律跳过
  const claimable = (occId) => {
    const o = occurrences.get(occId);
    if (!o) return true;
    if (o.status === 'sent' || o.status === 'acked') return false;
    if (o.status === 'claimed' && now < (o.claimExpiresAt ?? 0)) return false;
    return true;
  };
  const claim = (occId) => {
    const claimToken = `c_${Math.random().toString(36).slice(2, 10)}`;
    occurrences.set(occId, { status: 'claimed', claimToken, claimedAt: now, claimExpiresAt: now + LEASE_MS });
    return claimToken;
  };
  // 月卡：把"提前 N 天"折算成有待办的具体事项
  const subsDue = subscriptions
    .filter((s) => s.remindEnabled)
    .map((s) => ({ s, days: daysUntil(s.expiresOn) }))
    .filter(({ s, days }) => s.remindDaysBefore.some((d) => days <= d && days > d - 1));
  const evDue = dueReminders(events, Object.fromEntries(progress), { withinHours: 72, now });
  const items = [];
  for (const { s, days } of subsDue) {
    const stageKey = `sub:${s.remindDaysBefore.filter((d) => days <= d).sort((a, b) => a - b)[0]}d`;
    const occId = `${s.id}:${stageKey}:${channel}`;
    if (!claimable(occId)) continue;
    const claimToken = claim(occId);
    items.push({
      occurrenceId: occId, targetType: 'subscription', targetId: String(s.id), stageKey,
      priority: days <= 1 ? 'high' : 'normal', dueAt: formatInZone(now), claimToken,
      title: `${GAME_NAMES[s.gameServerId] ?? s.gameServerId} 月卡还有 ${days} 天到期`,
      message: `${s.planName} 将于 ${s.expiresOn} 到期（剩 ${days} 天），记得续费。`,
    });
  }
  for (const e of evDue) {
    const stageKey = e.endsAtMs - now <= 24 * 3600_000 ? 'evt:24h' : 'evt:72h';
    const occId = `${e.id}:${stageKey}:${channel}`;
    if (!claimable(occId)) continue;
    const claimToken = claim(occId);
    items.push({
      occurrenceId: occId, targetType: 'event', targetId: e.id, stageKey,
      priority: stageKey === 'evt:24h' ? 'high' : 'normal', dueAt: formatInZone(now), claimToken,
      title: `[${GAME_NAMES[e.gameServerId]}] ${e.title} 即将结束`,
      message: `结束时间 ${e.endsAt}${e.stale ? '（注意：该行数据本轮未刷新，时间可能已变）' : ''}`,
    });
  }
  return { generatedAt: formatInZone(now), items: items.slice(0, req.query.limit ?? 50) };
});

app.post('/api/v1/reminders/:occurrenceId/ack', {
  schema: {
    tags: ['reminders'], summary: '回执：只有拿到 claimToken 且真正投递成功才置 sent',
    params: { type: 'object', properties: { occurrenceId: { type: 'string' } }, required: ['occurrenceId'] },
    body: {
      type: 'object',
      required: ['claimToken', 'result'],
      properties: {
        claimToken: { type: 'string' },
        result: { type: 'string', enum: ['sent', 'failed', 'skipped'] },
        providerMsgId: { type: 'string' },
        error: { type: 'string' },
      },
    },
    response: {
      200: { type: 'object', properties: { occurrenceId: { type: 'string' }, status: { type: 'string' } } },
      404: err('提醒实例不存在'), 409: err('claimToken 不匹配或已被处理'),
    },
  },
}, async (req, reply) => {
  const { occurrenceId } = req.params;
  const occ = occurrences.get(occurrenceId);
  if (!occ) return reply.code(404).send({ error: 'not_found', message: 'occurrence not found' });
  if (occ.status !== 'claimed' || occ.claimToken !== req.body.claimToken) {
    return reply.code(409).send({ error: 'claim_conflict', message: 'claimToken 不匹配或已处理（防重复发送）' });
  }
  occ.status = req.body.result === 'sent' ? 'sent' : req.body.result === 'failed' ? 'failed' : 'skipped';
  occ.sentAt = Date.now();
  return { occurrenceId, status: occ.status };
});

// ── OpenAPI 导出（给 Hermes / 前端 codegen / docs 用同一份） ──────────────────────
app.get('/openapi.json', { schema: { hide: true } }, async () => app.swagger());

const port = Number(process.env.PORT ?? 8787);
await app.listen({ port, host: '127.0.0.1' });
console.log(`[poc-api] listening on http://127.0.0.1:${port}  docs=/docs  openapi=/openapi.json`);
console.log(`[poc-api] seeded events=${events.length} games=${activeGames.length}`);
