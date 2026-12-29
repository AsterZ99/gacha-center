// 插件目录与配置契约（P3）：`GET /api/v1/plugins` 的 zod 真源。
//
// 平台据插件声明生成设置控件，并展示「平台范围 + 关注列表 + 区服来源开关」共同决定的
// 实际采集范围。这里只定义只读 DTO；用户主题覆盖与来源开关保存在本机 localStorage，
// 服务端采集的按来源停用属于后续增强（不改变已验收的采集主链路）。
//
// 注意：契约层（packages/plugin-registry）的 id / 时区 / trust 必须原样透传到 DTO，不新增
// 任何游戏 / 区服 / 来源 id；`dateOnly` 只影响展示，不代表来源不可用。
import { z } from 'zod';
import { sourceTrustSchema } from './base.ts';
import { stackRuleSchema } from './m2.ts';

// ───────────────────────────── 枚举 ─────────────────────────────

export const PLUGIN_CONFIG_FIELD_TYPE_VALUES = ['boolean', 'select', 'text'] as const;
export const pluginConfigFieldTypeSchema = z.enum(PLUGIN_CONFIG_FIELD_TYPE_VALUES);
export type PluginConfigFieldType = (typeof PLUGIN_CONFIG_FIELD_TYPE_VALUES)[number];

export const PLUGIN_SOURCE_KIND_VALUES = ['official', 'community', 'gacha', 'wiki'] as const;
export const pluginSourceKindSchema = z.enum(PLUGIN_SOURCE_KIND_VALUES);
export type PluginSourceKind = (typeof PLUGIN_SOURCE_KIND_VALUES)[number];

export const PLUGIN_COLLECTOR_KIND_VALUES = ['core', 'custom'] as const;
export const pluginCollectorKindSchema = z.enum(PLUGIN_COLLECTOR_KIND_VALUES);

export const PLUGIN_RECURRING_CADENCE_VALUES = ['daily', 'weekly', 'monthly', 'custom'] as const;
export const pluginRecurringCadenceSchema = z.enum(PLUGIN_RECURRING_CADENCE_VALUES);
export type PluginRecurringCadence = (typeof PLUGIN_RECURRING_CADENCE_VALUES)[number];

// ───────────────────────────── 配置字段 ─────────────────────────────

export const pluginConfigOptionSchema = z.object({
  value: z.string(),
  label: z.string(),
});
export type PluginConfigOption = z.infer<typeof pluginConfigOptionSchema>;

export const pluginConfigFieldSchema = z.object({
  id: z.string().min(1),
  label: z.string(),
  type: pluginConfigFieldTypeSchema,
  /** 仅 select 使用；boolean / text 忽略。 */
  options: z.array(pluginConfigOptionSchema).optional(),
  /** boolean 字段为布尔，select / text 字段为字符串。 */
  defaultValue: z.union([z.string(), z.boolean()]).optional(),
  description: z.string().optional(),
});
export type PluginConfigFieldDto = z.infer<typeof pluginConfigFieldSchema>;

// ───────────────────────────── 目录 DTO ─────────────────────────────

/** 来源 DTO：不含 serverId，来源通过 id 约定（`${serverId}:${side}`）与区服关联。 */
export const pluginSourceDtoSchema = z.object({
  id: z.string().min(1),
  label: z.string(),
  kind: pluginSourceKindSchema,
  trust: sourceTrustSchema,
  /** true = 仅日期精度，只展示日期、不进入具体时刻提醒（ADR-020）。 */
  dateOnly: z.boolean().optional(),
});
export type PluginSourceDto = z.infer<typeof pluginSourceDtoSchema>;

export const pluginServerDtoSchema = z.object({
  id: z.string().min(1),
  gameId: z.string().min(1),
  regionLabel: z.string(),
  /** IANA 时区名称（DB 存 UTC，展示按它换算）。 */
  timezone: z.string().min(1),
});
export type PluginServerDto = z.infer<typeof pluginServerDtoSchema>;

export const pluginGameDtoSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
});
export type PluginGameDto = z.infer<typeof pluginGameDtoSchema>;

// ───────────────────────────── 主题 DTO ─────────────────────────────

export const pluginCropSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
});
export type PluginCrop = z.infer<typeof pluginCropSchema>;

export const pluginThemeDtoSchema = z.object({
  backgroundUrl: z.string().optional(),
  iconUrl: z.string().optional(),
  brandColor: z.string().optional(),
  /** 归一化裁切区（0–1）；缺省 = 不裁切。 */
  crop: pluginCropSchema.optional(),
});
export type PluginThemeDto = z.infer<typeof pluginThemeDtoSchema>;

// ───────────────────────────── 预设 DTO ─────────────────────────────

// P5：周期任务的平台可计算规则（与 packages/plugin-registry 的 RecurringRule 同构）。
export const pluginRecurringRuleSchema = z.union([
  z.object({ kind: z.literal('daily') }),
  z.object({ kind: z.literal('weekly'), weekday: z.number().int().min(0).max(6) }),
  z.object({ kind: z.literal('semimonthly'), days: z.tuple([z.number().int(), z.number().int()]) }),
  z.object({ kind: z.literal('interval'), days: z.number().int().positive(), anchor: z.string().min(1) }),
]);
export type PluginRecurringRuleDto = z.infer<typeof pluginRecurringRuleSchema>;

export const PLUGIN_RECURRING_TRUST_VALUES = ['official', 'community', 'manual'] as const;
export const pluginRecurringTrustSchema = z.enum(PLUGIN_RECURRING_TRUST_VALUES);
export type PluginRecurringTrustDto = z.infer<typeof pluginRecurringTrustSchema>;

export const pluginRecurringTaskDtoSchema = z.object({
  id: z.string().min(1),
  label: z.string(),
  cadence: pluginRecurringCadenceSchema,
  schedule: z.string().optional(),
  reminderOffsetsMinutes: z.array(z.number().int()).optional(),
  description: z.string().optional(),
  /** P5：平台可计算的周期规则；缺省时只作展示、不进入平台周期任务。 */
  rule: pluginRecurringRuleSchema.optional(),
  gameServerId: z.string().min(1).optional(),
  subtitle: z.string().optional(),
  trust: pluginRecurringTrustSchema.optional(),
  note: z.string().optional(),
  sourceUrl: z.string().optional(),
});
export type PluginRecurringTaskDto = z.infer<typeof pluginRecurringTaskDtoSchema>;

export const pluginMonthlyCardDtoSchema = z.object({
  id: z.string().min(1),
  label: z.string(),
  durationDays: z.number().int().positive(),
  renewBeforeDays: z.number().int().nonnegative().optional(),
  description: z.string().optional(),
  /** P5：新建月卡未给 `stackRule` 时的默认值。 */
  defaultStackRule: stackRuleSchema.optional(),
  /** P5：新建月卡未给 `remindDaysBefore` 时的默认值。 */
  defaultRemindDaysBefore: z.array(z.number().int()).optional(),
});
export type PluginMonthlyCardDto = z.infer<typeof pluginMonthlyCardDtoSchema>;

// ───────────────────────────── 插件条目与响应 ─────────────────────────────

export const pluginCollectorDtoSchema = z.object({
  kind: pluginCollectorKindSchema,
  ref: z.string().optional(),
});
export type PluginCollectorDto = z.infer<typeof pluginCollectorDtoSchema>;

export const pluginEntryDtoSchema = z.object({
  id: z.string().min(1),
  collector: pluginCollectorDtoSchema.optional(),
  games: z.array(pluginGameDtoSchema),
  servers: z.array(pluginServerDtoSchema),
  sources: z.array(pluginSourceDtoSchema),
  config: z.array(pluginConfigFieldSchema).optional(),
  theme: pluginThemeDtoSchema.optional(),
  recurringTasks: z.array(pluginRecurringTaskDtoSchema).optional(),
  monthlyCards: z.array(pluginMonthlyCardDtoSchema).optional(),
});
export type PluginEntryDto = z.infer<typeof pluginEntryDtoSchema>;

export const pluginsResponseSchema = z.object({
  plugins: z.array(pluginEntryDtoSchema),
});
export type PluginsResponse = z.infer<typeof pluginsResponseSchema>;
