// 个人进度路由（M2）：GET /api/v1/todos、POST/DELETE /api/v1/events/:id/progress
//
// 契约（docs/api.md §2.3 + packages/shared/src/m2.ts，zod 是唯一真源）：
//   · GET    /api/v1/todos                   scope read  → todoResponseSchema（事件 DTO + progress）
//   · POST   /api/v1/events/:id/progress     scope write → progressDtoSchema（支持 Idempotency-Key）
//   · DELETE /api/v1/events/:id/progress     scope write → {eventId, deleted}
//   · 事件不存在 → 404 not_found；:id 非正整数 → 400 validation_failed
//
// 边界：本模块**不写 SQL**（AGENTS §4），只通过 deps 里注入的仓库函数访问数据库。
// 缺省某个仓库函数 ⇒ 不注册依赖它的路由（保持 M1 行为可测，不返回假数据）。
import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  errorResponseSchema, formatRfc3339, progressDtoSchema, progressUpsertSchema,
  todoQuerySchema, todoResponseSchema, type ProgressDto, type ProgressStatus,
} from '@gacha-center/shared';
import type { EventListRow } from '@gacha-center/database';
import { requireScope } from '../auth.ts';
import { toEventDto } from '../dto.ts';
import { withIdempotency, type IdempotencyStore } from '../idempotency.ts';
import { validationIssues } from '../validation.ts';

/** 无行级时区的个人数据统一按服务端展示时区输出（与 generatedAt 一致）。 */
const DISPLAY_TZ = 'Asia/Shanghai';
const DEFAULT_USER = 'me';

/** 进度行形状（仓库返回 epoch ms；本模块只做映射，不依赖 database 包内部类型）。 */
export interface ProgressRowLike {
  eventId: number;
  status: string;
  completedAt: number | null;
  rewardClaimedAt: number | null;
  note: string | null;
  updatedAt: number;
}

/** 待办行 = 事件行 + 个人进度（无进度行 = null）。 */
export type TodoRowLike = EventListRow & { progress: ProgressRowLike | null };

export interface ProgressKey {
  userId: string;
  eventId: number;
}

export interface UpsertProgressRouteInput extends ProgressKey {
  status: string;
  note?: string | null;
}

export interface ListTodosRouteInput {
  userId: string;
  /** 缺省（undefined）⇒ 仓库用默认未完成两态 */
  statuses?: string[];
  gameServerIds?: string[];
  includeNeedsReview?: boolean;
  offset?: number;
  limit: number;
}

export interface ProgressRouteDeps {
  upsertProgress?: (input: UpsertProgressRouteInput) => Promise<ProgressRowLike>;
  getProgress?: (input: ProgressKey) => Promise<ProgressRowLike | null>;
  deleteProgress?: (input: ProgressKey) => Promise<boolean>;
  listTodos?: (input: ListTodosRouteInput) => Promise<TodoRowLike[]>;
  countTodos?: (input: Omit<ListTodosRouteInput, 'limit'>) => Promise<number>;
  eventExists?: (eventId: number) => Promise<boolean>;
  /** 写接口幂等存储；缺省 = 不启用幂等（仅测试/只读形态） */
  idempotency?: IdempotencyStore;
  now?: () => number;
}

const errorBody = (error: string, message: string, details?: unknown) =>
  errorResponseSchema.parse(details === undefined ? { error, message } : { error, message, details });

const validationFailed = (reply: FastifyReply, message: string, details?: unknown): FastifyReply =>
  reply.code(400).send(errorBody('validation_failed', message, details));

const dependencyUnavailable = (reply: FastifyReply, message = '数据库暂时不可用'): FastifyReply =>
  reply.code(503).send(errorBody('dependency_unavailable', message));

const notFound = (reply: FastifyReply): FastifyReply =>
  reply.code(404).send(errorBody('not_found', '事件不存在'));

/** :id 必须是正整数（不接受 0 / 负数 / 小数 / 科学计数 / 前导零）。 */
const POSITIVE_INT = /^[1-9]\d*$/;
function parseEventId(raw: unknown): number | null {
  if (typeof raw !== 'string' || !POSITIVE_INT.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

const asArray = (v: unknown): string[] | undefined => {
  if (v == null || v === '') return undefined;
  return Array.isArray(v) ? v.map(String) : [String(v)];
};

export function toProgressDto(row: ProgressRowLike): ProgressDto {
  const format = (ms: number | null): string | null => (ms == null ? null : formatRfc3339(new Date(ms), DISPLAY_TZ));
  return {
    eventId: row.eventId,
    status: row.status as ProgressStatus,
    completedAt: format(row.completedAt),
    rewardClaimedAt: format(row.rewardClaimedAt),
    note: row.note,
    updatedAt: formatRfc3339(new Date(row.updatedAt), DISPLAY_TZ),
  };
}

export function registerProgressRoutes(app: FastifyInstance, deps: ProgressRouteDeps): void {
  const now = deps.now ?? (() => Date.now());
  const listTodos = deps.listTodos;
  const upsertProgress = deps.upsertProgress;
  const deleteProgress = deps.deleteProgress;
  const eventExists = deps.eventExists;

  // ───────────────────────── GET /api/v1/todos（scope: read） ─────────────────────────
  if (listTodos) {
    app.get('/api/v1/todos', { preHandler: [requireScope('read')] }, async (request, reply) => {
      const parsed = todoQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return validationFailed(reply, '查询参数不合法', validationIssues(parsed.error.issues));
      }
      const q = parsed.data;
      try {
        const filters = {
          userId: DEFAULT_USER,
          statuses: asArray(q.status),
          gameServerIds: asArray(q.gameServerId),
          includeNeedsReview: q.includeNeedsReview,
        };
        const rows = await listTodos({ ...filters, offset: q.offset, limit: q.limit });
        const total = deps.countTodos ? await deps.countTodos(filters) : rows.length;
        const nextOffset = q.offset + rows.length;
        const nowMs = now();
        // toEventDto 把 progress 固定为 null（M1 形状）；待办场景再覆盖成真实进度。
        const items = rows.map((row) => ({
          ...toEventDto(row, nowMs),
          progress: row.progress ? toProgressDto(row.progress) : null,
        }));
        return todoResponseSchema.parse({
          generatedAt: formatRfc3339(new Date(nowMs), DISPLAY_TZ),
          total,
          hasMore: total > nextOffset,
          nextCursor: total > nextOffset ? String(nextOffset) : null,
          items,
        });
      } catch (e) {
        request.log.error(e);
        return dependencyUnavailable(reply);
      }
    });
  }

  // ───────────────── POST /api/v1/events/:id/progress（scope: write + 幂等） ─────────────────
  if (upsertProgress && eventExists) {
    app.post('/api/v1/events/:id/progress', { preHandler: [requireScope('write')] }, async (request, reply) => {
      const eventId = parseEventId((request.params as { id?: string }).id);
      if (eventId == null) return validationFailed(reply, '事件 id 必须是正整数');
      const parsed = progressUpsertSchema.safeParse(request.body);
      if (!parsed.success) {
        return validationFailed(reply, '请求体不合法', validationIssues(parsed.error.issues));
      }
      const { status, note } = parsed.data;

      return withIdempotency(request, reply, deps.idempotency, async () => {
        try {
          if (!(await eventExists(eventId))) {
            return { statusCode: 404, body: errorBody('not_found', '事件不存在') };
          }
          const row = await upsertProgress({ userId: DEFAULT_USER, eventId, status, note });
          return { statusCode: 200, body: progressDtoSchema.parse(toProgressDto(row)) };
        } catch (e) {
          request.log.error(e);
          return { statusCode: 503, body: errorBody('dependency_unavailable', '数据库暂时不可用') };
        }
      });
    });
  }

  // ───────────────── DELETE /api/v1/events/:id/progress（scope: write） ─────────────────
  if (deleteProgress && eventExists) {
    app.delete('/api/v1/events/:id/progress', { preHandler: [requireScope('write')] }, async (request, reply) => {
      const eventId = parseEventId((request.params as { id?: string }).id);
      if (eventId == null) return validationFailed(reply, '事件 id 必须是正整数');
      try {
        if (!(await eventExists(eventId))) return notFound(reply);
        const deleted = await deleteProgress({ userId: DEFAULT_USER, eventId });
        return { eventId, deleted };
      } catch (e) {
        request.log.error(e);
        return dependencyUnavailable(reply);
      }
    });
  }
}