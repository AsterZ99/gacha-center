<script setup lang="ts">
import type { EventDto } from '@gacha-center/shared';
import KindBadge from '@/components/state/KindBadge.vue';
import ReviewBadge from '@/components/state/ReviewBadge.vue';
import StaleBadge from '@/components/state/StaleBadge.vue';
import TrustBadge from '@/components/state/TrustBadge.vue';
import { eventTimeText, remainingText } from '@/lib/utils';
import ConfidenceBadge from './ConfidenceBadge.vue';
import type { TimelineGroupKey } from './types';

defineProps<{
  event: EventDto;
  tone: TimelineGroupKey;
}>();
const emit = defineEmits<{ open: [event: EventDto] }>();
</script>

<template>
  <li
    class="relative cursor-pointer rounded-md pl-4 pr-1 transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60"
    role="button"
    tabindex="0"
    :aria-label="`打开 ${event.title} 详情`"
    @click="emit('open', event)"
    @keydown.enter.self.prevent="emit('open', event)"
  >
    <span
      class="absolute left-0 top-2.5 size-2 -translate-x-[3px] rounded-full ring-2 ring-card"
      :class="tone === 'active' ? 'bg-success' : tone === 'upcoming' ? 'bg-primary' : 'bg-muted-foreground/50'"
    />
    <div class="flex flex-wrap items-center gap-1.5">
      <KindBadge :kind="event.kind" />
      <ConfidenceBadge side="开始" :confidence="event.startsConfidence" />
      <ConfidenceBadge side="结束" :confidence="event.endsConfidence" />
      <StaleBadge v-if="event.stale" />
      <ReviewBadge v-if="event.needsReview" />
    </div>
    <p class="mt-1 break-words text-sm font-medium">{{ event.title }}</p>
    <!-- 采集侧常把副标题填成与标题相同的文本；相同则不重复渲染 -->
    <p v-if="event.subtitle && event.subtitle.trim() !== event.title.trim()" class="break-words text-2xs text-muted-foreground">{{ event.subtitle }}</p>
    <!-- 时间行：窄屏保持 11px（12px 会在 390px 下溢出卡片），sm 起提到 12px -->
    <p class="mt-1 text-2xs text-muted-foreground sm:text-xs">
      <span class="sm:whitespace-nowrap">{{ eventTimeText(event.startsAt, event.endsAt, event.startsConfidence, event.endsConfidence) }}</span>
      <span v-if="event.endsConfidence === 'exact' && event.remainingMinutes != null" class="sm:whitespace-nowrap"> · 剩余 {{ remainingText(event.remainingMinutes) }}</span>
      <span class="whitespace-nowrap"> · {{ event.timezone }}</span>
    </p>
    <p v-if="event.rawTimeText" class="mt-0.5 break-words text-2xs text-muted-foreground">
      原文时间：<span class="text-foreground/80">{{ event.rawTimeText }}</span>
    </p>
    <div class="mt-1 flex flex-wrap items-center gap-1.5 text-2xs sm:text-xs">
      <TrustBadge :trust="event.source.trust" />
      <a
        v-if="event.source.url"
        :href="event.source.url"
        target="_blank"
        rel="noreferrer"
        class="underline decoration-dotted underline-offset-2 hover:text-primary"
        @click.stop
      >{{ event.source.label }}</a>
      <span v-else class="text-muted-foreground">{{ event.source.label }}（无链接）</span>
    </div>
  </li>
</template>