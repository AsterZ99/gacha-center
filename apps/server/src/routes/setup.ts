// 首次设置路由（D4）：GET /api/v1/setup/status、POST /api/v1/setup/complete（均公开）。
//
// 公开但不匿名可写：complete 必须携带一次性设置口令（由 setup 服务校验），完成后入口关闭。
// 契约以 packages/shared/src/setup.ts 的 zod schema 为唯一真源（AGENTS §5）。
import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  errorResponseSchema, setupCompleteRequestSchema, setupCompleteResponseSchema, setupStatusResponseSchema,
} from '@gacha-center/shared';
import { SetupError, type SetupService } from '../setup.ts';
import { validationIssues } from '../validation.ts';

export interface SetupRouteDeps {
  setup: SetupService;
}

function errorBody(error: string, message: string, details?: unknown) {
  return errorResponseSchema.parse(details === undefined ? { error, message } : { error, message, details });
}

export function registerSetupRoutes(app: FastifyInstance, deps: SetupRouteDeps): void {
  app.get('/api/v1/setup/status', { config: { public: true } }, async (_request, reply) => {
    const status = await deps.setup.status();
    return reply.code(200).send(setupStatusResponseSchema.parse(status));
  });

  app.post('/api/v1/setup/complete', { config: { public: true } }, async (request, reply: FastifyReply) => {
    const parsed = setupCompleteRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(errorBody('validation_failed', '请求体不合法', validationIssues(parsed.error.issues)));
    }
    try {
      const result = await deps.setup.complete(parsed.data);
      return reply.code(200).send(setupCompleteResponseSchema.parse(result));
    } catch (error) {
      if (error instanceof SetupError) {
        return reply.code(error.statusCode).send(errorBody(error.code, error.message));
      }
      request.log.error(error);
      return reply.code(500).send(errorBody('internal_error', '内部错误'));
    }
  });
}
