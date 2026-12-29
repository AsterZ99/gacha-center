<script setup lang="ts">
import { TriangleAlert } from 'lucide-vue-next';
import Button from '@/components/ui/Button.vue';
defineProps<{ message: string; title?: string }>();
const emit = defineEmits<{ retry: [] }>();
</script>
<template>
  <div class="flex flex-col items-center justify-center rounded-lg border border-destructive/30 bg-destructive/5 px-6 py-10 text-center">
    <div class="mb-3 flex size-12 items-center justify-center rounded-full bg-destructive/15 text-destructive">
      <TriangleAlert class="size-6" />
    </div>
    <p class="text-sm font-medium">{{ title ?? '加载失败' }}</p>
    <p class="mt-1 max-w-md break-words text-xs text-muted-foreground">{{ message }}</p>
    <Button variant="outline" size="sm" class="mt-4" @click="emit('retry')">重试</Button>
  </div>
</template>
