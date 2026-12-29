// 进程内调度器（architecture §5：单进程 + setInterval + 保护锁；不引 Redis/BullMQ）
//
// 约束（AGENTS §3.7）：采集间隔 **不得小于 15 分钟**；这里做硬 clamp。
// 提醒物化默认每 60s 一次；采集默认 20 分钟（>=15）。
export interface SchedulerDeps {
  materializeReminders: () => Promise<unknown>;
  syncNow?: () => Promise<unknown>;
  syncIntervalMinutes?: number;
  materializeIntervalMs?: number;
  log?: (message: string) => void;
  setIntervalImpl?: typeof setInterval;
  clearIntervalImpl?: typeof clearInterval;
  setTimeoutImpl?: typeof setTimeout;
  clearTimeoutImpl?: typeof clearTimeout;
  /** 可注入时钟，测试用；默认 Date.now。 */
  now?: () => number;
  /** 最近一次完成采集时间；旧接口，兼容已有测试/调用。 */
  lastCompletedSyncAt?: () => Promise<number | null>;
  /** 最近一次完成 + 调度尝试；提供时启动补跑还会避免重复运行中的轮次。 */
  lastSyncActivityAt?: () => Promise<{
    lastCompletedAt: number | null;
    lastAttemptAt: number | null;
    lastAttemptFinished: boolean | null;
  }>;
}

export interface SchedulerStatus {
  /** 是否配置了定时采集（ENABLE_SYNC_SCHEDULER=1 且 syncNow 存在） */
  enabled: boolean;
  intervalMinutes: number;
  /** 调度器启动时间；用于给首次 tick 留启动宽限期 */
  startedAt: number | null;
  /** 最近一次定时器触发时间；手动同步不会刷新它 */
  lastTickAt: number | null;
  /** 当前是否有同步轮次未结束 */
  syncing: boolean;
  /** 当前轮次的开始时间；用于识别卡在 running 的轮次 */
  syncStartedAt: number | null;
}

export interface SchedulerHandle {
  stop: () => void;
  syncIntervalMinutes: number;
  materializeIntervalMs: number;
  status: () => SchedulerStatus;
}

/** 全局间隔下限：采集不得高于每 15 分钟一次（AGENTS §3.7）。 */
export const MIN_SYNC_INTERVAL_MINUTES = 15;
/** 上限 24h：防止误配超大值（且 Node setInterval 以 2^31-1 ms 为上界，>35,791min 会退化成 1ms）。 */
export const MAX_SYNC_INTERVAL_MINUTES = 1440;
export const MIN_MATERIALIZE_INTERVAL_MS = 30_000;
export const MAX_MATERIALIZE_INTERVAL_MS = 3_600_000;

/**
 * 把环境变量转成安全的采集间隔：
 * 非数值 / Infinity / ≤0 / 超上限 一律回退或钳制，**绝不**把 NaN/Infinity/超大数传给 setInterval
 * （Node 会把它当成 1ms，导致采集风暴；复审反例）。
 */
export function normalizeSyncIntervalMinutes(raw: unknown): { minutes: number; clamped: boolean; reason?: string } {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) {
    return { minutes: 20, clamped: true, reason: 'invalid' };
  }
  if (n < MIN_SYNC_INTERVAL_MINUTES) return { minutes: MIN_SYNC_INTERVAL_MINUTES, clamped: true, reason: 'below_min' };
  if (n > MAX_SYNC_INTERVAL_MINUTES) return { minutes: MAX_SYNC_INTERVAL_MINUTES, clamped: true, reason: 'above_max' };
  const minutes = Math.floor(n);
  if (minutes < MIN_SYNC_INTERVAL_MINUTES) return { minutes: MIN_SYNC_INTERVAL_MINUTES, clamped: true, reason: 'below_min' };
  return { minutes, clamped: minutes !== n, reason: minutes !== n ? 'fractional' : undefined };
}

/** 提醒物化间隔：非法值回退 60s，范围 [30s, 1h]。 */
export function normalizeMaterializeIntervalMs(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return 60_000;
  return Math.min(MAX_MATERIALIZE_INTERVAL_MS, Math.max(MIN_MATERIALIZE_INTERVAL_MS, Math.floor(n)));
}

export function startScheduler(deps: SchedulerDeps): SchedulerHandle {
  const setIntervalImpl = deps.setIntervalImpl ?? setInterval;
  const clearIntervalImpl = deps.clearIntervalImpl ?? clearInterval;
  const setTimeoutImpl = deps.setTimeoutImpl ?? setTimeout;
  const clearTimeoutImpl = deps.clearTimeoutImpl ?? clearTimeout;
  const log = deps.log ?? (() => {});
  const now = deps.now ?? (() => Date.now());
  const normalizedSync = normalizeSyncIntervalMinutes(deps.syncIntervalMinutes ?? 20);
  const syncIntervalMinutes = normalizedSync.minutes;
  const materializeIntervalMs = normalizeMaterializeIntervalMs(deps.materializeIntervalMs ?? 60_000);
  if (normalizedSync.clamped) {
    log(`[scheduler] SYNC_INTERVAL_MINUTES 非法/越界（${String(deps.syncIntervalMinutes)}），已钳制为 ${syncIntervalMinutes}min（${normalizedSync.reason}）`);
  }

  let materializing = false;
  let syncing = false;
  let stopped = false;
  const startedAt = now();
  let lastSyncTickAt: number | null = null;
  let syncStartedAt: number | null = null;

  const materializeTimer = setIntervalImpl(() => {
    if (materializing) return;                       // 上一轮还没跑完：跳过（不堆积）
    materializing = true;
    void deps.materializeReminders()
      .catch((e: unknown) => log(`[scheduler] 提醒物化失败：${(e as Error)?.message ?? e}`))
      .finally(() => { materializing = false; });
  }, materializeIntervalMs);

  let syncTimer: ReturnType<typeof setTimeout> | null = null;
  const clearSyncTimer = () => {
    if (syncTimer) clearTimeoutImpl(syncTimer);
    syncTimer = null;
  };
  const unrefTimer = (timer: unknown) => {
    if (timer && typeof (timer as { unref?: () => void }).unref === 'function') (timer as { unref: () => void }).unref();
  };

  if (deps.syncNow) {
    const syncNow = deps.syncNow;
    const intervalMs = syncIntervalMinutes * 60_000;

    const runSync = () => {
      if (stopped) return false;
      lastSyncTickAt = now();
      if (syncing) return false;
      syncing = true;
      syncStartedAt = now();
      void syncNow()
        .catch((e: unknown) => log(`[scheduler] 同步失败：${(e as Error)?.message ?? e}`))
        .finally(() => { syncing = false; syncStartedAt = null; });
      return true;
    };

    // 同一条调度链：只在首拍实际触发（或跳过）后安排下一拍，避免独立 setInterval
    // 把“按剩余时间排的首拍”与“从进程启动算的下一拍”叠加成过短间隔。
    const scheduleSync = (delayMs: number, recheckActivity = false) => {
      if (stopped) return;
      clearSyncTimer();
      syncTimer = setTimeoutImpl(() => {
        syncTimer = null;
        if (stopped) return;
        void tick(recheckActivity);
      }, Math.max(0, delayMs));
      unrefTimer(syncTimer);
    };

    const tick = async (recheckActivity: boolean) => {
      if (stopped) return;
      if (recheckActivity && deps.lastSyncActivityAt) {
        try {
          const activity = await deps.lastSyncActivityAt();
          if (stopped) return;
          const lastAttemptAt = activity.lastAttemptAt;
          if (activity.lastAttemptFinished === false) {
            const age = lastAttemptAt == null ? Infinity : now() - lastAttemptAt;
            if (age < 2 * intervalMs) {
              log('[scheduler] 最近调度尝试仍在运行，等到恢复边界再重查');
              scheduleSync(2 * intervalMs - Math.max(0, age), true);
              return;
            }
          } else {
            const completed = activity.lastCompletedAt;
            if (completed != null && now() - completed < intervalMs) {
              scheduleSync(intervalMs - (now() - completed), true);
              return;
            }
          }
        } catch (e) {
          // 只有重查失败：无法确认旧轮次是否结束，保留重查条件延后再查，不能启动采集。
          log(`[scheduler] 启动补跑重查失败：${(e as Error)?.message ?? e}`);
          if (recheckActivity) {
            scheduleSync(Math.min(intervalMs, 60_000), true);
            return;
          }
        }
      }
      runSync();
      scheduleSync(intervalMs);
    };

    const startup = async () => {
      let activity: { lastCompletedAt: number | null; lastAttemptAt: number | null; lastAttemptFinished: boolean | null } | null = null;
      try {
        if (deps.lastSyncActivityAt) activity = await deps.lastSyncActivityAt();
        else if (deps.lastCompletedSyncAt) activity = { lastCompletedAt: await deps.lastCompletedSyncAt(), lastAttemptAt: null, lastAttemptFinished: true };
      } catch (e) {
        log(`[scheduler] 启动补跑判断失败：${(e as Error)?.message ?? e}`);
      }
      if (stopped) return;
      if (!activity) {
        scheduleSync(intervalMs);
        return;
      }
      const current = now();
      const lastAttemptAt = activity.lastAttemptAt;
      const lastCompletedAt = activity.lastCompletedAt;
      const last = Math.max(lastCompletedAt ?? -Infinity, lastAttemptAt ?? -Infinity);
      if (!Number.isFinite(last)) {
        log('[scheduler] 启动补跑：没有历史采集记录');
        runSync();
        scheduleSync(intervalMs);
        return;
      }
      const age = current - last;
      if (activity.lastAttemptFinished === false) {
        // 未完成轮次：未到恢复边界只安排边界重查；到边界立即进入重查。
        if (age < 2 * intervalMs) {
          log('[scheduler] 启动发现未完成轮次，等到恢复边界');
          scheduleSync(2 * intervalMs - age, true);
        } else {
          log('[scheduler] 启动恢复：最近调度尝试超过两个间隔仍未完成');
          await tick(true);
        }
        return;
      }
      if (age >= intervalMs) {
        log('[scheduler] 启动补跑：距上次完成采集已超过一个间隔');
        runSync();
        scheduleSync(intervalMs);
        return;
      }
      log('[scheduler] 启动首拍按剩余间隔安排');
      scheduleSync(intervalMs - age, true);
    };
    void startup();
  }

  unrefTimer(materializeTimer);

  log(`[scheduler] 已启动：提醒物化 ${Math.round(materializeIntervalMs / 1000)}s；采集 ${deps.syncNow ? `${syncIntervalMinutes}min` : '关闭（手动）'}`);
  return {
    stop() {
      stopped = true;
      clearIntervalImpl(materializeTimer);
      clearSyncTimer();
    },
    syncIntervalMinutes,
    materializeIntervalMs,
    status: () => ({
      enabled: Boolean(deps.syncNow),
      intervalMinutes: syncIntervalMinutes,
      startedAt,
      lastTickAt: lastSyncTickAt,
      syncing,
      syncStartedAt,
    }),
  };
}