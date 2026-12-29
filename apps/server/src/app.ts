// Fastify 应用装配：可注入仓库/鉴权/幂等存储 ⇒ 单测用 fastify.inject 全跑，不需要真库。
import Fastify, { type FastifyInstance } from 'fastify';
import { PROJECT_VERSION, errorResponseSchema } from '@gacha-center/shared';
import type { EventListRow, ListEventsOptions } from '@gacha-center/database';
import { createAuthHook, type TokenVerifier } from './auth.ts';
import { buildOpenApi } from './openapi.ts';
import { registerHealthRoutes, type HealthRouteDeps } from './routes/health.ts';
import { registerEventRoutes } from './routes/events.ts';
import { registerGamesRoutes, type GamesRouteDeps } from './routes/games.ts';
import { registerProgressRoutes, type ProgressRouteDeps } from './routes/progress.ts';
import { registerSubscriptionRoutes, type SubscriptionsRouteDeps } from './routes/subscriptions.ts';
import { registerReminderRoutes, type RemindersRouteDeps } from './routes/reminders.ts';
import { registerOpsRoutes, type OpsRouteDeps } from './routes/ops.ts';
import { registerCandidateRoutes, type CandidateRouteDeps } from './routes/candidates.ts';
import { registerPreferencesRoutes, type PreferencesRouteDeps } from './routes/preferences.ts';
import { registerRecurringRoutes, type RecurringRouteDeps } from './routes/recurring.ts';
import { registerSetupRoutes } from './routes/setup.ts';
import { registerPluginsRoutes, type PluginsRouteDeps } from './routes/plugins.ts';
import { registerPluginAssetRoutes, type PluginAssetRouteDeps } from './routes/plugin-assets.ts';
import type { SetupService } from './setup.ts';
import { registerStatic } from './static.ts';
import type { IdempotencyStore } from './idempotency.ts';

export interface AppDeps {
  /** 只读事件仓库；缺省 = 未接库（返回 503，避免假数据） */
  listEvents?: (options: ListEventsOptions) => Promise<EventListRow[]>;
  countEvents?: (options: ListEventsOptions) => Promise<number>;
  now?: () => number;
  version?: string;
  /** Bearer 校验；缺省 = 一律拒绝（除 public 路由） */
  authVerify?: TokenVerifier;
  /** /health/detailed 数据源 */
  healthDetailed?: () => Promise<unknown>;
  /** /health/ready 的 DB 探测（由 index 注入 pingDb） */
  healthReady?: () => Promise<boolean>;
  /** 能力发现里的端点清单 */
  capabilitiesEndpoints?: HealthRouteDeps['endpoints'];
  /** 写接口幂等存储；缺省 = 不启用幂等（仅测试/只读形态） */
  idempotency?: IdempotencyStore;
  games?: GamesRouteDeps;
  progress?: ProgressRouteDeps;
  subscriptions?: SubscriptionsRouteDeps;
  reminders?: RemindersRouteDeps;
  ops?: OpsRouteDeps;
  candidates?: CandidateRouteDeps;
  preferences?: PreferencesRouteDeps;
  recurring?: RecurringRouteDeps;
  /** 首次设置服务；提供 = 注册 /api/v1/setup/{status,complete}（公开路由，缺省不注册） */
  setup?: SetupService;
  /** 插件目录（P3）；提供 = 注册 /api/v1/plugins（缺省不注册，旧测试不受影响） */
  plugins?: PluginsRouteDeps;
  /** P9 插件包主题资源解析器；提供 = 注册 /api/v1/plugin-assets/:pluginId/*（public） */
  pluginAssets?: PluginAssetRouteDeps['resolve'];
  /** 前端构建产物目录；设置后由 Fastify 同源提供静态页与 SPA 回退（单镜像模式）。缺省 = 不启用 */
  staticDir?: string;
}

export function createApp(deps: AppDeps = {}): FastifyInstance {
  const app = Fastify({ logger: false });
  const now = deps.now ?? (() => Date.now());
  const version = deps.version ?? PROJECT_VERSION;

  app.addHook('onRequest', createAuthHook(deps.authVerify ?? (async () => null)));

  app.get('/openapi.json', { config: { public: true } }, async () => buildOpenApi());

  registerHealthRoutes(app, {
    version, now,
    detailed: deps.healthDetailed,
    healthReady: deps.healthReady,
    endpoints: deps.capabilitiesEndpoints,
    features: { readOnly: false, events: true, reminders: Boolean(deps.reminders) },
  });
  registerEventRoutes(app, { listEvents: deps.listEvents, countEvents: deps.countEvents, now });
  if (deps.games) registerGamesRoutes(app, { ...deps.games, now: deps.games.now ?? now });
  const idempotency = deps.idempotency;
  if (deps.progress) registerProgressRoutes(app, { ...deps.progress, idempotency, now: deps.progress.now ?? now } as Parameters<typeof registerProgressRoutes>[1]);
  if (deps.subscriptions) registerSubscriptionRoutes(app, { ...deps.subscriptions, idempotency, now: deps.subscriptions.now ?? now } as Parameters<typeof registerSubscriptionRoutes>[1]);
  if (deps.reminders) registerReminderRoutes(app, { ...deps.reminders, idempotency });
  if (deps.ops) registerOpsRoutes(app, deps.ops);
  if (deps.candidates) registerCandidateRoutes(app, { ...deps.candidates, idempotency, now: deps.candidates.now ?? now });
  if (deps.preferences) registerPreferencesRoutes(app, { ...deps.preferences, idempotency, now: deps.preferences.now ?? now });
  if (deps.recurring) registerRecurringRoutes(app, { ...deps.recurring, idempotency, now: deps.recurring.now ?? now });
  if (deps.setup) registerSetupRoutes(app, { setup: deps.setup });
  if (deps.plugins) registerPluginsRoutes(app, deps.plugins);
  if (deps.pluginAssets) registerPluginAssetRoutes(app, { resolve: deps.pluginAssets });

  // 静态资源/SPA 回退必须在所有 API 路由之后注册（通配兜底不影响已注册路由）。
  if (deps.staticDir) registerStatic(app, { distDir: deps.staticDir });

  app.setErrorHandler((error, request, reply) => {
    request.log.error(error);
    // Fastify 自身的客户端错误（如 JSON content-type 但空 body、payload 过大、非法 JSON）应保留 4xx，
    // 不能一律 500（否则客户端无法区分"请求有问题"与"服务端故障"）。
    const statusCode = Number((error as { statusCode?: number }).statusCode ?? 500);
    if (statusCode >= 400 && statusCode < 500) {
      return reply.code(statusCode).send(errorResponseSchema.parse({
        error: statusCode === 413 ? 'payload_too_large' : 'validation_failed',
        message: (error as Error).message,
      }));
    }
    reply.code(500).send(errorResponseSchema.parse({ error: 'internal_error', message: '内部错误' }));
  });

  return app;
}
