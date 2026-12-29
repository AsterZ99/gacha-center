<script setup lang="ts">
import { cn } from '@/lib/utils';
const model = defineModel<string>({ default: '' });
defineProps<{ class?: string; rows?: number; placeholder?: string }>();
</script>
<template>
  <textarea
    v-model="model"
    :rows="rows ?? 3"
    :placeholder="placeholder"
    :class="cn('w-full rounded-md border border-border bg-background px-3 py-2 text-sm outline-none placeholder:text-muted-foreground focus:ring-2 focus:ring-primary/50', $props.class)"
  />
</template>
