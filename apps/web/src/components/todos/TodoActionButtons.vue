<script setup lang="ts">
// 行内进度动作（按当前五态给出可用动作）；单行不换行、按钮 ≥36px，busy 时禁用并给出指示。
// labelClass 由调用方控制文字显隐（桌面表格在窄屏只留图标，图标按钮仍有 aria-label / title）。
import { computed } from 'vue';
import type { Component } from 'vue';
import { Check, EyeOff, Gift, Loader2, Play, Trash2 } from 'lucide-vue-next';
import type { ProgressStatus } from '@gacha-center/shared';
import Button from '@/components/ui/Button.vue';
import type { TodoItem } from '@/stores/personal';

interface RowAction {
  key: string;
  label: string;
  icon: Component;
  variant: 'default' | 'outline' | 'ghost';
  status?: ProgressStatus;
}

const props = withDefaults(defineProps<{ item: TodoItem; busy?: boolean; labelClass?: string }>(), {
  busy: false,
  labelClass: '',
});
const emit = defineEmits<{ progress: [status: ProgressStatus]; clear: [] }>();

const actions = computed<RowAction[]>(() => {
  const start: RowAction = { key: 'start', label: '开始', icon: Play, variant: 'outline', status: 'in_progress' };
  const complete: RowAction = { key: 'complete', label: '完成', icon: Check, variant: 'default', status: 'completed' };
  const claim: RowAction = { key: 'claim', label: '领奖', icon: Gift, variant: 'outline', status: 'reward_claimed' };
  const ignore: RowAction = { key: 'ignore', label: '忽略', icon: EyeOff, variant: 'ghost', status: 'ignored' };
  const clear: RowAction = { key: 'clear', label: '清除', icon: Trash2, variant: 'ghost' };

  switch (props.item.progress?.status ?? 'not_started') {
    case 'in_progress':
      return [complete, claim, ignore];
    case 'completed':
      return [claim, clear];
    case 'reward_claimed':
    case 'ignored':
      return [clear];
    default:
      return [start, complete, ignore];
  }
});

function run(action: RowAction): void {
  if (props.busy) return;
  if (action.status) emit('progress', action.status);
  else emit('clear');
}
</script>

<template>
  <div class="flex flex-nowrap items-center gap-1.5" :aria-busy="busy || undefined">
    <Button
      v-for="action in actions"
      :key="action.key"
      size="sm"
      :variant="action.variant"
      class="h-9 min-w-9 shrink-0 gap-1 px-2 whitespace-nowrap"
      :disabled="busy"
      :title="action.label"
      :aria-label="action.label"
      @click="run(action)"
    >
      <component :is="action.icon" class="size-3.5 shrink-0" />
      <span :class="labelClass">{{ action.label }}</span>
    </Button>
    <Loader2 v-if="busy" class="size-3.5 shrink-0 animate-spin text-muted-foreground" aria-hidden="true" />
    <span v-if="busy" class="sr-only" role="status">处理中…</span>
  </div>
</template>
