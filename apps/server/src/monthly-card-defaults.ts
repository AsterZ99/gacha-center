// P5：月卡默认规则接线（插件声明 → 平台默认值）。
//
// 平台只读 `MonthlyCardPreset` 的默认字段，不改插件契约 / 数据库语义：
//   · 新建月卡：请求未给 `stackRule` / `remindDaysBefore` 时注入插件默认值；
//     请求显式给出（包括 `remindDaysBefore: null` / `[]`）则原样保留，不覆盖。
//   · 续费：请求未给 `daysAdded` 时用插件的 `durationDays` 作为默认值（无插件默认时不注入，
//     仍回退仓库原默认）。
// 纯函数，便于单测。
import type { MonthlyCardPreset } from '@gacha-center/plugin-registry';
import type { RenewalCreate, SubscriptionCreate } from '@gacha-center/shared';

export type MonthlyCardDefaults = Pick<
  MonthlyCardPreset,
  'defaultStackRule' | 'defaultRemindDaysBefore' | 'durationDays'
>;

/** 新建月卡：仅当请求未给字段时注入插件月卡默认。 */
export function applyMonthlyCardDefaults(
  input: SubscriptionCreate,
  defaults: MonthlyCardDefaults | null | undefined,
): SubscriptionCreate {
  if (!defaults) return input;
  const out: SubscriptionCreate = { ...input };
  if (out.stackRule === undefined && defaults.defaultStackRule !== undefined) {
    out.stackRule = defaults.defaultStackRule;
  }
  if (out.remindDaysBefore === undefined && defaults.defaultRemindDaysBefore !== undefined) {
    out.remindDaysBefore = [...defaults.defaultRemindDaysBefore];
  }
  return out;
}

/** 续费：仅当请求未给 `daysAdded` 时用插件月卡 `durationDays` 作为默认。 */
export function applyRenewalDaysAdded(
  input: RenewalCreate,
  defaults: MonthlyCardDefaults | null | undefined,
): RenewalCreate {
  if (input.daysAdded !== undefined || !defaults) return input;
  return { ...input, daysAdded: defaults.durationDays };
}
