<script setup lang="ts">
import { computed } from 'vue';
import type { Confidence } from '@gacha-center/shared';
import { cn } from '@/lib/utils';

const props = defineProps<{
  /** '开始' / '结束' —— 时间可信度按两侧分别记录（AGENTS §3.5） */
  side: string;
  confidence: Confidence;
}>();

const meta = computed(() => ({
  exact: { label: '精确', cls: 'bg-success/15 text-success-foreground' },
  inferred: { label: '推算', cls: 'bg-warning/15 text-warning-foreground' },
  unknown: { label: '待定', cls: 'bg-muted text-muted-foreground' },
}[props.confidence]));
</script>

<template>
  <span
    :class="cn('inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-2xs font-medium', meta.cls)"
    :title="`${side}时间可信度：${meta.label}`"
  >
    {{ side }}·{{ meta.label }}
  </span>
</template>