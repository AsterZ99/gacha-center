// 运维路由：/ops/sync-status、/ops/reminders/backlog（read scope）
import type { FastifyInstance } from 'fastify';
import {
  formatRfc3339, opsAlertsResponseSchema, reminderBacklogSchema, syncStatusResponseSchema,
} from '@gacha-center/shared';
import type { SourceAlertItem, SyncStatusItem } from '@gacha-center/database';
import { requireScope } from '../auth.ts';

export interface OpsRouteDeps {
  syncStatus?: () => Promise<SyncStatusItem[]>;
  /** 断源告警（连续 failStreak ≥ ALERT_FAIL_STREAK） */
  alerts?: () => Promise<SourceAlertItem[]>;
  reminderBacklog?: () => Promise<{ pending: number; claimed: number; oldestDueAt: number | null }>;
  now?: () => number;
}

const rfc = (ms: number | null | undefined): string | null =>
  ms == null ? null : formatRfc3339(new Date(ms), 'Asia/Shanghai');

/** 连续失败多少轮触发告警（AGENTS §3.7 / M4 台账：连续三轮断源）。 */
export const ALERT_FAIL_STREAK = 3;

export function registerOpsRoutes(app: FastifyInstance, deps: OpsRouteDeps): void {
  const now = deps.now ?? (() => Date.now());

  if (deps.syncStatus) {
    app.get('/api/v1/ops/sync-status', { preHandler: [requireScope('read')] }, async () =>
      syncStatusResponseSchema.parse({
        generatedAt: rfc(now())!,
        items: (await deps.syncStatus!()).map((item) => ({
          sourceId: item.sourceId,
          sourceKey: item.sourceKey,
          gameServerId: item.gameServerId,
          side: item.side,
          inSyncScope: item.inSyncScope,
          lastStatus: item.lastStatus,
          lastCheckedAt: rfc(item.lastCheckedAt),
          failStreak: item.failStreak,
          nomatchStreak: item.nomatchStreak,
          staleEvents: item.staleEvents,
        })),
      }));
  }

  if (deps.alerts) {
    app.get('/api/v1/ops/alerts', { preHandler: [requireScope('read')] }, async () =>
      opsAlertsResponseSchema.parse({
        generatedAt: rfc(now())!,
        threshold: ALERT_FAIL_STREAK,
        items: (await deps.alerts!()).map((item) => ({
          kind: 'source_down',
          gameServerId: item.gameServerId,
          side: item.side,
          failStreak: item.failStreak,
          lastError: item.lastError,
          lastCheckedAt: rfc(item.lastCheckedAt),
          severity: item.failStreak >= ALERT_FAIL_STREAK + 2 ? 'critical' : 'warning',
        })),
      }));
  }

  if (deps.reminderBacklog) {
    app.get('/api/v1/ops/reminders/backlog', { preHandler: [requireScope('read')] }, async () => {
      const b = await deps.reminderBacklog!();
      return reminderBacklogSchema.parse({
        pending: b.pending,
        claimed: b.claimed,
        oldestDueAt: rfc(b.oldestDueAt),
        generatedAt: rfc(now())!,
      });
    });
  }
}