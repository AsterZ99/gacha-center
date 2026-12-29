// 日历展示元数据：类型图标/标签、时间窗选项、时间可信度文案与时间格式化。
// 页面级逻辑不进这里，只放纯展示辅助，供 CalendarView / FilterBar / EventChip / Drawer 复用。
import type { Component } from 'vue';
import {
  CalendarClock, Dices, Gift, Package, Sparkles, Wrench,
} from 'lucide-vue-next';
import type { Confidence, EventKind, EventStatus } from '@gacha-center/shared';

export interface KindMeta {
  label: string;
  icon: Component;
}

/** 类型 → 中文标签 + 图标（图标只用于装饰，类型文字始终显示）。 */
export const KIND_META: Record<EventKind, KindMeta> = {
  event: { label: '活动', icon: Sparkles },
  gacha: { label: '卡池', icon: Dices },
  maintenance: { label: '维护', icon: Wrench },
  version: { label: '版本', icon: Package },
  code: { label: '兑换', icon: Gift },
  other: { label: '其它', icon: CalendarClock },
};

/** 筛选栏类型 chips 的顺序（固定顺序，避免按数据出现顺序漂移）。 */
export const EVENT_KINDS: EventKind[] = ['event', 'gacha', 'maintenance', 'version', 'code', 'other'];

/** 筛选栏「状态」chips：多选，空 = 全部（与 API status 参数一致）。 */
export const EVENT_STATUS_FILTER_OPTIONS: Array<{ value: EventStatus; label: string }> = [
  { value: 'active', label: '进行中' },
  { value: 'scheduled', label: '即将开始' },
  { value: 'ended', label: '已结束' },
  { value: 'cancelled', label: '已取消' },
];

/** 把后端/扩展字段里的未知值安全收窄成 EventKind。 */
export function kindOf(value: unknown): EventKind {
  return typeof value === 'string' && value in KIND_META ? (value as EventKind) : 'other';
}

export const CONFIDENCE_META: Record<Confidence, { label: string; variant: 'success' | 'warning' | 'muted' }> = {
  exact: { label: '确定', variant: 'success' },
  inferred: { label: '推算', variant: 'warning' },
  unknown: { label: '待定', variant: 'muted' },
};

export type TimeWindowKey = 'default' | 'future7' | 'future30';

export const TIME_WINDOW_OPTIONS: Array<{ value: TimeWindowKey; label: string }> = [
  { value: 'future7', label: '未来 7 天' },
  { value: 'future30', label: '未来 30 天' },
  { value: 'default', label: '近 7 天～未来 30 天' },
];

export type EventTimeSide = 'start' | 'end';

/**
 * 分侧时间可信度文案（AGENTS §3.5）：
 * - inferred 的开始/结束时间不触发对应提醒；
 * - unknown 的结束时间不触发结束提醒；
 * - startsAt 为空但结束时间 exact 时，允许「结束前」提醒。
 */
export function confidenceNote(
  side: EventTimeSide,
  confidence: Confidence,
  startsAt: string | null,
  endsConfidence: Confidence,
): string {
  if (side === 'start' && startsAt === null && endsConfidence === 'exact') {
    return '维护后开始，具体时间待定；结束时间已确定，可发结束前提醒';
  }
  if (confidence === 'exact') {
    return side === 'start' ? '开始时间确定，按此时间提醒' : '结束时间确定，按此时间提醒';
  }
  if (confidence === 'inferred') {
    return side === 'start' ? '开始时间由公告推算，不触发开始提醒' : '结束时间由公告推算，不触发结束提醒';
  }
  return side === 'start' ? '开始时间未定，不触发开始提醒' : '结束时间未定，不触发结束提醒';
}

/** 按事件来源时区展示绝对时刻（服务端给 RFC3339 + IANA tz）。 */
export function formatEventTime(iso: string | null, timezone: string, confidence: Confidence = 'exact'): string {
  if (!iso) return '待定';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    const showTime = confidence !== 'unknown';
    const text = new Intl.DateTimeFormat('zh-CN', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      ...(showTime ? { hour: '2-digit', minute: '2-digit' } : {}),
      hour12: false,
    }).format(date);
    return showTime ? text : `${text}（具体时刻待定）`;
  } catch {
    // 未知 IANA 时区：不猜，直接展示原始 RFC3339。
    return iso;
  }
}