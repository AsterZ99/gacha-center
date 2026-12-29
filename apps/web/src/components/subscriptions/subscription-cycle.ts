// 月卡到期进度的纯函数（无任何 import，node:test 可直接加载）。
//
// 周期 = expiresOn − startsOn，两个都是入库的真实日期（游戏本地日 DATE）；
// 「今天」不前端另取，而是用服务端给的 daysRemaining 反推，保证进度条与卡片上的「剩余 N 天」一致。
const MS_PER_DAY = 86_400_000;

/** 纯日期（YYYY-MM-DD）→ UTC 零点毫秒；格式不对或日期不存在（如 2026-02-31）返回 null。 */
export function parseDateOnlyUtc(dateOnly: string | null | undefined): number | null {
  if (!dateOnly) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateOnly.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const value = Date.UTC(year, month - 1, day);
  if (Number.isNaN(value)) return null;
  const date = new Date(value);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return value;
}

export interface ReminderMark {
  /** 到期前 N 天（来自 remindDaysBefore，原样保留） */
  daysBefore: number;
  /** 该节点在周期里的位置 0–1 */
  ratio: number;
}

export interface CycleProgress {
  /** 周期总天数 = expiresOn − startsOn */
  totalDays: number;
  /** 已用天数 = 今天在周期中的位置 */
  usedDays: number;
  /** 已用比例 0–1 */
  ratio: number;
  reminderMarks: ReminderMark[];
}

/**
 * 到期进度条数据。
 *
 * - 周期 = expiresOn − startsOn（两个都是入库的真实日期）。
 * - 已用天数 = 周期 − 服务端给的剩余天数（服务端按区服时区的「今天」算，见 apps/server/src/routes/subscriptions.ts 的 daysUntil）；
 *   未开始钳到 0，已过期钳到 100%。
 * - **不编造周期**：startsOn 为空、日期非法、或周期 ≤ 0 天时返回 null（调用方不渲染进度条）。
 * - 提醒节点只取 remindDaysBefore 里落在周期内的值；提醒关闭或未配置时为空数组。
 */
export function cycleProgress(
  startsOn: string | null | undefined,
  expiresOn: string,
  daysRemaining: number,
  remindDaysBefore: number[] | null | undefined,
  remindEnabled: boolean,
): CycleProgress | null {
  const start = parseDateOnlyUtc(startsOn);
  const end = parseDateOnlyUtc(expiresOn);
  if (start == null || end == null) return null;
  const totalDays = Math.round((end - start) / MS_PER_DAY);
  if (totalDays <= 0) return null;
  const usedDays = Math.min(totalDays, Math.max(0, totalDays - daysRemaining));
  const reminderMarks: ReminderMark[] = (remindEnabled && remindDaysBefore ? remindDaysBefore : [])
    .filter((days) => Number.isFinite(days) && days >= 0 && days <= totalDays)
    .map((days) => ({ daysBefore: days, ratio: (totalDays - days) / totalDays }))
    .sort((a, b) => a.ratio - b.ratio);
  return { totalDays, usedDays, ratio: usedDays / totalDays, reminderMarks };
}
