// 提醒路由：规则、领取（/reminders/due）、回执（/reminders/:id/ack）
import type { FastifyInstance } from 'fastify';
import {
  ackBodySchema, ackResponseSchema, dueQuerySchema, dueResponseSchema, errorResponseSchema,
  formatRfc3339, reminderItemSchema, reminderRuleDtoSchema, reminderRulesResponseSchema,
  upcomingRemindersQuerySchema, upcomingRemindersResponseSchema,
} from '@gacha-center/shared';
import type { AckOutcome, ReminderOccurrenceRow, ReminderRuleRow, UpcomingReminderRow } from '@gacha-center/database';
import { requireScope } from '../auth.ts';
import type { IdempotencyStore } from '../idempotency.ts';
import { validationIssues } from '../validation.ts';

export interface RemindersRouteDeps {
  listRules?: () => Promise<ReminderRuleRow[]>;
  claimDue?: (input: { channel?: string; limit: number; now: number }) => Promise<Array<ReminderOccurrenceRow & { title: string; message: string }>>;
  ack?: (input: { id: number; claimToken: string; result: 'sent' | 'failed' | 'skipped'; providerMsgId?: string; error?: string; now: number }) => Promise<AckOutcome>;
  /** 只读「应提醒事项」：不领取、不改变租约（M5 Agent 读路径） */
  upcoming?: (input: { channel?: string; windowHours: number; offset: number; limit: number; now: number }) => Promise<UpcomingReminderRow[]>;
  countUpcoming?: (input: { channel?: string; windowHours: number; now: number }) => Promise<number>;
  now?: () => number;
  /** 由 app 注入；ack 本身以 claimToken 幂等，不使用 Idempotency-Key */
  idempotency?: IdempotencyStore;
}

const rfc = (ms: number | null | undefined, tz = 'Asia/Shanghai'): string | null =>
  ms == null ? null : formatRfc3339(new Date(ms), tz);

export function registerReminderRoutes(app: FastifyInstance, deps: RemindersRouteDeps): void {
  const now = deps.now ?? (() => Date.now());

  if (deps.listRules) {
    app.get('/api/v1/reminder-rules', { preHandler: [requireScope('read')] }, async () =>
      reminderRulesResponseSchema.parse({
        items: (await deps.listRules!()).map((r) => reminderRuleDtoSchema.parse({
          id: r.id,
          scope: 'global',
          gameServerId: null,
          subscriptionId: null,
          kind: r.kind,
          offsetsMinutes: r.offsetsMinutes,
          channels: r.channels,
          minPriority: r.minPriority,
          enabled: r.enabled,
          updatedAt: rfc(now()) ?? new Date(now()).toISOString(),
        })),
      }));
  }

  if (deps.claimDue) {
    app.get('/api/v1/reminders/due', { preHandler: [requireScope('reminders')] }, async (request, reply) => {
      const parsed = dueQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return reply.code(400).send(errorResponseSchema.parse({
          error: 'validation_failed', message: '查询参数不合法', details: validationIssues(parsed.error.issues),
        }));
      }
      const nowMs = now();
      const items = await deps.claimDue!({ channel: parsed.data.channel, limit: parsed.data.limit, now: nowMs });
      return dueResponseSchema.parse({
        generatedAt: rfc(nowMs)!,
        items: items.map((item) => reminderItemSchema.parse({
          occurrenceId: item.id,
          targetType: item.targetType,
          targetId: item.targetId,
          stageKey: item.stageKey,
          channel: item.channel,
          priority: item.priority,
          dueAt: rfc(item.dueAt)!,
          claimToken: item.claimToken ?? '',
          title: item.title,
          message: item.message,
        })),
      });
    });
  }

  if (deps.upcoming) {
    app.get('/api/v1/reminders/upcoming', { preHandler: [requireScope('read')] }, async (request, reply) => {
      const parsed = upcomingRemindersQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return reply.code(400).send(errorResponseSchema.parse({
          error: 'validation_failed', message: '查询参数不合法', details: validationIssues(parsed.error.issues),
        }));
      }
      const nowMs = now();
      const filters = { channel: parsed.data.channel, windowHours: parsed.data.windowHours, now: nowMs };
      const items = await deps.upcoming!({ ...filters, offset: parsed.data.offset, limit: parsed.data.limit });
      const total = deps.countUpcoming ? await deps.countUpcoming(filters) : items.length;
      return upcomingRemindersResponseSchema.parse({
        generatedAt: rfc(nowMs)!,
        windowHours: parsed.data.windowHours,
        total,
        hasMore: total > parsed.data.offset + items.length,
        nextCursor: total > parsed.data.offset + items.length ? String(parsed.data.offset + items.length) : null,
        items: items.map((item) => ({
          occurrenceId: item.occurrenceId,
          targetType: item.targetType,
          targetId: item.targetId,
          gameServerId: item.gameServerId,
          eventId: item.eventId,
          subscriptionId: item.subscriptionId,
          taskId: item.taskId,
          channel: item.channel,
          stageKey: item.stageKey,
          status: item.status,
          priority: item.priority,
          dueAt: rfc(item.dueAt)!,
          title: item.title,
          message: item.message,
        })),
      });
    });
  }

  if (deps.ack) {
    app.post('/api/v1/reminders/:id/ack', { preHandler: [requireScope('reminders')] }, async (request, reply) => {
      const id = Number((request.params as { id: string }).id);
      if (!Number.isInteger(id) || id <= 0) {
        return reply.code(400).send(errorResponseSchema.parse({ error: 'validation_failed', message: 'occurrenceId 非法' }));
      }
      const parsed = ackBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send(errorResponseSchema.parse({
          error: 'validation_failed', message: '回执参数不合法', details: validationIssues(parsed.error.issues),
        }));
      }
      const nowMs = now();
      const outcome = await deps.ack!({
        id, claimToken: parsed.data.claimToken, result: parsed.data.result,
        providerMsgId: parsed.data.providerMsgId, error: parsed.data.error, now: nowMs,
      });
      if (outcome.kind === 'not_found') {
        return reply.code(404).send(errorResponseSchema.parse({ error: 'not_found', message: '提醒实例不存在' }));
      }
      if (outcome.kind === 'conflict') {
        return reply.code(409).send({
          error: 'claim_conflict',
          message: '该提醒已被处理或 token 不匹配（不要重试发送，先重新领取）',
          claimedUntil: rfc(outcome.claimedUntil),
        });
      }
      if (outcome.kind === 'claim_expired') {
        return reply.code(409).send({
          error: 'claim_expired', message: '领取租约已过期，请重新领取', claimedUntil: rfc(outcome.claimedUntil),
        });
      }
      return ackResponseSchema.parse({
        occurrenceId: id,
        status: outcome.status,
        attempts: outcome.attempts,
        sentAt: rfc(outcome.sentAt),
      });
    });
  }
}