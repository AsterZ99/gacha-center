<script setup lang="ts">
// M3.3 总览首屏：今天截止 → 接下来开启；正常同步只占一行，异常才醒目提示。
import { computed, onMounted, ref } from 'vue';
import { CalendarDays, RefreshCw, TriangleAlert } from 'lucide-vue-next';
import { RouterLink } from 'vue-router';
import { api, ApiError } from '@/api/client';
import type { HealthDetailed } from '@gacha-center/shared';
import Button from '@/components/ui/Button.vue';
import QuickLinks from '@/components/dashboard/QuickLinks.vue';
import RecurringResetsCard from '@/components/dashboard/RecurringResetsCard.vue';
import ReviewQueueBanner from '@/components/dashboard/ReviewQueueBanner.vue';
import OverviewEventCard from '@/components/dashboard/OverviewEventCard.vue';
import SyncStatusLine from '@/components/dashboard/SyncStatusLine.vue';
import { useCalendarStore } from '@/stores/calendar';
import { useCatalogStore } from '@/stores/catalog';
import { useGamePrefsStore } from '@/stores/game-prefs';
import { useCandidatesStore } from '@/stores/candidates';
import { gameDayStart, sevenDayDeadlines, todayDeadlines, upcomingStarts, weekDeadlines } from '@/lib/overview-agenda';

const calendar = useCalendarStore();
const catalog = useCatalogStore();
const gamePrefs = useGamePrefsStore();
const candidates = useCandidatesStore();

const now = ref(Date.now());
const health = ref<HealthDetailed | null>(null);
const healthLoading = ref(false);
const healthError = ref<string | null>(null);
// 待审计数与侧栏徽标共用同一个 store（口径 = 接口的 total）。
const pendingCandidates = computed(() => candidates.pendingCount);
const candidatesLoading = computed(() => candidates.pendingLoading);

// 日期标题和分组/倒计时共用同一个 now；刷新时一起推进，跨上海午夜不会混用旧日期。
const todayLabel = computed(() => new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: 'long', day: 'numeric', weekday: 'short',
}).format(new Date(gameDayStart(now.value))));

const visibleItems = computed(() => gamePrefs.filterEvents(calendar.items, catalog.games));
const todayItems = computed(() => todayDeadlines(visibleItems.value, now.value));
const weekItems = computed(() => weekDeadlines(visibleItems.value, now.value));
const sevenItems = computed(() => sevenDayDeadlines(visibleItems.value, now.value));
const todayShown = computed(() => todayItems.value.slice(0, 6));
const weekShown = computed(() => weekItems.value.slice(0, 6));
const sevenShown = computed(() => sevenItems.value.slice(0, 6));
const upcomingItems = computed(() => upcomingStarts(visibleItems.value, now.value).slice(0, 6));
const firstLoad = computed(() => calendar.loading && !calendar.loadedOnce);
const staleCount = computed(() => visibleItems.value.filter((item) => item.stale).length);
const refreshing = computed(() => calendar.loading || healthLoading.value || candidatesLoading.value);

function errorText(error: unknown): string {
  return error instanceof ApiError ? `${error.code}：${error.message}` : (error as Error).message;
}

async function loadHealth(): Promise<void> {
  healthLoading.value = true;
  healthError.value = null;
  try {
    health.value = await api.healthDetailed();
  } catch (error) {
    healthError.value = errorText(error);
  } finally {
    healthLoading.value = false;
  }
}

function refreshAll(): void {
  now.value = Date.now();
  void catalog.load(true);
  void gamePrefs.ensure(catalog.games, true);
  void calendar.load();
  void loadHealth();
  void candidates.loadPending();
}

function retryCalendar(): void {
  now.value = Date.now();
  void calendar.load();
}

onMounted(() => {
  void catalog.load();
  void calendar.load();
  void loadHealth();
  void candidates.loadPending();
});
</script>

<template>
  <div class="space-y-4">
    <div class="flex items-start justify-between gap-3">
      <div class="min-w-0">
        <p class="text-2xs font-medium uppercase tracking-wider text-primary">{{ todayLabel }} · 今日概览</p>
        <h2 class="mt-0.5 text-base font-semibold sm:text-lg">今天先看这些</h2>
        <p class="mt-0.5 text-2xs text-muted-foreground">按游戏日 04:00 结算；优先展示今天、本周和七天内截止的排期。</p>
      </div>
      <Button variant="outline" size="sm" class="shrink-0 whitespace-nowrap" :disabled="refreshing" @click="refreshAll">
        <RefreshCw class="size-3.5" :class="refreshing ? 'animate-spin' : ''" /> 刷新
      </Button>
    </div>

    <SyncStatusLine
      :health="health"
      :error="healthError"
      :stale-count="staleCount"
      :loading="healthLoading"
      @retry="loadHealth"
    />

    <ReviewQueueBanner :count="pendingCandidates" :loading="candidatesLoading" />

    <div v-if="calendar.error && !calendar.loadedOnce" class="rounded-xl border border-destructive/30 bg-destructive/5 px-3 py-3 text-xs text-destructive">
      排期加载失败：{{ calendar.error }}
      <Button variant="outline" size="sm" class="ml-2 h-8" @click="retryCalendar">重试</Button>
    </div>
    <!-- 首次成功后刷新失败：保留上次列表，明确提示缓存数据，而不是静默显示旧内容 -->
    <div
      v-else-if="calendar.error && calendar.loadedOnce"
      role="alert"
      class="flex flex-wrap items-center gap-2 rounded-xl border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-foreground"
    >
      <TriangleAlert class="size-4 shrink-0" aria-hidden="true" />
      <span class="min-w-0 flex-1">刷新失败：{{ calendar.error }}；以下为上次成功数据，时间可能已变化。</span>
      <Button variant="outline" size="sm" class="h-8 shrink-0" @click="retryCalendar">重试</Button>
    </div>
    <div v-if="!calendar.error || calendar.loadedOnce" class="grid items-start gap-3 lg:grid-cols-3">
      <section aria-labelledby="today-deadlines" class="min-w-0 rounded-xl border border-warning/30 bg-card p-3 shadow-soft sm:p-4">
        <div class="flex items-center justify-between gap-2">
          <div>
            <h2 id="today-deadlines" class="flex items-center gap-1.5 text-sm font-semibold">
              今天内截止
              <span class="rounded bg-warning/15 px-1.5 py-0.5 text-2xs font-medium text-warning-foreground">{{ todayItems.length }}</span>
            </h2>
            <p class="mt-0.5 text-2xs text-muted-foreground">游戏日 04:00 前（含 04:00）</p>
          </div>
          <RouterLink to="/calendar" class="inline-flex shrink-0 items-center gap-1 text-2xs text-primary hover:underline">
            <CalendarDays class="size-3.5" /> 日历
          </RouterLink>
        </div>
        <div v-if="firstLoad" class="mt-3 space-y-2">
          <div v-for="i in 2" :key="i" class="h-16 animate-pulse rounded-lg bg-muted" />
        </div>
        <div v-else-if="todayItems.length === 0" class="mt-3 rounded-lg border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">
          当前游戏日没有截止活动。
        </div>
        <div v-else class="mt-3 space-y-2">
          <OverviewEventCard v-for="event in todayShown" :key="event.id" :event="event" mode="deadline" :now="now" />
          <RouterLink v-if="todayItems.length > todayShown.length" to="/calendar" class="block pt-1 text-2xs text-primary hover:underline">还有 {{ todayItems.length - todayShown.length }} 项，去日历查看</RouterLink>
        </div>
      </section>

      <section aria-labelledby="week-deadlines" class="min-w-0 rounded-xl border border-border bg-card p-3 shadow-soft sm:p-4">
        <div class="flex items-center justify-between gap-2">
          <div>
            <h2 id="week-deadlines" class="flex items-center gap-1.5 text-sm font-semibold">
              本周内截止
              <span class="rounded bg-primary/15 px-1.5 py-0.5 text-2xs font-medium text-primary">{{ weekItems.length }}</span>
            </h2>
            <p class="mt-0.5 text-2xs text-muted-foreground">本周剩余 · 下周一 04:00 前</p>
          </div>
          <RouterLink to="/calendar" class="inline-flex shrink-0 items-center gap-1 text-2xs text-primary hover:underline">
            <CalendarDays class="size-3.5" /> 查看
          </RouterLink>
        </div>
        <div v-if="firstLoad" class="mt-3 space-y-2">
          <div v-for="i in 2" :key="i" class="h-16 animate-pulse rounded-lg bg-muted" />
        </div>
        <div v-else-if="weekItems.length === 0" class="mt-3 rounded-lg border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">
          本周剩余没有新的截止活动。
        </div>
        <div v-else class="mt-3 space-y-2">
          <OverviewEventCard v-for="event in weekShown" :key="event.id" :event="event" mode="deadline" :now="now" />
          <RouterLink v-if="weekItems.length > weekShown.length" to="/calendar" class="block pt-1 text-2xs text-primary hover:underline">还有 {{ weekItems.length - weekShown.length }} 项，去日历查看</RouterLink>
        </div>
      </section>

      <section aria-labelledby="seven-deadlines" class="min-w-0 rounded-xl border border-border bg-card p-3 shadow-soft sm:p-4">
        <div class="flex items-center justify-between gap-2">
          <div>
            <h2 id="seven-deadlines" class="flex items-center gap-1.5 text-sm font-semibold">
              七天内截止
              <span class="rounded bg-muted px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">{{ sevenItems.length }}</span>
            </h2>
            <p class="mt-0.5 text-2xs text-muted-foreground">本周之后至滚动 7×24 小时</p>
          </div>
          <RouterLink to="/calendar" class="inline-flex shrink-0 items-center gap-1 text-2xs text-primary hover:underline">
            <CalendarDays class="size-3.5" /> 查看
          </RouterLink>
        </div>
        <div v-if="firstLoad" class="mt-3 space-y-2">
          <div v-for="i in 2" :key="i" class="h-16 animate-pulse rounded-lg bg-muted" />
        </div>
        <div v-else-if="sevenItems.length === 0" class="mt-3 rounded-lg border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">
          七天内没有更多截止活动。
        </div>
        <div v-else class="mt-3 space-y-2">
          <OverviewEventCard v-for="event in sevenShown" :key="event.id" :event="event" mode="deadline" :now="now" />
          <RouterLink v-if="sevenItems.length > sevenShown.length" to="/calendar" class="block pt-1 text-2xs text-primary hover:underline">还有 {{ sevenItems.length - sevenShown.length }} 项，去日历查看</RouterLink>
        </div>
      </section>
    </div>

    <section v-if="!calendar.error || calendar.loadedOnce" aria-labelledby="upcoming-starts" class="min-w-0 rounded-xl border border-border bg-card p-3 shadow-soft sm:p-4">
      <div class="flex items-center justify-between gap-2">
        <div>
          <h2 id="upcoming-starts" class="flex items-center gap-1.5 text-sm font-semibold">
            接下来开启
            <span class="rounded bg-muted px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">{{ upcomingItems.length }}</span>
          </h2>
          <p class="mt-0.5 text-2xs text-muted-foreground">未来 7 天 · 按开始时间</p>
        </div>
        <RouterLink to="/calendar" class="inline-flex shrink-0 items-center gap-1 text-2xs text-primary hover:underline">
          <CalendarDays class="size-3.5" /> 查看
        </RouterLink>
      </div>
      <div v-if="firstLoad" class="mt-3 grid gap-2 sm:grid-cols-2">
        <div v-for="i in 2" :key="i" class="h-16 animate-pulse rounded-lg bg-muted" />
      </div>
      <div v-else-if="upcomingItems.length === 0" class="mt-3 rounded-lg border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">
        未来 7 天没有新活动。
      </div>
      <div v-else class="mt-3 grid gap-2 sm:grid-cols-2">
        <OverviewEventCard v-for="event in upcomingItems" :key="event.id" :event="event" mode="start" :now="now" />
      </div>
    </section>

    <RecurringResetsCard :now="now" />

    <QuickLinks />
  </div>
</template>
