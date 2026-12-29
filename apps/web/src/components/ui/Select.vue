<script setup lang="ts">
import { cn } from '@/lib/utils';
const model = defineModel<string>({ default: '' });
defineProps<{ class?: string; options: Array<{ value: string; label: string }> }>();
</script>
<template>
  <select
    v-model="model"
    :class="cn('h-9 w-full rounded-md border border-border bg-background px-2 text-sm outline-none focus:ring-2 focus:ring-primary/50', $props.class)"
  >
    <option v-for="o in options" :key="o.value" :value="o.value">{{ o.label }}</option>
  </select>
</template>
