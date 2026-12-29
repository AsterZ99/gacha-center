<script setup lang="ts">
import { cn } from '@/lib/utils';
const model = defineModel<string | number>({ default: '' });
defineProps<{ class?: string; type?: string; placeholder?: string; disabled?: boolean; min?: number; max?: number }>();
</script>
<template>
  <input
    v-model="model"
    :type="type ?? 'text'"
    :placeholder="placeholder"
    :disabled="disabled"
    :min="min"
    :max="max"
    :class="cn('h-9 w-full rounded-md border border-border bg-background px-3 text-sm outline-none placeholder:text-muted-foreground focus:ring-2 focus:ring-primary/50 disabled:opacity-50', $props.class)"
  />
</template>
