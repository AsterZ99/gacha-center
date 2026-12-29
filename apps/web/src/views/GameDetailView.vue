<script setup lang="ts">
// M3 游戏详情：区服选择（无参数）/ 单区服时间线 + 逐侧同步健康 + 来源可信度。
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ArrowLeft, RefreshCw } from 'lucide-vue-next';
import GameIcon from '@/components/game/GameIcon.vue';
import { api, ApiError } from '@/api/client';
import type { EventDto, PluginEntryDto, PluginsResponse } from '@gacha-center/shared';
import Badge from '@/components/ui/Badge.vue';
import Button from '@/components/ui/Button.vue';
import Card from '@/components/ui/Card.vue';
import CardHeader from '@/components/ui/CardHeader.vue';
import CardTitle from '@/components/ui/CardTitle.vue';
import CardDescription from '@/components/ui/CardDescription.vue';
import CardContent from '@/components/ui/CardContent.vue';
import ErrorState from '@/components/state/ErrorState.vue';
import LoadingState from '@/components/state/LoadingState.vue';
import ServerPicker from '@/components/game/ServerPicker.vue';
import EventTimeline from '@/components/game/EventTimeline.vue';
import ServerHealthPanel from '@/components/game/ServerHealthPanel.vue';
import type { SyncStatusItem, TimelineGroup } from '@/components/game/types';
import { useCatalogStore } from '@/stores/catalog';
import { useGamePrefsStore } from '@/stores/game-prefs';
import { resolveGameRoute } from '@/lib/game-route';
import { calendarEventLink } from '@/lib/calendar-link';
import { cropBackgroundStyle, resolveTheme } from '@/lib/plugin-theme';
import { readThemeOverrides } from '@/lib/theme-overrides';
import { cn } from '@/lib/utils';

const route = useRoute();
const router = useRouter();
const catalog = useCatalogStore();
const gamePrefs = useGamePrefsStore();

const routeParam = computed<string | null>(() => {
  const raw = route.params.gameServerId;
  const value = Array.isArray(raw) ? raw[0] : raw;
  return value ? value : null;
});
const queryServer = computed<string | null>(() => {
  const raw = route.query.server;
  return typeof raw === 'string' && raw ? raw : null;
});
// /games/<gameId> 是单游戏入口；/games/<serverId> 继续兼容旧收藏链接。
const resolved = computed(() => resolveGameRoute(catalog.games, catalog.serverById, routeParam.value, queryServer.value));
const game = computed(() => resolved.value?.game ?? null);
const server = computed(() => resolved.value?.server ?? null);
const serverId = computed(() => server.value?.id ?? null);
const pickerGames = computed(() => gamePrefs.filterGames(catalog.games));
const serverLabel = computed(() => (serverId.value ? catalog.labelOfServer(serverId.value) : ''));
const sources = computed(() => server.value?.sources ?? []);

const items = ref<EventDto[]>([]);
const generatedAt = ref<string | null>(null);
const eventsLoading = ref(false);
const eventsError = ref<string | null>(null);

const syncItems = ref<SyncStatusItem[]>([]);
const syncLoading = ref(false);
const syncError = ref<string | null>(null);

// 插件主题（P3）：目录失败不阻塞详情页，沿用现有布局。用户覆盖仅保存在本机。
const plugins = ref<PluginsResponse | null>(null);
const themeOverrides = readThemeOverrides();
const pluginEntry = computed<PluginEntryDto | null>(() => {
  const id = game.value?.id;
  if (!id || !plugins.value) return null;
  return plugins.value.plugins.find((entry) => entry.games.some((g) => g.id === id)) ?? null;
});
const effectiveTheme = computed(() => {
  const base = pluginEntry.value?.theme;
  // 品牌色优先级：插件声明 → 目录颜色 → 全局默认；用户覆盖在 resolveTheme 内处理。
  return resolveTheme(
    { ...(base ?? {}), brandColor: base?.brandColor ?? game.value?.color ?? undefined },
    themeOverrides[game.value?.id ?? ''] ?? null,
  );
});
const brandColor = computed(() => effectiveTheme.value.brandColor || game.value?.color || 'var(--primary)');
/** 用户显式图标覆盖（最高优先级）；undefined=未设置，null/''=清空回退首字。 */
const userIconOverride = computed<string | null | undefined>(() => themeOverrides[game.value?.id ?? '']?.iconUrl);
const backgroundStyle = computed<Record<string, string>>(() => {
  const url = effectiveTheme.value.backgroundUrl;
  if (!url) return {};
  return {
    backgroundImage: `url("${url}")`,
    ...cropBackgroundStyle(effectiveTheme.value.crop),
  };
});

/** 请求序号：切换区服时丢弃上一个区服的迟到响应，避免跨区服混数据（AGENTS §3.4）。 */
let loadSeq = 0;

function errorText(error: unknown): string {
  return error instanceof ApiError ? `${error.code}：${error.message}` : (error as Error).message;
}

function isoDaysFromNow(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString();
}

async function loadEvents(id: string, seq: number): Promise<void> {
  eventsLoading.value = true;
  eventsError.value = null;
  try {
    const res = await api.events({
      gameServerId: [id],
      from: isoDaysFromNow(-30),
      to: isoDaysFromNow(60),
      includeStale: true,
      limit: 500,
    });
    if (seq !== loadSeq) return;
    items.value = res.items;
    generatedAt.value = res.generatedAt;
  } catch (error) {
    if (seq === loadSeq) eventsError.value = errorText(error);
  } finally {
    if (seq === loadSeq) eventsLoading.value = false;
  }
}

async function loadSync(id: string, seq: number): Promise<void> {
  syncLoading.value = true;
  syncError.value = null;
  try {
    const res = await api.syncStatus();
    if (seq !== loadSeq) return;
    syncItems.value = res.items.filter((item) => item.gameServerId === id);
  } catch (error) {
    if (seq === loadSeq) syncError.value = errorText(error);
  } finally {
    if (seq === loadSeq) syncLoading.value = false;
  }
}

async function loadPlugins(): Promise<void> {
  try {
    plugins.value = await api.plugins();
  } catch {
    // 插件目录是增强信息：失败时继续用目录 / 内置视觉，不影响活动与健康展示。
    plugins.value = null;
  }
}

async function loadServer(id: string): Promise<void> {
  const seq = ++loadSeq;
  items.value = [];
  generatedAt.value = null;
  syncItems.value = [];
  await Promise.all([loadEvents(id, seq), loadSync(id, seq)]);
}

function reload(): void {
  if (serverId.value) void loadServer(serverId.value);
}

function selectServer(id: string): void {
  if (game.value) {
    void router.replace({ path: `/games/${encodeURIComponent(game.value.id)}`, query: { server: id } });
  } else {
    void router.push(`/games/${encodeURIComponent(id)}`);
  }
}
function selectGame(gameId: string): void {
  const target = catalog.games.find((item) => item.id === gameId);
  const server = target?.servers.find((item) => item.isDefault && item.enabled)
    ?? target?.servers.find((item) => item.enabled)
    ?? target?.servers[0];
  void router.push({
    path: `/games/${encodeURIComponent(gameId)}`,
    query: server ? { server: server.id } : {},
  });
}
function openEvent(event: EventDto): void {
  void router.push(calendarEventLink(event));
}

function goPicker(): void {
  void router.push('/games');
}

onMounted(() => {
  void catalog.load();
  void loadPlugins();
});

// 目录就绪 + 路由参数变化时重查该区服（catalog.load 有 loaded 去重，不会重复拉目录）。
watch(
  [serverId, () => catalog.loaded],
  () => {
    const id = serverId.value;
    if (!id || !catalog.loaded || !catalog.serverById.has(id)) return;
    void loadServer(id);
  },
  { immediate: true },
);

function timeOf(iso: string | null): number | null {
  if (!iso) return null;
  const value = Date.parse(iso);
  return Number.isNaN(value) ? null : value;
}

/**
 * 按「结束日 / 起始日」把事件分成 进行中 / 即将开始 / 已结束。
 * 进行中按结束时间升序（最先结束的最前），即将开始按开始时间升序，已结束按结束时间降序（最近结束的最前）。
 */
const timelineGroups = computed<TimelineGroup[]>(() => {
  const now = Date.now();
  const active: EventDto[] = [];
  const upcoming: EventDto[] = [];
  const ended: EventDto[] = [];
  for (const event of items.value) {
    const start = timeOf(event.startsAt);
    const end = timeOf(event.endsAt);
    const endedByTime = end != null && end < now;
    const endedByStatus = event.status === 'ended' || event.status === 'cancelled';
    if (endedByTime || endedByStatus) {
      ended.push(event);
    } else if (start != null && start > now) {
      upcoming.push(event);
    } else {
      active.push(event);
    }
  }
  const byEnd = (a: EventDto, b: EventDto): number =>
    (timeOf(a.endsAt) ?? timeOf(a.startsAt) ?? 0) - (timeOf(b.endsAt) ?? timeOf(b.startsAt) ?? 0);
  const byStart = (a: EventDto, b: EventDto): number =>
    (timeOf(a.startsAt) ?? timeOf(a.endsAt) ?? 0) - (timeOf(b.startsAt) ?? timeOf(b.endsAt) ?? 0);
  active.sort(byEnd);
  upcoming.sort(byStart);
  ended.sort((a, b) => byEnd(b, a));
  const groups: TimelineGroup[] = [
    { key: 'active', label: '进行中', description: '已开始、尚未结束', items: active },
    { key: 'upcoming', label: '即将开启', description: '开始时间在未来', items: upcoming },
    { key: 'ended', label: '近期结束', description: '最近结束的排在前面', items: ended },
  ];
  return groups.filter((group) => group.items.length > 0);
});

const staleCount = computed(() => items.value.filter((event) => event.stale).length);
const refreshing = computed(() => eventsLoading.value || syncLoading.value);
</script>

<template>
  <div class="space-y-4">
    <LoadingState v-if="!catalog.loaded && !catalog.error" :rows="3" />
    <ErrorState
      v-else-if="!catalog.loaded && catalog.error"
      :message="catalog.error"
      title="游戏目录加载失败"
      @retry="catalog.load(true)"
    />

    <Card v-else-if="!serverId">
      <CardHeader>
        <CardTitle>选择区服</CardTitle>
        <CardDescription>游戏详情按区服展示；选择后地址栏会带上区服 id，可直接分享或收藏。</CardDescription>
      </CardHeader>
      <CardContent>
        <ServerPicker :games="pickerGames" :selected-id="null" @select="selectServer" @select-game="selectGame" />
      </CardContent>
    </Card>

    <template v-else-if="!server">
      <div class="rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning-foreground">
        目录中未找到区服 <code class="rounded bg-warning/15 px-1">{{ serverId }}</code>，可能已停用或链接有误，请重新选择。
      </div>
      <Card>
        <CardHeader><CardTitle>选择区服</CardTitle></CardHeader>
        <CardContent>
          <ServerPicker :games="pickerGames" :selected-id="serverId" @select="selectServer" @select-game="selectGame" />
        </CardContent>
      </Card>
    </template>

    <template v-else>
      <!-- relative + isolate：让下面的品牌色氛围层用 -z-10 压在卡片底色之上、内容之下 -->
      <Card class="relative isolate overflow-hidden">
        <!-- 插件背景（可选）：按裁切区铺底，缺省时完全不影响原布局 -->
        <div
          v-if="effectiveTheme.backgroundUrl"
          aria-hidden="true"
          class="game-hero-mask pointer-events-none absolute inset-0 -z-20 overflow-hidden opacity-[0.55] dark:opacity-[0.70]"
        >
          <div class="absolute inset-0" :style="backgroundStyle" />
        </div>
        <div class="h-1.5 w-full" :style="{ backgroundColor: brandColor }" aria-hidden="true" />
        <!-- 品牌色氛围（背景方案 3）：只染页头卡片顶部并向下淡出，深色略强。纯装饰，不拦截点击、不加动画。 -->
        <div
          aria-hidden="true"
          class="pointer-events-none absolute inset-x-0 top-1.5 -z-10 h-32 [--tint:12%] dark:[--tint:18%]"
          :style="{
            '--game-color': brandColor,
            background: 'linear-gradient(180deg, color-mix(in oklab, var(--game-color) var(--tint), transparent) 0%, transparent 100%)',
          }"
        />
        <CardHeader>
          <div class="flex flex-wrap items-start justify-between gap-3">
            <div class="flex min-w-0 items-start gap-3">
              <GameIcon
                :game-id="game?.id ?? server.gameId"
                :name="game?.name ?? serverLabel"
                :icon-url="effectiveTheme.iconUrl ?? game?.iconUrl"
                :user-icon-url="userIconOverride"
                :color="brandColor"
                size="lg"
              />
              <div class="min-w-0">
                <div class="flex flex-wrap items-center gap-2">
                  <CardTitle>{{ game?.name ?? server.gameId }}</CardTitle>
                  <Badge variant="muted">{{ game?.servers.length ?? 1 }} 区服</Badge>
                  <Badge :variant="server.enabled ? 'success' : 'warning'">{{ server.enabled ? '启用' : '已停用' }}</Badge>
                </div>
                <CardDescription class="mt-1">
                  {{ server.label }} · {{ server.code }} · 时区 {{ server.timezone }}
                  <span v-if="server.coreEntryId"> · core 条目 {{ server.coreEntryId }}</span>
                </CardDescription>
              </div>
            </div>
            <div class="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" class="bg-card/90 backdrop-blur-sm" @click="goPicker">
                <ArrowLeft class="size-3.5" /> 切换游戏
              </Button>
              <Button variant="outline" size="sm" class="bg-card/90 backdrop-blur-sm" :disabled="refreshing" @click="reload">
                <RefreshCw class="size-3.5" :class="refreshing ? 'animate-spin' : ''" /> 刷新
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent class="space-y-2">
          <p class="text-2xs font-medium text-muted-foreground">选择区服</p>
          <div class="flex flex-wrap gap-1.5" role="group" aria-label="选择区服">
            <button
              v-for="candidate in game?.servers ?? []"
              :key="candidate.id"
              type="button"
              :disabled="!candidate.enabled"
              :aria-pressed="candidate.id === server.id"
              :class="cn(
                'inline-flex h-9 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors',
                candidate.id === server.id
                  ? 'border-primary bg-accent text-accent-foreground'
                  : 'border-border bg-card text-muted-foreground hover:bg-muted hover:text-foreground',
                !candidate.enabled ? 'cursor-not-allowed opacity-50' : '',
              )"
              @click="selectServer(candidate.id)"
            >
              {{ candidate.label }}
              <span v-if="candidate.isDefault" class="text-2xs opacity-70">默认</span>
            </button>
          </div>
          <p class="text-2xs text-muted-foreground">收藏本页即可直达 {{ game?.name ?? '该游戏' }}；切换区服只改变查询范围。</p>
        </CardContent>
      </Card>

      <div class="grid gap-4 lg:grid-cols-3">
        <div class="min-w-0 lg:col-span-2">
          <EventTimeline
            :groups="timelineGroups"
            :loading="eventsLoading"
            :error="eventsError"
            :stale-count="staleCount"
            :generated-at="generatedAt"
            @retry="reload"
            @open="openEvent"
          />
        </div>
        <div class="min-w-0">
          <ServerHealthPanel
            :items="syncItems"
            :sources="sources"
            :loading="syncLoading"
            :error="syncError"
            @retry="reload"
          />
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
/* 窄屏用纵向渐隐（避免左右分栏遮罩在手机端只剩一条缝）；桌面用右侧渐显。 */
.game-hero-mask {
  mask-image: linear-gradient(to bottom, transparent 0%, rgba(0, 0, 0, 0.35) 42%, #000 78%);
  -webkit-mask-image: linear-gradient(to bottom, transparent 0%, rgba(0, 0, 0, 0.35) 42%, #000 78%);
}

@media (min-width: 768px) {
  .game-hero-mask {
    mask-image: linear-gradient(100deg, transparent 0%, rgba(0, 0, 0, 0.35) 32%, #000 68%);
    -webkit-mask-image: linear-gradient(100deg, transparent 0%, rgba(0, 0, 0, 0.35) 32%, #000 68%);
  }
}
</style>
