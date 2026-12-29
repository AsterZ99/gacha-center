<script setup lang="ts">
// 手机优先的“正式值 / 确认后值”字段对照；只对确认后会变化的字段标差异。
import { computed } from 'vue';
import type { CandidateDto } from '@gacha-center/shared';
import Badge from '@/components/ui/Badge.vue';
import { cn } from '@/lib/utils';
import { effectiveReviewValues, effectiveRows } from '@/lib/candidate-review';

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

const effective = computed(() => effectiveReviewValues(props.candidate, props.target));
const rows = computed(() => effectiveRows(props.candidate, props.target));
const titleNote = computed(() =>
  props.target && props.candidate.title !== props.target.title ? '候选标题仅作说明，确认后仍保留正式标题' : '');
</script>

<template>
  <section class="overflow-hidden rounded-lg border border-border" aria-label="正式排期与确认后值对照">
    <div class="grid grid-cols-[4.25rem_minmax(0,1fr)_minmax(0,1fr)] items-center gap-x-2 bg-muted/50 px-2.5 py-1.5 text-2xs font-medium text-muted-foreground sm:grid-cols-[5rem_minmax(0,1fr)_minmax(0,1fr)] sm:px-3">
      <span>字段</span>
      <span>{{ target ? '正式排期' : '正式排期（新建）' }}</span>
      <span class="text-primary">确认后值</span>
    </div>
    <div class="divide-y divide-border/70">
      <div
        v-for="row in rows"
        :key="row.key"
        class="grid grid-cols-[4.25rem_minmax(0,1fr)_minmax(0,1fr)] items-start gap-x-2 px-2.5 py-1.5 text-2xs sm:grid-cols-[5rem_minmax(0,1fr)_minmax(0,1fr)] sm:px-3 sm:text-xs"
      >
        <span class="text-muted-foreground">
          {{ row.label }}
          <span v-if="row.changed" class="text-warning-foreground" title="确认后会变化">Δ</span>
        </span>
        <span class="min-w-0 break-words text-muted-foreground">
          <template v-if="row.official == null">—</template>
          <template v-else-if="row.key === 'start' || row.key === 'end'">{{ fmt(row.official) }}</template>
          <template v-else-if="row.key === 'startConfidence' || row.key === 'endConfidence'">
            <Badge :variant="CONFIDENCE[row.official]?.variant ?? 'muted'">{{ CONFIDENCE[row.official]?.label ?? row.official }}</Badge>
          </template>
          <template v-else>{{ STATUS[row.official] ?? row.official }}</template>
        </span>
        <span :class="cn('min-w-0 break-words', row.changed ? 'font-medium text-primary' : 'text-foreground')">
          <template v-if="row.key === 'startConfidence' || row.key === 'endConfidence'">
            <Badge :variant="CONFIDENCE[row.effective]?.variant ?? 'muted'">{{ CONFIDENCE[row.effective]?.label ?? row.effective }}</Badge>
          </template>
          <template v-else-if="row.key === 'start' || row.key === 'end'">{{ fmt(row.effective === '待定' ? null : row.effective) }}</template>
          <template v-else-if="row.key === 'status'">{{ STATUS[row.effective] ?? row.effective }}</template>
          <template v-else>{{ row.effective }}</template>
          <span v-if="row.inherited" class="ml-1 align-middle text-2xs text-muted-foreground">沿用正式值</span>
        </span>
      </div>
    </div>
    <p v-if="titleNote" class="border-t border-border/70 bg-muted/20 px-2.5 py-1.5 text-2xs text-muted-foreground sm:px-3">{{ titleNote }}</p>
    <p v-else-if="target && (effective.startInherited || effective.endInherited)" class="border-t border-border/70 bg-muted/20 px-2.5 py-1.5 text-2xs text-muted-foreground sm:px-3">
      候选未提交的一侧确认时沿用正式值。
    </p>
  </section>
</template>
