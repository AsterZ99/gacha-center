// 游戏关注偏好路由（M3.4 后续）：GET /api/v1/preferences、PUT /api/v1/preferences。
// 写接口 scope=write + Idempotency-Key；偏好本身按单用户 'me' 保存。
import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  errorResponseSchema, formatRfc3339, gamePreferencesDtoSchema, gamePreferencesPutSchema,
  type GamePreferencesDto,
} from '@gacha-center/shared';
import { requireScope } from '../auth.ts';
import { withIdempotency, type IdempotencyStore } from '../idempotency.ts';
import { validationIssues } from '../validation.ts';

const DEFAULT_USER = 'me';
const DISPLAY_TZ = 'Asia/Shanghai';

export interface GamePreferencesRecord {
  followedServerIds: string[];
  syncScope: 'all' | 'followed';
  showForeignServers: boolean;
  onboardingDone: boolean;
  sourceToggles: Record<string, boolean>;
  updatedAt: number | null;
  version?: number | null;
}

export interface PreferencesRouteDeps {
  getPreferences?: (userId: string) => Promise<GamePreferencesRecord>;
  putPreferences?: (input: {
    userId: string; followedServerIds: string[]; syncScope?: 'all' | 'followed'; showForeignServers: boolean; onboardingDone: boolean;
    sourceToggles?: Record<string, boolean>;
    expectedVersion?: number | null;
  }) => Promise<GamePreferencesRecord>;
  idempotency?: IdempotencyStore;
  now?: () => number;
}

const errorBody = (error: string, message: string, details?: unknown) =>
  errorResponseSchema.parse(details === undefined ? { error, message } : { error, message, details });

function validationFailed(reply: FastifyReply, message: string, details?: unknown): FastifyReply {
  return reply.code(400).send(errorBody('validation_failed', message, details));
}
function dependencyUnavailable(reply: FastifyReply, message = '数据库暂时不可用'): FastifyReply {
  return reply.code(503).send(errorBody('dependency_unavailable', message));
}

export function toPreferencesDto(row: GamePreferencesRecord): GamePreferencesDto {
  return gamePreferencesDtoSchema.parse({
    followedServerIds: row.followedServerIds,
    syncScope: row.syncScope,
    showForeignServers: row.showForeignServers,
    onboardingDone: row.onboardingDone,
    sourceToggles: row.sourceToggles ?? {},
    updatedAt: row.updatedAt == null ? null : formatRfc3339(new Date(row.updatedAt), DISPLAY_TZ),
    version: row.version ?? null,
  });
}

export function registerPreferencesRoutes(app: FastifyInstance, deps: PreferencesRouteDeps): void {
  const getPreferences = deps.getPreferences;
  const putPreferences = deps.putPreferences;

  if (getPreferences) {
    app.get('/api/v1/preferences', { preHandler: [requireScope('read')] }, async (request, reply) => {
      try {
        return reply.code(200).send(toPreferencesDto(await getPreferences(DEFAULT_USER)));
      } catch (error) {
        request.log.error(error);
        return dependencyUnavailable(reply);
      }
    });
  }

  if (putPreferences) {
    app.put('/api/v1/preferences', { preHandler: [requireScope('write')] }, async (request, reply) => {
      const parsed = gamePreferencesPutSchema.safeParse(request.body);
      if (!parsed.success) return validationFailed(reply, '请求体不合法', validationIssues(parsed.error.issues));
      const body = parsed.data;
      return withIdempotency(request, reply, deps.idempotency, async () => {
        try {
          const row = await putPreferences({
            userId: DEFAULT_USER,
            followedServerIds: body.followedServerIds,
            ...(body.syncScope !== undefined ? { syncScope: body.syncScope } : {}),
            showForeignServers: body.showForeignServers,
            onboardingDone: body.onboardingDone ?? true,
            ...(body.sourceToggles !== undefined ? { sourceToggles: body.sourceToggles } : {}),
            ...(body.expectedVersion !== undefined ? { expectedVersion: body.expectedVersion } : {}),
          });
          return { statusCode: 200, body: toPreferencesDto(row) };
        } catch (error) {
          if (error instanceof Error && error.name === 'PreferencesConflictError') {
            return {
              statusCode: 409,
              body: errorBody('preferences_conflict', '偏好已被其他设备修改，请刷新后重试', {
                currentVersion: (error as Error & { currentVersion?: number | null }).currentVersion ?? null,
              }),
            };
          }
          if (error instanceof Error && error.name === 'UnknownGameServerError') {
            const missing = (error as Error & { serverIds?: string[] }).serverIds ?? [];
            return {
              statusCode: 400,
              body: errorBody('unknown_game_server', '关注列表包含不存在的区服', { serverIds: missing }),
            };
          }
          request.log.error(error);
          return { statusCode: 503, body: errorBody('dependency_unavailable', '数据库暂时不可用') };
        }
      });
    });
  }
}
