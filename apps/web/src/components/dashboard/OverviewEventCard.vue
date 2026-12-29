<script setup lang="ts">
// 总览首屏活动卡：游戏/区服 → 标题 → 时间与倒计时；点击打开日历事件抽屉。
import { computed } from 'vue';
import type { EventDto } from '@gacha-center/shared';
import { RouterLink } from 'vue-router';
import Badge from '@/components/ui/Badge.vue';
import GameIcon from '@/components/game/GameIcon.vue';
import ConfidenceBadge from '@/components/game/ConfidenceBadge.vue';
import { KIND_META } from '@/components/calendar/eventMeta';
import { useCatalogStore } from '@/stores/catalog';
import { countdownLabel, startsInLabel } from '@/lib/overview-agenda';
import { cn } from '@/lib/utils';

const props = defineProps<{ event: EventDto; mode: 'deadline' | 'start'; now: number }>();
const PROGRESS_LABELS: Record<string, string> = {
  in_progress: '进行中', completed: '已完成', reward_claimed: '已领奖', ignored: '已忽略',
};
const catalog = useCatalogStore();
const game = computed(() => catalog.gameOfServer(props.event.gameServerId));
const label = computed(() => catalog.labelOfServer(props.event.gameServerId));
const kindLabel = computed(() => KIND_META[props.event.kind]?.label ?? props.event.kind);
const progressLabel = computed(() => PROGRESS_LABELS[props.event.progress?.status ?? ''] ?? null);

function fmt(iso: string | null, confidence: string): string {
  if (!iso) return '时间待定';
  const showTime = confidence !== 'unknown';
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit',
    ...(showTime ? { hour: '2-digit', minute: '2-digit' } : {}), hour12: false,
  }).format(new Date(iso));
}

const timeLine = computed(() => {
  if (props.mode === 'deadline') {
    if (props.event.endsConfidence === 'unknown') return `${fmt(props.event.endsAt, 'unknown')} 截止 · 具体时刻待定`;
    return `${fmt(props.event.endsAt, props.event.endsConfidence)} 截止 · ${countdownLabel(props.event.remainingMinutes)}`;
  }
  if (props.event.startsConfidence === 'unknown') return `${fmt(props.event.startsAt, 'unknown')} 开启 · 具体时刻待定`;
  return `${fmt(props.event.startsAt, props.event.startsConfidence)} 开启 · ${startsInLabel(props.event.startsAt, props.now)}`;
});
const isUrgent = computed(() => props.mode === 'deadline' && props.event.endsConfidence === 'exact' && (props.event.remainingMinutes ?? 9999) <= 360);
</script>

<template>
  <RouterLink
    :to="`/calendar?eventId=${event.id}`"
    :class="cn(
      'group block rounded-xl border bg-card px-3 py-2.5 transition-all hover:-translate-y-0.5 hover:border-primary/40 hover:shadow-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60',
      isUrgent ? 'border-warning/40 bg-warning/[0.03]' : 'border-border',
    )"
    :aria-label="`${label} ${event.title} ${timeLine}`"
  >
    <div class="flex gap-2.5">
      <span class="mt-0.5 shrink-0">
        <GameIcon
          :game-id="game?.id ?? event.gameServerId"
          :name="label"
          :icon-url="game?.iconUrl"
          :color="game?.color"
          size="md"
        />
      </span>
      <div class="min-w-0 flex-1">
        <div class="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <span class="min-w-0 max-w-full truncate font-medium text-foreground/80">{{ label }}</span>
          <Badge variant="muted">{{ kindLabel }}</Badge>
          <Badge v-if="event.needsReview" variant="warning">待核对</Badge>
          <Badge v-if="event.stale" variant="warning">数据过期</Badge>
          <ConfidenceBadge v-if="event.startsConfidence !== 'exact'" side="开始" :confidence="event.startsConfidence" />
          <ConfidenceBadge v-if="event.endsConfidence !== 'exact'" side="结束" :confidence="event.endsConfidence" />
          <Badge v-if="progressLabel" variant="outline">{{ progressLabel }}</Badge>
        </div>
        <h3 class="mt-1 line-clamp-2 break-words text-sm font-semibold leading-snug group-hover:text-primary">{{ event.title }}</h3>
        <p :class="cn('mt-1 text-xs', isUrgent ? 'font-medium text-warning-foreground' : 'text-muted-foreground')">{{ timeLine }}</p>
      </div>
    </div>
  </RouterLink>
</template>
