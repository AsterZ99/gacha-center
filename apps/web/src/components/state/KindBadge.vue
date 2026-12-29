<script setup lang="ts">
import { computed } from 'vue';
const props = defineProps<{ kind: string }>();
const meta = computed(() => ({
  event: { label: '活动', cls: 'bg-primary/12 text-primary' },
  gacha: { label: '卡池', cls: 'bg-accent text-accent-foreground' },
  maintenance: { label: '维护', cls: 'bg-warning/15 text-warning-foreground' },
  version: { label: '版本', cls: 'bg-muted text-muted-foreground' },
  code: { label: '兑换', cls: 'bg-success/15 text-success-foreground' },
  other: { label: '其它', cls: 'bg-muted text-muted-foreground' },
}[props.kind] ?? { label: props.kind, cls: 'bg-muted text-muted-foreground' }));
</script>
<template>
  <span :class="['inline-flex items-center rounded-full px-2 py-0.5 text-2xs font-medium', meta.cls]">{{ meta.label }}</span>
</template>
