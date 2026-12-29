// 月卡路由（M2 / ADR-009）：列表 / 新建 / 修改 / 续费 / 续费历史。
//
// 边界（AGENTS §4）：本文件**不做 SQL**——所有读写都走注入的仓库函数（实际实现见
// packages/database/src/repositories/subscriptions.ts）。这样单测可用假仓库全跑 inject。
//
// 契约（packages/shared/src/m2.ts 单一真源，AGENTS §5）：
//   · 写接口 scope=write 且支持 Idempotency-Key（docs/api.md §3.4）
//   · 时间字段一律 RFC3339 带偏移；createdAt/updatedAt 按**区服 IANA 时区**输出
//   · daysRemaining 按区服时区的「今天」算，已过期裁剪到 ≤0（0/负数 = 已过期）
import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  errorResponseSchema, formatRfc3339, renewalCreateSchema, renewalListResponseSchema,
  renewalResponseSchema, subscriptionCreateSchema, subscriptionDtoSchema,
  subscriptionListResponseSchema, subscriptionPatchSchema,
  type RenewalCreate, type RenewalDto, type SubscriptionCreate, type SubscriptionDto,
  type SubscriptionPatch,
} from '@gacha-center/shared';
import { requireScope } from '../auth.ts';
import { withIdempotency, type IdempotencyStore } from '../idempotency.ts';
import { validationIssues } from '../validation.ts';

const DEFAULT_USER_ID = 'me';
const SERVER_TIME_ZONE = 'Asia/Shanghai';

// ───────────────────────────── 仓库行形状（结构类型） ─────────────────────────────
// 与仓库的 SubscriptionRow / RenewalRow **结构兼容**（仓库多出的 userId 等字段可直接赋值）。
// 这样本模块只做 DTO 映射、不依赖 database 包内部类型，单测可用假仓库全跑 inject
// （与 routes/progress.ts 的 ProgressRowLike 同一取舍）。

export interface SubscriptionRecord {
  id: number;
  gameServerId: string;
  /** 区服 IANA 时区（JOIN game_servers 得到）；路由用它算本地今天 */
  timezone: string;
  accountLabel: string | null;
  planName: string;
  planType: string;
  startsOn: string | null;
  expiresOn: string;
  stackRule: string;
  remindEnabled: boolean;
  remindDaysBefore: number[] | null;
  channels: string[] | null;
  status: string;
  note: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface RenewalRecord {
  id: number;
  subscriptionId: number;
  renewedOn: string;
  daysAdded: number;
  expiresBefore: string | null;
  expiresAfter: string;
  amount: number | null;
  currency: string | null;
  source: string;
  note: string | null;
  createdAt: number;
}

export interface RenewalRecordResult {
  subscription: SubscriptionRecord;
  renewal: RenewalRecord;
}

export interface SubscriptionScopeInput {
  userId?: string;
  now?: number;
}

export interface SubscriptionsRouteDeps {
  listSubscriptions?: (options?: SubscriptionScopeInput) => Promise<SubscriptionRecord[]>;
  getSubscription?: (id: number, options?: SubscriptionScopeInput) => Promise<SubscriptionRecord | null>;
  createSubscription?: (input: SubscriptionCreate) => Promise<SubscriptionRecord>;
  patchSubscription?: (
    id: number,
    patch: SubscriptionPatch,
    options?: SubscriptionScopeInput,
  ) => Promise<SubscriptionRecord | null>;
  renewSubscription?: (
    id: number,
    input: RenewalCreate,
    options?: SubscriptionScopeInput,
  ) => Promise<RenewalRecordResult | null>;
  listRenewals?: (subscriptionId: number) => Promise<RenewalRecord[]>;
  idempotency?: IdempotencyStore;
  now?: () => number;
}

// ───────────────────────────── 时间工具（区服本地日） ─────────────────────────────

function safeTimeZone(timeZone: string | null | undefined): string {
  if (!timeZone) return SERVER_TIME_ZONE;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone }).format(0);
    return timeZone;
  } catch {
    return SERVER_TIME_ZONE;
  }
}

/** 指定 IANA 时区里的「今天」= YYYY-MM-DD。en-CA 的短日期格式即 YYYY-MM-DD。 */
function localToday(timeZone: string, epochMs: number): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: safeTimeZone(timeZone), year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(epochMs));
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

const DAY_MS = 86_400_000;

function dateOnlyToUtcMs(dateOnly: string): number {
  const [y, m, d] = dateOnly.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

/** expiresOn - 区服今天（日历天数；负数 = 已过期）。 */
function daysUntil(expiresOn: string, timeZone: string, epochMs: number): number {
  const today = localToday(timeZone, epochMs);
  return Math.round((dateOnlyToUtcMs(expiresOn) - dateOnlyToUtcMs(today)) / DAY_MS);
}

// ───────────────────────────── DTO 映射 ─────────────────────────────

function toSubscriptionDto(row: SubscriptionRecord, nowMs: number): SubscriptionDto {
  const timeZone = safeTimeZone(row.timezone);
  return {
    id: row.id,
    gameServerId: row.gameServerId,
    accountLabel: row.accountLabel,
    planName: row.planName,
    planType: row.planType,
    startsOn: row.startsOn,
    expiresOn: row.expiresOn,
    stackRule: row.stackRule as SubscriptionDto['stackRule'],
    remindEnabled: row.remindEnabled,
    remindDaysBefore: row.remindDaysBefore,
    channels: row.channels,
    status: row.status as SubscriptionDto['status'],
    // 正数 = 还剩 N 天；0 = 今天到期；负数 = 已过期 N 天（schema 注释允许 0/负数）。
    daysRemaining: daysUntil(row.expiresOn, timeZone, nowMs),
    // 提醒引擎（M3）负责算下一阶段；本接口先给 null（契约为 nullable）。
    nextReminderStage: null,
    note: row.note,
    createdAt: formatRfc3339(new Date(row.createdAt), timeZone),
    updatedAt: formatRfc3339(new Date(row.updatedAt), timeZone),
  };
}

function toRenewalDto(row: RenewalRecord, timeZone: string): RenewalDto {
  return {
    id: row.id,
    subscriptionId: row.subscriptionId,
    renewedOn: row.renewedOn,
    daysAdded: row.daysAdded,
    expiresBefore: row.expiresBefore,
    expiresAfter: row.expiresAfter,
    amount: row.amount,
    currency: row.currency,
    source: row.source,
    note: row.note,
    createdAt: formatRfc3339(new Date(row.createdAt), safeTimeZone(timeZone)),
  };
}

// ───────────────────────────── 错误响应 ─────────────────────────────

function validationFailed(reply: FastifyReply, details: unknown): FastifyReply {
  return reply.code(400).send(errorResponseSchema.parse({
    error: 'validation_failed', message: '请求体不合法', details,
  }));
}

function notFound(reply: FastifyReply): FastifyReply {
  return reply.code(404).send(errorResponseSchema.parse({
    error: 'not_found', message: '月卡不存在',
  }));
}

function dependencyUnavailable(reply: FastifyReply, message: string): FastifyReply {
  return reply.code(503).send(errorResponseSchema.parse({
    error: 'dependency_unavailable', message,
  }));
}

/** 路径参数 :id → 正整数；非法返回 null（不接受 0 / 负数 / 小数 / 科学计数 / 前导零）。 */
const POSITIVE_INT = /^[1-9]\d*$/;
function parseId(raw: unknown): number | null {
  const text = String(Array.isArray(raw) ? raw[0] : raw);
  return POSITIVE_INT.test(text) ? Number(text) : null;
}

// ───────────────────────────── 路由 ─────────────────────────────

export function registerSubscriptionRoutes(app: FastifyInstance, deps: SubscriptionsRouteDeps): void {
  const now = deps.now ?? (() => Date.now());
  const idempotency = deps.idempotency;

  // 列表：剩余天数按区服时区算（route 层不碰 SQL）
  app.get('/api/v1/subscriptions', { preHandler: [requireScope('read')] }, async (request, reply) => {
    if (!deps.listSubscriptions) {
      return dependencyUnavailable(reply, '月卡仓库尚未接入');
    }
    try {
      const nowMs = now();
      const rows = await deps.listSubscriptions({ userId: DEFAULT_USER_ID });
      return reply.code(200).send(subscriptionListResponseSchema.parse({
        generatedAt: formatRfc3339(new Date(nowMs), SERVER_TIME_ZONE),
        items: rows.map((row) => toSubscriptionDto(row, nowMs)),
      }));
    } catch (error) {
      request.log.error(error);
      return dependencyUnavailable(reply, '数据库暂时不可用');
    }
  });

  // 新建（write + 幂等）：201，响应体直接是 SubscriptionDto（shared 无 {subscription} 包裹 schema）
  app.post('/api/v1/subscriptions', { preHandler: [requireScope('write')] }, async (request, reply) =>
    withIdempotency(request, reply, idempotency, async () => {
      const parsed = subscriptionCreateSchema.safeParse(request.body);
      if (!parsed.success) {
        return {
          statusCode: 400,
          body: errorResponseSchema.parse({
            error: 'validation_failed', message: '请求体不合法', details: validationIssues(parsed.error.issues),
          }),
        };
      }
      if (!deps.createSubscription) {
        return {
          statusCode: 503,
          body: errorResponseSchema.parse({ error: 'dependency_unavailable', message: '月卡仓库尚未接入' }),
        };
      }
      const row = await deps.createSubscription(parsed.data);
      return {
        statusCode: 201,
        body: subscriptionDtoSchema.parse(toSubscriptionDto(row, now())),
      };
    }));

  // 修改（write + 幂等）：只改给定字段；不存在 → 404
  app.patch('/api/v1/subscriptions/:id', { preHandler: [requireScope('write')] }, async (request, reply) =>
    withIdempotency(request, reply, idempotency, async () => {
      const id = parseId((request.params as Record<string, unknown>).id);
      if (id == null) {
        return {
          statusCode: 400,
          body: errorResponseSchema.parse({ error: 'validation_failed', message: 'id 必须是正整数' }),
        };
      }
      const parsed = subscriptionPatchSchema.safeParse(request.body);
      if (!parsed.success) {
        return {
          statusCode: 400,
          body: errorResponseSchema.parse({
            error: 'validation_failed', message: '请求体不合法', details: validationIssues(parsed.error.issues),
          }),
        };
      }
      if (!deps.patchSubscription) {
        return {
          statusCode: 503,
          body: errorResponseSchema.parse({ error: 'dependency_unavailable', message: '月卡仓库尚未接入' }),
        };
      }
      const row = await deps.patchSubscription(id, parsed.data, { userId: DEFAULT_USER_ID });
      if (!row) {
        return { statusCode: 404, body: errorResponseSchema.parse({ error: 'not_found', message: '月卡不存在' }) };
      }
      return {
        statusCode: 200,
        body: subscriptionDtoSchema.parse(toSubscriptionDto(row, now())),
      };
    }));

  // 登记续费（write + 幂等）：renewedOn 缺省 = 区服时区的今天；repo 负责事务语义
  app.post('/api/v1/subscriptions/:id/renewals', { preHandler: [requireScope('write')] }, async (request, reply) =>
    withIdempotency(request, reply, idempotency, async () => {
      const id = parseId((request.params as Record<string, unknown>).id);
      if (id == null) {
        return {
          statusCode: 400,
          body: errorResponseSchema.parse({ error: 'validation_failed', message: 'id 必须是正整数' }),
        };
      }
      const parsed = renewalCreateSchema.safeParse(request.body);
      if (!parsed.success) {
        return {
          statusCode: 400,
          body: errorResponseSchema.parse({
            error: 'validation_failed', message: '请求体不合法', details: validationIssues(parsed.error.issues),
          }),
        };
      }
      if (!deps.getSubscription || !deps.renewSubscription) {
        return {
          statusCode: 503,
          body: errorResponseSchema.parse({ error: 'dependency_unavailable', message: '月卡仓库尚未接入' }),
        };
      }
      const nowMs = now();
      const existing = await deps.getSubscription(id, { userId: DEFAULT_USER_ID });
      if (!existing) {
        return { statusCode: 404, body: errorResponseSchema.parse({ error: 'not_found', message: '月卡不存在' }) };
      }
      const renewedOn = parsed.data.renewedOn ?? localToday(existing.timezone, nowMs);
      const result = await deps.renewSubscription(
        id,
        { ...parsed.data, renewedOn },
        { userId: DEFAULT_USER_ID, now: nowMs },
      );
      if (!result) {
        return { statusCode: 404, body: errorResponseSchema.parse({ error: 'not_found', message: '月卡不存在' }) };
      }
      const timeZone = result.subscription.timezone;
      return {
        statusCode: 200,
        body: renewalResponseSchema.parse({
          subscription: toSubscriptionDto(result.subscription, nowMs),
          renewal: toRenewalDto(result.renewal, timeZone),
        }),
      };
    }));

  // 续费历史（read）：不存在 → 404
  app.get('/api/v1/subscriptions/:id/renewals', { preHandler: [requireScope('read')] }, async (request, reply) => {
    const id = parseId((request.params as Record<string, unknown>).id);
    if (id == null) {
      return validationFailed(reply, [{ path: ['id'], message: 'id 必须是正整数' }]);
    }
    if (!deps.getSubscription || !deps.listRenewals) {
      return dependencyUnavailable(reply, '月卡仓库尚未接入');
    }
    try {
      const existing = await deps.getSubscription(id, { userId: DEFAULT_USER_ID });
      if (!existing) return notFound(reply);
      const items = await deps.listRenewals(id);
      return reply.code(200).send(renewalListResponseSchema.parse({
        items: items.map((item) => toRenewalDto(item, existing.timezone)),
      }));
    } catch (error) {
      request.log.error(error);
      return dependencyUnavailable(reply, '数据库暂时不可用');
    }
  });
}