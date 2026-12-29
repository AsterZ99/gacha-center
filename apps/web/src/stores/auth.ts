// 鉴权状态：token 存 localStorage；只做「有没有 / 能不能读」的轻量探测。
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { ApiError, api, getToken, setToken as persistToken } from '@/api/client';

export const useAuthStore = defineStore('auth', () => {
  const token = ref<string | null>(getToken());
  const checking = ref(false);
  const status = ref<'unknown' | 'ok' | 'invalid' | 'offline'>('unknown');
  const message = ref<string | null>(null);

  const hasToken = computed(() => Boolean(token.value));

  function set(newToken: string) {
    persistToken(newToken);
    token.value = getToken();
    status.value = 'unknown';
    message.value = null;
  }
  function clear() {
    persistToken(null);
    token.value = null;
    status.value = 'unknown';
    message.value = null;
  }

  /** 用 /health/detailed（需 read scope）验证 token 是否可用。 */
  async function verify(): Promise<boolean> {
    if (!token.value) { status.value = 'invalid'; message.value = '尚未设置 API token'; return false; }
    checking.value = true;
    try {
      await api.healthDetailed();
      status.value = 'ok';
      message.value = null;
      return true;
    } catch (e) {
      if (e instanceof ApiError && (e.status === 401 || e.status === 403)) {
        status.value = 'invalid';
        message.value = e.status === 401 ? 'token 无效或已禁用' : 'token 缺少 read scope';
      } else {
        status.value = 'offline';
        message.value = (e as Error).message;
      }
      return false;
    } finally {
      checking.value = false;
    }
  }

  return { token, hasToken, checking, status, message, set, clear, verify };
});
