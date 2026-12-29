<script setup lang="ts">
// 月卡卡片：区服、名称、到期日/剩余天数（阈值配色）、状态、提醒摘要、续费历史展开。
import { computed, ref } from 'vue';
import { ChevronDown, ChevronUp, History, Pencil, RotateCw } from 'lucide-vue-next';
import type { SubscriptionDto } from '@gacha-center/shared';
import Badge from '@/components/ui/Badge.vue';
import Button from '@/components/ui/Button.vue';
import Card from '@/components/ui/Card.vue';
import GameIcon from '@/components/game/GameIcon.vue';
import { useCatalogStore } from '@/stores/catalog';
import RenewalHistory from './RenewalHistory.vue';
import { cycleProgress } from './subscription-cycle';
import {
  daysRemainingText, reminderSummary, stackRuleLabel,
  subscriptionStatusMeta,
} from './subscription-meta';

const props = defineProps<{ subscription: SubscriptionDto; serverLabel: string; color?: string }>();
const emit = defineEmits<{ edit: [SubscriptionDto]; renew: [SubscriptionDto] }>();

const historyOpen = ref(false);
const catalog = useCatalogStore();
const game = computed(() => catalog.gameOfServer(props.subscription.gameServerId));

const statusMeta = computed(() => subscriptionStatusMeta(props.subscription.status));
const expired = computed(() => props.subscription.daysRemaining < 0);
const remainingTone = computed(() => {
  const days = props.subscription.daysRemaining;
  if (days < 0) return 'text-destructive';
  if (days <= 7) return 'text-warning-foreground';
  return 'text-foreground';
});
const remindText = computed(() =>
  reminderSummary(props.subscription.remindEnabled, props.subscription.remindDaysBefore));
/** 到期进度：只在 startsOn 存在（周期真实）时才有值，否则不渲染进度条。 */
const cycle = computed(() => cycleProgress(
  props.subscription.startsOn,
  props.subscription.expiresOn,
  props.subscription.daysRemaining,
  props.subscription.remindDaysBefore,
  props.subscription.remindEnabled,
));
const barTone = computed(() => {
  const days = props.subscription.daysRemaining;
  if (days < 0) return 'bg-destructive';
  if (days <= 7) return 'bg-warning';
  return 'bg-primary';
});

function toggleHistory(): void {
  historyOpen.value = !historyOpen.value;
}
</script>

<template>
  <Card class="flex flex-col p-4 sm:p-5">
    <div class="flex flex-wrap items-center gap-1.5">
      <GameIcon
        :game-id="game?.id ?? subscription.gameServerId"
        :name="serverLabel"
        :icon-url="game?.iconUrl"
        :color="game?.color ?? color"
        size="sm"
      />
      <span class="text-xs text-muted-foreground">{{ serverLabel }}</span>
      <Badge :variant="statusMeta.variant">{{ statusMeta.label }}</Badge>
      <Badge v-if="subscription.accountLabel" variant="outline">{{ subscription.accountLabel }}</Badge>
    </div>

    <h3 class="mt-2 break-words text-base font-semibold">{{ subscription.planName }}</h3>

    <!-- 剩余天数/到期日是月卡页第一信息，放在标题下方的大数字块 -->
    <div class="mt-2.5 rounded-md bg-muted/40 px-2.5 py-2">
      <div class="flex items-center justify-between gap-3">
        <div>
          <p class="text-2xs text-muted-foreground">剩余</p>
          <p :class="['mt-0.5 text-lg font-semibold leading-none tabular-nums', remainingTone]">{{ daysRemainingText(subscription.daysRemaining) }}</p>
        </div>
        <div class="text-right">
          <p class="text-2xs text-muted-foreground">到期日</p>
          <p class="mt-0.5 text-sm font-medium tabular-nums">{{ subscription.expiresOn }}</p>
        </div>
      </div>
      <!-- 到期进度条：周期 = expiresOn − startsOn；startsOn 为空时不渲染（不编造周期） -->
      <div v-if="cycle" class="mt-2 border-t border-border/60 pt-2">
        <div
          class="relative h-1.5 rounded-full bg-border/70"
          role="progressbar"
          aria-label="到期进度"
          :aria-valuemin="0"
          :aria-valuemax="cycle.totalDays"
          :aria-valuenow="cycle.usedDays"
          :aria-valuetext="`已用 ${cycle.usedDays} 天，共 ${cycle.totalDays} 天`"
        >
          <div class="h-full rounded-full" :class="barTone" :style="{ width: `${(cycle.ratio * 100).toFixed(2)}%` }" />
          <!-- 提醒节点：到期前 N 天（remindDaysBefore 原值） -->
          <span
            v-for="mark in cycle.reminderMarks"
            :key="mark.daysBefore"
            class="absolute top-1/2 h-3 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-foreground/60"
            :style="{ left: `${(mark.ratio * 100).toFixed(2)}%` }"
            :title="`到期前 ${mark.daysBefore} 天提醒`"
          />
        </div>
        <div class="mt-1.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-2xs text-muted-foreground">
          <span class="tabular-nums">{{ subscription.startsOn }} 起 · 共 {{ cycle.totalDays }} 天</span>
          <span class="tabular-nums">已用 {{ cycle.usedDays }} 天</span>
        </div>
      </div>
    </div>
    <p class="mt-1 text-2xs text-muted-foreground">续费规则：{{ stackRuleLabel(subscription.stackRule) }}</p>
    <p class="mt-1 text-xs" :class="expired ? 'text-destructive' : 'text-muted-foreground'">
      {{ remindText }}
    </p>
    <p v-if="subscription.note" class="mt-1 line-clamp-2 break-words text-xs text-muted-foreground">
      备注：{{ subscription.note }}
    </p>

    <div class="mt-3 flex flex-wrap gap-1.5">
      <Button size="sm" class="h-9" @click="emit('renew', subscription)">
        <RotateCw class="size-3.5" /> 续费
      </Button>
      <Button variant="outline" size="sm" class="h-9" @click="emit('edit', subscription)">
        <Pencil class="size-3.5" /> 编辑
      </Button>
      <Button variant="ghost" size="sm" class="h-9" :aria-expanded="historyOpen" @click="toggleHistory">
        <History class="size-3.5" /> 续费历史
        <component :is="historyOpen ? ChevronUp : ChevronDown" class="size-3.5" />
      </Button>
    </div>

    <div v-if="historyOpen" class="mt-3 border-t border-border pt-3">
      <RenewalHistory :subscription-id="subscription.id" />
    </div>
  </Card>
</template>