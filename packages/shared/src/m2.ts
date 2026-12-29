// M2 契约：个人进度 / 月卡 / 提醒 / 运维。全部从 zod 派生 → 路由校验 + OpenAPI + 前端类型同源。
import { z } from 'zod';
import {
  rfc3339Schema, eventDtoSchema, sourceTrustSchema, progressDtoSchema, progressStatusSchema,
  confidenceSchema, eventKindSchema,
} from './base.ts';

// ───────────────────────────── 身份与权限（ADR-007 / api.md §5） ─────────────────────────────

export const SCOPE_VALUES = ['read', 'write', 'reminders', 'review', 'admin'] as const;
export const scopeSchema = z.enum(SCOPE_VALUES);
export type Scope = (typeof SCOPE_VALUES)[number];

// ───────────────────────────── 个人进度（需求 §5-D，五态） ─────────────────────────────

// 进度五态/进度 DTO 定义在 base.ts（eventDto.progress 需要），这里统一 re-export。
export {
  PROGRESS_STATUS_VALUES, progressStatusSchema, TERMINAL_PROGRESS, progressDtoSchema,
} from './base.ts';
export type { ProgressStatus, ProgressDto } from './base.ts';

export const dateOnlySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '日期必须是 YYYY-MM-DD（游戏本地日）');

export const DELIVERY_CHANNEL_VALUES = ['feishu', 'qq', 'webhook', 'webpush'] as const;
export const deliveryChannelSchema = z.enum(DELIVERY_CHANNEL_VALUES);

export const progressUpsertSchema = z.object({
  status: progressStatusSchema,
  note: z.string().max(512).optional(),
});
export type ProgressUpsert = z.infer<typeof progressUpsertSchema>;

export const todoQuerySchema = z.object({
  /** 默认返回未完成（not_started/in_progress） */
  status: z.union([progressStatusSchema, z.array(progressStatusSchema).min(1)]).optional(),
  gameServerId: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional(),
  /** 默认包含 needsReview 行；Agent 正式列表可传 false */
  includeNeedsReview: z.preprocess((value) => {
    if (value === true || value === 1 || value === 'true' || value === '1') return true;
    if (value === false || value === 0 || value === 'false' || value === '0') return false;
    return value;
  }, z.boolean()).default(true),
  /** 分页偏移；MCP 用不透明 cursor 包装 */
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});
export type TodoQuery = z.infer<typeof todoQuerySchema>;

export const todoItemSchema = eventDtoSchema.extend({
  progress: progressDtoSchema.nullable(),
});
export const todoResponseSchema = z.object({
  generatedAt: rfc3339Schema,
  total: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  nextCursor: z.string().nullable(),
  items: z.array(todoItemSchema),
});
export type TodoResponse = z.infer<typeof todoResponseSchema>;

// ───────────────────────────── 月卡（需求 §5-C / ADR-009） ─────────────────────────────

export const STACK_RULE_VALUES = ['stack', 'extend_from_expiry', 'extend_from_today', 'reset'] as const;
export const stackRuleSchema = z.enum(STACK_RULE_VALUES);
export type StackRule = (typeof STACK_RULE_VALUES)[number];

export const subscriptionStatusSchema = z.enum(['active', 'expired', 'paused']);

export const subscriptionDtoSchema = z.object({
  id: z.number().int(),
  gameServerId: z.string(),
  accountLabel: z.string().nullable(),
  planName: z.string(),
  planType: z.string(),
  startsOn: dateOnlySchema.nullable(),
  expiresOn: dateOnlySchema,
  stackRule: stackRuleSchema,
  remindEnabled: z.boolean(),
  remindDaysBefore: z.array(z.number().int()).nullable(),
  channels: z.array(z.string()).nullable(),
  status: subscriptionStatusSchema,
  /** 剩余天数（按服务端当天/到期日算；已过期 = 0/负数由服务端裁剪） */
  daysRemaining: z.number().int(),
  nextReminderStage: z.string().nullable(),
  note: z.string().nullable(),
  createdAt: rfc3339Schema,
  updatedAt: rfc3339Schema,
});
export type SubscriptionDto = z.infer<typeof subscriptionDtoSchema>;

export const subscriptionListResponseSchema = z.object({
  generatedAt: rfc3339Schema,
  items: z.array(subscriptionDtoSchema),
});
export type SubscriptionListResponse = z.infer<typeof subscriptionListResponseSchema>;

export const subscriptionCreateSchema = z.object({
  gameServerId: z.string().min(1),
  planName: z.string().min(1).max(64),
  planType: z.string().max(16).optional(),
  accountLabel: z.string().max(64).nullable().optional(),
  startsOn: dateOnlySchema.nullable().optional(),
  expiresOn: dateOnlySchema,
  stackRule: stackRuleSchema.optional(),
  remindEnabled: z.boolean().optional(),
  /** 提前 N 天，默认 [7,3,1]（需求 §5-E F1） */
  remindDaysBefore: z.array(z.number().int().min(0).max(365)).max(20).nullable().optional(),
  channels: z.array(z.string().max(24)).max(8).nullable().optional(),
  note: z.string().max(512).nullable().optional(),
});
export type SubscriptionCreate = z.infer<typeof subscriptionCreateSchema>;

export const subscriptionPatchSchema = z.object({
  expiresOn: dateOnlySchema.optional(),
  planName: z.string().min(1).max(64).optional(),
  accountLabel: z.string().max(64).nullable().optional(),
  stackRule: stackRuleSchema.optional(),
  remindEnabled: z.boolean().optional(),
  remindDaysBefore: z.array(z.number().int().min(0).max(365)).max(20).nullable().optional(),
  channels: z.array(z.string().max(24)).max(8).nullable().optional(),
  note: z.string().max(512).nullable().optional(),
  status: subscriptionStatusSchema.optional(),
});
export type SubscriptionPatch = z.infer<typeof subscriptionPatchSchema>;

export const renewalCreateSchema = z.object({
  /** 续费新增天数；不给则按当前周期长度（月卡默认 30） */
  daysAdded: z.number().int().min(1).max(365).optional(),
  renewedOn: dateOnlySchema.optional(),
  amount: z.number().nonnegative().optional(),
  currency: z.string().max(8).optional(),
  note: z.string().max(255).optional(),
});
export type RenewalCreate = z.infer<typeof renewalCreateSchema>;

export const renewalDtoSchema = z.object({
  id: z.number().int(),
  subscriptionId: z.number().int(),
  renewedOn: dateOnlySchema,
  daysAdded: z.number().int(),
  expiresBefore: dateOnlySchema.nullable(),
  expiresAfter: dateOnlySchema,
  amount: z.number().nullable(),
  currency: z.string().nullable(),
  source: z.string(),
  note: z.string().nullable(),
  createdAt: rfc3339Schema,
});
export type RenewalDto = z.infer<typeof renewalDtoSchema>;

export const renewalResponseSchema = z.object({
  subscription: subscriptionDtoSchema,
  renewal: renewalDtoSchema,
});
export type RenewalResponse = z.infer<typeof renewalResponseSchema>;

export const renewalListResponseSchema = z.object({
  items: z.array(renewalDtoSchema),
});
export type RenewalListResponse = z.infer<typeof renewalListResponseSchema>;

// ───────────────────────────── 提醒（ADR-007/009） ─────────────────────────────

export const reminderRuleKindSchema = z.enum([
  'subscription_expiry', 'event_end', 'event_start', 'maintenance', 'code_expiry', 'reward_deadline',
]);

export const reminderRuleDtoSchema = z.object({
  id: z.number().int(),
  scope: z.enum(['global', 'game', 'subscription', 'event']),
  gameServerId: z.string().nullable(),
  subscriptionId: z.number().int().nullable(),
  kind: reminderRuleKindSchema,
  offsetsMinutes: z.array(z.number().int().min(0)),
  channels: z.array(z.string()),
  minPriority: z.enum(['normal', 'important']),
  enabled: z.boolean(),
  updatedAt: rfc3339Schema,
});
export type ReminderRuleDto = z.infer<typeof reminderRuleDtoSchema>;
export const reminderRulesResponseSchema = z.object({ items: z.array(reminderRuleDtoSchema) });
export type ReminderRulesResponse = z.infer<typeof reminderRulesResponseSchema>;

export const dueQuerySchema = z.object({
  channel: deliveryChannelSchema.optional(),
  limit: z.coerce.number().int().min(1).max(50).default(10),
});
export type DueQuery = z.infer<typeof dueQuerySchema>;

export const reminderItemSchema = z.object({
  occurrenceId: z.number().int(),
  targetType: z.enum(['event', 'subscription', 'recurring_task']),
  targetId: z.number().int(),
  stageKey: z.string(),
  channel: z.string(),
  priority: z.enum(['normal', 'important']),
  dueAt: rfc3339Schema,
  /** 领取租约（120s）；调用方必须原样回传 */
  claimToken: z.string(),
  title: z.string(),
  message: z.string(),
});
export const dueResponseSchema = z.object({
  generatedAt: rfc3339Schema,
  items: z.array(reminderItemSchema),
});
export type DueResponse = z.infer<typeof dueResponseSchema>;

export const ackResultSchema = z.enum(['sent', 'failed', 'skipped']);
export const ackBodySchema = z.object({
  claimToken: z.string().min(1),
  result: ackResultSchema,
  /** result=sent 时**必须**带 providerMsgId（AGENTS §5：没回执不算成功） */
  providerMsgId: z.string().max(128).optional(),
  error: z.string().max(512).optional(),
}).superRefine((v, ctx) => {
  if (v.result === 'sent' && !v.providerMsgId) {
    ctx.addIssue({ code: 'custom', path: ['providerMsgId'], message: 'result=sent 必须提供 providerMsgId' });
  }
});
export type AckBody = z.infer<typeof ackBodySchema>;

export const ackResponseSchema = z.object({
  occurrenceId: z.number().int(),
  status: z.enum(['sent', 'failed', 'skipped']),
  attempts: z.number().int(),
  sentAt: rfc3339Schema.nullable(),
});
export type AckResponse = z.infer<typeof ackResponseSchema>;

export const reminderBacklogSchema = z.object({
  pending: z.number().int(),
  claimed: z.number().int(),
  /** 最值得告警的指标：最早的待发时间（NULL = 无积压） */
  oldestDueAt: rfc3339Schema.nullable(),
  generatedAt: rfc3339Schema,
});
export type ReminderBacklog = z.infer<typeof reminderBacklogSchema>;

// ───────────────────────────── 运维（api.md §2.1 / ADR-014） ─────────────────────────────

export const healthDetailedSchema = z.object({
  status: z.enum(['ok', 'degraded']),
  db: z.enum(['ok', 'unavailable']),
  sync: z.object({
    lastRunAt: rfc3339Schema.nullable(),
    lastStatus: z.enum(['running', 'ok', 'partial', 'failed', 'skipped', 'none']),
    lastOkAt: rfc3339Schema.nullable(),
    scheduler: z.object({
      enabled: z.boolean(),
      intervalMinutes: z.number().int(),
      startedAt: rfc3339Schema.nullable(),
      lastTickAt: rfc3339Schema.nullable(),
      syncing: z.boolean(),
      syncStartedAt: rfc3339Schema.nullable(),
    }),
  }),
  counts: z.object({
    events: z.number().int(),
    staleEvents: z.number().int(),
    needsReview: z.number().int(),
    pendingReminders: z.number().int(),
  }),
  generatedAt: rfc3339Schema,
});
export type HealthDetailed = z.infer<typeof healthDetailedSchema>;

export const syncStatusItemSchema = z.object({
  sourceId: z.string().nullable(),
  sourceKey: z.string().nullable(),
  gameServerId: z.string(),
  side: z.enum(['gacha', 'event']),
  /** true = 该来源按当前采集目标/来源注册在同步范围内 */
  inSyncScope: z.boolean(),
  lastStatus: z.string(),
  lastCheckedAt: rfc3339Schema.nullable(),
  failStreak: z.number().int(),
  nomatchStreak: z.number().int(),
  staleEvents: z.number().int(),
});
export const syncStatusResponseSchema = z.object({
  generatedAt: rfc3339Schema,
  items: z.array(syncStatusItemSchema),
});
export type SyncStatusResponse = z.infer<typeof syncStatusResponseSchema>;

/** 断源告警：只要有源连续失败达到阈值（默认 3 轮）就返回，Hermes 据此推送。 */
export const opsAlertItemSchema = z.object({
  kind: z.enum(['source_down']),
  gameServerId: z.string(),
  side: z.enum(['gacha', 'event']),
  failStreak: z.number().int().positive(),
  lastError: z.string().nullable(),
  lastCheckedAt: rfc3339Schema.nullable(),
  severity: z.enum(['warning', 'critical']),
});
export type OpsAlertItem = z.infer<typeof opsAlertItemSchema>;

export const opsAlertsResponseSchema = z.object({
  generatedAt: rfc3339Schema,
  threshold: z.number().int().positive(),
  items: z.array(opsAlertItemSchema),
});
export type OpsAlertsResponse = z.infer<typeof opsAlertsResponseSchema>;



// ───────────────────────────── Agent 候选排期（M5） ─────────────────────────────

export const CANDIDATE_STATUS_VALUES = ['pending', 'accepted', 'rejected'] as const;
export const candidateStatusSchema = z.enum(CANDIDATE_STATUS_VALUES);

export const upcomingReminderItemSchema = z.object({
  occurrenceId: z.number().int(),
  targetType: z.enum(['event', 'subscription', 'recurring_task']),
  targetId: z.number().int(),
  gameServerId: z.string().nullable(),
  eventId: z.number().int().nullable(),
  subscriptionId: z.number().int().nullable(),
  taskId: z.string().nullable(),
  channel: z.string(),
  stageKey: z.string(),
  status: z.enum(['pending', 'failed']),
  priority: z.enum(['normal', 'important']),
  dueAt: rfc3339Schema,
  title: z.string(),
  message: z.string(),
});
export type UpcomingReminderItem = z.infer<typeof upcomingReminderItemSchema>;

export const upcomingRemindersQuerySchema = z.object({
  windowHours: z.coerce.number().int().min(1).max(720).optional().default(168),
  channel: deliveryChannelSchema.optional(),
  /** 分页偏移；MCP 用不透明 cursor 包装 */
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(100).optional().default(50),
});
export const upcomingRemindersResponseSchema = z.object({
  generatedAt: rfc3339Schema,
  windowHours: z.number().int(),
  total: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  nextCursor: z.string().nullable(),
  items: z.array(upcomingReminderItemSchema),
});
export type UpcomingRemindersResponse = z.infer<typeof upcomingRemindersResponseSchema>;

export const candidateCreateSchema = z.object({
  gameServerId: z.string().min(1).max(32),
  kind: eventKindSchema,
  title: z.string().min(1).max(255),
  subtitle: z.string().max(255).nullable().optional(),
  startsAt: rfc3339Schema.nullable().optional(),
  endsAt: rfc3339Schema.nullable().optional(),
  startsConfidence: confidenceSchema.default('unknown'),
  endsConfidence: confidenceSchema.default('unknown'),
  sourceUrl: z.string().url().max(1024).refine((v) => /^https?:\/\//i.test(v), '来源链接只允许 http(s)'),
  sourceLabel: z.string().min(1).max(64),
  sourceTrust: sourceTrustSchema.default('community'),
  evidence: z.string().max(4000).nullable().optional(),
  /** 来源/稳定身份（可选）：新活动确认时用于重检是否已存在，并让后续采集复用同一事件 */
  sourceKey: z.string().min(1).max(96).optional(),
  sourceNamespace: z.string().min(1).max(64).optional(),
  sourceNoticeId: z.string().min(1).max(191).optional(),
  sourceItemId: z.string().min(1).max(191).optional(),
  /** 若候选是对已有排期的修改建议，带上目标事件 id */
  targetEventId: z.number().int().positive().nullable().optional(),
}).superRefine((v, ctx) => {
  if (v.startsAt == null && v.endsAt == null) {
    ctx.addIssue({ code: 'custom', path: ['startsAt'], message: 'startsAt 与 endsAt 至少提供一个' });
  }
  if (v.startsAt && v.endsAt && Date.parse(v.endsAt) <= Date.parse(v.startsAt)) {
    ctx.addIssue({ code: 'custom', path: ['endsAt'], message: 'endsAt 必须晚于 startsAt' });
  }
  // 时间与可信度必须一致：exact/inferred 必须有时间；unknown 不得附带时间。
  if (v.startsAt == null && v.startsConfidence !== 'unknown') {
    ctx.addIssue({ code: 'custom', path: ['startsConfidence'], message: 'startsAt 为空时 startsConfidence 只能是 unknown' });
  }
  if (v.startsAt != null && v.startsConfidence === 'unknown') {
    ctx.addIssue({ code: 'custom', path: ['startsConfidence'], message: '提供了 startsAt 时 startsConfidence 不能是 unknown' });
  }
  if (v.endsAt == null && v.endsConfidence !== 'unknown') {
    ctx.addIssue({ code: 'custom', path: ['endsConfidence'], message: 'endsAt 为空时 endsConfidence 只能是 unknown' });
  }
  if (v.endsAt != null && v.endsConfidence === 'unknown') {
    ctx.addIssue({ code: 'custom', path: ['endsConfidence'], message: '提供了 endsAt 时 endsConfidence 不能是 unknown' });
  }
});
export type CandidateCreate = z.infer<typeof candidateCreateSchema>;

export const candidateDtoSchema = z.object({
  id: z.number().int(),
  gameServerId: z.string(),
  kind: eventKindSchema,
  title: z.string(),
  subtitle: z.string().nullable(),
  startsAt: rfc3339Schema.nullable(),
  endsAt: rfc3339Schema.nullable(),
  startsConfidence: confidenceSchema,
  endsConfidence: confidenceSchema,
  sourceUrl: z.string(),
  sourceLabel: z.string(),
  sourceTrust: sourceTrustSchema,
  evidence: z.string().nullable(),
  sourceKey: z.string().nullable(),
  sourceNamespace: z.string().nullable(),
  sourceNoticeId: z.string().nullable(),
  sourceItemId: z.string().nullable(),
  status: candidateStatusSchema,
  targetEventId: z.number().int().nullable(),
  reviewNote: z.string().nullable(),
  reviewedBy: z.string().nullable(),
  reviewedAt: rfc3339Schema.nullable(),
  /** 目标事件当前值（核对页展示 old vs new；确认时服务端会重新锁定校验） */
  targetEvent: z.object({
    id: z.number().int(),
    title: z.string(),
    startsAt: rfc3339Schema.nullable(),
    endsAt: rfc3339Schema.nullable(),
    startsConfidence: confidenceSchema,
    endsConfidence: confidenceSchema,
    status: z.string(),
    updatedAt: rfc3339Schema,
    /** 审核时的目标版本（epoch ms）；confirm 必须回传，服务端发现已变化则 409 */
    version: z.number().int(),
  }).nullable(),
  createdAt: rfc3339Schema,
  updatedAt: rfc3339Schema,
});
export type CandidateDto = z.infer<typeof candidateDtoSchema>;

export const candidateReviewBodySchema = z.object({
  note: z.string().max(512).optional(),
  /** confirm 必填：审核页看到的 targetEvent.version；用于乐观并发 */
  expectedTargetVersion: z.number().int().positive().optional(),
});
export type CandidateReviewBody = z.infer<typeof candidateReviewBodySchema>;

export const candidateReviewResponseSchema = z.object({
  candidate: candidateDtoSchema,
  event: z.object({
    id: z.number().int(),
    title: z.string(),
    startsAt: rfc3339Schema.nullable(),
    endsAt: rfc3339Schema.nullable(),
    startsConfidence: confidenceSchema,
    endsConfidence: confidenceSchema,
    status: z.string(),
    externalKey: z.string(),
    updatedAt: rfc3339Schema,
  }).nullable(),
});
export type CandidateReviewResponse = z.infer<typeof candidateReviewResponseSchema>;

export const candidateListQuerySchema = z.object({
  status: candidateStatusSchema.or(z.literal('all')).optional().default('pending'),
  limit: z.coerce.number().int().min(1).max(100).optional().default(50),
});
export const candidateListResponseSchema = z.object({
  generatedAt: rfc3339Schema,
  total: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  items: z.array(candidateDtoSchema),
});
export type CandidateListResponse = z.infer<typeof candidateListResponseSchema>;

export { sourceTrustSchema };