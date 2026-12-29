<script setup lang="ts">
import { computed } from 'vue';
import { TriangleAlert } from 'lucide-vue-next';
import type { HealthDetailed } from '@gacha-center/shared';
import Button from '@/components/ui/Button.vue';

const props = defineProps<{
  health: HealthDetailed | null;
  error: string | null;
  staleCount: number;
  loading: boolean;
}>();
const emit = defineEmits<{ retry: [] }>();

function relative(iso: string | null): string {
  if (!iso) return '尚无记录';
  const diff = Date.now() - Date.parse(iso);
  if (!Number.isFinite(diff)) return '尚无记录';
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

const unhealthy = computed(() => {
  const h = props.health;
  return Boolean(props.error) || props.staleCount > 0 || !h || h.status === 'degraded'
    || h.db === 'unavailable' || h.sync.lastStatus === 'partial' || h.sync.lastStatus === 'failed'
    || h.sync.lastStatus === 'skipped';
});
const message = computed(() => {
  if (props.error) return `健康检查失败：${props.error}`;
  if (!props.health) return '正在检查同步状态…';
  if (props.health.db === 'unavailable') return '数据库暂不可用，请稍后重试';
  if (props.health.sync.lastStatus === 'skipped') return '暂无关注区服，本轮未采集';
  const stale = props.staleCount > 0 ? `有 ${props.staleCount} 条排期沿用上次成功数据` : '';
  if (props.health.sync.lastStatus === 'partial') {
    return stale
      ? `最近一轮部分来源更新失败，其余来源已更新；${stale}`
      : '最近一轮部分来源更新失败，其余来源已更新';
  }
  if (stale) return stale;
  if (props.health.sync.lastStatus === 'failed') return '最近一轮采集失败，展示上次成功数据';
  return '';
});
</script>

<template>
  <div v-if="loading && !health" class="flex items-center gap-2 text-2xs text-muted-foreground">
    <span class="size-1.5 animate-pulse rounded-full bg-muted-foreground" /> 同步状态检查中…
  </div>
  <div v-else-if="unhealthy" role="status" class="flex flex-wrap items-center gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2">
    <TriangleAlert class="size-4 shrink-0 text-warning-foreground" aria-hidden="true" />
    <span class="min-w-0 flex-1 text-xs text-warning-foreground">{{ message }}</span>
    <Button variant="outline" size="sm" class="h-9 shrink-0" @click="emit('retry')">刷新状态</Button>
  </div>
  <p v-else class="flex items-center gap-1.5 text-2xs text-muted-foreground">
    <span class="size-1.5 rounded-full bg-success" aria-hidden="true" />
    同步正常 · 最近成功 {{ relative(health?.sync.lastOkAt ?? null) }}
    <span v-if="health?.sync.lastStatus === 'running'" class="text-muted-foreground">· 正在采集</span>
  </p>
</template>
