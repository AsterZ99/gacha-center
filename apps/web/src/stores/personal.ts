// 个人数据：待办（进度）与月卡/续费。写操作后局部刷新，避免整页闪烁。
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { api } from '@/api/client';
import type {
  EventDto, ProgressDto, RenewalDto, SubscriptionDto, TodoResponse,
} from '@gacha-center/shared';

export type TodoItem = TodoResponse['items'][number];

export interface SubscriptionForm {
  gameServerId: string;
  planName: string;
  expiresOn: string;
  accountLabel?: string | null;
  stackRule?: string;
  remindEnabled?: boolean;
  remindDaysBefore?: number[] | null;
  channels?: string[] | null;
  note?: string | null;
}

export const usePersonalStore = defineStore('personal', () => {
  const todos = ref<TodoItem[]>([]);
  const todosLoading = ref(false);
  const todosError = ref<string | null>(null);

  const subscriptions = ref<SubscriptionDto[]>([]);
  const subsLoading = ref(false);
  const subsError = ref<string | null>(null);

  const renewalsBySub = ref<Record<number, RenewalDto[]>>({});
  const renewalsLoading = ref<Record<number, boolean>>({});

  // 请求序号：与日历相同的竞态守卫，只有最新一次加载能写入结果。
  let todosSeq = 0;
  let subsSeq = 0;

  const todoCount = computed(() => todos.value.length);
  const dueSoonSubs = computed(() =>
    [...subscriptions.value]
      .filter((s) => s.status === 'active' && s.daysRemaining <= 7)
      .sort((a, b) => a.daysRemaining - b.daysRemaining));

  async function loadTodos(statuses: string[] = ['not_started', 'in_progress']): Promise<void> {
    const seq = ++todosSeq;
    todosLoading.value = true;
    todosError.value = null;
    try {
      const res = await api.todos({ status: statuses, limit: 200 });
      if (seq !== todosSeq) return;
      todos.value = res.items;
    } catch (e) {
      if (seq !== todosSeq) return;
      todosError.value = (e as Error).message;
    } finally {
      if (seq === todosSeq) todosLoading.value = false;
    }
  }

  async function loadSubscriptions(): Promise<void> {
    const seq = ++subsSeq;
    subsLoading.value = true;
    subsError.value = null;
    try {
      const res = await api.subscriptions();
      if (seq !== subsSeq) return;
      subscriptions.value = res.items;
    } catch (e) {
      if (seq !== subsSeq) return;
      subsError.value = (e as Error).message;
    } finally {
      if (seq === subsSeq) subsLoading.value = false;
    }
  }

  async function loadRenewals(id: number, force = false): Promise<void> {
    if (!force && renewalsBySub.value[id]) return;
    renewalsLoading.value = { ...renewalsLoading.value, [id]: true };
    try {
      const res = await api.renewals(id);
      renewalsBySub.value = { ...renewalsBySub.value, [id]: res.items };
    } finally {
      renewalsLoading.value = { ...renewalsLoading.value, [id]: false };
    }
  }

  async function setProgress(event: EventDto | number, status: string, note?: string): Promise<ProgressDto> {
    const id = typeof event === 'number' ? event : event.id;
    const dto: ProgressDto = await api.setProgress(id, note === undefined ? { status } : { status, note });
    // 已完成/忽略的条目从未完成列表移除；进行中保持
    const terminal = ['completed', 'reward_claimed', 'ignored'].includes(dto.status);
    todos.value = terminal
      ? todos.value.filter((t) => t.id !== id)
      : todos.value.map((t) => (t.id === id ? { ...t, progress: dto } : t));
    return dto;
  }

  async function clearProgress(eventId: number): Promise<void> {
    await api.deleteProgress(eventId);
    await loadTodos();
  }

  async function createSubscription(form: SubscriptionForm): Promise<SubscriptionDto> {
    const dto = await api.createSubscription({ ...form });
    subscriptions.value = [...subscriptions.value, dto].sort((a, b) => a.expiresOn.localeCompare(b.expiresOn));
    return dto;
  }

  async function renewSubscription(id: number, body: { daysAdded?: number; amount?: number; currency?: string; note?: string }): Promise<void> {
    const res = await api.renewSubscription(id, body);
    subscriptions.value = subscriptions.value.map((s) => (s.id === id ? res.subscription : s));
    // 续费改变了历史序列：作废该订阅的缓存（删除键），下次展开「续费历史」时重新拉全量，
    // 否则按旧缓存 + 前插一条会把之前未缓存的旧记录漏掉。
    const next = { ...renewalsBySub.value };
    delete next[id];
    renewalsBySub.value = next;
  }

  async function patchSubscription(id: number, body: Record<string, unknown>): Promise<void> {
    const dto = await api.patchSubscription(id, body);
    subscriptions.value = subscriptions.value.map((s) => (s.id === id ? dto : s));
  }

  return {
    todos, todosLoading, todosError, todoCount,
    subscriptions, subsLoading, subsError, dueSoonSubs,
    renewalsBySub, renewalsLoading,
    loadTodos, loadSubscriptions, loadRenewals,
    setProgress, clearProgress, createSubscription, renewSubscription, patchSubscription,
  };
});
