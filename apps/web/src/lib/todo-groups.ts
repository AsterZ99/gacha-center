// 待办分组与渐进披露的纯逻辑（无 DOM、无路径别名，node:test 可直接 import；只依赖同目录的纯函数 utils）。
//
// 排序口径与页面一致：临期优先 —— 24 小时内到期最前，其次按剩余时间，已结束靠后，结束时间未知最后。
//
// 注意服务端契约（apps/server/src/dto.ts）：`remainingMinutes` 只在「有结束时间且未结束」时才有值，
// **已结束**与**结束时间未知**都返回 null。所以分桶不能只看 remainingMinutes：
// 先用 effectiveStatus 判已结束，再用 endsAt 是否为空判结束时间未知。
import { remainingText } from './utils.ts';

export type TodoBucketKey = 'urgent' | 'week' | 'later' | 'ended' | 'unknown';

export interface TodoBucketMeta {
  key: TodoBucketKey;
  label: string;
  hint: string;
}

/** 分组顺序即展示顺序；空分组不会出现在结果里。 */
export const TODO_BUCKETS: TodoBucketMeta[] = [
  { key: 'urgent', label: '24 小时内到期', hint: '优先处理' },
  { key: 'week', label: '7 天内到期', hint: '' },
  { key: 'later', label: '更晚到期', hint: '' },
  { key: 'ended', label: '已结束', hint: '可补记进度' },
  { key: 'unknown', label: '时间待定', hint: '结束时间未知，不触发结束提醒' },
];

export const DAY_MINUTES = 1440;
const WEEK_MINUTES = 7 * DAY_MINUTES;

export interface TodoSortable {
  id: number;
  /** 服务端：已结束与结束时间未知都是 null。 */
  remainingMinutes: number | null;
  /** exact 才能按分钟/小时计算；unknown/inferred 只展示日期。 */
  endsConfidence?: string;
  /** RFC 3339；null = 结束时间未知。 */
  endsAt: string | null;
  /** 服务端按 now 归一后的状态：scheduled / active / ended / cancelled / postponed / vanished。 */
  effectiveStatus: string;
}

const BUCKET_RANK: Record<TodoBucketKey, number> = {
  urgent: 0, week: 1, later: 2, ended: 3, unknown: 4,
};

/** 时间桶：effectiveStatus → endsAt 是否为空 → remainingMinutes。 */
export function todoBucket(item: TodoSortable): TodoBucketKey {
  if (item.effectiveStatus === 'ended') return 'ended';
  // 日期级/推算结束时间不能进入按小时计算的临期分组；旧夹具未带该字段时按 exact 兼容。
  if (item.endsAt == null || (item.endsConfidence != null && item.endsConfidence !== 'exact')) return 'unknown';
  const minutes = item.remainingMinutes;
  // 兜底：结束时间已过但状态没有归一到 ended（cancelled / postponed / vanished 保留入库状态）。
  if (minutes == null || minutes < 0) return 'ended';
  if (minutes <= DAY_MINUTES) return 'urgent';
  if (minutes <= WEEK_MINUTES) return 'week';
  return 'later';
}

function endedAtMs(item: TodoSortable): number | null {
  if (!item.endsAt) return null;
  const value = Date.parse(item.endsAt);
  return Number.isFinite(value) ? value : null;
}

/**
 * 行内「剩余」文案：与分组同源（桌面表格与手机卡片共用），不能直接格式化 `remainingMinutes`
 * —— 已结束与结束时间未知都是 null，直接格式化会把已结束显示成「时间待定」。
 * 已结束 → 「已结束」；结束时间未知 → 「时间待定」；其余按剩余分钟格式化。
 */
export function todoRemainingLabel(item: TodoSortable): string {
  const bucket = todoBucket(item);
  if (bucket === 'ended') return '已结束';
  if (bucket === 'unknown') return item.endsAt == null ? '时间待定' : '具体时刻待定';
  return remainingText(item.remainingMinutes);
}

/**
 * 临期优先比较器：桶序 → 剩余分钟升序（未知按 +∞）→ id 升序（稳定、可复现）。
 * 「已结束」组内按结束时间降序（最近结束的在前）。
 */
export function compareTodos(a: TodoSortable, b: TodoSortable): number {
  const rankA = BUCKET_RANK[todoBucket(a)];
  const rankB = BUCKET_RANK[todoBucket(b)];
  if (rankA !== rankB) return rankA - rankB;
  if (rankA === BUCKET_RANK.ended) {
    const endA = endedAtMs(a);
    const endB = endedAtMs(b);
    if (endA != null && endB != null && endA !== endB) return endB - endA;
    return a.id - b.id;
  }
  const av = a.remainingMinutes ?? Number.POSITIVE_INFINITY;
  const bv = b.remainingMinutes ?? Number.POSITIVE_INFINITY;
  return av - bv || a.id - b.id;
}

/** 返回新数组，不改原数组（视图里是 computed，排序不能就地改 store 的数组）。 */
export function sortTodos<T extends TodoSortable>(items: readonly T[]): T[] {
  return [...items].sort(compareTodos);
}

export interface TodoGroup<T> {
  key: TodoBucketKey;
  label: string;
  hint: string;
  /** 组内已按临期优先排序。 */
  items: T[];
}

/** 按时间桶分组；组间顺序固定为 TODO_BUCKETS，组内保持传入顺序（调用方已排序）。 */
export function groupTodos<T extends TodoSortable>(items: readonly T[]): TodoGroup<T>[] {
  const byKey = new Map<TodoBucketKey, T[]>();
  for (const item of items) {
    const key = todoBucket(item);
    const bucket = byKey.get(key);
    if (bucket) bucket.push(item);
    else byKey.set(key, [item]);
  }
  return TODO_BUCKETS
    .filter((meta) => byKey.has(meta.key))
    .map((meta) => ({ key: meta.key, label: meta.label, hint: meta.hint, items: byKey.get(meta.key) as T[] }));
}

export interface TodoGroupSlice<T> extends TodoGroup<T> {
  /** 当前展示的前 limit 条。 */
  visible: T[];
  hiddenCount: number;
}

/** 渐进披露：每组只渲染前 limit 条，剩下的交给「显示更多」。limit ≤ 0 视为不截断。 */
export function sliceGroup<T>(group: TodoGroup<T>, limit: number): TodoGroupSlice<T> {
  const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : group.items.length;
  const visible = group.items.slice(0, safeLimit);
  return { ...group, visible, hiddenCount: group.items.length - visible.length };
}

/** 每组默认显示条数；「显示更多」每次再加这么多。 */
export const TODO_GROUP_PAGE_SIZE = 8;

export function nextGroupLimit(current: number | undefined, total: number): number {
  return Math.min((current ?? TODO_GROUP_PAGE_SIZE) + TODO_GROUP_PAGE_SIZE, Math.max(total, 1));
}
