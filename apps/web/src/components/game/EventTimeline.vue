<script setup lang="ts">
import Card from '@/components/ui/Card.vue';
import CardHeader from '@/components/ui/CardHeader.vue';
import CardTitle from '@/components/ui/CardTitle.vue';
import CardDescription from '@/components/ui/CardDescription.vue';
import CardContent from '@/components/ui/CardContent.vue';
import Badge from '@/components/ui/Badge.vue';
import Skeleton from '@/components/ui/Skeleton.vue';
import EmptyState from '@/components/state/EmptyState.vue';
import ErrorState from '@/components/state/ErrorState.vue';
import StaleBadge from '@/components/state/StaleBadge.vue';
import EventRow from './EventRow.vue';
import type { TimelineGroup } from './types';

defineProps<{
  groups: TimelineGroup[];
  loading: boolean;
  error: string | null;
  /** 该区服带 stale 的条目数（includeStale=true 查回来的） */
  staleCount: number;
  /** 最近一次查询生成时间，用于提示数据新鲜度 */
  generatedAt: string | null;
}>();

const emit = defineEmits<{ retry: []; open: [event: import('@gacha-center/shared').EventDto] }>();

function groupTone(key: string): string {
  return key === 'active' ? 'text-success-foreground' : key === 'upcoming' ? 'text-primary' : 'text-muted-foreground';
}
</script>

<template>
  <Card>
    <CardHeader>
      <div class="flex flex-wrap items-start justify-between gap-2">
        <div>
          <CardTitle>活动时间线</CardTitle>
          <CardDescription>近 30 天至未来 60 天（含过期数据），按状态分组后按时间排序。</CardDescription>
        </div>
        <Badge v-if="generatedAt" variant="outline">查询于 {{ generatedAt.slice(5, 16).replace('T', ' ') }}</Badge>
      </div>
    </CardHeader>
    <CardContent>
      <div v-if="staleCount > 0" class="mb-3 flex flex-wrap items-center gap-2 rounded-md border border-warning/30 bg-warning/10 px-2.5 py-1.5 text-2xs text-warning-foreground">
        <StaleBadge />
        <span>{{ staleCount }} 条排期本轮源站抓取失败，展示的是上次成功数据；不会删除历史。</span>
      </div>

      <div v-if="loading" class="space-y-3" role="status" aria-label="时间线加载中">
        <div v-for="i in 5" :key="i" class="rounded-md border border-border p-3">
          <Skeleton class="mb-2 h-3.5 w-1/3" />
          <Skeleton class="mb-1.5 h-4 w-3/4" />
          <Skeleton class="h-3 w-1/2" />
        </div>
      </div>
      <ErrorState v-else-if="error" :message="error" title="排期加载失败" @retry="emit('retry')" />
      <EmptyState
        v-else-if="groups.length === 0"
        title="该区服暂无可展示的排期"
        description="查询窗口内没有事件；若同步刚失败，请查看右侧同步健康后再重试。"
      />
      <div v-else class="space-y-5">
        <section v-for="group in groups" :key="group.key">
          <div class="mb-2 flex flex-wrap items-baseline gap-2">
            <h3 :class="['text-sm font-semibold', groupTone(group.key)]">{{ group.label }}</h3>
            <Badge variant="muted">{{ group.items.length }} 条</Badge>
            <span class="text-2xs text-muted-foreground">{{ group.description }}</span>
          </div>
          <ul class="space-y-3 border-l border-border">
            <EventRow v-for="event in group.items" :key="event.id" :event="event" :tone="group.key" @open="emit('open', $event)" />
          </ul>
        </section>
      </div>
    </CardContent>
  </Card>
</template>