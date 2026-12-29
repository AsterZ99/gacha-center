import { z } from 'zod';
import { rfc3339Schema, sourceTrustSchema } from './base.ts';

// 周常/月常重置规则。只收录高置信、可解释的规则：时间统一按游戏日常用 04:00 边界；
// 不把未确认的游戏强行塞进来，避免“看起来像排期、实际是猜的”。
export type RecurringCadence =
  | { kind: 'daily' } // 每日 04:00 重置（沿用现有 04:00 Asia/Shanghai 语义）
  | { kind: 'weekly'; weekday: number } // 0=周日, 1=周一 … 6=周六
  | { kind: 'semimonthly'; days: [number, number] }
  | { kind: 'interval'; days: number; anchor: string };

export type RecurringTrust = 'official' | 'community' | 'manual';

export interface RecurringTask {
  id: string;
  gameServerId: string;
  title: string;
  subtitle: string;
  cadence: RecurringCadence;
  trust: RecurringTrust;
  sourceUrl?: string;
  note?: string;
}

export interface RecurringOccurrence {
  task: RecurringTask;
  /** 当前周期起点（最近一次已发生的重置）；用于本地“本期已完成”去重。 */
  currentResetAt: number;
  /** 下一次重置；严格大于 now。 */
  nextResetAt: number;
}

export const RECURRING_TASKS: RecurringTask[] = [
  {
    id: 'genshin-abyss', gameServerId: 'genshin', title: '深境螺旋', subtitle: '9–12 层',
    cadence: { kind: 'semimonthly', days: [1, 16] }, trust: 'community',
    note: '每月 1 日和 16 日 04:00 重置；1–8 层不重置。',
  },
  {
    id: 'genshin-weekly-boss', gameServerId: 'genshin', title: '周本·征讨领域', subtitle: '每周奖励',
    cadence: { kind: 'weekly', weekday: 1 }, trust: 'community',
    note: '每周一 04:00 重置。',
  },
  {
    id: 'hsr-echo-of-war', gameServerId: 'hsr', title: '历战余响', subtitle: '每周奖励',
    cadence: { kind: 'weekly', weekday: 1 }, trust: 'community',
    note: '每周一 04:00 重置。',
  },
  {
    id: 'hsr-simulated-universe', gameServerId: 'hsr', title: '模拟宇宙 / 差分宇宙', subtitle: '每周积分',
    cadence: { kind: 'weekly', weekday: 1 }, trust: 'community',
    note: '每周一 04:00 重置周积分与奖励。',
  },
  {
    id: 'hsr-golden-rotation', gameServerId: 'hsr', title: '逐光捡金轮换', subtitle: '末日幻影 / 虚构叙事 / 混沌回忆',
    cadence: { kind: 'interval', days: 14, anchor: '2026-11-16T04:00:00+08:00' }, trust: 'community',
    note: '三种高难玩法每两周轮换；以 2026-11-16 末日幻影档期为锚点。',
  },
  {
    id: 'zzz-hollow-zero', gameServerId: 'zzz', title: '零号空洞周常', subtitle: '每周任务',
    cadence: { kind: 'weekly', weekday: 1 }, trust: 'community',
    note: '每周一 04:00 重置。',
  },
  {
    id: 'zzz-defense-rotation', gameServerId: 'zzz', title: '式舆防卫战 / 危局强袭战', subtitle: '两周轮换',
    cadence: { kind: 'interval', days: 14, anchor: '2026-02-06T04:00:00+08:00' }, trust: 'community',
    note: '两周交替刷新，通常周五 04:00；以 2026-02-06 档期为锚点。',
  },
  {
    id: 'wuwa-tower', gameServerId: 'wuwa', title: '逆境深塔', subtitle: '深境区奖励',
    cadence: { kind: 'interval', days: 14, anchor: '2026-04-27T04:00:00+08:00' }, trust: 'community',
    note: '每两周周一 04:00 更新；以 2026-04-27 档期为锚点。',
  },
  {
    id: 'nte-outer-realm', gameServerId: 'nte', title: '轨外之境·特别路线', subtitle: '限时环线',
    cadence: { kind: 'interval', days: 14, anchor: '2026-06-18T04:00:00+08:00' }, trust: 'community',
    note: '轨外之境特别路线约 14 天轮换；全日路线常驻不重置。',
  },
  {
    id: 'arknights-annihilation', gameServerId: 'arknights', title: '剿灭作战', subtitle: '每周报酬',
    cadence: { kind: 'weekly', weekday: 1 }, trust: 'community',
    note: '每周一 04:00 重置每周报酬。',
  },
];

const TZ_OFFSET_MS = 8 * 3_600_000;
const HOUR = 4;

function shanghaiParts(ms: number): { y: number; m: number; d: number } {
  const local = new Date(ms + TZ_OFFSET_MS);
  return { y: local.getUTCFullYear(), m: local.getUTCMonth() + 1, d: local.getUTCDate() };
}
function shanghaiAt(y: number, m: number, d: number, hour = HOUR): number {
  return Date.UTC(y, m - 1, d, hour - 8, 0, 0);
}
function weekdayOf(y: number, m: number, d: number): number {
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}
function nextDaily(now: number): number {
  const { y, m, d } = shanghaiParts(now);
  const candidate = shanghaiAt(y, m, d);
  // 严格大于 now：恰好 04:00 时算次日 04:00。
  return candidate > now ? candidate : shanghaiAt(y, m, d + 1);
}
function nextWeekly(now: number, weekday: number): number {
  const { y, m, d } = shanghaiParts(now);
  for (let delta = 0; delta <= 7; delta++) {
    const candidate = shanghaiAt(y, m, d + delta);
    if (weekdayOf(y, m, d + delta) !== weekday || candidate <= now) continue;
    return candidate;
  }
  return shanghaiAt(y, m, d + 7);
}
function nextSemimonthly(now: number, days: [number, number]): number {
  const { y, m } = shanghaiParts(now);
  for (let offset = 0; offset <= 2; offset++) {
    const month = new Date(Date.UTC(y, m - 1 + offset, 1));
    const my = month.getUTCFullYear();
    const mm = month.getUTCMonth() + 1;
    for (const day of [...days].sort((a, b) => a - b)) {
      const candidate = shanghaiAt(my, mm, day);
      if (candidate > now) return candidate;
    }
  }
  return shanghaiAt(y, m + 2, days[0]);
}
function previousSemimonthly(now: number, days: [number, number]): number {
  const { y, m } = shanghaiParts(now);
  for (let offset = 0; offset >= -2; offset--) {
    const month = new Date(Date.UTC(y, m - 1 + offset, 1));
    const my = month.getUTCFullYear();
    const mm = month.getUTCMonth() + 1;
    for (const day of [...days].sort((a, b) => b - a)) {
      const candidate = shanghaiAt(my, mm, day);
      if (candidate <= now) return candidate;
    }
  }
  return shanghaiAt(y, m - 1, days[1]);
}
function intervalAnchor(cadence: Extract<RecurringCadence, { kind: 'interval' }>): number {
  return Date.parse(cadence.anchor);
}
function nextInterval(now: number, cadence: Extract<RecurringCadence, { kind: 'interval' }>): number {
  const anchor = intervalAnchor(cadence);
  const step = cadence.days * 86_400_000;
  if (now < anchor) return anchor;
  return anchor + (Math.floor((now - anchor) / step) + 1) * step;
}
function previousInterval(now: number, cadence: Extract<RecurringCadence, { kind: 'interval' }>): number {
  const anchor = intervalAnchor(cadence);
  const step = cadence.days * 86_400_000;
  if (now < anchor) return anchor;
  return anchor + Math.floor((now - anchor) / step) * step;
}

export function nextResetAt(task: RecurringTask, now: number): number {
  if (task.cadence.kind === 'daily') return nextDaily(now);
  if (task.cadence.kind === 'weekly') return nextWeekly(now, task.cadence.weekday);
  if (task.cadence.kind === 'semimonthly') return nextSemimonthly(now, task.cadence.days);
  return nextInterval(now, task.cadence);
}

export function currentResetAt(task: RecurringTask, now: number): number {
  if (task.cadence.kind === 'daily') return nextDaily(now) - 86_400_000;
  if (task.cadence.kind === 'weekly') return nextWeekly(now, task.cadence.weekday) - 7 * 86_400_000;
  if (task.cadence.kind === 'semimonthly') return previousSemimonthly(now, task.cadence.days);
  return previousInterval(now, task.cadence);
}

export function occurrences(now: number, tasks: RecurringTask[] = RECURRING_TASKS): RecurringOccurrence[] {
  return tasks
    .map((task) => ({ task, currentResetAt: currentResetAt(task, now), nextResetAt: nextResetAt(task, now) }))
    .sort((a, b) => a.nextResetAt - b.nextResetAt);
}

export function cadenceLabel(cadence: RecurringCadence): string {
  if (cadence.kind === 'daily') return '每日 04:00';
  if (cadence.kind === 'weekly') {
    const names = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    return `每周${names[cadence.weekday]} 04:00`;
  }
  if (cadence.kind === 'semimonthly') return `每月 ${cadence.days[0]}/${cadence.days[1]} 日 04:00`;
  return `每 ${cadence.days} 天 04:00`;
}

export function formatResetAt(ms: number): string {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date(ms));
}

export function resetCountdown(ms: number, now: number): string {
  const mins = Math.max(0, Math.ceil((ms - now) / 60_000));
  if (mins < 60) return `剩 ${Math.max(mins, 1)} 分钟`;
  if (mins < 1440) return `剩 ${Math.ceil(mins / 60)} 小时`;
  return `剩 ${Math.ceil(mins / 1440)} 天`;
}


// ───────────────────────────── API 契约 ─────────────────────────────
export const recurringTaskDtoSchema = z.object({
  id: z.string(),
  gameServerId: z.string(),
  title: z.string(),
  subtitle: z.string(),
  cadenceLabel: z.string(),
  currentResetAt: rfc3339Schema,
  nextResetAt: rfc3339Schema,
  trust: sourceTrustSchema,
  note: z.string().nullable(),
  completed: z.boolean(),
  completedAt: rfc3339Schema.nullable(),
});
export const recurringResponseSchema = z.object({
  generatedAt: rfc3339Schema,
  items: z.array(recurringTaskDtoSchema),
});
export const recurringCompletionPutSchema = z.object({
  periodStart: rfc3339Schema,
  completed: z.boolean(),
});
export const recurringCompletionResponseSchema = z.object({
  taskId: z.string(),
  periodStart: rfc3339Schema,
  completed: z.boolean(),
  completedAt: rfc3339Schema.nullable(),
});
export type RecurringTaskDto = z.infer<typeof recurringTaskDtoSchema>;
export type RecurringResponse = z.infer<typeof recurringResponseSchema>;
export type RecurringCompletionPut = z.infer<typeof recurringCompletionPutSchema>;
export type RecurringCompletionResponse = z.infer<typeof recurringCompletionResponseSchema>;
