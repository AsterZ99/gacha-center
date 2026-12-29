// 运维路由：/health（公开、脱敏）、/api/v1/capabilities（公开发现）、/health/detailed（read）
import type { FastifyInstance } from 'fastify';
import {
  API_VERSION, APP_NAME, PROJECT_VERSION,
  capabilitiesResponseSchema, formatRfc3339, healthDetailedSchema, healthReadySchema, healthResponseSchema,
  errorResponseSchema,
} from '@gacha-center/shared';
import { requireScope } from '../auth.ts';

export interface HealthRouteDeps {
  version?: string;
  now?: () => number;
  /** 提供 = 注册 /health/detailed；未提供 = 该端点 503（M1 形态） */
  detailed?: () => Promise<unknown>;
  /** 提供 = /health/ready 做 DB 就绪探测；未提供 = not_ready */
  healthReady?: () => Promise<boolean>;
  /** 能力发现里的端点清单（由 app 汇总各模块） */
  endpoints?: Array<{ method: string; path: string; description: string }>;
  /** 特性开关（由 app 按实际注册的模块给出） */
  features?: { readOnly?: boolean; events?: boolean; reminders?: boolean };
}

const DEFAULT_ENDPOINTS = [
  { method: 'GET', path: '/health', description: '进程健康（不查库）' },
  { method: 'GET', path: '/health/ready', description: '就绪探针（探测数据库）' },
  { method: 'GET', path: '/api/v1/capabilities', description: '能力发现' },
  { method: 'GET', path: '/api/v1/events', description: '活动/卡池区间查询（只读）' },
];

export function registerHealthRoutes(app: FastifyInstance, deps: HealthRouteDeps): void {
  const version = deps.version ?? PROJECT_VERSION;
  const now = deps.now ?? (() => Date.now());

  // 只报状态：**不得**出现库名 / 主机 / 账号（ADR-002 / ADR-015）
  app.get('/health', { config: { public: true } }, async () =>
    healthResponseSchema.parse({ status: 'ok', app: APP_NAME, version }));

  // 就绪探针：供 Compose/systemd 使用。进程存活但 DB 断开时必须 503，避免"假健康"。
  app.get('/health/ready', { config: { public: true } }, async (_request, reply) => {
    if (!deps.healthReady) {
      return reply.code(503).send(healthReadySchema.parse({ status: 'not_ready', db: 'unknown' }));
    }
    try {
      const ok = await deps.healthReady();
      if (!ok) return reply.code(503).send(healthReadySchema.parse({ status: 'not_ready', db: 'unavailable' }));
      return healthReadySchema.parse({ status: 'ready', db: 'ok' });
    } catch {
      return reply.code(503).send(healthReadySchema.parse({ status: 'not_ready', db: 'unavailable' }));
    }
  });

  app.get('/api/v1/capabilities', { config: { public: true } }, async () =>
    capabilitiesResponseSchema.parse({
      apiVersion: API_VERSION,
      app: APP_NAME,
      version,
      features: {
        readOnly: deps.features?.readOnly ?? false,
        events: deps.features?.events ?? true,
        reminders: deps.features?.reminders ?? false,
        digest: false,
        auth: true,
      },
      endpoints: deps.endpoints?.length ? deps.endpoints : DEFAULT_ENDPOINTS,
    }));

  app.get('/health/detailed', { preHandler: [requireScope('read')] }, async (_request, reply) => {
    if (!deps.detailed) {
      return reply.code(503).send(errorResponseSchema.parse({
        error: 'dependency_unavailable', message: 'detailed 健康检查尚未接入',
      }));
    }
    const b = await deps.detailed() as {
      status: 'ok' | 'degraded'; db: 'ok' | 'unavailable';
      sync: {
        lastRunAt: number | null; lastStatus: 'running' | 'ok' | 'partial' | 'failed' | 'skipped' | 'none'; lastOkAt: number | null;
        scheduler?: { enabled: boolean; intervalMinutes: number; startedAt: number | null; lastTickAt: number | null; syncing: boolean; syncStartedAt: number | null };
      };
      counts: { events: number; staleEvents: number; needsReview: number; pendingReminders: number };
    };
    const rfc = (ms: number | null): string | null => (ms == null ? null : formatRfc3339(new Date(ms), 'Asia/Shanghai'));
    return healthDetailedSchema.parse({
      status: b.status,
      db: b.db,
      sync: {
        lastRunAt: rfc(b.sync.lastRunAt), lastStatus: b.sync.lastStatus, lastOkAt: rfc(b.sync.lastOkAt),
        scheduler: {
          enabled: b.sync.scheduler?.enabled ?? false,
          intervalMinutes: b.sync.scheduler?.intervalMinutes ?? 0,
          startedAt: rfc(b.sync.scheduler?.startedAt ?? null),
          lastTickAt: rfc(b.sync.scheduler?.lastTickAt ?? null),
          syncing: b.sync.scheduler?.syncing ?? false,
          syncStartedAt: rfc(b.sync.scheduler?.syncStartedAt ?? null),
        },
      },
      counts: b.counts,
      generatedAt: formatRfc3339(new Date(now()), 'Asia/Shanghai'),
    });
  });
}

