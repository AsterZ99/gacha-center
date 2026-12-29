<script setup lang="ts">
import { computed } from 'vue';
import { cn } from '@/lib/utils';
const props = withDefaults(defineProps<{ variant?: 'default' | 'muted' | 'outline' | 'warning' | 'destructive' | 'success' }>(), { variant: 'default' });
const cls = computed(() => ({
  default: 'bg-accent text-accent-foreground',
  muted: 'bg-muted text-muted-foreground',
  outline: 'border border-border text-muted-foreground',
  warning: 'bg-warning/15 text-warning-foreground',
  destructive: 'bg-destructive/15 text-destructive',
  success: 'bg-success/15 text-success-foreground',
}[props.variant]));
</script>
<template>
  <span :class="cn('inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-2xs font-medium whitespace-nowrap', cls)"><slot /></span>
</template>
