<script setup lang="ts">
import { computed } from 'vue';
import type { CatalogSource } from '@gacha-center/shared';
import Card from '@/components/ui/Card.vue';
import CardHeader from '@/components/ui/CardHeader.vue';
import CardTitle from '@/components/ui/CardTitle.vue';
import CardDescription from '@/components/ui/CardDescription.vue';
import CardContent from '@/components/ui/CardContent.vue';
import Badge from '@/components/ui/Badge.vue';
import Separator from '@/components/ui/Separator.vue';
import Skeleton from '@/components/ui/Skeleton.vue';
import ErrorState from '@/components/state/ErrorState.vue';
import TrustBadge from '@/components/state/TrustBadge.vue';
import { relativeTime } from '@/lib/utils';
import type { SyncSide, SyncStatusItem } from './types';

const props = defineProps<{
  items: SyncStatusItem[];
  sources: CatalogSource[];
  loading: boolean;
  error: string | null;
}>();

const emit = defineEmits<{ retry: [] }>();

const SIDES: Array<{ key: SyncSide; label: string }> = [
  { key: 'gacha', label: '卡池' },
  { key: 'event', label: '活动' },
];

const STATUS_META: Record<string, { label: string; variant: 'success' | 'warning' | 'destructive' | 'muted' | 'default' }> = {
  ok: { label: '正常', variant: 'success' },
  partial: { label: '部分失败', variant: 'warning' },
  failed: { label: '失败', variant: 'destructive' },
  running: { label: '同步中', variant: 'default' },
  skipped: { label: '已跳过', variant: 'muted' },
  none: { label: '未运行', variant: 'muted' },
  // ops/sync-status 实际还会返回 nomatch / down / unknown（见 packages/shared/src/m2.ts 的 lastStatus: z.string()）
  nomatch: { label: '无匹配', variant: 'warning' },
  down: { label: '源站不可达', variant: 'destructive' },
  unknown: { label: '未知', variant: 'muted' },
};

function statusMeta(status: string | undefined) {
  return STATUS_META[status ?? 'none'] ?? { label: status ?? '未知', variant: 'muted' as const };
}

interface SideRow {
  key: SyncSide;
  label: string;
  item: SyncStatusItem | null;
  sources: CatalogSource[];
}

const sideRows = computed<SideRow[]>(() =>
  SIDES.map((side) => ({
    ...side,
    item: props.items.find((item) => item.side === side.key) ?? null,
    sources: props.sources.filter((source) => source.side === side.key),
  })),
);

const hasFailure = computed(() =>
  props.items.some((item) => item.failStreak > 0 || item.nomatchStreak > 0 || item.staleEvents > 0),
);
</script>

<template>
  <Card class="h-full">
    <CardHeader>
      <CardTitle>同步健康与来源</CardTitle>
      <CardDescription>按「游戏 × 侧」统计（不看单个 okAt）；nomatch 连续增长通常意味着源站改版。</CardDescription>
    </CardHeader>
    <CardContent>
      <ErrorState v-if="error" :message="error" title="同步状态加载失败" @retry="emit('retry')" />
      <div v-else-if="loading" class="space-y-3" role="status" aria-label="同步健康加载中">
        <Skeleton v-for="i in 3" :key="i" class="h-20" />
      </div>
      <div v-else class="space-y-3">
        <section v-for="row in sideRows" :key="row.key" class="rounded-md border border-border p-3 shadow-soft">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <p class="text-sm font-medium">{{ row.label }}侧</p>
            <Badge v-if="row.item" :variant="statusMeta(row.item.lastStatus).variant">
              {{ statusMeta(row.item.lastStatus).label }}
            </Badge>
            <Badge v-else variant="muted">无同步记录</Badge>
          </div>

          <dl v-if="row.item" class="mt-2 grid grid-cols-3 gap-2 text-sm">
            <div>
              <dt class="text-2xs text-muted-foreground">失败连续</dt>
              <dd :class="['font-medium tabular-nums', row.item.failStreak > 0 ? 'text-destructive' : '']">{{ row.item.failStreak }}</dd>
            </div>
            <div>
              <dt class="text-2xs text-muted-foreground">无匹配连续</dt>
              <dd :class="['font-medium tabular-nums', row.item.nomatchStreak > 0 ? 'text-warning-foreground' : '']">{{ row.item.nomatchStreak }}</dd>
            </div>
            <div>
              <dt class="text-2xs text-muted-foreground">过期条目</dt>
              <dd :class="['font-medium tabular-nums', row.item.staleEvents > 0 ? 'text-warning-foreground' : '']">{{ row.item.staleEvents }}</dd>
            </div>
            <p class="col-span-3 text-2xs text-muted-foreground">最近检查 {{ relativeTime(row.item.lastCheckedAt) }}</p>
          </dl>

          <div class="mt-2 border-t border-border pt-2">
            <p class="mb-1 text-2xs font-medium text-muted-foreground">数据来源</p>
            <ul v-if="row.sources.length > 0" class="space-y-1">
              <li v-for="source in row.sources" :key="source.sourceKey" class="flex flex-wrap items-center gap-1.5 text-2xs">
                <TrustBadge :trust="source.trust" />
                <a
                  v-if="source.url"
                  :href="source.url"
                  target="_blank"
                  rel="noreferrer"
                  class="underline decoration-dotted underline-offset-2 hover:text-primary"
                >{{ source.label }}</a>
                <span v-else>{{ source.label }}（无链接）</span>
                <span class="text-muted-foreground">· {{ source.sourceKey }}</span>
              </li>
            </ul>
            <p v-else class="text-2xs text-muted-foreground">未登记来源</p>
          </div>
        </section>

        <Separator />
        <p v-if="hasFailure" class="text-2xs leading-relaxed text-warning-foreground">
          · 存在失败/无匹配/过期：抓取失败只置 stale，不删除已存排期；nomatch 连续上升时应检查源站是否改版。
        </p>
        <p v-if="items.length === 0" class="text-2xs leading-relaxed text-muted-foreground">
          · 该区服没有同步记录：可能尚未启用或从未运行抓取。
        </p>
      </div>
    </CardContent>
  </Card>
</template>