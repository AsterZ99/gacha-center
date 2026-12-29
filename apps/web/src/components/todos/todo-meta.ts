// 待办页共享文案与纯函数（五态中文名 / 默认筛选 / 时间与错误格式化）。
import type { ProgressStatus } from '@gacha-center/shared';
import { ApiError } from '@/api/client';

export interface ProgressOption {
  value: ProgressStatus;
  label: string;
}

export const PROGRESS_OPTIONS: ProgressOption[] = [
  { value: 'not_started', label: '未开始' },
  { value: 'in_progress', label: '进行中' },
  { value: 'completed', label: '已完成' },
  { value: 'reward_claimed', label: '已领奖' },
  { value: 'ignored', label: '已忽略' },
];

/** 默认只看未完成的两态（与服务端 /todos 默认一致）。 */
export const DEFAULT_TODO_STATUSES: string[] = ['not_started', 'in_progress'];

export type BadgeVariant = 'default' | 'muted' | 'outline' | 'warning' | 'destructive' | 'success';

export function progressLabel(status: string | null | undefined): string {
  if (!status) return '未开始';
  return PROGRESS_OPTIONS.find((option) => option.value === status)?.label ?? status;
}

export function progressVariant(status: string | null | undefined): BadgeVariant {
  switch (status) {
    case 'in_progress': return 'default';
    case 'completed': return 'success';
    case 'reward_claimed': return 'success';
    case 'ignored': return 'muted';
    default: return 'outline';
  }
}

export function isDefaultFilter(statuses: string[]): boolean {
  return statuses.length === DEFAULT_TODO_STATUSES.length
    && DEFAULT_TODO_STATUSES.every((status) => statuses.includes(status));
}

/** 剩余时间的强调色：24 小时内 warning，已结束/未知 muted。 */
export function remainingClass(minutes: number | null): string {
  if (minutes == null || minutes < 0) return 'text-muted-foreground';
  if (minutes <= 24 * 60) return 'text-warning-foreground';
  return 'text-foreground';
}

/** ApiError → 可展示文案（403 额外提示需要 write scope）。 */
export function toErrorText(error: unknown): string {
  if (error instanceof ApiError) {
    const hint = error.status === 403 ? '（token 需要 write scope，可在「设置」保存带写权限的 token）' : '';
    return `${error.message}${hint}`;
  }
  return error instanceof Error ? error.message : String(error);
}