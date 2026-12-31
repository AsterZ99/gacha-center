/**
 * Gacha Center — MariaDB 数据模型（drizzle-orm mysql-core）
 *
 * 真源：本文件。迁移 SQL 由 `scripts/gen-ddl.mjs` 用 drizzle-kit 的纯函数接口离线生成
 * （不需要影子库 —— 这是选 drizzle 而不是 prisma 的关键理由，见 ADR-002）。
 *
 * 与 Phase 0 草案（poc/db/schema.ts）的差异（已在 ADR-004/005/012 拍板）：
 *   · events 去掉单列 time_confidence，改为**分侧** starts_confidence / ends_confidence（ADR-005）；
 *   · events 增加稳定身份三列 source_namespace / source_notice_id / source_item_id（ADR-004/012）；
 *   · events 增加 needs_review（身份/时间待核对的兜底桶，ADR-004/011）；
 *   · 稳定四元组唯一键 uq_event_stable（区服 + 命名空间 + 公告ID + 子项ID）。
 *
 * 命名约定：表名 snake_case 复数；时刻列 `_at`（DATETIME(3)，**UTC 存储**）；业务日期列 `_date`（DATE）；
 * 布尔用 tinyint(1)。连接串必须带 charset=utf8mb4（中文 + emoji）。
 */

import {
  mysqlTable, varchar, text, tinyint, int, bigint, datetime, date, decimal,
  json, uniqueIndex, index,
} from 'drizzle-orm/mysql-core';

const now = (name: string) => datetime(name, { mode: 'date', fsp: 3 });

// ───────────────────────────── 游戏目录（公开数据） ─────────────────────────────

/** 游戏本体。**不在业务逻辑里硬编码具体游戏**：由 core 条目注册表同步而来。 */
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

/** 游戏区服。core 的条目（ba-cn / ba-jp / hl / hl-jp…）在这里落到 (游戏, 区服) 上（ADR-003）。 */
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
  /** 可信度：official=官方；community=社区 wiki；third_party=第三方聚合；manual=手填（AGENTS §3.3） */
  trust: varchar('trust', { length: 16 }).notNull().default('official'),
  isActive: tinyint('is_active').notNull().default(1),
  createdAt: now('created_at').notNull(),
  updatedAt: now('updated_at').notNull(),
}, (t) => [uniqueIndex('uq_source_server_side_key').on(t.gameServerId, t.side, t.sourceKey)]);

/**
 * 活动 / 卡池 / 维护 / 版本 / 兑换码 —— 统一成"排期条目"。
 *
 * 身份（ADR-004/012，最容易出数据事故的地方）：
 *   1) 稳定四元组 = game_server_id + source_namespace + source_notice_id + source_item_id；
 *      三者齐备才算稳定；公告 ID **单独**不够（同一公告常含多期卡池/多个活动）。
 *   2) 无稳定 ID 时，只有「同源 + 同区服 + 同类型 + 同标题 + 窗口重叠 + 候选唯一」才自动匹配。
 *   3) 其余进 needs_review，**保留旧行**。
 *   ❌ 禁止按"N 天间隙"合并；❌ 禁止凭同名把旧行标 superseded；❌ 禁止清空已知身份。
 *
 * 时间（ADR-005/013）：starts/ends 的 confidence **分开**；starts_at 可为 NULL（源站只写「版本更新后」）。
 */
export const events = mysqlTable('events', {
  id: bigint('id', { mode: 'number', unsigned: true }).autoincrement().primaryKey(),
  gameServerId: varchar('game_server_id', { length: 32 }).notNull().references(() => gameServers.id),
  kind: varchar('kind', { length: 16 }).notNull(),              // event|gacha|maintenance|version|code|other
  /** 内容指纹 sha1(区服|类型|归一标题|起始日)。**绝不能**用 core 的位置型 key（genshin:gacha:0） */
  externalKey: varchar('external_key', { length: 40 }).notNull(),
  title: varchar('title', { length: 255 }).notNull(),
  /** 归一化标题（NFKC + 去标点 + 小写）。191 长度是为了 utf8mb4 唯一索引不超 768 字节 */
  titleNorm: varchar('title_norm', { length: 191 }).notNull(),
  subtitle: varchar('subtitle', { length: 255 }),               // 「刻律德菈(雷)、芙宁娜(水)」
  category: varchar('category', { length: 32 }),                // 常规活动 / 特殊活动 / 剧情活动…
  startsAt: now('starts_at'),                                   // NULL = 源站未给（如「版本更新后」）
  endsAt: now('ends_at'),
  /** 分侧可信度：exact=源站明确钟点；inferred=有推算依据（需记录来源，ADR-013）；unknown=缺失 */
  startsConfidence: varchar('starts_confidence', { length: 16 }).notNull().default('exact'),
  endsConfidence: varchar('ends_confidence', { length: 16 }).notNull().default('exact'),
  status: varchar('status', { length: 16 }).notNull().default('active'), // scheduled|active|ended|cancelled|postponed|vanished
  rawTimeText: varchar('raw_time_text', { length: 255 }),       // 原样「11-04 06:00 ~ 11-24 17:59」
  /** 稳定身份（ADR-004）：三者齐备才可生成 stableId；迁移/上游缺 ID 时只允许"更完整"，不允许退化（ADR-012） */
  sourceNamespace: varchar('source_namespace', { length: 64 }),
  sourceNoticeId: varchar('source_notice_id', { length: 191 }),
  sourceItemId: varchar('source_item_id', { length: 191 }),
  /** 身份/时间未确认（ADR-004 兜底桶）：不参与提醒，日历灰显，反复同步复用同一条（ADR-011） */
  needsReview: tinyint('needs_review').notNull().default(0),
  sourceId: varchar('source_id', { length: 40 }).references(() => sources.id),
  sourceUrl: varchar('source_url', { length: 1024 }),
  sourceTrust: varchar('source_trust', { length: 16 }).notNull().default('official'),
  /** 本行内容指纹：title|start|end|category —— 变了才写 event_changes，避免噪声 */
  contentHash: varchar('content_hash', { length: 40 }).notNull(),
  /** 源站本轮抓取失败、本行沿用旧值（AGENTS §3.2：失败只标 stale，不删数据） */
  isStale: tinyint('is_stale').notNull().default(0),
  /** 人工核对确认后的时间覆盖：同步不得用上游旧值静默改回（ADR-004 / M5 核对闭环） */
  manualOverride: tinyint('manual_override').notNull().default(0),
  manualOverrideAt: now('manual_override_at'),
  manualOverrideNote: varchar('manual_override_note', { length: 512 }),
  /** 审核乐观并发版本：仅开始/结束/分侧可信度/状态变化时 +1（与 updated_at 解耦） */
  reviewVersion: bigint('review_version', { mode: 'number', unsigned: true }).notNull().default(1),
  firstSeenAt: now('first_seen_at').notNull(),
  lastSeenAt: now('last_seen_at').notNull(),
  updatedAt: now('updated_at').notNull(),
}, (t) => [
  uniqueIndex('uq_event_server_kind_key').on(t.gameServerId, t.kind, t.externalKey),
  /** 稳定四元组唯一键：MariaDB 的 UNIQUE 允许多行 NULL，故无稳定 ID 的行不受约束 */
  uniqueIndex('uq_event_stable').on(t.gameServerId, t.sourceNamespace, t.sourceNoticeId, t.sourceItemId),
  index('idx_event_window').on(t.gameServerId, t.endsAt),
  index('idx_event_ends').on(t.endsAt, t.status),
  index('idx_event_title_norm').on(t.gameServerId, t.kind, t.titleNorm),
]);

/** 排期变更审计：延期 / 取消 / 改期 / 复活 / 消失，一次一行。只增不改（P6）。 */
export const eventChanges = mysqlTable('event_changes', {
  id: bigint('id', { mode: 'number', unsigned: true }).autoincrement().primaryKey(),
  eventId: bigint('event_id', { mode: 'number', unsigned: true }).notNull().references(() => events.id),
  changeType: varchar('change_type', { length: 24 }).notNull(), // created|rescheduled|postponed|ended_early|cancelled|restored|vanished|source_failed|identity_preserved|confidence_changed|kind_migrated|review_resolved
  oldValues: json('old_values'),
  newValues: json('new_values'),
  syncRunId: bigint('sync_run_id', { mode: 'number', unsigned: true }),
  detectedAt: now('detected_at').notNull(),
}, (t) => [index('idx_change_event').on(t.eventId, t.detectedAt)]);

// ───────────────────────────── 个人数据（与公开数据物理分离） ─────────────────────────────

/** 单人设置的保留多用户字段（个人软件，但保留 user_id 便于将来扩展）。 */
export const userPreferences = mysqlTable('user_preferences', {
  id: int('id').autoincrement().primaryKey(),
  userId: varchar('user_id', { length: 32 }).notNull().default('me'),
  displayName: varchar('display_name', { length: 64 }),
  timezone: varchar('timezone', { length: 64 }).notNull().default('Asia/Shanghai'),
  locale: varchar('locale', { length: 16 }).notNull().default('zh-CN'),
  theme: varchar('theme', { length: 16 }).notNull().default('system'),   // light|dark|system
  weekStart: tinyint('week_start').notNull().default(1),                 // 1=周一
  showForeignServers: tinyint('show_foreign_servers').notNull().default(0),
  onboardingDone: tinyint('onboarding_done').notNull().default(0),
  prefVersion: int('pref_version').notNull().default(0),
  syncScope: varchar('sync_scope', { length: 16 }).notNull().default('all'),   // all|followed
  sourceToggles: json('source_toggles'),                                 // {"<serverId>:<side>": false}
  activeChannels: json('active_channels'),                               // ["feishu","qq"]
  digestEnabled: tinyint('digest_enabled').notNull().default(1),
  digestTime: varchar('digest_time', { length: 5 }).notNull().default('08:00'),
  quietHours: varchar('quiet_hours', { length: 16 }),                    // "23:00-07:00"
  onlyImportant: tinyint('only_important').notNull().default(0),
  updatedAt: now('updated_at').notNull(),
}, (t) => [uniqueIndex('uq_pref_user').on(t.userId)]);

/** 关注关系 + 展示偏好。 */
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

/** 月卡 / 订阅。到期日按**游戏本地日期**存 DATE，避免时区漂移。 */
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
  /** 提前 N 天提醒：[7,3,1]（JSON 数组） */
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

/** 续费历史（ADR-009：单事务更新周期 + 作废旧提醒 + 写台账）。 */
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

/** 个人进度：与 events 一对一，公开数据刷新**永不覆盖**本表。 */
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
 * 提醒规则。同一 stage 只发一次由 reminder_occurrences 的唯一键保证，不靠规则表。
 */
/** 周期任务本期完成状态（服务端持久化；period_start 用 UTC datetime）。 */
export const recurringTaskCompletions = mysqlTable('recurring_task_completions', {
  id: bigint('id', { mode: 'number', unsigned: true }).autoincrement().primaryKey(),
  userId: varchar('user_id', { length: 32 }).notNull().default('me'),
  taskId: varchar('task_id', { length: 64 }).notNull(),
  periodStart: now('period_start').notNull(),
  /** epoch ms 字符串：跨连接会话时区稳定，用于提醒 stage_key 关联。 */
  periodKey: varchar('period_key', { length: 24 }).notNull().default(''),
  completedAt: now('completed_at').notNull(),
  createdAt: now('created_at').notNull(),
  updatedAt: now('updated_at').notNull(),
}, (t) => [
  uniqueIndex('uq_recurring_completion').on(t.userId, t.taskId, t.periodStart),
  index('idx_recurring_completion_user').on(t.userId, t.taskId),
]);

export const reminderRules = mysqlTable('reminder_rules', {
  id: int('id').autoincrement().primaryKey(),
  userId: varchar('user_id', { length: 32 }).notNull().default('me'),
  /** global | game | subscription | event */
  scope: varchar('scope', { length: 16 }).notNull().default('global'),
  gameServerId: varchar('game_server_id', { length: 32 }).references(() => gameServers.id),
  subscriptionId: int('subscription_id').references(() => subscriptions.id),
  /** subscription_expiry | event_end | event_start | maintenance | code_expiry | reward_deadline（ADR-013） */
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
 * ⇒ 相同提醒阶段在同一渠道**只会存在一行**；并发领取用 claim_token + claim_expires_at 乐观锁（ADR-007）。
 */
export const reminderOccurrences = mysqlTable('reminder_occurrences', {
  id: bigint('id', { mode: 'number', unsigned: true }).autoincrement().primaryKey(),
  userId: varchar('user_id', { length: 32 }).notNull().default('me'),
  /** event | subscription */
  targetType: varchar('target_type', { length: 16 }).notNull(),
  targetId: bigint('target_id', { mode: 'number', unsigned: true }).notNull(),
  /** 阶段键：如 sub:7d / evt:72h / evt:start:24h —— 与规则 offset 对应 */
  stageKey: varchar('stage_key', { length: 96 }).notNull(),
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

/** 投递记录：只有带回 provider_msg_id 的 ack 才算发送成功（ADR-007）。 */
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

/** 一轮同步（/ops/sync-status 的数据基础）。 */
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
  /** 整区服采集器的共享请求数（运行级）：本轮所有 entry 的整区服 attempts 增量之和（逐侧 request_count 不含它）。 */
  sharedRequestCount: int('shared_request_count').notNull().default(0),
  errorSummary: json('error_summary'),
}, (t) => [index('idx_sync_started').on(t.startedAt)]);

/** 逐条目逐侧结果（对应 core 的 gachaFail/eventFail 三态；健康度按"游戏 × 侧"统计 —— `okAt` 语义陷阱，data-sources §3 G5）。 */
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

/** 来源健康（跨轮累积）。 */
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

/** API 客户端：只存 token 的 sha256，不存明文。 */
export const apiClients = mysqlTable('api_clients', {
  id: varchar('id', { length: 32 }).primaryKey(),
  name: varchar('name', { length: 64 }).notNull(),               // hermes / web / cli
  tokenHash: varchar('token_hash', { length: 64 }).notNull(),   // sha256 hex
  scopes: json('scopes').notNull(),                              // ["read","write","reminders"]
  enabled: tinyint('enabled').notNull().default(1),
  lastUsedAt: now('last_used_at'),
  createdAt: now('created_at').notNull(),
}, (t) => [uniqueIndex('uq_client_token').on(t.tokenHash)]);

/** Agent 提交的候选排期（M5）：先入此表，人工核对后才写入 events。 */
export const eventCandidates = mysqlTable('event_candidates', {
  id: bigint('id', { mode: 'number', unsigned: true }).autoincrement().primaryKey(),
  gameServerId: varchar('game_server_id', { length: 32 }).notNull().references(() => gameServers.id),
  kind: varchar('kind', { length: 16 }).notNull(),
  title: varchar('title', { length: 255 }).notNull(),
  subtitle: varchar('subtitle', { length: 255 }),
  startsAt: now('starts_at'),
  endsAt: now('ends_at'),
  startsConfidence: varchar('starts_confidence', { length: 16 }).notNull().default('unknown'),
  endsConfidence: varchar('ends_confidence', { length: 16 }).notNull().default('unknown'),
  sourceUrl: varchar('source_url', { length: 1024 }).notNull(),
  sourceLabel: varchar('source_label', { length: 64 }).notNull(),
  sourceTrust: varchar('source_trust', { length: 16 }).notNull().default('community'),
  evidence: text('evidence'),
  /** 新活动候选的来源身份（确认/采集复用同一个事件 ID） */
  sourceKey: varchar('source_key', { length: 96 }),
  sourceNamespace: varchar('source_namespace', { length: 64 }),
  sourceNoticeId: varchar('source_notice_id', { length: 191 }),
  sourceItemId: varchar('source_item_id', { length: 191 }),
  /** pending | accepted | rejected */
  status: varchar('status', { length: 16 }).notNull().default('pending'),
  targetEventId: bigint('target_event_id', { mode: 'number', unsigned: true }).references(() => events.id, { onDelete: 'set null' }),
  reviewNote: varchar('review_note', { length: 512 }),
  reviewedBy: varchar('reviewed_by', { length: 64 }),
  reviewedAt: now('reviewed_at'),
  createdByClient: varchar('created_by_client', { length: 32 }),
  contentHash: varchar('content_hash', { length: 40 }).notNull(),
  createdAt: now('created_at').notNull(),
  updatedAt: now('updated_at').notNull(),
}, (t) => [uniqueIndex('uq_candidate_hash').on(t.contentHash), index('idx_candidate_status').on(t.status, t.createdAt)]);

/** 写接口幂等（AGENTS §5：Idempotency-Key 24h 内同 key 同 payload 复放）。 */
export const idempotencyKeys = mysqlTable('idempotency_keys', {
  key: varchar('key', { length: 191 }).primaryKey(),
  requestHash: varchar('request_hash', { length: 64 }).notNull(),
  statusCode: int('status_code').notNull(),
  responseJson: json('response_json').notNull(),
  createdAt: now('created_at').notNull(),
  expiresAt: now('expires_at').notNull(),
}, (t) => [index('idx_idem_expires').on(t.expiresAt)]);

/** 内部表：迁移记账（不是业务表之一）。 */
export const schemaMigrations = mysqlTable('schema_migrations', {
  version: varchar('version', { length: 32 }).primaryKey(),
  name: varchar('name', { length: 191 }).notNull(),
  checksum: varchar('checksum', { length: 64 }).notNull(),
  appliedAt: now('applied_at').notNull(),
});

export const allTables = {
  games, gameServers, sources, events, eventChanges,
  userPreferences, gameSubscriptions, subscriptions, subscriptionRenewals, eventProgress,
  reminderRules, reminderOccurrences, notificationLog, recurringTaskCompletions,
  syncRuns, syncRunItems, sourceHealth, apiClients, idempotencyKeys, eventCandidates, schemaMigrations,
};
