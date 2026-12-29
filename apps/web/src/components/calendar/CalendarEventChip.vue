<script setup lang="ts">
import { computed } from 'vue';
import { Hourglass } from 'lucide-vue-next';
import type { EventKind } from '@gacha-center/shared';
import { KIND_META } from './eventMeta';
import GameIcon from '@/components/game/GameIcon.vue';

const props = withDefaults(defineProps<{
  title: string;
  gameId?: string;
  gameName?: string;
  iconUrl?: string | null;
  color?: string | null;
  timeText?: string;
  kind?: EventKind;
  stale?: boolean;
  needsReview?: boolean;
  /** 月视图/窄格子里隐藏时间，只留图标 + 标题。 */
  compact?: boolean;
}>(), {
  gameId: '',
  gameName: '',
  iconUrl: null,
  color: null,
  timeText: '',
  kind: 'other',
  stale: false,
  needsReview: false,
  compact: false,
});

const meta = computed(() => KIND_META[props.kind]);
</script>

<template>
  <div
    :class="['cal-chip', `cal-chip--${kind}`, {
      'cal-chip--stale': stale,
      'cal-chip--review': needsReview,
    }]"
    :title="gameName ? `${gameName} · ${title}` : title"
  >
    <span class="cal-chip__bar" aria-hidden="true" />
    <!-- 游戏名只放进 title 提示：月格宽度有限，标题优先，游戏由图标 + 左侧色条标识。 -->
    <GameIcon v-if="gameId" :game-id="gameId" :name="gameName || title" :icon-url="iconUrl" :color="color" size="xs" class="cal-chip__game-icon" />
    <component :is="meta.icon" v-else class="cal-chip__icon" aria-hidden="true" />
    <span v-if="timeText && !compact" class="cal-chip__time">{{ timeText }}</span>
    <span class="cal-chip__title">{{ title }}</span>
    <!-- stale 标记用 lucide Hourglass（与筛选条同一个图标），不用 emoji：各平台渲染不一。 -->
    <span v-if="stale" class="cal-chip__marker" aria-label="数据可能过期" title="本轮源站失败，展示上次成功数据">
      <Hourglass class="cal-chip__marker-icon" aria-hidden="true" />
    </span>
    <span v-if="needsReview" class="cal-chip__marker" title="身份/时间待核对">待核</span>
  </div>
</template>

<style scoped>
/* 颜色全部来自 FullCalendar 注入的 --fc-event-color（= catalog 色）与设计 token。 */
.cal-chip {
  display: flex;
  align-items: center;
  gap: 0.25rem;
  box-sizing: border-box;
  width: 100%;
  height: 100%;
  min-height: 1.25rem;
  overflow: hidden;
  border-radius: calc(var(--radius) - 0.35rem);
  border-left: 3px solid var(--fc-event-color, var(--primary));
  background: color-mix(in oklab, var(--fc-event-color, var(--primary)) 12%, var(--card));
  color: var(--card-fg);
  padding: 0.1rem 0.3rem;
  font-size: 0.6875rem;
  line-height: 1.25;
}

/* 按类型调整底色的透明度（越接近公告，存在感越强）。 */
.cal-chip--event { background: color-mix(in oklab, var(--fc-event-color, var(--primary)) 16%, var(--card)); }
.cal-chip--gacha { background: color-mix(in oklab, var(--fc-event-color, var(--primary)) 26%, var(--card)); }
.cal-chip--maintenance { background: color-mix(in oklab, var(--fc-event-color, var(--primary)) 9%, var(--card)); }
.cal-chip--version { background: color-mix(in oklab, var(--fc-event-color, var(--primary)) 7%, var(--card)); }
.cal-chip--code { background: color-mix(in oklab, var(--fc-event-color, var(--primary)) 30%, var(--card)); }
.cal-chip--other { background: color-mix(in oklab, var(--fc-event-color, var(--primary)) 6%, var(--card)); }

.cal-chip__bar {
  flex: none;
  width: 0.25rem;
  height: 0.75rem;
  border-radius: 999px;
  background: var(--fc-event-color, var(--primary));
}

.cal-chip__icon {
  flex: none;
  width: 0.75rem;
  height: 0.75rem;
  color: var(--muted-fg);
}

.cal-chip__game-icon {
  flex: none;
  width: 0.95rem;
  height: 0.95rem;
  border-radius: 0.2rem;
  box-shadow: 0 0 0 1px color-mix(in oklab, var(--fc-event-color, var(--primary)) 35%, transparent);
}

.cal-chip__time {
  flex: none;
  color: var(--muted-fg);
  font-variant-numeric: tabular-nums;
}

.cal-chip__title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
}

.cal-chip__marker {
  flex: none;
  margin-left: auto;
  font-size: 0.625rem;
  color: var(--warning);
}

/* 图标与同排 0.625rem 的「待核」文字等高；颜色跟随 .cal-chip__marker 的 --warning。 */
.cal-chip__marker-icon {
  display: block;
  width: 0.6875rem;
  height: 0.6875rem;
}

/* stale：半透明 + 沙漏图标（AGENTS §3.2：抓取失败只降级展示，不删除数据）。 */
.cal-chip--stale {
  opacity: 0.66;
  border-left-style: dashed;
}

/* 待核对：灰显 + 斜体，并降低彩色存在感。 */
.cal-chip--review {
  font-style: italic;
  color: var(--muted-fg);
  border-left-color: var(--muted-fg);
  filter: grayscale(0.65);
}
</style>