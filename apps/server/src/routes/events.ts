// 只读日历路由：GET /api/v1/events（scope: read）
import type { FastifyInstance } from 'fastify';
import {
  errorResponseSchema, eventsQuerySchema, eventsResponseSchema, formatRfc3339,
} from '@gacha-center/shared';
import type { EventListRow, ListEventsOptions } from '@gacha-center/database';
import { requireScope } from '../auth.ts';
import { toEventDto } from '../dto.ts';
import { validationIssues } from '../validation.ts';

export interface EventsRouteDeps {
  listEvents?: (options: ListEventsOptions) => Promise<EventListRow[]>;
  countEvents?: (options: ListEventsOptions) => Promise<number>;
  now?: () => number;
}

const asArray = (v: unknown): string[] | undefined => {
  if (v == null || v === '') return undefined;
  return Array.isArray(v) ? v.map(String) : [String(v)];
};

export function registerEventRoutes(app: FastifyInstance, deps: EventsRouteDeps): void {
  const now = deps.now ?? (() => Date.now());

  app.get('/api/v1/events', { preHandler: [requireScope('read')] }, async (request, reply) => {
    const parsed = eventsQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send(errorResponseSchema.parse({
        error: 'validation_failed', message: '查询参数不合法', details: validationIssues(parsed.error.issues),
      }));
    }
    if (!deps.listEvents) {
      return reply.code(503).send(errorResponseSchema.parse({
        error: 'dependency_unavailable', message: '事件仓库尚未接入',
      }));
    }
    const q = parsed.data;
    try {
      const filters: ListEventsOptions = {
        gameServerIds: asArray(q.gameServerId),
        kinds: asArray(q.kind),
        statuses: asArray(q.status),
        from: q.from ? Date.parse(q.from) : undefined,
        to: q.to ? Date.parse(q.to) : undefined,
        endsFrom: q.endsFrom ? Date.parse(q.endsFrom) : undefined,
        endsTo: q.endsTo ? Date.parse(q.endsTo) : undefined,
        includeStale: q.includeStale,
        includeNeedsReview: q.includeNeedsReview,
        offset: q.offset,
      };
      const rows = await deps.listEvents({ ...filters, limit: q.limit });
      const nowMs = now();
      const total = deps.countEvents ? await deps.countEvents(filters) : rows.length;
      const nextOffset = q.offset + rows.length;
      return eventsResponseSchema.parse({
        generatedAt: formatRfc3339(new Date(nowMs), 'Asia/Shanghai'),
        total,
        hasMore: total > nextOffset,
        nextCursor: total > nextOffset ? String(nextOffset) : null,
        items: rows.map((row) => toEventDto(row, nowMs)),
      });
    } catch (e) {
      request.log.error(e);
      return reply.code(503).send(errorResponseSchema.parse({
        error: 'dependency_unavailable', message: '数据库暂时不可用',
      }));
    }
  });
}