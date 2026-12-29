// @gacha-center/shared —— zod schema 单一真源（AGENTS §5）
//
// 路由校验、OpenAPI、前端类型全部从这里派生；本包**不** import 数据库/采集代码，
// 只放纯 schema / 类型 / 常量（外加一个零依赖的 RFC3339 时区格式化工具）。
import { z } from 'zod';

// ───────────────────────────── 枚举 ─────────────────────────────

export const CONFIDENCE_VALUES = ['exact', 'inferred', 'unknown'] as const;
export const confidenceSchema = z.enum(CONFIDENCE_VALUES);
export type Confidence = (typeof CONFIDENCE_VALUES)[number];

export const EVENT_KIND_VALUES = ['event', 'gacha', 'maintenance', 'version', 'code', 'other'] as const;
export const eventKindSchema = z.enum(EVENT_KIND_VALUES);
export type EventKind = (typeof EVENT_KIND_VALUES)[number];

export const EVENT_STATUS_VALUES = ['scheduled', 'active', 'ended', 'cancelled', 'postponed', 'vanished'] as const;
export const eventStatusSchema = z.enum(EVENT_STATUS_VALUES);
export type EventStatus = (typeof EVENT_STATUS_VALUES)[number];

export const SOURCE_TRUST_VALUES = ['official', 'community', 'third_party', 'manual'] as const;
export const sourceTrustSchema = z.enum(SOURCE_TRUST_VALUES);
export type SourceTrust = (typeof SOURCE_TRUST_VALUES)[number];

// ───────────────────────────── 时间格式 ─────────────────────────────

/** RFC 3339 带偏移（`2026-11-24T17:59:00+08:00`）。禁止无偏移的本地时间。 */
export const rfc3339Schema = z.iso.datetime({ offset: true });
export type Rfc3339 = z.infer<typeof rfc3339Schema>;

/**
 * 把绝对时刻按指定 IANA 时区格式化成 RFC3339（带偏移）。
 * 服务器算好偏移，客户端不需要自己猜时区（docs/api.md §1）。
 */
export function formatRfc3339(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(date);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
  const year = get('year');
  const month = get('month');
  const day = get('day');
  const hour = String(Number(get('hour')) % 24).padStart(2, '0');
  const minute = get('minute');
  const second = get('second');
  const asUtc = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second));
  const offsetMin = Math.round((asUtc - date.getTime()) / 60_000);
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${year}-${month}-${day}T${hour}:${minute}:${second}${sign}${hh}:${mm}`;
}

// ───────────────────────────── 健康与能力发现 ─────────────────────────────

/** `/health`：**只报状态**，不含库名/主机/版本号等基础设施信息（ADR-002/ADR-015）。 */
export const healthResponseSchema = z.object({
  status: z.literal('ok'),
  app: z.literal('gacha-center'),
  version: z.string(),
});
export type HealthResponse = z.infer<typeof healthResponseSchema>;

/** 就绪探针：DB 不可用 → 503；不暴露库名/主机。 */
export const healthReadySchema = z.object({
  status: z.enum(['ready', 'not_ready']),
  db: z.enum(['ok', 'unavailable', 'unknown']),
});
export type HealthReady = z.infer<typeof healthReadySchema>;

export const capabilitiesResponseSchema = z.object({
  apiVersion: z.literal('v1'),
  app: z.literal('gacha-center'),
  version: z.string(),
  /** M1 只读；写接口在 M2 打开 */
  features: z.object({
    readOnly: z.boolean(),
    events: z.boolean(),
    reminders: z.boolean(),
    digest: z.boolean(),
    auth: z.boolean(),
  }),
  endpoints: z.array(z.object({
    method: z.string(),
    path: z.string(),
    description: z.string(),
  })),
});
export type CapabilitiesResponse = z.infer<typeof capabilitiesResponseSchema>;

// ───────────────────────────── 个人进度（五态） ─────────────────────────────

export const PROGRESS_STATUS_VALUES = ['not_started', 'in_progress', 'completed', 'reward_claimed', 'ignored'] as const;
export const progressStatusSchema = z.enum(PROGRESS_STATUS_VALUES);
export type ProgressStatus = (typeof PROGRESS_STATUS_VALUES)[number];
/** 完成/已领奖/已忽略后停止提醒。 */
export const TERMINAL_PROGRESS: readonly ProgressStatus[] = ['completed', 'reward_claimed', 'ignored'];

export const progressDtoSchema = z.object({
  eventId: z.number().int(),
  status: progressStatusSchema,
  completedAt: rfc3339Schema.nullable(),
  rewardClaimedAt: rfc3339Schema.nullable(),
  note: z.string().nullable(),
  updatedAt: rfc3339Schema,
});
export type ProgressDto = z.infer<typeof progressDtoSchema>;

// ───────────────────────────── 错误 ─────────────────────────────

export const errorResponseSchema = z.object({
  error: z.string(),
  message: z.string(),
  details: z.unknown().optional(),
});
export type ErrorResponse = z.infer<typeof errorResponseSchema>;

// ───────────────────────────── 活动 DTO（docs/api.md §3.1） ─────────────────────────────

export const eventSourceDtoSchema = z.object({
  label: z.string(),
  url: z.string().nullable(),
  trust: sourceTrustSchema,
});

export const eventDtoSchema = z.object({
  id: z.number().int(),
  gameServerId: z.string(),
  kind: eventKindSchema,
  title: z.string(),
  subtitle: z.string().nullable(),
  category: z.string().nullable(),
  startsAt: rfc3339Schema.nullable(),
  endsAt: rfc3339Schema.nullable(),
  timezone: z.string(),
  startsConfidence: confidenceSchema,
  endsConfidence: confidenceSchema,
  needsReview: z.boolean(),
  status: eventStatusSchema,
  /** 按请求时间派生的状态：ended/scheduled/active；显式 cancelled/postponed/vanished 保留 */
  effectiveStatus: eventStatusSchema.describe('按查询时间派生的当前状态；判断进行/结束以此为准，status 是入库原值'),
  /** 服务端算好的剩余分钟（NULL = 结束时间未定/已过期） */
  remainingMinutes: z.number().int().nullable(),
  rawTimeText: z.string().nullable(),
  /** true = 本轮源站失败、沿用旧值，前端必须提示 */
  stale: z.boolean(),
  /** 个人进度（M2+；未记录 = null） */
  progress: progressDtoSchema.nullable(),
  source: eventSourceDtoSchema,
});
export type EventDto = z.infer<typeof eventDtoSchema>;

const booleanQuery = z.preprocess((value) => {
  if (value === true || value === 1 || value === 'true' || value === '1') return true;
  if (value === false || value === 0 || value === 'false' || value === '0') return false;
  return value;
}, z.boolean());

export const eventsQuerySchema = z.object({
  gameServerId: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional(),
  kind: z.union([eventKindSchema, z.array(eventKindSchema).min(1)]).optional(),
  status: z.union([eventStatusSchema, z.array(eventStatusSchema).min(1)]).optional(),
  from: rfc3339Schema.optional(),
  to: rfc3339Schema.optional(),
  /** 直接按结束时间筛选（含边界）；与 from/to 的“窗口相交”语义独立。 */
  endsFrom: rfc3339Schema.optional(),
  endsTo: rfc3339Schema.optional(),
  /** 默认隐藏 stale 行；日历需要显式带上 */
  includeStale: booleanQuery.default(false),
  /** 默认包含 needsReview 行（API 兼容）；Agent 正式列表应显式传 false */
  includeNeedsReview: booleanQuery.default(true),
  /** 分页偏移；MCP 使用不透明 cursor 包装 */
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(500).default(100),
}).superRefine((v, ctx) => {
  if (v.from && v.to && Date.parse(v.from) > Date.parse(v.to)) {
    ctx.addIssue({ code: 'custom', path: ['from'], message: 'from 必须早于或等于 to' });
  }
  if (v.endsFrom && v.endsTo && Date.parse(v.endsFrom) > Date.parse(v.endsTo)) {
    ctx.addIssue({ code: 'custom', path: ['endsFrom'], message: 'endsFrom 必须早于或等于 endsTo' });
  }
});
export type EventsQuery = z.infer<typeof eventsQuerySchema>;

export const eventsResponseSchema = z.object({
  generatedAt: rfc3339Schema,
  /** 与 items 相同过滤条件下的总条数（不受 limit 截断） */
  total: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  /** 下一页偏移（不透明字符串；null = 没有更多） */
  nextCursor: z.string().nullable(),
  items: z.array(eventDtoSchema),
});
export type EventsResponse = z.infer<typeof eventsResponseSchema>;

// ───────────────────────────── 版本常量 ─────────────────────────────

export const APP_NAME = 'gacha-center' as const;
export const API_VERSION = 'v1' as const;
export const PROJECT_VERSION = '0.1.0-phase1' as const;

