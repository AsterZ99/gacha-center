<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import {
  CalendarDays, CalendarRange, ChevronLeft, ChevronRight, List, RefreshCw, TriangleAlert,
} from 'lucide-vue-next';
import FullCalendar from '@fullcalendar/vue3';
import type {
  CalendarApi, CalendarOptions, DatesSetInfo, EventClickInfo, EventDisplayInfo, EventInput,
} from '@fullcalendar/vue3';
import classicThemePlugin from '@fullcalendar/vue3/themes/classic';
import dayGridPlugin from '@fullcalendar/vue3/daygrid';
import zhCn from '@fullcalendar/vue3/locales/zh-cn';
import '@fullcalendar/vue3/skeleton.css';
import '@fullcalendar/vue3/themes/classic/theme.css';
import '@fullcalendar/vue3/themes/classic/palette.css';

import type { EventDto, EventKind, EventStatus } from '@gacha-center/shared';
import Badge from '@/components/ui/Badge.vue';
import Button from '@/components/ui/Button.vue';
import Card from '@/components/ui/Card.vue';
import CardContent from '@/components/ui/CardContent.vue';
import EmptyState from '@/components/state/EmptyState.vue';
import ErrorState from '@/components/state/ErrorState.vue';
import LoadingState from '@/components/state/LoadingState.vue';
import StaleBadge from '@/components/state/StaleBadge.vue';
import CalendarEventChip from '@/components/calendar/CalendarEventChip.vue';
import CalendarEventDrawer from '@/components/calendar/CalendarEventDrawer.vue';
import CalendarAgenda from '@/components/calendar/CalendarAgenda.vue';
import GameIcon from '@/components/game/GameIcon.vue';
import { agendaWeekWindow } from '@/lib/calendar-agenda';
import CalendarFilterBar from '@/components/calendar/CalendarFilterBar.vue';
import {
  kindOf, type TimeWindowKey,
} from '@/components/calendar/eventMeta';
import { useCalendarStore } from '@/stores/calendar';
import { useCatalogStore } from '@/stores/catalog';
import { useGamePrefsStore } from '@/stores/game-prefs';
import { usePrefsStore } from '@/stores/prefs';
import { cn } from '@/lib/utils';
import { toggleGameServerSelection } from '@/lib/calendar-game-filter';

type CalendarViewType = 'dayGridMonth' | 'agendaWeek' | 'agendaList';

const route = useRoute();
const calendar = useCalendarStore();
const catalog = useCatalogStore();
const gamePrefs = useGamePrefsStore();
const prefs = usePrefsStore();
const deepLinkEventId = Number(route.query.eventId);
const deepLinkMissing = ref(false);

const calendarRef = ref<InstanceType<typeof FullCalendar> | null>(null);
const selectedEventId = ref<number | null>(null);
// 抽屉数据从 store 派生：保存进度后就地 patch 时抽屉能立即回显新值（无需重开）。
const selectedEvent = computed<EventDto | null>(() =>
  selectedEventId.value === null
    ? null
    : calendar.items.find((item) => item.id === selectedEventId.value) ?? null);
const drawerOpen = computed(() => selectedEvent.value !== null);
const viewTitle = ref('');
const timeWindow = ref<TimeWindowKey>('default');

const narrowQuery = window.matchMedia('(max-width: 767px)');
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
const isDark = ref(prefs.theme === 'dark' || (prefs.theme === 'system' && darkQuery.matches));
const isNarrow = ref(narrowQuery.matches);

// 手机默认列表、桌面默认月视图；在日历尚未挂载时切换视图也能保留选择。
const viewMode = ref<CalendarViewType>(narrowQuery.matches ? 'agendaList' : 'dayGridMonth');
const agendaAnchor = ref(Date.now());
const longExpanded = ref(false);
// 用户手动选择视图后，窗口尺寸变化不再自动切换；未手动选择时保持手机=list / 桌面=月。
let autoView = true;

const VIEW_OPTIONS: Array<{ value: CalendarViewType; label: string; icon: typeof CalendarDays }> = [
  { value: 'dayGridMonth', label: '月', icon: CalendarDays },
  { value: 'agendaWeek', label: '周', icon: CalendarRange },
  { value: 'agendaList', label: '列表', icon: List },
];

const visibleItems = computed(() => gamePrefs.filterEvents(calendar.items, catalog.games));
const filterGames = computed(() => gamePrefs.filterGames(catalog.games));
const LONG_EVENT_DAYS = 14;
const longItems = computed(() => visibleItems.value.filter((event) => {
  const start = event.startsAt ? Date.parse(event.startsAt) : NaN;
  const end = event.endsAt ? Date.parse(event.endsAt) : NaN;
  return Number.isFinite(start) && Number.isFinite(end) && end - start >= LONG_EVENT_DAYS * 86_400_000;
}));
const monthItems = computed(() => visibleItems.value.filter((event) => !longItems.value.some((item) => item.id === event.id)));
const longShown = computed(() => longExpanded.value ? longItems.value : longItems.value.slice(0, 6));
const agendaListRange = computed(() => {
  const fmt = (iso: string): string => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? iso : new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  };
  return `${fmt(calendar.filters.from)} – ${fmt(calendar.filters.to)}`;
});
const agendaTitle = computed(() => {
  if (viewMode.value === 'agendaWeek') {
    const fmt = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit' });
    const start = agendaWeekWindow(agendaAnchor.value).from;
    const startMs = Date.parse(start) + 86_400_000;
    const endMs = startMs + 6 * 86_400_000;
    return `${fmt.format(startMs)} – ${fmt.format(endMs)}`;
  }
  return `${agendaListRange.value} · 按活动`;
});
const hasEvents = computed(() => visibleItems.value.length > 0);
const visibleStaleCount = computed(() => visibleItems.value.filter((item) => item.stale).length);
// 首帧尚未拿到首批数据（loadedOnce=false）时用骨架屏；已有数据的刷新用日历遮罩。
const showInitialLoading = computed(() => !calendar.loadedOnce && !calendar.error);

/** 模板 ref 暴露的 getApi() 在 DefineComponent 类型里不可见，这里显式收窄一次。 */
function getApi(): CalendarApi | null {
  const instance = calendarRef.value as
    | (InstanceType<typeof FullCalendar> & { getApi?: () => CalendarApi })
    | null;
  return instance?.getApi?.() ?? null;
}

function syncIsDark(): void {
  isDark.value = prefs.theme === 'dark' || (prefs.theme === 'system' && darkQuery.matches);
}

function onNarrowChange(event: MediaQueryListEvent): void {
  isNarrow.value = event.matches;
  if (!autoView) return;
  const next: CalendarViewType = event.matches ? 'agendaList' : 'dayGridMonth';
  if (viewMode.value !== next) {
    viewMode.value = next;
    if (next === 'agendaList') { applyWindowBounds('default'); loadNow(); }
    else getApi()?.changeView(next);
  }
}

function selectView(next: CalendarViewType): void {
  autoView = false;
  viewMode.value = next;
  if (next === 'dayGridMonth') getApi()?.changeView('dayGridMonth');
  else if (next === 'agendaWeek') loadAgendaWeek(agendaAnchor.value);
  else {
    applyWindowBounds('default');
    loadNow();
  }
}

function loadAgendaWeek(anchor: number): void {
  const { from, to } = agendaWeekWindow(anchor);
  calendar.filters.from = from;
  calendar.filters.to = to;
  loadNow();
}

function navigate(action: 'prev' | 'next' | 'today'): void {
  if (viewMode.value === 'agendaWeek') {
    if (action === 'today') agendaAnchor.value = Date.now();
    else agendaAnchor.value += (action === 'prev' ? -1 : 1) * 7 * 86_400_000;
    loadAgendaWeek(agendaAnchor.value);
    return;
  }
  if (viewMode.value === 'agendaList') return;
  const api = getApi();
  if (!api) return;
  if (action === 'prev') api.prev();
  else if (action === 'next') api.next();
  else api.today();
}

function applyWindowBounds(key: TimeWindowKey): void {
  timeWindow.value = key;
  const now = Date.now();
  const day = 86_400_000;
  if (key === 'future7') {
    calendar.filters.from = new Date(now).toISOString();
    calendar.filters.to = new Date(now + 7 * day).toISOString();
  } else if (key === 'future30') {
    calendar.filters.from = new Date(now).toISOString();
    calendar.filters.to = new Date(now + 30 * day).toISOString();
  } else {
    calendar.filters.from = new Date(now - 7 * day).toISOString();
    calendar.filters.to = new Date(now + 30 * day).toISOString();
  }
}

function selectTimeWindow(key: TimeWindowKey): void {
  applyWindowBounds(key);
  loadNow();
}

function setIncludeStale(value: boolean): void {
  cancelWindowReload();
  calendar.filters.includeStale = value;
  loadNow();
}

function refresh(): void {
  if (catalog.error) void catalog.load(true);
  loadNow();
}

function resetFilters(): void {
  calendar.filters.gameServerIds.splice(0, calendar.filters.gameServerIds.length);
  calendar.filters.kinds.splice(0, calendar.filters.kinds.length);
  calendar.filters.statuses.splice(0, calendar.filters.statuses.length);
  calendar.filters.includeStale = true;
  applyWindowBounds('default');
  loadNow();
}

interface CalendarEventExtended {
  kind: EventKind;
  stale: boolean;
  needsReview: boolean;
  eventId: number;
  gameServerId: string;
}

function toCalendarEvent(item: EventDto): EventInput | null {
  // 契约：start = startsAt ?? endsAt，allDay 恒为 false（日历只展示具体时刻）。
  const start = item.startsAt ?? item.endsAt;
  if (!start) return null;
  const extendedProps: CalendarEventExtended = {
    kind: item.kind,
    stale: item.stale,
    needsReview: item.needsReview,
    eventId: item.id,
    gameServerId: item.gameServerId,
  };
  return {
    id: String(item.id),
    title: item.title,
    start,
    end: item.endsAt ?? undefined,
    allDay: false,
    color: catalog.colorOfServer(item.gameServerId),
    extendedProps,
  };
}

const calendarEvents = computed<EventInput[]>(() =>
  monthItems.value
    .map((item) => toCalendarEvent(item))
    .filter((event): event is EventInput => event !== null));

// 可见区间 → 查询窗口：datesSet 时把「可见区间前后各留 1 天」与当前 filters.from/to 比较，
// 未覆盖时更新 from/to（保留区服/类型/状态筛选）并防抖 300ms 重新取数。
// 约束：不调用 changeView()（不重置用户视图）；区间已覆盖即停止（防 datesSet→load→datesSet 死循环）。
const WINDOW_PADDING_MS = 86_400_000;
const WINDOW_RELOAD_DEBOUNCE_MS = 300;
let windowReloadTimer: ReturnType<typeof setTimeout> | null = null;
// 初次 mount 按默认窗口加载；首批数据落地前忽略 datesSet 驱动的窗口同步。
let windowSyncReady = false;

function cancelWindowReload(): void {
  if (windowReloadTimer !== null) {
    clearTimeout(windowReloadTimer);
    windowReloadTimer = null;
  }
}

function textOfWindow(): { from: number; to: number } {
  return { from: Date.parse(calendar.filters.from), to: Date.parse(calendar.filters.to) };
}

function syncWindowToVisibleRange(start: Date, end: Date): void {
  if (!windowSyncReady) return;
  const paddedStart = start.getTime() - WINDOW_PADDING_MS;
  const paddedEnd = end.getTime() + WINDOW_PADDING_MS;
  const current = textOfWindow();
  const covered = Number.isFinite(current.from) && Number.isFinite(current.to)
    && paddedStart >= current.from && paddedEnd <= current.to;
  // 已覆盖：不再请求 —— 这是防死循环的关键（第二次 datesSet 会命中这里）。
  if (covered) return;
  calendar.filters.from = new Date(paddedStart).toISOString();
  calendar.filters.to = new Date(paddedEnd).toISOString();
  cancelWindowReload();
  windowReloadTimer = setTimeout(() => {
    windowReloadTimer = null;
    void calendar.load();
  }, WINDOW_RELOAD_DEBOUNCE_MS);
}

function handleDatesSet(info: DatesSetInfo): void {
  viewTitle.value = info.view.title;
  syncWindowToVisibleRange(info.start, info.end);
}

/** 任何显式筛选动作都立即取数，并取消挂起的 datesSet 防抖请求（避免重复请求）。 */
function loadNow(): void {
  cancelWindowReload();
  void calendar.load();
}

function toggleGameServer(id: string): void {
  cancelWindowReload();
  calendar.toggleGameServer(id);
}
function toggleGame(gameId: string): void {
  const game = catalog.games.find((item) => item.id === gameId);
  if (!game) return;
  const ids = game.servers.filter((server) => server.enabled).map((server) => server.id);
  const next = toggleGameServerSelection(calendar.filters.gameServerIds, ids);
  cancelWindowReload();
  calendar.filters.gameServerIds.splice(0, calendar.filters.gameServerIds.length, ...next);
  loadNow();
}
function selectAllGames(): void {
  if (calendar.filters.gameServerIds.length === 0) return;
  cancelWindowReload();
  calendar.filters.gameServerIds.splice(0, calendar.filters.gameServerIds.length);
  loadNow();
}
function toggleKind(kind: EventKind): void {
  cancelWindowReload();
  calendar.toggleKind(kind);
}
function toggleStatus(status: EventStatus): void {
  cancelWindowReload();
  calendar.toggleStatus(status);
}

function handleEventClick(info: EventClickInfo): void {
  info.jsEvent.preventDefault();
  const rawId = info.event.extendedProps.eventId;
  const id = typeof rawId === 'number' ? rawId : Number(info.event.id);
  if (calendar.items.some((candidate) => candidate.id === id)) selectedEventId.value = id;
}

function handleEventClass(info: EventDisplayInfo): string {
  const extended = info.event.extendedProps;
  return cn(
    'gc-cal-event',
    extended.stale === true && 'gc-cal-event--stale',
    extended.needsReview === true && 'gc-cal-event--review',
  );
}

// 自定义事件内容：类型图标 + 时间 + 标题 + stale/待核对标记（颜色来自 catalog）。
function chipTitle(info: EventDisplayInfo): string { return info.event.title; }
function chipGameServerId(info: EventDisplayInfo): string { return String(info.event.extendedProps.gameServerId ?? ''); }
function chipGameId(info: EventDisplayInfo): string { const serverId = chipGameServerId(info); return catalog.gameOfServer(serverId)?.id ?? serverId; }
function chipGameName(info: EventDisplayInfo): string { const serverId = chipGameServerId(info); return catalog.gameOfServer(serverId)?.name ?? ''; }
function chipGameIconUrl(info: EventDisplayInfo): string | null { const serverId = chipGameServerId(info); return catalog.gameOfServer(serverId)?.iconUrl ?? null; }
function chipGameColor(info: EventDisplayInfo): string | null { const serverId = chipGameServerId(info); return catalog.gameOfServer(serverId)?.color ?? null; }
function chipTime(info: EventDisplayInfo): string { return info.timeText; }
function chipKind(info: EventDisplayInfo): EventKind { return kindOf(info.event.extendedProps.kind); }
function chipStale(info: EventDisplayInfo): boolean { return info.event.extendedProps.stale === true; }
function chipNeedsReview(info: EventDisplayInfo): boolean { return info.event.extendedProps.needsReview === true; }
function chipCompact(info: EventDisplayInfo): boolean { return info.isNarrow; }

const calendarOptions = computed<CalendarOptions>(() => ({
  plugins: [classicThemePlugin, dayGridPlugin],
  initialView: 'dayGridMonth',
  locale: zhCn,
  height: 'auto',
  firstDay: 1,
  nowIndicator: true,
  headerToolbar: false,
  footerToolbar: false,
  className: 'gc-calendar-root',
  colorScheme: isDark.value ? 'dark' : 'light',
  eventDisplay: 'block',
  dayMaxEvents: 2,
  eventMaxStack: 2,
  // 空周压缩：v7 的 expandRows 只作用于 TimeGrid，dayGrid 的行高下限来自行 flex-basis
  // = 可见宽度 / aspectRatio / 6（height:'auto' 时生效）。默认 1.35 会让没有事件的周
  // 也占满约 119px；调大 aspectRatio 后空周只剩日期行，有事件的周按内容撑开。
  // 每天最多 2 条 + “另外 N 个”由 dayMaxEvents/eventMaxStack 决定，不受行高影响。
  aspectRatio: 4,
  allDaySlot: false,
  eventTimeFormat: { hour: '2-digit', minute: '2-digit', hour12: false },
  noEventsText: '这段时间没有排期',
  events: calendarEvents.value,
  eventClick: handleEventClick,
  datesSet: handleDatesSet,
  eventClass: handleEventClass,
}));

watch(() => prefs.theme, syncIsDark);

// 日历页会临时改写共享 store 的筛选（includeStale=true + 时间窗）；离开时恢复，
// 避免总览等与日历共用同一个 store 的页面继承日历的筛选条件（store 设计的已知取舍）。
type FiltersSnapshot = {
  gameServerIds: string[]; kinds: EventKind[]; statuses: EventStatus[];
  includeStale: boolean; from: string; to: string;
};
async function expandToFindDeepLink(): Promise<void> {
  windowSyncReady = false;
  deepLinkMissing.value = false;
  calendar.filters.from = new Date(Date.now() - 365 * 86_400_000).toISOString();
  calendar.filters.to = new Date(Date.now() + 365 * 86_400_000).toISOString();
  await calendar.load();
  if (calendar.items.some((item) => item.id === deepLinkEventId)) selectedEventId.value = deepLinkEventId;
  else deepLinkMissing.value = true;
  windowSyncReady = true;
}

let filtersSnapshot: FiltersSnapshot | null = null;

onMounted(async () => {
  narrowQuery.addEventListener('change', onNarrowChange);
  darkQuery.addEventListener('change', syncIsDark);
  filtersSnapshot = {
    gameServerIds: [...calendar.filters.gameServerIds],
    kinds: [...calendar.filters.kinds],
    statuses: [...calendar.filters.statuses],
    includeStale: calendar.filters.includeStale,
    from: calendar.filters.from,
    to: calendar.filters.to,
  };
  // 日历是 stale 数据的主要展示面：默认带上 stale 行并显式提示，用户可在筛选栏关闭。
  calendar.filters.includeStale = true;
  applyWindowBounds('default');
  // 从候选/总览深链：?eventId=&from=&to= 时先按给定窗口加载，再打开对应事件抽屉。
  // 只有一侧时间时自动补齐另一侧（±60 天），避免静默回退默认窗口。
  let qFrom = typeof route.query.from === 'string' ? Date.parse(route.query.from) : Number.NaN;
  let qTo = typeof route.query.to === 'string' ? Date.parse(route.query.to) : Number.NaN;
  const DAY = 86_400_000;
  if (Number.isFinite(qFrom) && !Number.isFinite(qTo)) qTo = qFrom + 60 * DAY;
  if (Number.isFinite(qTo) && !Number.isFinite(qFrom)) qFrom = qTo - 60 * DAY;
  if (Number.isFinite(qFrom) && Number.isFinite(qTo) && qTo > qFrom) {
    calendar.filters.from = new Date(qFrom).toISOString();
    calendar.filters.to = new Date(qTo).toISOString();
  }
  await Promise.all([catalog.load(), calendar.load()]);
  if (Number.isInteger(deepLinkEventId) && deepLinkEventId > 0) {
    if (calendar.items.some((item) => item.id === deepLinkEventId)) selectedEventId.value = deepLinkEventId;
    else deepLinkMissing.value = true;
  }
  // 首批数据落地后才允许 datesSet 驱动窗口同步（初次 mount 只按默认窗口请求）。
  windowSyncReady = true;
});

onBeforeUnmount(() => {
  narrowQuery.removeEventListener('change', onNarrowChange);
  darkQuery.removeEventListener('change', syncIsDark);
  cancelWindowReload();
  if (filtersSnapshot) {
    calendar.filters.gameServerIds.splice(0, calendar.filters.gameServerIds.length, ...filtersSnapshot.gameServerIds);
    calendar.filters.kinds.splice(0, calendar.filters.kinds.length, ...filtersSnapshot.kinds);
    calendar.filters.statuses.splice(0, calendar.filters.statuses.length, ...filtersSnapshot.statuses);
    calendar.filters.includeStale = filtersSnapshot.includeStale;
    calendar.filters.from = filtersSnapshot.from;
    calendar.filters.to = filtersSnapshot.to;
  }
});
</script>

<template>
  <div class="space-y-3">
    <div v-if="deepLinkMissing" role="alert" class="flex flex-wrap items-center gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-foreground">
      <TriangleAlert class="size-4 shrink-0" aria-hidden="true" />
      <span class="min-w-0 flex-1">目标事件 #{{ deepLinkEventId }} 不在当前日历窗口内；可能已结束或时间只有一侧，当前窗口无法定位。</span>
      <Button variant="outline" size="sm" class="h-9" @click="expandToFindDeepLink">扩大范围并打开</Button>
      <Button variant="ghost" size="sm" class="h-9" @click="deepLinkMissing = false">忽略</Button>
    </div>

    <!-- stale：源站失败但旧数据仍在（AGENTS §3.2） -->
    <div
      v-if="visibleStaleCount > 0"
      role="status"
      class="flex flex-wrap items-center gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2"
    >
      <StaleBadge />
      <span class="text-xs font-medium text-warning-foreground">{{ visibleStaleCount }} 条数据可能过期</span>
      <span class="text-xs text-muted-foreground">源站本次抓取失败，展示上次成功数据；时间可能已变化。</span>
      <Button variant="outline" size="sm" class="h-9" @click="refresh">刷新重试</Button>
    </div>

    <!-- 已有数据但刷新失败：保留旧数据 + 错误提示 -->
    <div
      v-if="calendar.error && hasEvents"
      role="alert"
      class="flex flex-wrap items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2"
    >
      <TriangleAlert class="size-4 shrink-0 text-destructive" aria-hidden="true" />
      <span class="text-xs font-medium text-destructive">刷新失败：{{ calendar.error }}</span>
      <span class="text-xs text-muted-foreground">展示上次成功数据。</span>
      <Button variant="outline" size="sm" class="h-9" @click="refresh">重试</Button>
    </div>

    <CalendarFilterBar
      :games="filterGames"
      :selected-game-server-ids="calendar.filters.gameServerIds"
      :selected-kinds="calendar.filters.kinds"
      :selected-statuses="calendar.filters.statuses"
      :include-stale="calendar.filters.includeStale"
      :time-window="timeWindow"
      :loading="calendar.loading"
      :catalog-error="catalog.error"
      @toggle-game-server="toggleGameServer"
      @toggle-game="toggleGame"
      @select-all-games="selectAllGames"
      @toggle-kind="toggleKind"
      @toggle-status="toggleStatus"
      @update:include-stale="setIncludeStale"
      @update:time-window="selectTimeWindow"
      @refresh="refresh"
      @retry-catalog="catalog.load(true)"
    />

    <Card>
      <CardContent class="p-2 sm:p-3">
        <ErrorState
          v-if="calendar.error && !hasEvents"
          :message="calendar.error"
          @retry="refresh"
        />

        <LoadingState v-else-if="showInitialLoading" :rows="6" />

        <LoadingState v-else-if="calendar.loading && !hasEvents" :rows="4" />

        <div v-else class="space-y-2">
          <!-- 日历头：标题/计数 + 视图切换 + 导航（触控目标 ≥36px） -->
          <div class="flex flex-col gap-2 border-b border-border pb-2 sm:flex-row sm:items-end sm:justify-between">
            <div class="min-w-0">
              <div class="flex flex-wrap items-center gap-1.5">
                <h2 class="min-w-0 truncate text-sm font-semibold sm:text-base">{{ viewMode === 'dayGridMonth' ? (viewTitle || '日历') : agendaTitle }}</h2>
                <Badge variant="muted">{{ visibleItems.length }} 条</Badge>
                <Badge v-if="longItems.length > 0" variant="outline">长期 {{ longItems.length }}</Badge>
                <Badge v-if="visibleStaleCount > 0" variant="warning">含过期</Badge>
              </div>
              <p v-if="viewMode === 'dayGridMonth'" class="mt-0.5 text-2xs text-muted-foreground">
                长期活动收在顶部；每天最多显示 2 条，点“另外 N 个”看全部
              </p>
            </div>
            <div class="flex flex-wrap items-center justify-between gap-2 sm:justify-end">
              <div class="flex items-center gap-1" role="group" aria-label="日历视图">
                <Button
                  v-for="option in VIEW_OPTIONS"
                  :key="option.value"
                  :variant="viewMode === option.value ? 'default' : 'outline'"
                  size="md"
                  :aria-pressed="viewMode === option.value"
                  @click="selectView(option.value)"
                >
                  <component :is="option.icon" class="size-4" aria-hidden="true" />
                  {{ option.label }}
                </Button>
              </div>
              <div v-if="viewMode !== 'agendaList'" class="flex items-center gap-1" role="group" aria-label="日历导航">
                <Button variant="outline" size="icon" aria-label="上一段" @click="navigate('prev')">
                  <ChevronLeft class="size-4" />
                </Button>
                <Button variant="outline" size="md" @click="navigate('today')">今天</Button>
                <Button variant="outline" size="icon" aria-label="下一段" @click="navigate('next')">
                  <ChevronRight class="size-4" />
                </Button>
              </div>
            </div>
          </div>

          <EmptyState v-if="!hasEvents" title="当前筛选下没有排期" description="可以放宽区服/类型筛选，或把时间窗扩到「近 7 天～未来 30 天」。">
            <template #action>
              <Button variant="outline" size="md" @click="resetFilters">清空筛选</Button>
            </template>
          </EmptyState>

          <template v-else>
          <!-- 月视图：长期活动先收成顶部条，避免整月色块与“另外 N 个”噪音 -->
          <section v-if="viewMode === 'dayGridMonth' && longItems.length > 0" class="rounded-lg border border-primary/20 bg-primary/5 px-3 py-2" aria-label="长期活动">
            <div class="flex flex-wrap items-center gap-1.5">
              <span class="text-2xs font-medium text-primary">持续活动 {{ longItems.length }} 项</span>
              <button v-if="longItems.length > 6" type="button" class="text-2xs text-primary hover:underline" @click="longExpanded = !longExpanded">{{ longExpanded ? '收起' : `另外 ${longItems.length - 6} 项` }}</button>
              <span class="text-2xs text-muted-foreground">已从月格收起，点击查看详情</span>
            </div>
            <div class="mt-1.5 flex flex-wrap gap-1.5">
              <button
                v-for="event in longShown"
                :key="event.id"
                type="button"
                class="inline-flex min-w-0 max-w-full items-center gap-1 rounded-full border border-border bg-card px-2 py-1 text-2xs hover:border-primary/40"
                @click="selectedEventId = event.id"
              >
                <GameIcon :game-id="catalog.gameOfServer(event.gameServerId)?.id ?? event.gameServerId" :name="catalog.labelOfServer(event.gameServerId)" :icon-url="catalog.gameOfServer(event.gameServerId)?.iconUrl" :color="catalog.gameOfServer(event.gameServerId)?.color" size="xs" />
                <span class="shrink-0 font-medium text-muted-foreground">{{ catalog.gameOfServer(event.gameServerId)?.name }}</span>
                <span class="truncate">{{ event.title }}</span>
              </button>
            </div>
          </section>

          <CalendarAgenda
            v-if="viewMode !== 'dayGridMonth'"
            :items="visibleItems"
            :mode="viewMode === 'agendaWeek' ? 'week' : 'list'"
            :anchor="agendaAnchor"
            @open="selectedEventId = $event"
          />
          <!-- FullCalendar v7：根节点放 token 变量，深色/浅色都跟随设计 token -->
          <div v-else class="gc-calendar relative min-w-0 rounded-md border border-border p-1">
            <FullCalendar ref="calendarRef" :options="calendarOptions">
              <template #eventContent="arg">
                <CalendarEventChip
                  :title="chipTitle(arg)"
                  :game-id="chipGameId(arg)"
                  :game-name="chipGameName(arg)"
                  :icon-url="chipGameIconUrl(arg)"
                  :color="chipGameColor(arg)"
                  :time-text="chipTime(arg)"
                  :kind="chipKind(arg)"
                  :stale="chipStale(arg)"
                  :needs-review="chipNeedsReview(arg)"
                  :compact="chipCompact(arg)"
                />
              </template>
            </FullCalendar>

            <div
              v-if="calendar.loading && hasEvents"
              class="absolute inset-0 z-10 flex items-center justify-center gap-2 bg-background/60 text-xs font-medium text-muted-foreground backdrop-blur-[1px]"
              role="status"
              aria-live="polite"
            >
              <RefreshCw class="size-4 animate-spin" aria-hidden="true" />
              刷新中…
            </div>
          </div>
          </template>
        </div>
      </CardContent>
    </Card>

    <CalendarEventDrawer
      :open="drawerOpen"
      :event="selectedEvent"
      @close="selectedEventId = null"
    />
  </div>
</template>

<style scoped>
/* FullCalendar classic 主题的颜色变量映射到项目 token：
   .dark 只改变 token，日历自动跟随，无需第二套硬编码颜色。 */
.gc-calendar {
  --fc-classic-primary: var(--primary);
  --fc-classic-primary-foreground: var(--primary-fg);
  --fc-classic-button: var(--primary);
  --fc-classic-button-border: var(--primary);
  --fc-classic-button-strong: var(--primary);
  --fc-classic-button-strong-border: var(--primary);
  --fc-classic-button-outline: var(--border);
  --fc-classic-button-foreground: var(--primary-fg);
  --fc-classic-background: var(--card);
  --fc-classic-faint: var(--muted);
  --fc-classic-muted: var(--muted);
  --fc-classic-strong: var(--border);
  --fc-classic-foreground: var(--fg);
  --fc-classic-faint-foreground: var(--muted-fg);
  --fc-classic-muted-foreground: var(--muted-fg);
  --fc-classic-border: var(--border);
  --fc-classic-strong-border: var(--border);
  --fc-classic-now: var(--destructive);
  --fc-classic-event: var(--primary);
  --fc-classic-event-contrast: var(--primary-fg);
  --fc-classic-today: color-mix(in oklab, var(--primary) 12%, transparent);
  --fc-classic-highlight: color-mix(in oklab, var(--primary) 14%, transparent);
  font-size: 0.875rem;
  color: var(--fg);
  max-width: 100%;
  min-width: 0;
}

/* 事件整体可点 + stale/待核的降级观感（内容级再做一层标记）。 */
.gc-calendar :deep(.gc-calendar-root) {
  font-size: 0.875rem;
  max-width: 100%;
  min-width: 0;
}

.gc-calendar :deep(.gc-cal-event) {
  cursor: pointer;
}

.gc-calendar :deep(.gc-cal-event--stale) {
  opacity: 0.62;
}

.gc-calendar :deep(.gc-cal-event--review) {
  opacity: 0.85;
}

.gc-calendar :deep(.gc-cal-event--stale.gc-cal-event--review) {
  opacity: 0.55;
}

/* 空周压缩后的日期行下限：行 flex-basis 来自 aspectRatio（窄屏会小于日期行本身），
   这里保证空周至少留一行可读的日期；有事件的周仍按内容撑开（行 min-height:auto）。
   骨架样式对单元格写了 min-height:0 !important，所以这里也要 !important。 */
.gc-calendar :deep([role="cell"][data-date]) {
  min-height: 2.25rem !important;
}

/* 手机：列表视图文字略小，避免横向溢出 */
@media (max-width: 767px) {
  .gc-calendar {
    font-size: 0.8125rem;
  }

  .gc-calendar :deep(.gc-calendar-root) {
    font-size: 0.8125rem;
  }
}
</style>