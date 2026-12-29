// 月卡表单默认规则（P2）：从 `GET /api/v1/plugins` 的 `monthlyCards` 预设解析表单默认值。
//
// 纯函数，不访问网络：调用方先 `api.plugins()`（失败静默回退），再把 `PluginsResponse`
// 交给 `resolveMonthlyCardDefaults(plugins, gameServerId)`。
//   · 命中：按 plugin.servers 找所属插件 → plugin.monthlyCards?.[0] → 三个默认字段
//     （预设缺某个字段时用 FALLBACK_MONTHLY_CARD_DEFAULTS 的对应项）。
//   · 未命中：返回 null，调用方用 FALLBACK_MONTHLY_CARD_DEFAULTS（30 天 /
//     extend_from_expiry / [7,3,1]，与改造前硬编码一致）。
//
// `applyMonthlyCardDefaults` 把默认值套到表单字段：只覆盖「用户尚未手改」的字段
// （`touched` 标志），是纯函数、不改入参，方便单测。
import type { PluginEntryDto, PluginsResponse, StackRule } from '@gacha-center/shared';
import { defaultExpiresOn } from './subscription-date.ts';

export interface MonthlyCardDefaults {
  durationDays: number;
  defaultStackRule: StackRule;
  defaultRemindDaysBefore: number[];
}

/** 找不到插件月卡默认时的回退（与 P2 之前的硬编码值一致）。 */
export const FALLBACK_MONTHLY_CARD_DEFAULTS: MonthlyCardDefaults = {
  durationDays: 30,
  defaultStackRule: 'extend_from_expiry',
  defaultRemindDaysBefore: [7, 3, 1],
};

/**
 * 解析某区服的月卡默认规则。
 *
 * @param plugins `GET /api/v1/plugins` 的响应（也接受 plugins 数组）
 * @param gameServerId 所选游戏区服 id
 * @returns 命中返回完整默认（缺省字段用回退补齐）；未命中 / 空输入返回 null
 */
export function resolveMonthlyCardDefaults(
  plugins: PluginsResponse | PluginEntryDto[] | null | undefined,
  gameServerId: string,
): MonthlyCardDefaults | null {
  if (!plugins || !gameServerId) return null;
  const entries: PluginEntryDto[] = Array.isArray(plugins) ? plugins : plugins.plugins;
  const plugin = entries.find((entry) => entry.servers.some((server) => server.id === gameServerId));
  const preset = plugin?.monthlyCards?.[0];
  if (!preset) return null;
  return {
    durationDays: preset.durationDays,
    defaultStackRule: preset.defaultStackRule ?? FALLBACK_MONTHLY_CARD_DEFAULTS.defaultStackRule,
    defaultRemindDaysBefore: preset.defaultRemindDaysBefore
      ? [...preset.defaultRemindDaysBefore]
      : [...FALLBACK_MONTHLY_CARD_DEFAULTS.defaultRemindDaysBefore],
  };
}

/** 表单里受默认规则影响的三个字段（到期日由 durationDays 推导）。 */
export interface MonthlyCardDefaultFields {
  expiresOn: string;
  stackRule: string;
  remindDays: string;
}

/** 用户是否已手工改过某字段（true = 不覆盖）。 */
export interface MonthlyCardTouched {
  expiresOn?: boolean;
  stackRule?: boolean;
  remindDays?: boolean;
}

/**
 * 把默认值套用到表单字段：`touched` 为 true 的字段保留用户输入，其余覆盖为默认值。
 * `defaults` 为 null 时用 FALLBACK_MONTHLY_CARD_DEFAULTS。
 */
export function applyMonthlyCardDefaults(
  fields: MonthlyCardDefaultFields,
  defaults: MonthlyCardDefaults | null | undefined,
  touched: MonthlyCardTouched,
  timeZone: string | null | undefined,
): MonthlyCardDefaultFields {
  const resolved = defaults ?? FALLBACK_MONTHLY_CARD_DEFAULTS;
  return {
    expiresOn: touched.expiresOn ? fields.expiresOn : defaultExpiresOn(timeZone, resolved.durationDays),
    stackRule: touched.stackRule ? fields.stackRule : resolved.defaultStackRule,
    remindDays: touched.remindDays ? fields.remindDays : resolved.defaultRemindDaysBefore.join(', '),
  };
}
