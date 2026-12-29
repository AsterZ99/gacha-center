<script setup lang="ts">
import { Inbox } from 'lucide-vue-next';
defineProps<{ title: string; description?: string }>();
</script>
<template>
  <div class="flex flex-col items-center justify-center rounded-lg border border-dashed border-border bg-card/50 px-6 py-12 text-center">
    <div class="mb-3 flex size-12 items-center justify-center rounded-full bg-muted text-muted-foreground">
      <Inbox class="size-6" />
    </div>
    <p class="text-sm font-medium">{{ title }}</p>
    <p v-if="description" class="mt-1 max-w-sm text-xs text-muted-foreground">{{ description }}</p>
    <div v-if="$slots.action" class="mt-4"><slot name="action" /></div>
  </div>
</template>
