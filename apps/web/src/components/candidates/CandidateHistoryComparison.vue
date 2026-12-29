<script setup lang="ts">
// 历史卡：直接展示“原候选值 / 当前正式排期”，不重算确认后预览。
import { computed } from 'vue';
import type { CandidateDto } from '@gacha-center/shared';
import Badge from '@/components/ui/Badge.vue';
import { historyRows } from '@/lib/candidate-history';

type Target = NonNullable<CandidateDto['targetEvent']>;
const props = defineProps<{ candidate: CandidateDto; target: Target | null }>();

const CONFIDENCE: Record<string, { label: string; variant: 'success' | 'warning' | 'muted' }> = {
  exact: { label: '明确', variant: 'success' },
  inferred: { label: '推算', variant: 'warning' },
  unknown: { label: '待定', variant: 'muted' },
};
const STATUS: Record<string, string> = {
  scheduled: '未开始', active: '进行中', ended: '已结束', cancelled: '已取消', postponed: '已延期', vanished: '已消失',
};

function fmt(iso: string | null): string {
  if (!iso) return '待定';
  return new Date(iso).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  });
}

// 刷新后同一候选卡可能被复用：对照行必须随 props（尤其是 targetEvent）重算。
const rows = computed(() => historyRows(props.candidate, props.target));
</script>

<template>
  <section class="overflow-hidden rounded-lg border border-border" aria-label="原候选值与当前正式排期">
    <div class="grid grid-cols-[4.25rem_minmax(0,1fr)_minmax(0,1fr)] items-center gap-x-2 bg-muted/50 px-2.5 py-1.5 text-2xs font-medium text-muted-foreground sm:grid-cols-[5rem_minmax(0,1fr)_minmax(0,1fr)] sm:px-3">
      <span>字段</span>
      <span>原候选值</span>
      <span class="text-foreground">{{ target ? '当前正式排期' : '正式排期（未创建）' }}</span>
    </div>
    <div class="divide-y divide-border/70">
      <div
        v-for="row in rows"
        :key="row.key"
        class="grid grid-cols-[4.25rem_minmax(0,1fr)_minmax(0,1fr)] items-start gap-x-2 px-2.5 py-1.5 text-2xs sm:grid-cols-[5rem_minmax(0,1fr)_minmax(0,1fr)] sm:px-3 sm:text-xs"
      >
        <span class="text-muted-foreground">{{ row.label }}</span>
        <span class="min-w-0 break-words text-foreground">
          <template v-if="row.original == null">—</template>
          <template v-else-if="row.key === 'start' || row.key === 'end'">{{ fmt(row.original) }}</template>
          <template v-else-if="row.key === 'startConfidence' || row.key === 'endConfidence'">
            <Badge :variant="CONFIDENCE[row.original]?.variant ?? 'muted'">{{ CONFIDENCE[row.original]?.label ?? row.original }}</Badge>
          </template>
          <template v-else>{{ row.original }}</template>
        </span>
        <span class="min-w-0 break-words text-muted-foreground">
          <template v-if="row.formal == null">{{ target ? '待定' : '—（未创建）' }}</template>
          <template v-else-if="row.key === 'start' || row.key === 'end'">{{ fmt(row.formal) }}</template>
          <template v-else-if="row.key === 'startConfidence' || row.key === 'endConfidence'">
            <Badge :variant="CONFIDENCE[row.formal]?.variant ?? 'muted'">{{ CONFIDENCE[row.formal]?.label ?? row.formal }}</Badge>
          </template>
          <template v-else-if="row.key === 'status'">{{ STATUS[row.formal] ?? row.formal }}</template>
          <template v-else>{{ row.formal }}</template>
        </span>
      </div>
    </div>
    <p class="border-t border-border/70 bg-muted/20 px-2.5 py-1.5 text-2xs text-muted-foreground sm:px-3">
      历史记录：左侧为候选原文，右侧为当前正式排期（之后可能已被再次修改）。
    </p>
  </section>
</template>
