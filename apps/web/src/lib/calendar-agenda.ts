// 周议程的周窗口：固定 Asia/Shanghai、周一开头；导航后由 CalendarView 用同一窗口取数。
const DAY = 86_400_000;

export function agendaDayKey(ms: number): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(ms));
}

export function agendaWeekStart(ms: number): number {
  const key = agendaDayKey(ms);
  const start = Date.parse(`${key}T00:00:00+08:00`);
  const weekday = new Date(`${key}T00:00:00Z`).getUTCDay(); // 0=周日
  return start - ((weekday + 6) % 7) * DAY;
}

/** 前后各留 1 天，避免时区/边界把周首尾事件漏掉。 */
export function agendaWeekWindow(ms: number): { from: string; to: string } {
  const start = agendaWeekStart(ms);
  return {
    from: new Date(start - DAY).toISOString(),
    to: new Date(start + 8 * DAY).toISOString(),
  };
}

export const AGENDA_DAY_MS = DAY;
