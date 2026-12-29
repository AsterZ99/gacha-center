// 待审候选计数：侧栏徽标与总览横幅共用一份，避免两处各拉各的、口径还不一样。
//
// 口径：取接口响应的 `total`（服务端 countCandidates 的真实总数），**不是** `items.length`
// —— 列表有 limit 上限，items 会被截断（见 packages/shared/src/m2.ts 的 candidateListResponseSchema）。
import { defineStore } from 'pinia';
import { ref } from 'vue';
import { api } from '@/api/client';
import { useAuthStore } from '@/stores/auth';

export const useCandidatesStore = defineStore('candidates', () => {
  const pendingCount = ref(0);
  const pendingLoading = ref(false);
  // 请求序号：只有最新一次能写入结果（token 变更 / 审核后刷新可能并发）。
  let seq = 0;

  /** 清零（token 变更时先清，避免旧 token 的数字留在徽标上）。 */
  function reset(): void {
    seq += 1;
    pendingCount.value = 0;
    pendingLoading.value = false;
  }

  /**
   * 拉待审计数（limit: 1，只要 total）。
   * 无 token 时清零且不发请求；失败静默并保留旧值 —— 徽标只是提示，不该因此弹错或打断页面。
   */
  async function loadPending(): Promise<void> {
    const auth = useAuthStore();
    if (!auth.hasToken) {
      reset();
      return;
    }
    const my = ++seq;
    pendingLoading.value = true;
    try {
      const res = await api.eventCandidates('pending', 1);
      if (my !== seq) return;
      pendingCount.value = res.total;
    } catch {
      // 静默：保留旧值。
    } finally {
      if (my === seq) pendingLoading.value = false;
    }
  }

  return { pendingCount, pendingLoading, loadPending, reset };
});
