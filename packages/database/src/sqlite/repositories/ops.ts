// SQLite 版「运维」仓库 —— 与 MariaDB src/repositories/ops.ts 同名同返回结构
// （类型从 MariaDB 版 `import type` 复用，运行时零依赖）。
//
// 服务 /health/detailed、/api/v1/ops/sync-status、提醒积压与断源告警（AGENTS §5：server 不直写 SQL）。
// 方言差异：时刻列存 UTC ISO8601 文本，`DATE_SUB(UTC_TIMESTAMP(3), INTERVAL ? HOUR)` 改由 JS 先算阈值
// 再绑定；`COALESCE` / 子查询计数与 MariaDB 一致。pingDb 对 SQLite 句柄直接 `SELECT 1`（无网络，无需超时）。
import type { AsyncDatabase } from '../connection.ts';
import { isoToMs, toIso } from '../connection.ts';
import type {
  HealthDetailedData,
  SourceAlertItem,
  SyncActivity,
  SyncStatusItem,
  SyncStatusOptions,
} from '../../repositories/ops.ts';
import { reminderBacklog } from './reminders.ts';

export type { HealthDetailedData, SourceAlertItem, SyncActivity, SyncStatusItem, SyncStatusOptions };

export { reminderBacklog };

export async function getHealthDetailed(db: AsyncDatabase, _userId = 'me'): Promise<HealthDetailedData> {
  try {
    await db.prepare('SELECT 1 AS ok').get();
  } catch {
    return {
      status: 'degraded',
      db: 'unavailable',
      sync: { lastRunAt: null, lastStatus: 'none', lastOkAt: null },
      counts: { events: 0, staleEvents: 0, needsReview: 0, pendingReminders: 0 },
    };
  }
  const lastRun = await db
    .prepare('SELECT status, started_at, finished_at FROM sync_runs ORDER BY id DESC LIMIT 1')
    .get<{ status: string; started_at: string | null; finished_at: string | null }>();
  const lastOk = await db
    .prepare("SELECT finished_at FROM sync_runs WHERE status = 'ok' ORDER BY id DESC LIMIT 1")
    .get<{ finished_at: string | null }>();
  const c = await db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM events) AS events,
         (SELECT COUNT(*) FROM events WHERE is_stale = 1) AS stale,
         (SELECT COUNT(*) FROM events WHERE needs_review = 1) AS review,
         (SELECT COUNT(*) FROM reminder_occurrences WHERE status IN ('pending','failed')) AS pending`,
    )
    .get<Record<string, unknown>>();
  return {
    status: 'ok',
    db: 'ok',
    sync: {
      lastRunAt: isoToMs(lastRun?.started_at),
      lastStatus: (lastRun?.status as HealthDetailedData['sync']['lastStatus']) ?? 'none',
      lastOkAt: isoToMs(lastOk?.finished_at),
    },
    counts: {
      events: Number(c?.events ?? 0),
      staleEvents: Number(c?.stale ?? 0),
      needsReview: Number(c?.review ?? 0),
      pendingReminders: Number(c?.pending ?? 0),
    },
  };
}

/** 启动补跑判断：完成时间用于节流，最近尝试用于防止重启把仍在运行的轮次再抓一遍。 */
export async function getLastSyncActivity(db: AsyncDatabase): Promise<SyncActivity> {
  const row = await db
    .prepare('SELECT started_at, finished_at FROM sync_runs ORDER BY id DESC LIMIT 1')
    .get<{ started_at: string | null; finished_at: string | null }>();
  const completed = await db
    .prepare('SELECT finished_at FROM sync_runs WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT 1')
    .get<{ finished_at: string | null }>();
  return {
    lastCompletedAt: isoToMs(completed?.finished_at),
    lastAttemptAt: isoToMs(row?.started_at),
    lastAttemptFinished: row ? row.finished_at != null : null,
  };
}

/** 旧调用保留，内部与新活动查询同源。 */
export async function getLastCompletedSyncAt(db: AsyncDatabase): Promise<number | null> {
  return (await getLastSyncActivity(db)).lastCompletedAt;
}

/**
 * 逐来源健康；`inSyncScope` 由实际采集目标和来源注册键决定，不能靠 last_checked_at 推断。
 * 候选链路可能创建同区服同侧、但 source_key 非规范来源（如 community-wiki），必须单列排查。
 */
export async function getSyncStatus(db: AsyncDatabase, options: SyncStatusOptions = {}): Promise<SyncStatusItem[]> {
  const rows = await db
    .prepare(
      `SELECT s.id AS source_id, s.source_key, s.game_server_id, s.side,
              COALESCE(h.last_status, 'unknown') AS last_status,
              h.last_checked_at, COALESCE(h.fail_streak, 0) AS fail_streak,
              COALESCE(h.nomatch_streak, 0) AS nomatch_streak,
              (SELECT COUNT(*) FROM events e WHERE e.source_id = s.id AND e.is_stale = 1) AS stale_events
         FROM sources s
         LEFT JOIN source_health h ON h.source_id = s.id
        WHERE s.is_active = 1
        ORDER BY s.game_server_id, s.side, s.source_key, s.id`,
    )
    .all<Record<string, unknown>>();
  const targets = options.targetIds;
  return rows.map((r) => {
    const gameServerId = String(r.game_server_id);
    const side = String(r.side) as 'gacha' | 'event';
    const sourceKey = r.source_key == null ? null : String(r.source_key);
    const canonical = sourceKey === `${gameServerId}:${side}`;
    return {
      sourceId: r.source_id == null ? null : String(r.source_id),
      sourceKey,
      gameServerId,
      side,
      // 优先使用实际目录注册的来源集合；范围外记录保留供排查。
      inSyncScope: options.sourceKeys
        ? options.sourceKeys.includes(sourceKey ?? '')
        : canonical && (targets === undefined || targets.includes(gameServerId)),
      lastStatus: String(r.last_status ?? 'unknown'),
      lastCheckedAt: isoToMs(r.last_checked_at as string | null),
      failStreak: Number(r.fail_streak ?? 0),
      nomatchStreak: Number(r.nomatch_streak ?? 0),
      staleEvents: Number(r.stale_events ?? 0),
    };
  });
}

/**
 * 连续失败达到阈值（默认 3 轮）的活动源；只读。
 * 只告警「仍在检查」的源：停止检查的旧 source_health 行不能永久刷屏。
 */
export async function listSourceAlerts(
  db: AsyncDatabase,
  minFailStreak = 3,
  maxAgeHours = 2,
): Promise<SourceAlertItem[]> {
  const threshold = toIso(Date.now() - maxAgeHours * 3600_000);
  const rows = await db
    .prepare(
      `SELECT s.game_server_id, s.side, h.fail_streak, h.last_error, h.last_checked_at
         FROM source_health h
         JOIN sources s ON s.id = h.source_id
        WHERE s.is_active = 1 AND h.fail_streak >= ?
          AND h.last_checked_at >= ?
        ORDER BY h.fail_streak DESC, h.last_checked_at ASC`,
    )
    .all<Record<string, unknown>>(minFailStreak, threshold);
  return rows.map((r) => ({
    gameServerId: String(r.game_server_id),
    side: String(r.side) as 'gacha' | 'event',
    failStreak: Number(r.fail_streak ?? 0),
    lastError: r.last_error == null ? null : String(r.last_error),
    lastCheckedAt: isoToMs(r.last_checked_at as string | null),
  }));
}

/**
 * 轻量 DB 就绪探测（只读；失败由调用方转成 not_ready）。
 * SQLite 是本地文件、无网络，直接 `SELECT 1` 即可，不需要连接池/超时处理。
 */
export async function pingDb(db: AsyncDatabase): Promise<boolean> {
  try {
    const row = await db.prepare('SELECT 1 AS ok').get();
    return row != null;
  } catch {
    return false;
  }
}
