<script setup lang="ts">
import { ClipboardCheck, ArrowRight } from 'lucide-vue-next';
import { RouterLink } from 'vue-router';

defineProps<{ count: number; loading?: boolean }>();
</script>

<template>
  <RouterLink
    v-if="!loading && count > 0"
    to="/candidates"
    class="group flex items-center gap-3 rounded-xl border border-warning/40 bg-warning/10 px-3 py-2.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60"
  >
    <span class="flex size-9 shrink-0 items-center justify-center rounded-lg bg-warning/20 text-warning-foreground">
      <ClipboardCheck class="size-5" aria-hidden="true" />
    </span>
    <span class="min-w-0 flex-1">
      <span class="block text-sm font-semibold text-warning-foreground">{{ count }} 条候选待审</span>
      <span class="block text-2xs text-muted-foreground">先对照正式排期与来源证据，再确认或驳回。</span>
    </span>
    <span class="inline-flex shrink-0 items-center gap-0.5 text-xs font-medium text-warning-foreground group-hover:underline">
      去审核 <ArrowRight class="size-3.5" />
    </span>
  </RouterLink>
</template>
