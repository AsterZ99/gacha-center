<script setup lang="ts">
import Skeleton from '@/components/ui/Skeleton.vue';
withDefaults(defineProps<{ rows?: number }>(), { rows: 4 });
</script>
<template>
  <div class="space-y-3" role="status" aria-label="加载中">
    <div v-for="i in rows" :key="i" class="rounded-lg border border-border bg-card p-4">
      <div class="mb-2 flex items-center gap-2">
        <Skeleton class="h-4 w-24" />
        <Skeleton class="h-4 w-16" />
      </div>
      <Skeleton class="mb-2 h-5 w-3/4" />
      <Skeleton class="h-3 w-1/2" />
    </div>
  </div>
</template>
