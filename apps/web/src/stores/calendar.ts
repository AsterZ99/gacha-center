// 日历数据：筛选条件 + 区间查询 + 四态（loading/empty/error/stale）。
//
// 竞态守卫：每次 load() 领取递增序号，只有「最新一次」的响应可以写 items/error/loadedOnce，
// 迟到的旧响应直接丢弃（快速切换筛选时不会被旧数据覆盖）。
import { defineStore } from 'pinia';
import { computed, reactive, ref } from 'vue';
import { api } from '@/api/client';
import type { EventDto, EventKind, EventStatus, ProgressDto } from '@gacha-center/shared';

export interface CalendarFilters {
  gameServerIds: string[];
  kinds: EventKind[];
  /** 状态多选：空 = 全部（服务端 status 参数缺省） */
  statuses: EventStatus[];
  includeStale: boolean;
  from: string;
  to: string;
}

function isoDaysFromNow(days: number): string {
  const d = new Date(Date.now() + days * 86_400_000);
  return d.toISOString();
}

export const useCalendarStore = defineStore('calendar', () => {
  const filters = reactive<CalendarFilters>({
    gameServerIds: [],
    kinds: [],
    statuses: [],
    includeStale: false,
    from: isoDaysFromNow(-7),
    to: isoDaysFromNow(30),
  });
  const items = ref<EventDto[]>([]);
  const loading = ref(false);
  const error = ref<string | null>(null);
  const loadedOnce = ref(false);

  /** 请求序号：只有最新一次请求可以落地（防止旧响应覆盖新筛选结果）。 */
  let requestSeq = 0;

  const staleCount = computed(() => items.value.filter((i) => i.stale).length);
  const needsReviewCount = computed(() => items.value.filter((i) => i.needsReview).length);
  const endingSoon = computed(() =>
    [...items.value]
      .filter((i) => i.remainingMinutes != null && i.remainingMinutes >= 0 && i.remainingMinutes <= 72 * 60)
      .sort((a, b) => (a.remainingMinutes ?? 0) - (b.remainingMinutes ?? 0)));
  const isEmpty = computed(() => loadedOnce.value && !loading.value && !error.value && items.value.length === 0);
  const hasStale = computed(() => staleCount.value > 0);

  async function load(): Promise<void> {
    const seq = ++requestSeq;
    loading.value = true;
    error.value = null;
    try {
      const res = await api.events({
        gameServerId: filters.gameServerIds.length ? filters.gameServerIds : undefined,
        kind: filters.kinds.length ? filters.kinds : undefined,
        status: filters.statuses.length ? filters.statuses : undefined,
        includeStale: filters.includeStale,
        from: filters.from,
        to: filters.to,
        limit: 500,
      });
      // 迟到响应：已有更新的请求发出，丢弃本次结果（含 loading 状态）。
      if (seq !== requestSeq) return;
      items.value = res.items;
      loadedOnce.value = true;
    } catch (e) {
      if (seq !== requestSeq) return;
      error.value = (e as Error).message;
    } finally {
      // 旧请求结束时不能关掉「最新请求仍在进行」的 loading。
      if (seq === requestSeq) loading.value = false;
    }
  }

  function toggleGameServer(id: string): void {
    const i = filters.gameServerIds.indexOf(id);
    if (i >= 0) filters.gameServerIds.splice(i, 1);
    else filters.gameServerIds.push(id);
    void load();
  }
  function toggleKind(kind: EventKind): void {
    const i = filters.kinds.indexOf(kind);
    if (i >= 0) filters.kinds.splice(i, 1);
    else filters.kinds.push(kind);
    void load();
  }
  function toggleStatus(status: EventStatus): void {
    const i = filters.statuses.indexOf(status);
    if (i >= 0) filters.statuses.splice(i, 1);
    else filters.statuses.push(status);
    void load();
  }

  /** 就地更新某事件的个人进度（抽屉保存成功后调用，避免整页重新拉取）。 */
  function patchEventProgress(eventId: number, progress: ProgressDto | null): void {
    items.value = items.value.map((item) => (item.id === eventId ? { ...item, progress } : item));
  }

  return {
    filters, items, loading, error, loadedOnce,
    staleCount, needsReviewCount, endingSoon, isEmpty, hasStale,
    load, toggleGameServer, toggleKind, toggleStatus, patchEventProgress,
  };
});
