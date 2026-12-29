<script setup lang="ts">
// 轻量开关（不引入新依赖）：role=switch + aria-checked，整行可点，点击区域 ≥ 36px。
const model = defineModel<boolean>({ default: false });
withDefaults(defineProps<{ label?: string; description?: string; disabled?: boolean }>(), {
  label: '',
  description: '',
  disabled: false,
});
</script>

<template>
  <button
    type="button"
    role="switch"
    :aria-checked="model"
    :aria-label="label || undefined"
    :disabled="disabled"
    class="flex w-full items-center justify-between gap-3 rounded-md border border-border bg-background px-3 py-2 text-left transition-colors hover:bg-muted/60 disabled:pointer-events-none disabled:opacity-50"
    @click="model = !model"
  >
    <span class="min-w-0">
      <span class="block text-sm">{{ label }}</span>
      <span v-if="description" class="mt-0.5 block text-2xs text-muted-foreground">{{ description }}</span>
    </span>
    <span
      class="relative h-6 w-11 shrink-0 rounded-full transition-colors"
      :class="model ? 'bg-primary' : 'bg-border'"
    >
      <span
        class="absolute top-0.5 left-0.5 size-5 rounded-full bg-white shadow transition-transform"
        :class="model ? 'translate-x-5' : 'translate-x-0'"
      />
    </span>
  </button>
</template>