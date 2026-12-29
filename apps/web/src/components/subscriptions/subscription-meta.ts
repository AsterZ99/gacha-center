// 月卡页共享文案与纯函数（枚举中文名 / 日期运算 / 表单解析 / 错误格式化）。
//
// 之所以放这里而不是 stores：只剩展示与表单校验，不访问网络；store 仍然负责所有写操作。
// 日期按**游戏区服 IANA 时区**的本地日计算（月卡到期日是 DATE，不是绝对时刻）。
import type { StackRule } from '@gacha-center/shared';
import { ApiError } from '@/api/client';

export type BadgeVariant = 'default' | 'muted' | 'outline' | 'warning' | 'destructive' | 'success';

export interface StackRuleOption {
  value: StackRule;
  label: string;
  hint: string;
}

/** 四种叠加规则（语义与 packages/database 仓库 `baselineDate` 一致）。 */
export const STACK_RULE_OPTIONS: StackRuleOption[] = [
  {
    value: 'extend_from_expiry',
    label: '从到期日顺延（extend_from_expiry）',
    hint: '新到期日 = 当前到期日 + 续费天数；已过期也从原到期日累加，不会跳到今天。',
  },
  {
    value: 'stack',
    label: '叠加（stack）',
    hint: '与「从到期日顺延」等价，按续费天数累加；保留该选项用于区分调用方语义。',
  },
  {
    value: 'extend_from_today',
    label: '从今天顺延（extend_from_today）',
    hint: '新到期日 = 续费登记日（游戏本地今天）+ 续费天数；适合断档后重新开卡。',
  },
  {
    value: 'reset',
    label: '重置周期（reset）',
    hint: '从续费登记日重新起算一个周期（今天 + 续费天数），旧周期剩余天数不再累计。',
  },
];

export function stackRuleLabel(value: string): string {
  return STACK_RULE_OPTIONS.find((option) => option.value === value)?.label ?? value;
}

export function stackRuleHint(value: string): string {
  return STACK_RULE_OPTIONS.find((option) => option.value === value)?.hint ?? '';
}

export const SUBSCRIPTION_STATUS_META: Record<string, { label: string; variant: BadgeVariant }> = {
  active: { label: '有效', variant: 'success' },
  expired: { label: '已过期', variant: 'destructive' },
  paused: { label: '已暂停', variant: 'warning' },
};

export function subscriptionStatusMeta(status: string): { label: string; variant: BadgeVariant } {
  return SUBSCRIPTION_STATUS_META[status] ?? { label: status, variant: 'muted' };
}

/** 剩余天数配色：≤3 天 destructive、≤7 天 warning、其余 muted（已过期同样 destructive）。 */
export function daysRemainingVariant(days: number): BadgeVariant {
  if (days <= 3) return 'destructive';
  if (days <= 7) return 'warning';
  return 'muted';
}

/**
 * 剩余天数文案。服务端约定：正数 = 还剩 N 天，0 = 今天到期，负数 = 已过期 N 天。
 * （到期日当天还没过期，因此 0 显示「今天到期」而不是「已过期 0 天」。）
 */
export function daysRemainingText(days: number): string {
  if (days < 0) return `已过期 ${Math.abs(days)} 天`;
  if (days === 0) return '今天到期';
  return `还剩 ${days} 天`;
}

// 日期纯函数已抽到 `@/lib/subscription-date`（可被 node:test 直接 import）；此处原样 re-export。
export { addDaysToDateOnly, defaultExpiresOn, todayInTimeZone } from '@/lib/subscription-date';

/** 金额/币种展示（历史记录里可能没有金额）。 */
export function formatAmount(amount: number | null, currency: string | null): string {
  if (amount == null) return '—';
  return currency ? `${amount} ${currency}` : String(amount);
}

/** 提醒开关摘要。 */
export function reminderSummary(remindEnabled: boolean, remindDaysBefore: number[] | null): string {
  if (!remindEnabled) return '提醒已关闭';
  if (remindDaysBefore && remindDaysBefore.length > 0) return `提前 ${remindDaysBefore.join('/')} 天提醒`;
  return '提醒：使用区服默认天数';
}

export interface ParsedRemindDays {
  days: number[] | null;
  error: string | null;
}

/**
 * 解析「提前 N 天」输入：逗号/中文逗号/顿号/空白分隔；去重、降序。
 * 空字符串 = 不覆盖（使用插件默认 / 全局默认）。
 */
export function parseRemindDays(text: string): ParsedRemindDays {
  const raw = text.trim();
  if (!raw) return { days: null, error: null };
  const tokens = raw.split(/[,，、\s]+/).filter(Boolean);
  const values = new Set<number>();
  for (const token of tokens) {
    if (!/^\d{1,3}$/.test(token)) return { days: null, error: `「${token}」不是 0–365 的整数` };
    const value = Number(token);
    if (value < 0 || value > 365) return { days: null, error: `提前天数必须在 0–365 之间（收到 ${value}）` };
    values.add(value);
  }
  if (values.size > 20) return { days: null, error: '最多 20 个提前天数' };
  return { days: [...values].sort((a, b) => b - a), error: null };
}

export function joinRemindDays(days: number[] | null | undefined): string {
  return (days ?? []).join(', ');
}

/** ApiError → 可展示文案（403 额外提示需要 write scope）。 */
export function toErrorText(error: unknown): string {
  if (error instanceof ApiError) {
    const hint = error.status === 403 ? '（token 需要 write scope，可在「设置」保存带写权限的 token）' : '';
    return `${error.message}${hint}`;
  }
  return error instanceof Error ? error.message : String(error);
}
