// 服务入口：按 ADR-019 选择数据库后端（默认 SQLite，显式配置才用 MariaDB）→ 装配路由/仓库/调度器
// → 监听 API_PORT（默认 8787）。
//
// 不打印库名/主机/账号；只打印端口、路由与调度结论（ADR-015）。
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseBackendConfigError, openAppBackend, resolveDatabaseBackendConfig } from '@gacha-center/database';
import { materializeReminders, materializeRecurringReminders, planRecurringStageKeys, createCoreEngine, createNodeTransport, syncAll } from '@gacha-center/calendar-adapter';
import { monthlyCardDefaultsFromRegistry, pluginCatalog, recurringTasksFromRegistry, type PluginCatalogSnapshot } from '@gacha-center/plugin-registry';
import { occurrences, cadenceLabel, formatRfc3339, type PluginsResponse, type RecurringTaskDto, type Scope } from '@gacha-center/shared';
import { createApp } from './app.ts';
import { todoReadBackend } from './todo-read.ts';
import { createHealthDetailed } from './health-wiring.ts';
import { createSetupService } from './setup.ts';
import { startScheduler, type SchedulerStatus } from './scheduler.ts';
import { resolveSyncScope } from './sync-scope.ts';
import { applyMonthlyCardDefaults, applyRenewalDaysAdded } from './monthly-card-defaults.ts';
import { buildPluginRuntime } from './plugin-runtime.ts';
import { createPluginAssetResolver } from './plugin-assets.ts';
import { OFFICIAL_PLUGIN_PACKAGES } from './plugin-modules.ts';

// 后端选择：未配置任何外部库 → SQLite（DATA_DIR/gacha.sqlite，首次自动迁移）；显式 MariaDB（或存在
// MariaDB 相关变量）时连接配置缺项/preflight 失败即退出，**绝不**自动切换数据路径（ADR-019）。
// 配置错误消息只列变量名与处理建议，不泄露库名/主机/密码。
const backendConfig = (() => {
  try {
    return resolveDatabaseBackendConfig(process.env);
  } catch (error: unknown) {
    if (error instanceof DatabaseBackendConfigError) {
      console.error(`[server] 数据库后端配置错误（${error.code}）：${error.message}`);
    } else {
      console.error('[server] 数据库后端配置错误：拒绝启动');
    }
    process.exit(1);
  }
})();
// 设置口令、采集状态等持久化文件与库同目录（SQLite 时即 DATA_DIR；MariaDB 时仍可用 DATA_DIR 覆盖）。
const dataDir = backendConfig.kind === 'sqlite'
  ? backendConfig.dataDir
  : (process.env.DATA_DIR?.trim() || join(process.cwd(), '_local'));

const backend = await openAppBackend(process.env).catch((error: unknown) => {
  const code = (error as { code?: string }).code ?? 'unknown';
  console.error(`[server] 数据库未就绪（${code}）；拒绝启动（显式配置失败不切换数据路径，ADR-019）`);
  process.exit(1);
});

const now = () => Date.now();
const USER = 'me';
const SYNC_SCHEDULER_ENABLED = process.env.ENABLE_SYNC_SCHEDULER === '1';
// 缺省 = core.listGames() 全部条目；显式 SYNC_TARGET_IDS 必须解析出至少一个 id。
const syncTargetsRaw = process.env.SYNC_TARGET_IDS;
const SYNC_TARGET_IDS = syncTargetsRaw === undefined
  ? undefined
  : (() => {
      const ids = syncTargetsRaw.split(',').map((s) => s.trim()).filter(Boolean);
      if (ids.length === 0) throw new Error('SYNC_TARGET_IDS 已配置但为空；请填至少一个区服 id，或完全移除该变量');
      return ids;
    })();

const alertMaxAgeHours = (() => { const n = Number(process.env.ALERT_MAX_AGE_HOURS ?? 2); return Number.isFinite(n) && n > 0 ? n : 2; })();

const endpoints = [
  { method: 'GET', path: '/health', description: '进程健康（不查库）' },
  { method: 'GET', path: '/health/detailed', description: 'DB/同步/积压健康' },
  { method: 'GET', path: '/api/v1/capabilities', description: '能力发现' },
  { method: 'GET', path: '/api/v1/setup/status', description: '首次设置状态（公开）' },
  { method: 'POST', path: '/api/v1/setup/complete', description: '完成首次设置并签发初始令牌（公开，一次性口令）' },
  { method: 'GET', path: '/api/v1/events', description: '活动/卡池区间查询（只读）' },
  { method: 'GET', path: '/api/v1/games', description: '游戏/区服/来源目录' },
  { method: 'GET', path: '/api/v1/plugins', description: '插件目录与配置定义（主题/来源开关/预设）' },
  { method: 'GET', path: '/api/v1/recurring', description: '周期任务与本期完成状态' },
  { method: 'PUT', path: '/api/v1/recurring/{taskId}/completion', description: '标记/取消周期任务本期完成' },
  { method: 'GET', path: '/api/v1/preferences', description: '游戏关注偏好' },
  { method: 'PUT', path: '/api/v1/preferences', description: '保存游戏关注偏好' },
  { method: 'GET', path: '/api/v1/todos', description: '待办（带个人进度）' },
  { method: 'POST', path: '/api/v1/events/{id}/progress', description: '个人进度五态 upsert' },
  { method: 'DELETE', path: '/api/v1/events/{id}/progress', description: '清除个人进度' },
  { method: 'GET', path: '/api/v1/subscriptions', description: '月卡列表' },
  { method: 'POST', path: '/api/v1/subscriptions', description: '新建月卡' },
  { method: 'PATCH', path: '/api/v1/subscriptions/{id}', description: '修改月卡' },
  { method: 'POST', path: '/api/v1/subscriptions/{id}/renewals', description: '登记续费' },
  { method: 'GET', path: '/api/v1/subscriptions/{id}/renewals', description: '续费历史' },
  { method: 'GET', path: '/api/v1/reminder-rules', description: '提醒规则' },
  { method: 'GET', path: '/api/v1/reminders/upcoming', description: '只读应提醒事项（不改租约）' },
  { method: 'GET', path: '/api/v1/reminders/due', description: '领取待发提醒（claimToken）' },
  { method: 'POST', path: '/api/v1/reminders/{id}/ack', description: '回执（providerMsgId）' },
  { method: 'GET', path: '/api/v1/ops/sync-status', description: '逐区服逐侧同步健康' },
  { method: 'GET', path: '/api/v1/ops/reminders/backlog', description: '提醒积压' },
  { method: 'GET', path: '/api/v1/ops/alerts', description: '断源告警（连续 3 轮 failStreak）' },
  { method: 'GET', path: '/api/v1/event-candidates', description: 'Agent 候选排期列表' },
  { method: 'POST', path: '/api/v1/event-candidates', description: 'Agent 提交候选排期' },
  { method: 'POST', path: '/api/v1/event-candidates/{id}/confirm', description: '人工确认候选（review scope）' },
  { method: 'POST', path: '/api/v1/event-candidates/{id}/reject', description: '人工驳回候选（review scope）' },
];

let getSchedulerStatus: (() => SchedulerStatus) | null = null;
// 当前定时采集范围；关闭调度时保持空集合（不是“按键名猜”）。
// 单镜像模式：设置 WEB_DIST_PATH 后由 Fastify 同源提供构建后的前端（含 SPA 回退）。
const webDistPath = process.env.WEB_DIST_PATH?.trim() || undefined;

// 首次设置服务：status/complete 公开路由；口令来自 env 或 DATA_DIR/setup-token（首次自动生成）。
const setup = createSetupService({ dataDir, backend, env: process.env, log: console.log });

// 采集上下文：启动时登记完整目录，并暴露 core engine 供插件注册表复用（P3）。
const syncTask = await buildSyncTask();

// P5：周期任务来自插件注册表（rule → 平台可计算任务），不再引用 shared 的静态 RECURRING_TASKS。
const recurringTasks = recurringTasksFromRegistry(syncTask.registry);
const recurringTitles = Object.fromEntries(recurringTasks.map((task) => [task.id, task.title]));
const recurringGames = Object.fromEntries(recurringTasks.map((task) => [task.id, task.gameServerId]));
const recurringTaskIds = recurringTasks.map((task) => task.id);
const recurringReminderOffsets = new Map(recurringTasks.map((task) => [task.id, task.reminderOffsetsMinutes] as const));

/**
 * 该时刻的周期任务「当前周期有效 stage 清单」（P2：已领取旧 stage 租约过期后不得绕过规则对账）。
 * 与 materializeTask 的 stagePlan 同源：同一 occurrences() + 同一 planRecurringStageKeys。
 */
const recurringStagePlanAt = async (at: number) => {
  const input = await backend.loadMaterializeInput({ userId: USER, now: at });
  const tasks = occurrences(at, recurringTasks).map((item) => ({
    id: item.task.id,
    title: item.task.title,
    currentResetAt: item.currentResetAt,
    nextResetAt: item.nextResetAt,
    completed: false,
    reminderOffsetsMinutes: recurringReminderOffsets.get(item.task.id),
  }));
  return planRecurringStageKeys({ tasks, rules: input.rules });
};

// 插件注册表：由采集上下文构建一次，调度 / 手动同步与插件端点共用同一实例（P3）。
const pluginsResponse = toPluginsResponse(pluginCatalog(syncTask.registry));

const app = createApp({
  now,
  staticDir: webDistPath,
  pluginAssets: createPluginAssetResolver(OFFICIAL_PLUGIN_PACKAGES, join(dataDir, 'plugin-assets')),
  capabilitiesEndpoints: endpoints,
  setup,
  plugins: { plugins: () => pluginsResponse },
  listEvents: (options) => backend.listEvents(options),
  countEvents: (options) => backend.countEvents(options),
  games: { listGames: () => backend.listCatalogGames() },
  recurring: {
    listRecurring: async (at) => {
      const list = occurrences(at, recurringTasks);
      const completions = await backend.listRecurringCompletions({ userId: USER, taskIds: list.map((o) => o.task.id) });
      const done = new Map(completions.map((c) => [`${c.taskId}:${c.periodStart}`, c.completedAt]));
      return list.map((item) => {
        const completedAt = done.get(`${item.task.id}:${item.currentResetAt}`) ?? null;
        return {
          id: item.task.id,
          gameServerId: item.task.gameServerId,
          title: item.task.title,
          subtitle: item.task.subtitle,
          cadenceLabel: cadenceLabel(item.task.cadence),
          currentResetAt: formatRfc3339(new Date(item.currentResetAt), 'Asia/Shanghai'),
          nextResetAt: formatRfc3339(new Date(item.nextResetAt), 'Asia/Shanghai'),
          trust: item.task.trust,
          note: item.task.note ?? null,
          completed: completedAt != null,
          completedAt: completedAt == null ? null : formatRfc3339(new Date(completedAt), 'Asia/Shanghai'),
        } satisfies RecurringTaskDto;
      });
    },
    setCompletion: async ({ taskId, periodStart, completed, now: at }) => {
      const item = occurrences(at, recurringTasks).find((o) => o.task.id === taskId);
      if (!item) { const e = new Error('recurring_task_not_found'); (e as { code?: string }).code = 'recurring_task_not_found'; throw e; }
      if (periodStart !== item.currentResetAt) { const e = new Error('period_mismatch'); (e as { code?: string }).code = 'period_mismatch'; throw e; }
      const row = await backend.setRecurringCompletion({ userId: USER, taskId, periodStart, completed });
      return {
        taskId,
        periodStart: formatRfc3339(new Date(periodStart), 'Asia/Shanghai'),
        completed,
        completedAt: row == null ? null : formatRfc3339(new Date(row.completedAt), 'Asia/Shanghai'),
      };
    },
  },
  preferences: {
    getPreferences: (userId) => backend.getGamePreferences({ userId }),
    putPreferences: (input) => backend.putGamePreferences(input),
  },
  authVerify: async (token) => {
    const client = await backend.auth.findApiClientByTokenHash(backend.auth.hashToken(token));
    if (!client) return null;
    void backend.auth.touchApiClient(client.id).catch(() => {});
    return { clientId: client.id, scopes: client.scopes as Scope[] };
  },
  idempotency: {
    begin: (input) => backend.beginIdempotency(input),
    complete: (input) => backend.completeIdempotency(input),
    unknown: (key, input) => backend.markIdempotencyUnknown({ key, ...input }),
    abort: (key) => backend.abortIdempotency(key),
  },
  healthDetailed: createHealthDetailed(
    () => backend.getHealthDetailed(USER),
    () => getSchedulerStatus?.() ?? {
      enabled: false, intervalMinutes: 0, startedAt: null, lastTickAt: null, syncing: false, syncStartedAt: null,
    },
  ),
  healthReady: () => backend.ping(),
  progress: {
    ...todoReadBackend({ listTodos: backend.listTodos, countTodos: backend.countTodos }),
    upsertProgress: (input) => backend.upsertProgress({ userId: input.userId, eventId: input.eventId, status: input.status as never, note: input.note }),
    getProgress: (input) => backend.getProgress({ userId: input.userId, eventId: input.eventId }),
    deleteProgress: (input) => backend.deleteProgress({ userId: input.userId, eventId: input.eventId }),
    eventExists: (id) => backend.eventExists(id),
  },
  subscriptions: {
    listSubscriptions: (options) => backend.listSubscriptions({ userId: options?.userId ?? USER }),
    getSubscription: (id, options) => backend.getSubscription(id, { userId: options?.userId ?? USER }),
    createSubscription: (input) => backend.createSubscription(
      applyMonthlyCardDefaults(input, monthlyCardDefaultsFromRegistry(syncTask.registry, input.gameServerId)),
      { userId: USER },
    ),
    patchSubscription: (id, patch, options) => backend.patchSubscription(id, patch, { userId: options?.userId ?? USER, now: options?.now }),
    renewSubscription: async (id, input, options) => {
      const userId = options?.userId ?? USER;
      if (input.daysAdded !== undefined) {
        return backend.renewSubscription(id, input, { userId, now: options?.now });
      }
      const existing = await backend.getSubscription(id, { userId });
      const defaults = existing ? monthlyCardDefaultsFromRegistry(syncTask.registry, existing.gameServerId) : null;
      return backend.renewSubscription(id, applyRenewalDaysAdded(input, defaults), { userId, now: options?.now });
    },
    listRenewals: (id) => backend.listRenewals(id),
  },
  reminders: {
    listRules: () => backend.listRules(USER),
    claimDue: async (input) => backend.claimDue({ userId: USER, channel: input.channel, limit: input.limit, now: input.now, recurringTitles, recurringTaskIds, recurringStagePlan: await recurringStagePlanAt(input.now) }),
    ack: (input) => backend.ackOccurrence({ userId: USER, id: input.id, claimToken: input.claimToken, result: input.result, providerMsgId: input.providerMsgId, error: input.error, now: input.now }),
    upcoming: async (input) => backend.listUpcomingReminders({ userId: USER, channel: input.channel, windowHours: input.windowHours, offset: input.offset, limit: input.limit, now: input.now, recurringTitles, recurringGames, recurringTaskIds, recurringStagePlan: await recurringStagePlanAt(input.now) }),
    countUpcoming: async (input) => backend.countUpcomingReminders({ userId: USER, channel: input.channel, windowHours: input.windowHours, now: input.now, recurringTaskIds, recurringStagePlan: await recurringStagePlanAt(input.now) }),
  },
  ops: {
    syncStatus: async () => {
      const scope = SYNC_SCHEDULER_ENABLED ? await syncTask.resolveScope() : { sourceKeys: [] };
      return backend.getSyncStatus({ sourceKeys: scope.sourceKeys });
    },
    alerts: () => backend.listSourceAlerts(3, alertMaxAgeHours),
    reminderBacklog: () => backend.reminderBacklog(USER),
  },
  candidates: {
    createCandidate: (input) => backend.createEventCandidate(input),
    listCandidates: (input) => backend.listEventCandidates(input),
    countCandidates: (input) => backend.countEventCandidates(input),
    getCandidate: (id) => backend.getEventCandidate(id),
    reviewCandidate: (input) => backend.reviewEventCandidate(input),
  },
});

// ───────────────────────────── 调度器 ─────────────────────────────
await backend.ensureDefaultRules(USER);

/** 提醒物化：算候选 → INSERT（幂等，唯一键去重）。 */
const materializeTask = async () => {
  const at = now();
  const input = await backend.loadMaterializeInput({ userId: USER, now: at });
  const list = occurrences(at, recurringTasks);
  const completions = await backend.listRecurringCompletions({ userId: USER, taskIds: list.map((o) => o.task.id) });
  const done = new Set(completions.map((c) => `${c.taskId}:${c.periodStart}`));
  const tasks = list.map((item) => ({
    id: item.task.id,
    title: item.task.title,
    currentResetAt: item.currentResetAt,
    nextResetAt: item.nextResetAt,
    completed: done.has(`${item.task.id}:${item.currentResetAt}`),
    reminderOffsetsMinutes: recurringReminderOffsets.get(item.task.id),
  }));
  const recurringCandidates = materializeRecurringReminders({
    tasks,
    rules: input.rules,
    now: at,
  });
  // 完整当前周期有效 stage 清单：即使某任务本轮零候选，也要据此对账并失效其旧 stage（P2）。
  const stagePlan = planRecurringStageKeys({ tasks, rules: input.rules });
  const candidates = [...materializeReminders({ ...input, now: at }), ...recurringCandidates];
  const inserted = await backend.insertOccurrences(USER, candidates, { recurringStagePlan: stagePlan });
  if (inserted > 0) console.log(`[scheduler] 提醒物化：新增 ${inserted} 条`);
};

/**
 * 把注册表目录快照映射成 `GET /api/v1/plugins` 的 DTO。
 * 只复制声明字段，剥离内部归属（serverId 不在来源 DTO 中出现），保持 id / 时区 / trust 逐项一致。
 */
function toPluginsResponse(snapshot: PluginCatalogSnapshot): PluginsResponse {
  return {
    plugins: snapshot.plugins.map((entry) => ({
      id: entry.id,
      ...(entry.collector ? { collector: { ...entry.collector } } : {}),
      games: entry.games.map((game) => ({ id: game.id, title: game.title })),
      servers: entry.servers.map((server) => ({
        id: server.id,
        gameId: server.gameId,
        regionLabel: server.regionLabel,
        timezone: server.timezone,
      })),
      sources: entry.sources.map((source) => ({
        id: source.id,
        label: source.label,
        kind: source.kind,
        trust: source.trust,
        ...(source.dateOnly ? { dateOnly: true } : {}),
      })),
      ...(entry.config ? { config: entry.config } : {}),
      ...(entry.theme ? { theme: entry.theme } : {}),
      ...(entry.recurringTasks ? { recurringTasks: entry.recurringTasks } : {}),
      ...(entry.monthlyCards ? { monthlyCards: entry.monthlyCards } : {}),
    })),
  };
}

/** 采集上下文：启动时始终登记完整目录，再按设置解析每轮目标。 */
async function buildSyncTask(): Promise<{
  resolveScope: () => Promise<ReturnType<typeof resolveSyncScope>>;
  run: () => Promise<void>;
  engine: ReturnType<typeof createCoreEngine>;
  registry: Awaited<ReturnType<typeof buildPluginRuntime>>['registry'];
}> {
  const statePath = process.env.CORE_STATE_PATH ?? join(dataDir, 'core-state.json');
  let cache: Record<string, unknown> = {};
  let loaded = false;
  const storage = {
    async get(key: string) {
      if (!loaded) { loaded = true; try { cache = JSON.parse(await readFile(statePath, 'utf8')); } catch { cache = {}; } }
      return cache[key];
    },
    async set(key: string, value: unknown) {
      cache[key] = value;
      await mkdir(dirname(statePath), { recursive: true });
      await writeFile(statePath, JSON.stringify(cache), 'utf8');
    },
  };
  const transport = createNodeTransport({ timeoutMs: 45_000, entryBudgetMs: 25_000, maxAttempts: 3 });
  const engine = createCoreEngine({ transport, storage, now });
  // P9：生产路径由官方插件包接管 genshin/wuwa；其余游戏暂由 core 生成（回退）。
  const { registry, runtime } = await buildPluginRuntime({ engine, now, transport });
  const store = backend.createSyncStore();
  // 先登记完整目录（含尚未采集/尚未关注的区服），再按每轮范围采集。
  const catalog = runtime.catalog;
  const allIds = catalog.map((e) => e.gameServerId);
  await store.ensureCatalog(catalog);

  const resolveScope = async () => {
    const prefs = await backend.getGamePreferences({ userId: USER });
    const sourceToggles = (prefs as { sourceToggles?: Record<string, boolean> }).sourceToggles;
    return resolveSyncScope({
      mode: prefs.syncScope,
      followedServerIds: prefs.followedServerIds,
      targetIds: SYNC_TARGET_IDS,
      catalog,
      sourceToggles,
    });
  };

  const run = async () => {
    const scope = await resolveScope();
    if (scope.skipped) {
      const at = now();
      const runId = await store.beginRun({ trigger: 'cron', startedAt: at, coreVersion: '0.14.1', serversTotal: 0 });
      await store.finishRun({
        runId, status: 'skipped', finishedAt: at, durationMs: 0,
        counts: { ok: 0, nomatch: 0, down: 0 }, errorSummary: { reason: 'followed_empty' },
      });
      console.log('[scheduler] 采集范围=仅关注，但服务端关注区服为空；本轮跳过（不回退全量）');
      return;
    }
    const prepareEntry = async (current: string) => {
      await storage.set('hidden', allIds.filter((id) => id !== current));
      await storage.set('shown', [current]);
    };
    const report = await syncAll({
      engine: engine as never, store, transport: transport as never,
      targetIds: scope.targetIds, customEntries: runtime.customEntries, recordOverrides: runtime.recordOverrides,
      entries: catalog, enabledSourceKeys: scope.sourceKeys,
      trigger: 'cron', coreVersion: '0.14.1', prepareEntry, now, log: console.log,
    });
    console.log(`[scheduler] 采集范围=${scope.mode} 完成：status=${report.status} ok=${report.counts.ok} nomatch=${report.counts.nomatch} down=${report.counts.down}`);
  };

  return { resolveScope, run, engine, registry };
}

const scheduler = startScheduler({
  materializeReminders: materializeTask,
  syncNow: SYNC_SCHEDULER_ENABLED ? syncTask.run : undefined,
  syncIntervalMinutes: Number(process.env.SYNC_INTERVAL_MINUTES ?? 20),
  materializeIntervalMs: 60_000,
  lastSyncActivityAt: () => backend.getLastSyncActivity(),
  log: console.log,
});
getSchedulerStatus = scheduler.status;
if (!SYNC_SCHEDULER_ENABLED) console.log('[server] 采集调度关闭（ENABLE_SYNC_SCHEDULER=1 可开启；手动用 pnpm sync）');

// ───────────────────────────── 监听与优雅退出 ─────────────────────────────
const port = Number(process.env.API_PORT ?? 8787);
const host = process.env.API_HOST ?? '0.0.0.0';
await app.listen({ port, host });
console.log(`[server] listening on :${port}（后端=${backend.kind}；库名/主机不对外暴露）`);

let closing = false;
const shutdown = async (signal: string) => {
  if (closing) return;
  closing = true;
  console.log(`[server] ${signal} → 关闭`);
  scheduler.stop();
  await app.close().catch(() => {});
  await backend.close().catch(() => {});
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
