/**
 * ⚠️ Phase 0 历史证据（T4 起冻结，不再修改）。
 * 本文件是 2026-11-23 的 schema 草案，**不含** ADR-004/005/012 的稳定身份与分侧可信度；
 * 现行真源是 packages/database/src/schema.ts，迁移在 packages/database/migrations/。
 * 保留它是为了让 docs/phase0-report.md 的历史链接仍然可读，任何代码都**不得** import 本文件。
 */
/**
 * Gacha Center — 数据库模型草案（MariaDB / drizzle-orm mysql-core）
 *
 * 这份文件是 Phase 0 的**可执行设计**：跑 `npx drizzle-kit generate` 会产出 MariaDB 可执行的 DDL。
 * 目的不是一次定稿，而是验证三件事：
 *   ① drizzle-orm 的 MySQL方言能否表达我们需要的约束（唯一键 / 外键 / JSON / DATETIME(3)）
 *   ② 用 drizzle-kit 离线生成迁移（不需要一台 MySQL 影子库 → 适配 NAS 上"最小权限账号"）
 *   ③ 表结构本身能否同时满足「公开排期数据」与「个人数据」分离（需求 §5-D）
 *
 * 命名约定：表名 snake_case 复数；时间列一律 `_at`（DATETIME(3)，UTC 存储）；
 * 业务日期列用 `_date`（DATE）；布尔用 tinyint(1)。
 */

import {
  mysqlTable, varchar, text, tinyint, int, bigint, datetime, date, decimal,
  json, uniqueIndex, index, primaryKey,
} from 'drizzle-orm/mysql-core';

const now = (name: string) => datetime(name, { mode: 'date', fsp: 3 });

// ───────────────────────────── 游戏目录（公开数据） ─────────────────────────────

/** 游戏本体（原神 / 崩坏：星穹铁道 / …）。**不在业务逻辑里硬编码**：由 core 的条目注册表同步而来。 */
export const games = mysqlTable('games', {
  id: varchar('id', { length: 32 }).primaryKey(),              // slug: genshin / hsr / zzz
  name: varchar('name', { length: 64 }).notNull(),
  nameEn: varchar('name_en', { length: 96 }),
  iconUrl: varchar('icon_url', { length: 512 }),
  color: varchar('color', { length: 7 }),                      // #RRGGBB，前端配色
  isBuiltin: tinyint('is_builtin').notNull().default(1),        // 0 = 用户自建（core customEntries）
  sortOrder: int('sort_order').notNull().default(100),
  createdAt: now('created_at').notNull(),
  updatedAt: now('updated_at').notNull(),
}, (t) => [index('idx_games_sort').on(t.sortOrder)]);

/** 游戏区服。core 的条目（ba-cn / ba-jp / hl / hl-jp…）在这里落到 (游戏, 区服) 上。 */
export const gameServers = mysqlTable('game_servers', {
  id: varchar('id', { length: 32 }).primaryKey(),              // ba-cn
  gameId: varchar('game_id', { length: 32 }).notNull().references(() => games.id),
  code: varchar('code', { length: 16 }).notNull(),             // cn / global / jp / tw / kr
  label: varchar('label', { length: 64 }).notNull(),           // 国服 / 国际服 / 日服
  timezone: varchar('timezone', { length: 64 }).notNull().default('Asia/Shanghai'),
  /** core 条目 id（内置来源的锚点）；用户自建区服为 NULL */
  coreEntryId: varchar('core_entry_id', { length: 32 }),
  parserVersion: int('parser_version'),
  isDefault: tinyint('is_default').notNull().default(0),
  enabled: tinyint('enabled').notNull().default(1),
  createdAt: now('created_at').notNull(),
  updatedAt: now('updated_at').notNull(),
}, (t) => [
  uniqueIndex('uq_server_game_code').on(t.gameId, t.code),
  uniqueIndex('uq_server_core_entry').on(t.coreEntryId),
]);

/**
 * 数据来源。一侧（卡池 / 活动）一行 —— 对齐 core 的 gacha/event 双通道模型，
 * 这样"卡池源挂了、活动源正常"能在库里表达出来（core 的 gachaFail/eventFail 三态）。
 */
export const sources = mysqlTable('sources', {
  id: varchar('id', { length: 40 }).primaryKey(),
  gameServerId: varchar('game_server_id', { length: 32 }).notNull().references(() => gameServers.id),
  side: varchar('side', { length: 8 }).notNull(),               // gacha | event
  /** core 来源 id（内置）/ custom:<hash>（用户填的 URL） */
  sourceKey: varchar('source_key', { length: 96 }).notNull(),
  label: varchar('label', { length: 128 }).notNull(),           // 「Bwiki 往期祈愿」
  url: varchar('url', { length: 1024 }),
  /** 可信度：official=官方；community=社区 wiki；third_party=第三方聚合；manual=手填 */
  trust: varchar('trust', { length: 16 }).notNull().default('official'),
  isActive: tinyint('is_active').notNull().default(1),
  createdAt: now('created_at').notNull(),
  updatedAt: now('updated_at').notNull(),
}, (t) => [uniqueIndex('uq_source_server_side_key').on(t.gameServerId, t.side, t.sourceKey)]);

/**
 * 活动 / 卡池 / 维护 / 版本 / 兑换码 —— 统一成"排期条目"。
 *
 * 身份问题（Phase 0 关键发现）：core 数据层数组的 key 是**位置型**（`genshin:gacha:0`），
 * 排序一变就整体错位，**不能**当主键。所以本表用 content hash 生成 external_key，
 * 并在写入侧实现"三段匹配"（见 packages/database 的 upsertEvent）：
 *   ① (game_server, kind, external_key) 命中 → 原地更新
 *   ② 同 (game_server, kind, title_norm) 且 starts_at 相差 ≤ 30 天 → 视为改期，更新 + 记 event_changes
 *   ③ 都不命中 → 插入新行
 */
export const events = mysqlTable('events', {
  id: bigint('id', { mode: 'number', unsigned: true }).autoincrement().primaryKey(),
  gameServerId: varchar('game_server_id', { length: 32 }).notNull().references(() => gameServers.id),
  kind: varchar('kind', { length: 16 }).notNull(),              // event|gacha|maintenance|version|code|other
  /** sha1(gameServerId|kind|title_norm|start_bucket) —— 40 hex */
  externalKey: varchar('external_key', { length: 40 }).notNull(),
  title: varchar('title', { length: 255 }).notNull(),
  /** 归一化标题（去书名号/空格/全半角），供三段匹配第②段用 */
  titleNorm: varchar('title_norm', { length: 191 }).notNull(),
  subtitle: varchar('subtitle', { length: 255 }),               // 「刻律德菈(雷)、芙宁娜(水)」
  category: varchar('category', { length: 32 }),                // 常规活动 / 特殊活动 / 剧情活动…
  startsAt: now('starts_at'),                                   // NULL = 源站未给（如「版本更新后」）
  endsAt: now('ends_at'),
  /** 时间精度：exact=源站给出明确钟点；inferred=由「维护结束后」等推算；unknown=只有月度 */
  timeConfidence: varchar('time_confidence', { length: 16 }).notNull().default('exact'),
  status: varchar('status', { length: 16 }).notNull().default('active'), // scheduled|active|ended|cancelled|postponed
  rawTimeText: varchar('raw_time_text', { length: 255 }),       // 原样「11-04 06:00 ~ 11-24 17:59」
  sourceId: varchar('source_id', { length: 40 }).references(() => sources.id),
  sourceUrl: varchar('source_url', { length: 1024 }),
  sourceTrust: varchar('source_trust', { length: 16 }).notNull().default('official'),
  /** 本行内容指纹：title|start|end|category —— 变了才写 event_changes，避免噪声 */
  contentHash: varchar('content_hash', { length: 40 }).notNull(),
  /** 源站本轮抓取失败、本行沿用旧值（对应 core 的 gachaStale/eventStale） */
  isStale: tinyint('is_stale').notNull().default(0),
  firstSeenAt: now('first_seen_at').notNull(),
  lastSeenAt: now('last_seen_at').notNull(),
  updatedAt: now('updated_at').notNull(),
}, (t) => [
  uniqueIndex('uq_event_server_kind_key').on(t.gameServerId, t.kind, t.externalKey),
  index('idx_event_window').on(t.gameServerId, t.endsAt),
  index('idx_event_ends').on(t.endsAt, t.status),
  index('idx_event_title_norm').on(t.gameServerId, t.kind, t.titleNorm),
]);

/** 排期变更审计：延期 / 取消 / 改期 / 复活 / 消失，一次一行。永不删除（需求 §5-B-6）。 */
export const eventChanges = mysqlTable('event_changes', {
  id: bigint('id', { mode: 'number', unsigned: true }).autoincrement().primaryKey(),
  eventId: bigint('event_id', { mode: 'number', unsigned: true }).notNull().references(() => events.id),
  changeType: varchar('change_type', { length: 24 }).notNull(), // created|rescheduled|ended_early|cancelled|restored|vanished|source_failed
  oldValues: json('old_values'),
  newValues: json('new_values'),
  syncRunId: bigint('sync_run_id', { mode: 'number', unsigned: true }),
  detectedAt: now('detected_at').notNull(),
}, (t) => [index('idx_change_event').on(t.eventId, t.detectedAt)]);

// ───────────────────────────── 个人数据（与公开数据分离） ─────────────────────────────

/** 用户层面单人设置（本产品是"个人软件"，但保留 user_id 以便将来多用户化）。 */
export const userPreferences = mysqlTable('user_preferences', {
  id: int('id').autoincrement().primaryKey(),
  userId: varchar('user_id', { length: 32 }).notNull().default('me'),
  displayName: varchar('display_name', { length: 64 }),
  timezone: varchar('timezone', { length: 64 }).notNull().default('Asia/Shanghai'),
  locale: varchar('locale', { length: 16 }).notNull().default('zh-CN'),
  theme: varchar('theme', { length: 16 }).notNull().default('system'),   // light|dark|system
  weekStart: tinyint('week_start').notNull().default(1),                 // 1=周一
  activeChannels: json('active_channels'),                               // ["feishu","qq"]
  digestEnabled: tinyint('digest_enabled').notNull().default(1),
  digestTime: varchar('digest_time', { length: 5 }).notNull().default('08:00'),
  quietHours: varchar('quiet_hours', { length: 16 }),                    // "23:00-07:00"
  onlyImportant: tinyint('only_important').notNull().default(0),
  updatedAt: now('updated_at').notNull(),
}, (t) => [uniqueIndex('uq_pref_user').on(t.userId)]);

/** 关注关系 + 展示偏好（需求 §5-A）。 */
export const gameSubscriptions = mysqlTable('game_subscriptions', {
  id: int('id').autoincrement().primaryKey(),
  userId: varchar('user_id', { length: 32 }).notNull().default('me'),
  gameServerId: varchar('game_server_id', { length: 32 }).notNull().references(() => gameServers.id),
  isFollowed: tinyint('is_followed').notNull().default(1),
  displayName: varchar('display_name', { length: 64 }),   // 自定义名称（覆盖 games.name）
  sortOrder: int('sort_order').notNull().default(100),
  notifyLevel: varchar('notify_level', { length: 16 }).notNull().default('normal'), // normal|important|off
  createdAt: now('created_at').notNull(),
  updatedAt: now('updated_at').notNull(),
}, (t) => [uniqueIndex('uq_follow_user_server').on(t.userId, t.gameServerId)]);

/** 月卡 / 订阅（需求 §5-C）。到期日按**游戏本地日期**存 DATE，避免时区漂移。 */
export const subscriptions = mysqlTable('subscriptions', {
  id: int('id').autoincrement().primaryKey(),
  userId: varchar('user_id', { length: 32 }).notNull().default('me'),
  gameServerId: varchar('game_server_id', { length: 32 }).notNull().references(() => gameServers.id),
  accountLabel: varchar('account_label', { length: 64 }),          // 「主号」——只做标识，不存账号密码
  planName: varchar('plan_name', { length: 64 }).notNull(),        // 「空月祝福」
  planType: varchar('plan_type', { length: 16 }).notNull().default('monthly_card'),
  startsOn: date('starts_on'),
  expiresOn: date('expires_on').notNull(),
  /** 续费叠加规则（不同游戏不同）：stack|extend_from_expiry|extend_from_today|reset */
  stackRule: varchar('stack_rule', { length: 24 }).notNull().default('extend_from_expiry'),
  dailyClaimEnabled: tinyint('daily_claim_enabled').notNull().default(0),
  remindEnabled: tinyint('remind_enabled').notNull().default(1),
  /** 提前 N 天提醒：[7,3,1]（JSON 数组，需求 §5-E 默认值） */
  remindDaysBefore: json('remind_days_before'),
  /** 提醒渠道子集；NULL = 用全局 activeChannels */
  channels: json('channels'),
  status: varchar('status', { length: 16 }).notNull().default('active'), // active|expired|paused
  note: text('note'),
  createdAt: now('created_at').notNull(),
  updatedAt: now('updated_at').notNull(),
}, (t) => [
  index('idx_sub_user_expiry').on(t.userId, t.expiresOn),
  index('idx_sub_server').on(t.gameServerId),
]);

/** 续费历史（需求 §5-C "续费记录"）。 */
export const subscriptionRenewals = mysqlTable('subscription_renewals', {
  id: int('id').autoincrement().primaryKey(),
  subscriptionId: int('subscription_id').notNull().references(() => subscriptions.id),
  renewedOn: date('renewed_on').notNull(),
  daysAdded: int('days_added').notNull(),
  expiresBefore: date('expires_before'),
  expiresAfter: date('expires_after').notNull(),
  amount: decimal('amount', { precision: 10, scale: 2 }),
  currency: varchar('currency', { length: 8 }),
  source: varchar('source', { length: 16 }).notNull().default('manual'), // manual|api|import
  note: varchar('note', { length: 255 }),
  createdAt: now('created_at').notNull(),
}, (t) => [index('idx_renewal_sub').on(t.subscriptionId, t.renewedOn)]);

/** 个人进度（需求 §5-D）：与 events 一对一，公开数据刷新**永不覆盖**本表。 */
export const eventProgress = mysqlTable('event_progress', {
  id: bigint('id', { mode: 'number', unsigned: true }).autoincrement().primaryKey(),
  userId: varchar('user_id', { length: 32 }).notNull().default('me'),
  eventId: bigint('event_id', { mode: 'number', unsigned: true }).notNull().references(() => events.id),
  /** not_started|in_progress|completed|reward_claimed|ignored */
  status: varchar('status', { length: 16 }).notNull().default('not_started'),
  completedAt: now('completed_at'),
  rewardClaimedAt: now('reward_claimed_at'),
  note: varchar('note', { length: 512 }),
  updatedAt: now('updated_at').notNull(),
}, (t) => [uniqueIndex('uq_progress_user_event').on(t.userId, t.eventId)]);

// ───────────────────────────── 提醒（幂等 + 逐渠道投递状态） ─────────────────────────────

/**
 * 提醒规则（需求 §5-E）。offset_minutes 存"提前量"，与事件/订阅独立，便于按游戏覆盖。
 * 同一 stage 只发一次由 reminder_occurrences 的唯一键保证，不靠规则表。
 */
export const reminderRules = mysqlTable('reminder_rules', {
  id: int('id').autoincrement().primaryKey(),
  userId: varchar('user_id', { length: 32 }).notNull().default('me'),
  /** global | game | subscription | event */
  scope: varchar('scope', { length: 16 }).notNull().default('global'),
  gameServerId: varchar('game_server_id', { length: 32 }).references(() => gameServers.id),
  subscriptionId: int('subscription_id').references(() => subscriptions.id),
  /** subscription_expiry | event_end | event_start | maintenance | code_expiry */
  kind: varchar('kind', { length: 32 }).notNull(),
  /** 提前量（分钟）：月卡 [10080,4320,1440]，活动 [4320,1440,360] */
  offsetsMinutes: json('offsets_minutes').notNull(),
  channels: json('channels').notNull(),
  minPriority: varchar('min_priority', { length: 16 }).notNull().default('normal'), // normal|important
  enabled: tinyint('enabled').notNull().default(1),
  updatedAt: now('updated_at').notNull(),
}, (t) => [index('idx_rule_scope').on(t.scope, t.gameServerId)]);

/**
 * 待提醒实例（幂等核心）。唯一键 = (target_type, target_id, stage_key, channel)
 * ⇒ 相同提醒阶段在同一渠道**只会存在一行**；并发领取用 claim_token + claimed_at 乐观锁。
 * 需求 §5-E「相同提醒阶段不得重复通知」「失败重试」「幂等控制」全部落在本表。
 */
export const reminderOccurrences = mysqlTable('reminder_occurrences', {
  id: bigint('id', { mode: 'number', unsigned: true }).autoincrement().primaryKey(),
  userId: varchar('user_id', { length: 32 }).notNull().default('me'),
  /** event | subscription */
  targetType: varchar('target_type', { length: 16 }).notNull(),
  targetId: bigint('target_id', { mode: 'number', unsigned: true }).notNull(),
  /** 阶段键：如 sub:7d / evt:72h / evt:start:24h —— 与规则 offset 对应 */
  stageKey: varchar('stage_key', { length: 32 }).notNull(),
  channel: varchar('channel', { length: 24 }).notNull(),        // feishu|qq|webhook|webpush
  dueAt: now('due_at').notNull(),
  priority: varchar('priority', { length: 16 }).notNull().default('normal'),
  /** pending | claimed | sent | failed | skipped | acked */
  status: varchar('status', { length: 16 }).notNull().default('pending'),
  claimToken: varchar('claim_token', { length: 48 }),           // 并发领取租约
  claimedAt: now('claimed_at'),
  claimExpiresAt: now('claim_expires_at'),
  attempts: int('attempts').notNull().default(0),
  lastError: varchar('last_error', { length: 512 }),
  sentAt: now('sent_at'),
  ackedAt: now('acked_at'),
  createdAt: now('created_at').notNull(),
  updatedAt: now('updated_at').notNull(),
}, (t) => [
  uniqueIndex('uq_occ_target_stage_channel').on(t.targetType, t.targetId, t.stageKey, t.channel),
  index('idx_occ_due').on(t.status, t.dueAt),
]);

/** 投递记录（需求 §5-E + §9-4：不能因为"生成了文本"就算投递成功）。 */
export const notificationLog = mysqlTable('notification_log', {
  id: bigint('id', { mode: 'number', unsigned: true }).autoincrement().primaryKey(),
  occurrenceId: bigint('occurrence_id', { mode: 'number', unsigned: true }).notNull().references(() => reminderOccurrences.id),
  channel: varchar('channel', { length: 24 }).notNull(),
  attemptNo: int('attempt_no').notNull().default(1),
  /** pending | succeeded | failed */
  result: varchar('result', { length: 16 }).notNull(),
  providerMsgId: varchar('provider_msg_id', { length: 128 }),
  httpStatus: int('http_status'),
  error: varchar('error', { length: 512 }),
  payload: json('payload'),
  attemptedAt: now('attempted_at').notNull(),
}, (t) => [index('idx_notify_occ').on(t.occurrenceId, t.attemptNo)]);

// ───────────────────────────── 同步与运维 ─────────────────────────────

/** 一轮同步（需求 §7-12 运维接口的数据基础）。 */
export const syncRuns = mysqlTable('sync_runs', {
  id: bigint('id', { mode: 'number', unsigned: true }).autoincrement().primaryKey(),
  trigger: varchar('trigger', { length: 16 }).notNull().default('cron'), // cron|manual|startup|api
  status: varchar('status', { length: 16 }).notNull().default('running'), // running|ok|partial|failed
  coreVersion: varchar('core_version', { length: 32 }),
  startedAt: now('started_at').notNull(),
  finishedAt: now('finished_at'),
  durationMs: int('duration_ms'),
  serversTotal: int('servers_total').notNull().default(0),
  okCount: int('ok_count').notNull().default(0),
  nomatchCount: int('nomatch_count').notNull().default(0),
  downCount: int('down_count').notNull().default(0),
  errorSummary: json('error_summary'),
}, (t) => [index('idx_sync_started').on(t.startedAt)]);

/** 逐条目逐侧结果（对应 core 的 selfCheck 报告 + gachaFail/eventFail 三态）。 */
export const syncRunItems = mysqlTable('sync_run_items', {
  id: bigint('id', { mode: 'number', unsigned: true }).autoincrement().primaryKey(),
  syncRunId: bigint('sync_run_id', { mode: 'number', unsigned: true }).notNull().references(() => syncRuns.id),
  gameServerId: varchar('game_server_id', { length: 32 }).notNull(),
  side: varchar('side', { length: 8 }).notNull(),               // gacha|event
  /** ok|nomatch|down|unconfigured|skipped */
  status: varchar('status', { length: 16 }).notNull(),
  itemsCount: int('items_count').notNull().default(0),
  error: varchar('error', { length: 512 }),
  requestCount: int('request_count').notNull().default(0),
  durationMs: int('duration_ms'),
}, (t) => [index('idx_sync_item_run').on(t.syncRunId), index('idx_sync_item_server').on(t.gameServerId, t.side)]);

/** 来源健康（跨轮累积，供 /ops/health 与前端"数据来源"卡片）。 */
export const sourceHealth = mysqlTable('source_health', {
  sourceId: varchar('source_id', { length: 40 }).primaryKey().references(() => sources.id),
  lastOkAt: now('last_ok_at'),
  lastCheckedAt: now('last_checked_at'),
  lastStatus: varchar('last_status', { length: 16 }).notNull().default('unknown'),
  lastError: varchar('last_error', { length: 512 }),
  failStreak: int('fail_streak').notNull().default(0),
  nomatchStreak: int('nomatch_streak').notNull().default(0),
  updatedAt: now('updated_at').notNull(),
});

/** API 客户端（Hermes / 前端 / 脚本）：只存 token 的 sha256，不存明文。 */
export const apiClients = mysqlTable('api_clients', {
  id: varchar('id', { length: 32 }).primaryKey(),
  name: varchar('name', { length: 64 }).notNull(),               // hermes / web / cli
  tokenHash: varchar('token_hash', { length: 64 }).notNull(),   // sha256 hex
  scopes: json('scopes').notNull(),                              // ["read","write","reminders"]
  enabled: tinyint('enabled').notNull().default(1),
  lastUsedAt: now('last_used_at'),
  createdAt: now('created_at').notNull(),
}, (t) => [uniqueIndex('uq_client_token').on(t.tokenHash)]);