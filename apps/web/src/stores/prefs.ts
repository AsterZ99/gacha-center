// 显示偏好：主题（light/dark/system）持久化到 localStorage。
import { defineStore } from 'pinia';
import { ref, watch } from 'vue';

export type ThemeMode = 'light' | 'dark' | 'system';
const KEY = 'gc_theme';

function systemDark(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches;
}

function apply(theme: ThemeMode): void {
  const dark = theme === 'dark' || (theme === 'system' && systemDark());
  document.documentElement.classList.toggle('dark', dark);
}

export const usePrefsStore = defineStore('prefs', () => {
  const theme = ref<ThemeMode>((localStorage.getItem(KEY) as ThemeMode | null) ?? 'system');
  apply(theme.value);
  watch(theme, (t) => {
    localStorage.setItem(KEY, t);
    apply(t);
  });
  if (typeof matchMedia === 'function') {
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      if (theme.value === 'system') apply('system');
    });
  }
  function setTheme(t: ThemeMode) { theme.value = t; }
  return { theme, setTheme };
});
