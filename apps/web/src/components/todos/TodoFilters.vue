<script setup lang="ts">
// 五态多选筛选 chips；默认未开始 + 进行中，至少保留一个状态（空数组会被服务端当作默认两态）。
import { PROGRESS_OPTIONS } from './todo-meta';
import { cn } from '@/lib/utils';

const model = defineModel<string[]>({ required: true });

function toggle(value: string): void {
  const current = model.value;
  if (current.includes(value)) {
    if (current.length <= 1) return;
    model.value = current.filter((item) => item !== value);
  } else {
    model.value = PROGRESS_OPTIONS
      .map((option) => option.value)
      .filter((status) => status === value || current.includes(status));
  }
}
</script>

<template>
  <div class="flex flex-wrap items-center gap-1.5">
    <button
      v-for="option in PROGRESS_OPTIONS"
      :key="option.value"
      type="button"
      :aria-pressed="model.includes(option.value)"
      :class="cn(
        'inline-flex h-9 items-center rounded-full border px-3 text-xs font-medium transition-colors',
        model.includes(option.value)
          ? 'border-primary/30 bg-accent text-accent-foreground'
          : 'border-border bg-transparent text-muted-foreground hover:bg-muted',
      )"
      @click="toggle(option.value)"
    >
      {{ option.label }}
    </button>
    <span class="text-2xs text-muted-foreground">（至少保留一个状态）</span>
  </div>
</template>