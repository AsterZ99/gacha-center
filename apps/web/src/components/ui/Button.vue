<script setup lang="ts">
import { computed } from 'vue';
import { cn } from '@/lib/utils';

const props = withDefaults(defineProps<{
  variant?: 'default' | 'secondary' | 'ghost' | 'outline' | 'destructive';
  size?: 'sm' | 'md' | 'icon';
  disabled?: boolean;
  type?: 'button' | 'submit';
}>(), { variant: 'default', size: 'md', disabled: false, type: 'button' });

const variantClass = computed(() => ({
  default: 'bg-primary text-primary-foreground hover:opacity-90',
  secondary: 'bg-muted text-foreground hover:bg-accent',
  ghost: 'hover:bg-muted',
  outline: 'border border-border bg-transparent hover:bg-muted',
  destructive: 'bg-destructive text-destructive-foreground hover:opacity-90',
}[props.variant]));
const sizeClass = computed(() => ({
  sm: 'h-8 px-3 text-xs',
  md: 'h-9 px-4 text-sm',
  icon: 'size-9 p-0',
}[props.size]));
</script>

<template>
  <button
    :type="type"
    :disabled="disabled"
    :class="cn(
      'inline-flex items-center justify-center gap-1.5 rounded-md font-medium transition-colors',
      'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60',
      'disabled:pointer-events-none disabled:opacity-50',
      variantClass, sizeClass,
    )"
  >
    <slot />
  </button>
</template>
