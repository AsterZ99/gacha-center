<script setup lang="ts">
// 移动端待办卡片（<768px）：徽标、标题、区服、起止、剩余、行内动作。
import type { ProgressStatus } from '@gacha-center/shared';
import Badge from '@/components/ui/Badge.vue';
import KindBadge from '@/components/state/KindBadge.vue';
import ReviewBadge from '@/components/state/ReviewBadge.vue';
import StaleBadge from '@/components/state/StaleBadge.vue';
import TodoActionButtons from './TodoActionButtons.vue';
import { progressLabel, progressVariant, remainingClass } from './todo-meta';
import type { TodoItem } from '@/stores/personal';
import { eventTimeText } from '@/lib/utils';
import { todoRemainingLabel } from '@/lib/todo-groups';

withDefaults(defineProps<{ item: TodoItem; serverLabel: string; busy?: boolean; urgent?: boolean }>(), { busy: false, urgent: false });
const emit = defineEmits<{ progress: [status: ProgressStatus]; clear: [] }>();
</script>

<template>
  <div :class="['rounded-lg border bg-card p-3', urgent ? 'border-warning/40 bg-warning/[0.03]' : 'border-border']">
    <div class="flex flex-wrap items-center gap-1.5">
      <KindBadge :kind="item.kind" />
      <Badge :variant="progressVariant(item.progress?.status)">{{ progressLabel(item.progress?.status) }}</Badge>
      <StaleBadge v-if="item.stale" />
      <ReviewBadge v-if="item.needsReview" />
      <span class="ml-auto text-xs font-medium whitespace-nowrap" :class="remainingClass(item.endsConfidence === 'exact' ? item.remainingMinutes : null)">
        {{ todoRemainingLabel(item) }}
      </span>
    </div>
    <p class="mt-2 break-words text-sm font-medium">{{ item.title }}</p>
    <p class="mt-1 text-xs text-muted-foreground">{{ serverLabel }}</p>
    <p class="mt-0.5 text-xs text-muted-foreground">{{ eventTimeText(item.startsAt, item.endsAt, item.startsConfidence, item.endsConfidence) }}</p>
    <p v-if="item.progress?.note" class="mt-1 line-clamp-2 break-words text-xs text-muted-foreground">
      备注：{{ item.progress.note }}
    </p>
    <div class="mt-2.5 border-t border-border/70 pt-2.5">
      <TodoActionButtons :item="item" :busy="busy" @progress="emit('progress', $event)" @clear="emit('clear')" />
    </div>
  </div>
</template>