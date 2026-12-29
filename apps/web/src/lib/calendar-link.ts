// 事件深链：带上事件时间锚点，日历加载对应窗口后再打开抽屉。
import type { EventDto } from '@gacha-center/shared';

const DAY = 86_400_000;

export function calendarEventLink(event: Pick<EventDto, 'id' | 'startsAt' | 'endsAt'>): string {
  const params = new URLSearchParams({ eventId: String(event.id) });
  const anchors = [event.startsAt, event.endsAt]
    .map((iso) => (iso ? Date.parse(iso) : Number.NaN))
    .filter((value) => Number.isFinite(value));
  if (anchors.length > 0) {
    params.set('from', new Date(Math.min(...anchors) - 30 * DAY).toISOString());
    params.set('to', new Date(Math.max(...anchors) + 30 * DAY).toISOString());
  }
  return `/calendar?${params.toString()}`;
}
