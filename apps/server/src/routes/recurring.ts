// 周期任务 API：服务端规则 + 多设备本期完成状态。
import type { FastifyInstance } from 'fastify';
import {
  errorResponseSchema, formatRfc3339, recurringCompletionPutSchema,
  recurringCompletionResponseSchema, recurringResponseSchema,
  type RecurringCompletionResponse, type RecurringResponse, type RecurringTaskDto,
} from '@gacha-center/shared';
import { requireScope } from '../auth.ts';
import { withIdempotency, type IdempotencyStore } from '../idempotency.ts';
import { validationIssues } from '../validation.ts';

export interface RecurringRouteDeps {
  listRecurring?: (now: number) => Promise<RecurringTaskDto[]>;
  setCompletion?: (input: { taskId: string; periodStart: number; completed: boolean; now: number }) => Promise<RecurringCompletionResponse>;
  now?: () => number;
  idempotency?: IdempotencyStore;
}

const errorBody = (error: string, message: string, details?: unknown) =>
  errorResponseSchema.parse(details === undefined ? { error, message } : { error, message, details });
const DISPLAY_TZ = 'Asia/Shanghai';
const rfc = (ms: number): string => formatRfc3339(new Date(ms), DISPLAY_TZ);

export function registerRecurringRoutes(app: FastifyInstance, deps: RecurringRouteDeps): void {
  const now = deps.now ?? (() => Date.now());
  if (deps.listRecurring) {
    app.get('/api/v1/recurring', { preHandler: [requireScope('read')] }, async () => {
      const nowMs = now();
      return recurringResponseSchema.parse({
        generatedAt: rfc(nowMs),
        items: await deps.listRecurring!(nowMs),
      });
    });
  }

  if (deps.setCompletion) {
    app.put('/api/v1/recurring/:taskId/completion', { preHandler: [requireScope('write')] }, async (request, reply) => {
      const taskId = String((request.params as { taskId?: string }).taskId ?? '');
      if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(taskId)) {
        return reply.code(400).send(errorBody('validation_failed', 'taskId 非法'));
      }
      const parsed = recurringCompletionPutSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send(errorBody('validation_failed', '完成参数不合法', validationIssues(parsed.error.issues)));
      }
      const periodMs = Date.parse(parsed.data.periodStart);
      if (!Number.isFinite(periodMs)) {
        return reply.code(400).send(errorBody('validation_failed', 'periodStart 非法'));
      }
      return withIdempotency(request, reply, deps.idempotency, async () => {
        try {
          const dto = await deps.setCompletion!({
            taskId, periodStart: periodMs, completed: parsed.data.completed, now: now(),
          });
          return { statusCode: 200, body: recurringCompletionResponseSchema.parse(dto) };
        } catch (e) {
          const code = (e as { code?: string }).code;
          if (code === 'recurring_task_not_found' || code === 'period_mismatch') {
            return { statusCode: 404, body: errorBody(code, code === 'period_mismatch' ? '不是当前周期' : '周期任务不存在') };
          }
          request.log.error(e);
          return { statusCode: 503, body: errorBody('dependency_unavailable', '数据库暂时不可用') };
        }
      });
    });
  }
}

export type { RecurringResponse };
