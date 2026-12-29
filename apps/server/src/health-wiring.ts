// 健康接口接线：每次都读取 scheduler.status()，不得把启动瞬间的快照缓存进 API 依赖。
import type { SchedulerStatus } from './scheduler.ts';

export interface DetailedHealthBase {
  status: 'ok' | 'degraded';
  db: 'ok' | 'unavailable';
  sync: {
    lastRunAt: number | null;
    lastStatus: 'running' | 'ok' | 'partial' | 'failed' | 'skipped' | 'none';
    lastOkAt: number | null;
  };
  counts: { events: number; staleEvents: number; needsReview: number; pendingReminders: number };
}

export function createHealthDetailed(
  getHealth: () => Promise<DetailedHealthBase>,
  getSchedulerStatus: () => SchedulerStatus,
) {
  return async (): Promise<DetailedHealthBase & { sync: DetailedHealthBase['sync'] & { scheduler: SchedulerStatus } }> => {
    const health = await getHealth();
    return { ...health, sync: { ...health.sync, scheduler: getSchedulerStatus() } };
  };
}
