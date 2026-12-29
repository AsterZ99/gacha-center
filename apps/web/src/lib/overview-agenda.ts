// 总览首屏的纯逻辑：游戏日 04:00 边界 / 今天·本周·七天内截止 / 接下来开启 / 倒计时文案。
import type { EventDto } from '@gacha-center/shared';

export const DISPLAY_TZ = 'Asia/Shanghai';
/** 二游常见的每日 04:00 结算点；事件截止到 04:00 归属前一个游戏日。 */
export const GAME_DAY_RESET_HOUR = 4;
const DAY_MS = 86_400_000;

function localDateKey(ms: number): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: DISPLAY_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(ms));
}

/** 当前游戏日的起点（本地 04:00）。 */
export function gameDayStart(now: number): number {
  const shifted = now - GAME_DAY_RESET_HOUR * 3_600_000;
  return Date.parse(`${localDateKey(shifted)}T0${GAME_DAY_RESET_HOUR}:00:00+08:00`);
}

/** 当前游戏日的结束点 = 下一个本地 04:00；04:00 整的截止归前一个游戏日。 */
export function endOfGameDay(now: number): number {
  return gameDayStart(now) + DAY_MS;
}

/** 本游戏周的结束点：下周一本地 04:00（周一 00:00–04:00 仍属于上一游戏周）。 */
export function endOfGameWeek(now: number): number {
  const start = gameDayStart(now);
  const key = localDateKey(start);
  const weekday = new Date(`${key}T00:00:00Z`).getUTCDay(); // 0=周日
  const daysUntilNextMonday = ((8 - weekday) % 7 || 7);
  return start + daysUntilNextMonday * DAY_MS;
}

const ts = (iso: string | null): number | null => {
  if (!iso) return null;
  const v = Date.parse(iso);
  return Number.isFinite(v) ? v : null;
};

function deadlineBetween(items: EventDto[], now: number, fromExclusive: number, cutoffInclusive: number): EventDto[] {
  return items
    .filter((e) => {
      const end = ts(e.endsAt);
      return end != null && end > now && end > fromExclusive && end <= cutoffInclusive && e.status !== 'cancelled';
    })
    .sort((a, b) => (ts(a.endsAt) ?? 0) - (ts(b.endsAt) ?? 0));
}

/** 当前游戏日剩余时间内截止。 */
export function todayDeadlines(items: EventDto[], now: number): EventDto[] {
  return deadlineBetween(items, now, now, endOfGameDay(now));
}

/** 今天之后、当前游戏周结束前截止（不含今天）。 */
export function weekDeadlines(items: EventDto[], now: number): EventDto[] {
  const todayEnd = endOfGameDay(now);
  return deadlineBetween(items, now, todayEnd, endOfGameWeek(now));
}

/** 当前游戏周结束后、滚动 7×24 小时内截止（不含本周）。 */
export function sevenDayDeadlines(items: EventDto[], now: number): EventDto[] {
  return deadlineBetween(items, now, endOfGameWeek(now), now + 7 * DAY_MS);
}

export function upcomingStarts(items: EventDto[], now: number, days = 7): EventDto[] {
  const cutoff = now + days * DAY_MS;
  return items
    .filter((e) => {
      const start = ts(e.startsAt);
      return start != null && start > now && start <= cutoff && e.status !== 'cancelled';
    })
    .sort((a, b) => (ts(a.startsAt) ?? 0) - (ts(b.startsAt) ?? 0));
}

export function countdownLabel(remainingMinutes: number | null): string {
  if (remainingMinutes == null || remainingMinutes < 0) return '时间待定';
  if (remainingMinutes < 60) return `剩 ${Math.max(remainingMinutes, 1)} 分钟`;
  if (remainingMinutes < 1440) return `剩 ${Math.ceil(remainingMinutes / 60)} 小时`;
  return `剩 ${Math.ceil(remainingMinutes / 1440)} 天`;
}

export function startsInLabel(startsAt: string | null, now: number): string {
  const start = ts(startsAt);
  if (start == null) return '开始时间待定';
  const mins = Math.max(0, Math.ceil((start - now) / 60_000));
  if (mins < 60) return `${mins} 分钟后开启`;
  if (mins < 1440) return `${Math.ceil(mins / 60)} 小时后开启`;
  return `${Math.ceil(mins / 1440)} 天后开启`;
}
