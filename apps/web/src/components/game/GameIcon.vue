<script setup lang="ts">
// 统一游戏图标解析入口（经 gameIdentityFor）：插件主题图标（优先）→ API iconUrl → 内置品牌色 / 首字。
import { computed, ref, watch } from 'vue';
import type { CatalogGame } from '@gacha-center/shared';
import { gameIdentityFor } from '@/lib/game-identity';
import { useCatalogStore } from '@/stores/catalog';
import { cn } from '@/lib/utils';

const props = withDefaults(defineProps<{
  gameId: string;
  name?: string;
  iconUrl?: string | null;
  /** 用户显式覆盖的图标（最高优先级）。undefined=未设置；null/''=显式清空→首字回退。 */
  userIconUrl?: string | null;
  color?: string | null;
  size?: 'xs' | 'sm' | 'md' | 'lg';
}>(), { name: undefined, iconUrl: null, userIconUrl: undefined, color: null, size: 'sm' });

const catalog = useCatalogStore();
const failed = ref(false);
const identity = computed(() => gameIdentityFor(
  { id: props.gameId, name: props.name ?? props.gameId, iconUrl: props.iconUrl, color: props.color } as CatalogGame,
  { userIconUrl: props.userIconUrl, pluginIconUrl: catalog.pluginIconFor(props.gameId) },
));
const sizes = {
  xs: 'size-4 rounded-[0.25rem]',
  sm: 'size-5 rounded-[0.3rem]',
  md: 'size-7 rounded-md',
  lg: 'size-9 rounded-lg',
} as const;

watch(() => identity.value.iconUrl, () => { failed.value = false; });
</script>

<template>
  <span
    :class="cn('inline-flex shrink-0 items-center justify-center overflow-hidden bg-white ring-1 ring-border/60 dark:bg-white/90', sizes[size])"
    :title="name ?? identity.name"
    :aria-label="name ?? identity.name"
  >
    <img
      v-if="identity.iconUrl && !failed"
      :src="identity.iconUrl"
      :alt="''"
      class="size-full object-contain"
      loading="lazy"
      @error="failed = true"
    />
    <span
      v-else
      class="flex size-full items-center justify-center text-[0.55rem] font-bold text-white"
      :style="{ backgroundColor: identity.color }"
      aria-hidden="true"
    >{{ identity.initials }}</span>
  </span>
</template>
