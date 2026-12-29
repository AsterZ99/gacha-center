// 月卡日期纯函数：按**游戏区服 IANA 时区**的本地日（DATE，不是绝对时刻）计算。
//
// 单独成文件：让 `subscription-defaults.ts` 这类纯函数模块可在 node:test 里直接 import
// （不经过 `@/api/client` 等浏览器依赖）。`subscription-meta.ts` 原样 re-export 保持调用方不变。

/** 取指定 IANA 时区里的「今天」= YYYY-MM-DD；非法时区回退到本机日期。 */
export function todayInTimeZone(timeZone: string | null | undefined): string {
  const zone = timeZone && timeZone.trim() ? timeZone.trim() : 'Asia/Shanghai';
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(new Date());
    const pick = (type: string): string => parts.find((part) => part.type === type)?.value ?? '';
    const year = pick('year');
    const month = pick('month');
    const day = pick('day');
    if (year && month && day) return `${year}-${month}-${day}`;
  } catch {
    /* 非法时区 → 回退本机日期 */
  }
  const now = new Date();
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** 纯日期（DATE，游戏本地日）加减天数；用 UTC 运算避免夏令时/时区漂移。 */
export function addDaysToDateOnly(dateOnly: string, days: number): string {
  const [year, month, day] = dateOnly.split('-').map(Number);
  if (![year, month, day].every((part) => Number.isFinite(part))) return dateOnly;
  const date = new Date(Date.UTC(year, month - 1, day + days));
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

/** 新建表单默认到期日：区服本地今天 + 天数（默认 30）。 */
export function defaultExpiresOn(timeZone: string | null | undefined, days = 30): string {
  return addDaysToDateOnly(todayInTimeZone(timeZone), days);
}
