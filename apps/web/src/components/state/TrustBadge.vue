<script setup lang="ts">
import { computed } from 'vue';
const props = defineProps<{ trust: string }>();
const meta = computed(() => ({
  official: { label: '官方', cls: 'bg-success/15 text-success-foreground' },
  community: { label: '社区', cls: 'bg-accent text-accent-foreground' },
  third_party: { label: '第三方', cls: 'bg-muted text-muted-foreground' },
  manual: { label: '手填', cls: 'bg-muted text-muted-foreground' },
}[props.trust] ?? { label: props.trust, cls: 'bg-muted text-muted-foreground' }));
</script>
<template>
  <span :class="['inline-flex items-center rounded-full px-1.5 py-0.5 text-2xs font-medium', meta.cls]">{{ meta.label }}</span>
</template>
