// 运维仓库：/health/detailed、/api/v1/ops/sync-status、提醒积压（AGENTS §5：server 不直写 SQL）。
import type { Connection, PoolConnection } from 'mysql2/promise';
import { isPool, type DbClient } from '../connection.ts';
import { reminderBacklog } from './reminders.ts';

const toMs = (d: Date | null): number | null => (d ? d.getTime() : null);

export interface HealthDetailedData {
  status: 'ok' | 'degraded';
  db: 'ok' | 'unavailable';
  sync: { lastRunAt: number | null; lastStatus: 'running' | 'ok' | 'partial' | 'failed' | 'skipped' | 'none'; lastOkAt: number | null };
  counts: { events: number; staleEvents: number; needsReview: number; pendingReminders: number };
}

export async function getHealthDetailed(conn: DbClient, userId = 'me'): Promise<HealthDetailedData> {
  try {
    await conn.query('SELECT 1');
  } catch {
    return {
      status: 'degraded', db: 'unavailable',
      sync: { lastRunAt: null, lastStatus: 'none', lastOkAt: null },
      counts: { events: 0, staleEvents: 0, needsReview: 0, pendingReminders: 0 },
    };
  }
  const [lastRunRows] = await conn.query(
    'SELECT status, started_at, finished_at FROM sync_runs ORDER BY id DESC LIMIT 1',
  );
  const lastRun = (lastRunRows as Array<{ status: string; started_at: Date; finished_at: Date | null }>)[0];
  const [lastOkRows] = await conn.query(
    "SELECT finished_at FROM sync_runs WHERE status = 'ok' ORDER BY id DESC LIMIT 1",
  );
  const lastOk = (lastOkRows as Array<{ finished_at: Date | null }>)[0];
  const [countRows] = await conn.query(
    `SELECT
       (SELECT COUNT(*) FROM events) AS events,
       (SELECT COUNT(*) FROM events WHERE is_stale = 1) AS stale,
       (SELECT COUNT(*) FROM events WHERE needs_review = 1) AS review,
       (SELECT COUNT(*) FROM reminder_occurrences WHERE status IN ('pending','failed')) AS pending`,
  );
  const c = (countRows as Array<Record<string, unknown>>)[0] ?? {};
  const pending = Number(c.pending ?? 0);
  return {
    status: 'ok',
    db: 'ok',
    sync: {
      lastRunAt: lastRun ? toMs(lastRun.started_at) : null,
      lastStatus: (lastRun?.status as HealthDetailedData['sync']['lastStatus']) ?? 'none',
      lastOkAt: lastOk?.finished_at ? toMs(lastOk.finished_at) : null,
    },
    counts: {
      events: Number(c.events ?? 0),
      staleEvents: Number(c.stale ?? 0),
      needsReview: Number(c.review ?? 0),
      pendingReminders: pending,
    },
  };
}

export interface SyncActivity {
  /** 最近一次完成（任意 status）的 finished_at */
  lastCompletedAt: number | null;
  /** 最近一次调度尝试的 started_at（可能仍在 running） */
  lastAttemptAt: number | null;
  /** 最近一次尝试是否已完成；false = 可能仍在 running / 崩溃残留 */
  lastAttemptFinished: boolean | null;
}

/** 启动补跑判断：完成时间用于节流，最近尝试用于防止重启把仍在运行的轮次再抓一遍。 */
export async function getLastSyncActivity(conn: DbClient): Promise<SyncActivity> {
  const [rows] = await conn.query(
    'SELECT started_at, finished_at FROM sync_runs ORDER BY id DESC LIMIT 1',
  );
  const row = (rows as Array<{ started_at: Date | null; finished_at: Date | null }>)[0];
  const [completedRows] = await conn.query(
    'SELECT finished_at FROM sync_runs WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT 1',
  );
  const completed = (completedRows as Array<{ finished_at: Date | null }>)[0];
  return {
    lastCompletedAt: completed?.finished_at ? toMs(completed.finished_at) : null,
    lastAttemptAt: row?.started_at ? toMs(row.started_at) : null,
    lastAttemptFinished: row ? row.finished_at != null : null,
  };
}

/** 旧调用保留，内部与新活动查询同源。 */
export async function getLastCompletedSyncAt(conn: DbClient): Promise<number | null> {
  return (await getLastSyncActivity(conn)).lastCompletedAt;
}

export interface SyncStatusItem {
  sourceId: string | null;
  sourceKey: string | null;
  gameServerId: string;
  side: 'gacha' | 'event';
  inSyncScope: boolean;
  lastStatus: string;
  lastCheckedAt: number | null;
  failStreak: number;
  nomatchStreak: number;
  staleEvents: number;
}

export interface SyncStatusOptions {
  /** 当前 SYNC_TARGET_IDS；缺省表示 core 目录全部已配置来源。 */
  targetIds?: string[];
  /** 实际采集目录注册的 sourceKey 集合（含自定义来源）；缺省时退回规范键判断。 */
  sourceKeys?: string[];
}

/**
 * 逐来源健康；`inSyncScope` 由实际采集目标和来源注册键决定，不能靠 last_checked_at 推断。
 * 候选链路可能创建同区服同侧、但 source_key 非规范来源（如 community-wiki），必须单列排查。
 */
export async function getSyncStatus(conn: DbClient, options: SyncStatusOptions = {}): Promise<SyncStatusItem[]> {
  const [rows] = await conn.query(
    `SELECT s.id AS source_id, s.source_key, s.game_server_id, s.side,
            COALESCE(h.last_status, 'unknown') AS last_status,
            h.last_checked_at, COALESCE(h.fail_streak, 0) AS fail_streak,
            COALESCE(h.nomatch_streak, 0) AS nomatch_streak,
            (SELECT COUNT(*) FROM events e WHERE e.source_id = s.id AND e.is_stale = 1) AS stale_events
       FROM sources s
       LEFT JOIN source_health h ON h.source_id = s.id
      WHERE s.is_active = 1
      ORDER BY s.game_server_id, s.side, s.source_key, s.id`,
  );
  const targets = options.targetIds;
  return (rows as Array<Record<string, unknown>>).map((r) => {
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
      lastCheckedAt: toMs(r.last_checked_at as Date | null),
      failStreak: Number(r.fail_streak ?? 0),
      nomatchStreak: Number(r.nomatch_streak ?? 0),
      staleEvents: Number(r.stale_events ?? 0),
    };
  });
}



/** 断源告警条目（跨轮累积的 fail_streak）。 */
export interface SourceAlertItem {
  gameServerId: string;
  side: 'gacha' | 'event';
  failStreak: number;
  lastError: string | null;
  lastCheckedAt: number | null;
}

/**
 * 连续失败达到阈值（默认 3 轮）的活动源；只读。
 * 用 JOIN sources：source_health 以 source_id 为主键，告警对外用 gameServerId+side。
 */
export async function listSourceAlerts(conn: DbClient, minFailStreak = 3, maxAgeHours = 2): Promise<SourceAlertItem[]> {
  // 只告警「仍在检查」的源：停止检查的旧 source_health 行不能永久刷屏。
  const [rows] = await conn.query(
    `SELECT s.game_server_id, s.side, h.fail_streak, h.last_error, h.last_checked_at
       FROM source_health h
       JOIN sources s ON s.id = h.source_id
      WHERE s.is_active = 1 AND h.fail_streak >= ?
        AND h.last_checked_at >= DATE_SUB(UTC_TIMESTAMP(3), INTERVAL ? HOUR)
      ORDER BY h.fail_streak DESC, h.last_checked_at ASC`,
    [minFailStreak, maxAgeHours],
  );
  return (rows as Array<Record<string, unknown>>).map((r) => ({
    gameServerId: String(r.game_server_id),
    side: String(r.side) as 'gacha' | 'event',
    failStreak: Number(r.fail_streak ?? 0),
    lastError: r.last_error == null ? null : String(r.last_error),
    lastCheckedAt: toMs(r.last_checked_at as Date | null),
  }));
}

export { reminderBacklog };

/**
 * 轻量 DB 就绪探测（只读；失败由调用方转成 not_ready）。
 * **必须有界**：网络被切断/黑洞时 TCP 可能长时间不返回；这里 1.5s 超时并销毁池连接，
 * 避免就绪端点挂死，也避免连续探测耗尽连接池（复审反例：15s 仍无响应）。
 */
export async function pingDb(db: DbClient, timeoutMs = 1500): Promise<boolean> {
  const timeoutOf = () => new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs));

  // 单连接（CLI）：查询超时即返回 false；迟到结果由 race/catch 丢弃。
  if (!isPool(db)) {
    try {
      const rows = await Promise.race([(db as Connection).query({ sql: 'SELECT 1 AS ok', timeout: timeoutMs }), timeoutOf()]);
      return rows != null && Array.isArray(rows) && (rows as unknown[]).length > 0;
    } catch {
      return false;
    }
  }

  const pool = db as unknown as { getConnection: () => Promise<PoolConnection> };
  let pending: Promise<PoolConnection> | null = pool.getConnection();
  const target = await Promise.race([pending, timeoutOf()]) as PoolConnection | null;
  if (!target) {
    // 取连接超时：**迟到的连接也必须归还**，否则池被占满，后续普通查询超时（复审反例）。
    pending.then((late) => { try { late.release(); } catch { /* already closed */ } }).catch(() => {});
    pending = null;
    return false;
  }

  let finished = false;
  const finish = (destroy: boolean) => {
    if (finished) return;
    finished = true;
    try { if (destroy) target.destroy(); else target.release(); } catch { /* already closed */ }
  };
  try {
    const rows = await Promise.race([target.query({ sql: 'SELECT 1 AS ok', timeout: timeoutMs }), timeoutOf()]);
    if (rows == null) { finish(true); return false; }   // 查询超时：销毁该连接
    finish(false);
    return Array.isArray(rows) && (rows as unknown[]).length > 0;
  } catch {
    finish(true);
    return false;
  }
}
