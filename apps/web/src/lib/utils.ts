import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

/** 相对时间（中文，分钟级），用于同步/更新时间。 */
export function relativeTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '—';
  const diffMin = Math.round((Date.now() - t) / 60_000);
  if (diffMin < 1) return '刚刚';
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const h = Math.round(diffMin / 60);
  if (h < 24) return `${h} 小时前`;
  return `${Math.round(h / 24)} 天前`;
}

/** 剩余时间（中文，分钟/小时/天）。 */
export function remainingText(minutes: number | null): string {
  if (minutes == null) return '时间待定';
  if (minutes < 0) {
    const abs = Math.abs(minutes);
    return `已结束 ${abs >= 1440 ? Math.round(abs / 1440) + ' 天' : Math.round(abs / 60) + ' 小时'}`;
  }
  if (minutes < 60) return `${minutes} 分钟`;
  if (minutes < 1440) return `${Math.round(minutes / 60)} 小时`;
  return `${Math.round(minutes / 1440)} 天`;
}

/** 事件的本地展示时间（服务端已带偏移，直接切片即可）；unknown 端点只显示日期。 */
export function eventTimeText(
  startsAt: string | null,
  endsAt: string | null,
  startsConfidence: string = 'exact',
  endsConfidence: string = 'exact',
): string {
  const fmt = (s: string | null, confidence: string): string => (
    s ? (confidence === 'unknown' ? s.slice(0, 10).replace(/-/g, '/') : s.slice(5, 16).replace('T', ' ')) : '?'
  );
  return `${fmt(startsAt, startsConfidence)} → ${fmt(endsAt, endsConfidence)}`;
}
