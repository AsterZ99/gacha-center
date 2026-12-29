<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { ExternalLink, X } from 'lucide-vue-next';
import type { EventDto, ProgressStatus, SourceTrust } from '@gacha-center/shared';
import Badge from '@/components/ui/Badge.vue';
import Button from '@/components/ui/Button.vue';
import GameIcon from '@/components/game/GameIcon.vue';
import Separator from '@/components/ui/Separator.vue';
import KindBadge from '@/components/state/KindBadge.vue';
import ReviewBadge from '@/components/state/ReviewBadge.vue';
import StaleBadge from '@/components/state/StaleBadge.vue';
import TrustBadge from '@/components/state/TrustBadge.vue';
import { useCalendarStore } from '@/stores/calendar';
import { useCatalogStore } from '@/stores/catalog';
import { usePersonalStore } from '@/stores/personal';
import { remainingText } from '@/lib/utils';
import {
  CONFIDENCE_META, confidenceNote, formatEventTime,
} from './eventMeta';

const props = defineProps<{
  open: boolean;
  event: EventDto | null;
}>();

const emit = defineEmits<{ close: [] }>();

const catalog = useCatalogStore();
const personal = usePersonalStore();
const calendar = useCalendarStore();

const PROGRESS_LABEL: Record<ProgressStatus, string> = {
  not_started: '未开始',
  in_progress: '进行中',
  completed: '已完成',
  reward_claimed: '已领奖',
  ignored: '已忽略',
};

const PROGRESS_ACTIONS: Array<{ value: ProgressStatus; label: string }> = [
  { value: 'in_progress', label: '进行中' },
  { value: 'completed', label: '已完成' },
  { value: 'reward_claimed', label: '已领奖' },
  { value: 'ignored', label: '忽略' },
];

const STATUS_LABEL: Record<EventDto['status'], string> = {
  scheduled: '未开始',
  active: '进行中',
  ended: '已结束',
  cancelled: '已取消',
  postponed: '已延期',
  vanished: '已消失',
};

const STATUS_VARIANT: Record<EventDto['status'], 'muted' | 'success' | 'outline' | 'destructive' | 'warning'> = {
  scheduled: 'muted',
  active: 'success',
  ended: 'outline',
  cancelled: 'destructive',
  postponed: 'warning',
  vanished: 'outline',
};

const closeArea = ref<HTMLElement | null>(null);
const progressSection = ref<HTMLElement | null>(null);
const pendingStatus = ref<ProgressStatus | null>(null);
const progressError = ref<string | null>(null);
const savedMessage = ref<string | null>(null);

let previousBodyOverflow = '';

const gameServerLabel = computed(() =>
  props.event ? catalog.labelOfServer(props.event.gameServerId) : '');
const game = computed(() =>
  props.event ? catalog.gameByServerId.get(props.event.gameServerId) : undefined);

const trust = computed<SourceTrust>(() =>
  (props.event?.source.trust ?? 'manual') as SourceTrust);

// 事件 DTO 自带 progress（EventDto.progress: ProgressDto | null）：打开抽屉即回显。
const progress = computed(() => props.event?.progress ?? null);
const progressStatus = computed<ProgressStatus | null>(() => progress.value?.status ?? null);
const progressTimezone = computed(() => props.event?.timezone ?? 'UTC');

/** 进度里的时间按事件来源时区展示（与服务端 RFC3339 + IANA tz 契约一致）。 */
function progressTime(iso: string | null): string {
  return iso ? formatEventTime(iso, progressTimezone.value) : '—';
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') emit('close');
}

function bindScrollLock(open: boolean): void {
  if (open) {
    previousBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    document.addEventListener('keydown', onKeydown);
  } else {
    document.body.style.overflow = previousBodyOverflow;
    document.removeEventListener('keydown', onKeydown);
  }
}

watch(() => props.open, async (open) => {
  bindScrollLock(open);
  if (open) {
    await nextTick();
    closeArea.value?.querySelector('button')?.focus();
  }
});

// 切换事件时清理上一次的快捷操作提示。
watch(() => props.event?.id, () => {
  pendingStatus.value = null;
  progressError.value = null;
  savedMessage.value = null;
});

async function updateProgress(status: ProgressStatus): Promise<void> {
  const target = props.event;
  if (!target || pendingStatus.value) return;
  pendingStatus.value = status;
  progressError.value = null;
  savedMessage.value = null;
  try {
    const dto = await personal.setProgress(target, status);
    // 就地同步 calendar.items，抽屉（由 store 派生）立即回显新进度，无需重开。
    calendar.patchEventProgress(target.id, dto);
    savedMessage.value = `已更新为「${PROGRESS_LABEL[status]}」`;
    await nextTick();
    progressSection.value?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (e) {
    progressError.value = (e as Error).message;
  } finally {
    pendingStatus.value = null;
  }
}

onBeforeUnmount(() => {
  bindScrollLock(false);
});
</script>

<template>
  <Teleport to="body">
    <div v-if="open && event" class="fixed inset-0 z-50">
      <div class="absolute inset-0 bg-black/40 backdrop-blur-[1px]" aria-hidden="true" @click="emit('close')" />

      <!-- 手机：底部 sheet；桌面：右侧抽屉 -->
      <section
        role="dialog"
        aria-modal="true"
        :aria-label="event.title"
        class="safe-bottom absolute inset-x-0 bottom-0 max-h-[88dvh] overflow-y-auto rounded-t-2xl border border-border bg-card p-4 text-card-foreground shadow-soft
               md:inset-y-0 md:bottom-auto md:left-auto md:right-0 md:h-full md:max-h-none md:w-[26rem] md:rounded-none md:rounded-l-2xl md:p-5"
      >
        <header class="flex items-start gap-2">
          <div class="min-w-0 flex-1">
            <h2 class="text-base font-semibold leading-snug">{{ event.title }}</h2>
            <!-- 副标题与标题相同时不重复渲染（采集侧常见） -->
            <p v-if="event.subtitle && event.subtitle.trim() !== event.title.trim()" class="mt-0.5 text-xs text-muted-foreground">{{ event.subtitle }}</p>
            <div class="mt-2 flex flex-wrap items-center gap-1.5">
              <KindBadge :kind="event.kind" />
              <Badge :variant="STATUS_VARIANT[event.status]">{{ STATUS_LABEL[event.status] }}</Badge>
              <StaleBadge v-if="event.stale" />
              <ReviewBadge v-if="event.needsReview" />
            </div>
          </div>
          <div ref="closeArea" class="shrink-0">
            <Button variant="ghost" size="icon" aria-label="关闭详情" @click="emit('close')">
              <X class="size-4" />
            </Button>
          </div>
        </header>

        <!-- 顶部先给时间结论：开始/结束/剩余 + 来源；原文与明细折叠在底部 -->
        <section class="mt-3 space-y-2 rounded-xl border border-border bg-muted/30 p-3 shadow-soft" aria-label="活动时间与来源">
          <div class="flex min-w-0 items-center gap-1.5 text-xs">
            <GameIcon :game-id="game?.id ?? event.gameServerId" :name="gameServerLabel" :icon-url="game?.iconUrl" :color="game?.color" size="sm" />
            <span class="truncate font-medium">{{ gameServerLabel }}</span>
          </div>
          <div class="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
            <div class="min-w-0">
              <p class="text-muted-foreground">开始</p>
              <p class="mt-0.5 font-medium tabular-nums">{{ formatEventTime(event.startsAt, event.timezone, event.startsConfidence) }}</p>
              <Badge class="mt-1" :variant="CONFIDENCE_META[event.startsConfidence].variant">
                {{ CONFIDENCE_META[event.startsConfidence].label }}
              </Badge>
            </div>
            <div class="min-w-0">
              <p class="text-muted-foreground">结束</p>
              <p class="mt-0.5 font-medium tabular-nums">{{ formatEventTime(event.endsAt, event.timezone, event.endsConfidence) }}</p>
              <Badge class="mt-1" :variant="CONFIDENCE_META[event.endsConfidence].variant">
                {{ CONFIDENCE_META[event.endsConfidence].label }}
              </Badge>
            </div>
          </div>
          <!-- 剩余 / 进度沿用上方「开始 / 结束」的 label 在上、值在下的两列结构，避免单行 flex 与之错位。 -->
          <div class="grid grid-cols-2 gap-x-3 gap-y-1 border-t border-border pt-2 text-xs">
            <div class="min-w-0">
              <p class="text-muted-foreground">剩余</p>
              <p class="mt-0.5 font-medium tabular-nums">{{ event.endsConfidence === 'exact' ? remainingText(event.remainingMinutes) : '具体时刻待定' }}</p>
            </div>
            <div class="min-w-0">
              <p class="text-muted-foreground">进度</p>
              <p class="mt-0.5 flex min-h-[1.25rem] items-center">
                <Badge variant="outline">{{ progressStatus ? PROGRESS_LABEL[progressStatus] : '未记录' }}</Badge>
              </p>
            </div>
          </div>
          <div class="flex flex-wrap items-center gap-1.5 text-2xs">
            <TrustBadge :trust="trust" />
            <a
              v-if="event.source.url"
              :href="event.source.url"
              target="_blank"
              rel="noopener noreferrer"
              class="inline-flex items-center gap-1 text-primary underline-offset-2 hover:underline"
            >
              {{ event.source.label }}
              <ExternalLink class="size-3" aria-hidden="true" />
            </a>
            <span v-else>{{ event.source.label }}</span>
          </div>
        </section>

        <section ref="progressSection" class="mt-3 space-y-2" aria-label="个人进度">
          <div class="flex items-center justify-between gap-2">
            <p class="text-xs font-medium text-muted-foreground">处理进度</p>
            <span class="text-2xs text-muted-foreground">完成后停止提醒</span>
          </div>
          <div class="flex flex-wrap gap-1.5">
            <Button
              v-for="action in PROGRESS_ACTIONS"
              :key="action.value"
              :variant="progressStatus === action.value ? 'default' : 'outline'"
              size="md"
              :disabled="pendingStatus !== null"
              @click="updateProgress(action.value)"
            >
              {{ action.label }}
            </Button>
          </div>
          <p v-if="pendingStatus" class="text-2xs text-muted-foreground" role="status">保存中…</p>
          <p v-if="progressError" class="break-words text-2xs text-destructive" role="alert">{{ progressError }}</p>
          <p v-if="savedMessage" class="text-2xs text-success-foreground" role="status" aria-live="polite">{{ savedMessage }}</p>
          <p v-if="!progress" class="text-2xs text-muted-foreground">未记录：选择状态后写入个人进度。</p>
          <details v-if="progress" class="rounded-lg border border-border bg-muted/30 px-3 py-2">
            <summary class="cursor-pointer text-2xs font-medium text-muted-foreground">查看进度记录</summary>
            <dl class="mt-2 grid grid-cols-[4.5rem_1fr] gap-x-2 gap-y-1 text-2xs">
              <dt class="text-muted-foreground">完成时间</dt>
              <dd class="tabular-nums">{{ progressTime(progress.completedAt) }}</dd>
              <dt class="text-muted-foreground">领奖时间</dt>
              <dd class="tabular-nums">{{ progressTime(progress.rewardClaimedAt) }}</dd>
              <dt class="text-muted-foreground">备注</dt>
              <dd class="break-words">{{ progress.note ?? '—' }}</dd>
              <dt class="text-muted-foreground">更新于</dt>
              <dd class="tabular-nums">{{ progressTime(progress.updatedAt) }}</dd>
            </dl>
          </details>
        </section>

        <Separator />

        <details class="mt-2 rounded-lg border border-border">
          <summary class="cursor-pointer px-3 py-2 text-xs font-medium text-muted-foreground">采集原文与时间细节</summary>
          <dl class="grid grid-cols-[4.5rem_1fr] gap-x-2 gap-y-2 px-3 pb-3 text-xs">
            <dt class="text-muted-foreground">原文时间</dt>
            <dd>{{ event.rawTimeText ?? '—' }}</dd>
            <dt class="text-muted-foreground">完整开始</dt>
            <dd class="space-y-1">
              <span class="font-medium">{{ formatEventTime(event.startsAt, event.timezone, event.startsConfidence) }}</span>
              <p class="text-2xs leading-relaxed text-muted-foreground">{{ confidenceNote('start', event.startsConfidence, event.startsAt, event.endsConfidence) }}</p>
            </dd>
            <dt class="text-muted-foreground">完整结束</dt>
            <dd class="space-y-1">
              <span class="font-medium">{{ formatEventTime(event.endsAt, event.timezone, event.endsConfidence) }}</span>
              <p class="text-2xs leading-relaxed text-muted-foreground">{{ confidenceNote('end', event.endsConfidence, event.startsAt, event.endsConfidence) }}</p>
            </dd>
            <dt class="text-muted-foreground">时区</dt>
            <dd>{{ event.timezone }}</dd>
          </dl>
        </details>
      </section>
    </div>
  </Teleport>
</template>
