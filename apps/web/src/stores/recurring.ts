// 周期任务：规则与完成状态来自服务端，多设备一致。
import { defineStore } from 'pinia';
import { ref } from 'vue';
import { api } from '@/api/client';
import type { RecurringTaskDto } from '@gacha-center/shared';

export const useRecurringStore = defineStore('recurring', () => {
  const tasks = ref<RecurringTaskDto[]>([]);
  const loading = ref(false);
  const loaded = ref(false);
  const error = ref<string | null>(null);
  let seq = 0;

  async function load(): Promise<void> {
    const current = ++seq;
    loading.value = true;
    error.value = null;
    try {
      const res = await api.recurring();
      if (current !== seq) return;
      tasks.value = res.items;
      loaded.value = true;
    } catch (e) {
      if (current !== seq) return;
      error.value = (e as Error).message;
    } finally {
      if (current === seq) loading.value = false;
    }
  }

  async function setCompleted(task: RecurringTaskDto, completed: boolean): Promise<void> {
    const res = await api.setRecurringCompletion(task.id, { periodStart: task.currentResetAt, completed });
    tasks.value = tasks.value.map((item) => item.id === task.id
      ? { ...item, completed: res.completed, completedAt: res.completedAt }
      : item);
  }

  return { tasks, loading, loaded, error, load, setCompleted };
});
