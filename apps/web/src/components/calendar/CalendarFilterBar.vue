<script setup lang="ts">
import { computed, ref } from 'vue';
import { Hourglass, RefreshCw } from 'lucide-vue-next';
import type { CatalogGame, EventKind, EventStatus } from '@gacha-center/shared';
import Badge from '@/components/ui/Badge.vue';
import GameIcon from '@/components/game/GameIcon.vue';
import Button from '@/components/ui/Button.vue';
import { cn } from '@/lib/utils';
import { gameIdentityFor } from '@/lib/game-identity';
import {
  EVENT_KINDS, EVENT_STATUS_FILTER_OPTIONS, KIND_META, TIME_WINDOW_OPTIONS, type TimeWindowKey,
} from './eventMeta';

const props = withDefaults(defineProps<{
  games: CatalogGame[];
  selectedGameServerIds: string[];
  selectedKinds: EventKind[];
  selectedStatuses: EventStatus[];
  includeStale: boolean;
  timeWindow: TimeWindowKey;
  loading?: boolean;
  catalogError?: string | null;
}>(), {
  loading: false,
  catalogError: null,
});

const advancedOpen = ref(false);

const emit = defineEmits<{
  'toggle-game-server': [id: string];
  'toggle-kind': [kind: EventKind];
  'toggle-status': [status: EventStatus];
  'update:include-stale': [value: boolean];
  'update:time-window': [key: TimeWindowKey];
  refresh: [];
  'retry-catalog': [];
  'toggle-game': [gameId: string];
  'select-all-games': [];
}>();

const serverSelection = computed(() => new Set(props.selectedGameServerIds));
const kindSelection = computed(() => new Set(props.selectedKinds));
const statusSelection = computed(() => new Set(props.selectedStatuses));
const selectedServerSet = computed(() => new Set(props.selectedGameServerIds));

/** 第一层：游戏。未选任何区服 = 全部游戏；部分区服选中显示“部分”。 */
function gameSelection(game: CatalogGame): { selected: number; total: number } {
  const enabled = game.servers.filter((server) => server.enabled);
  const selected = enabled.filter((server) => selectedServerSet.value.has(server.id)).length;
  return { selected, total: enabled.length };
}

const selectedGameIds = computed(() =>
  props.games
    .filter((game) => gameSelection(game).selected > 0)
    .map((game) => game.id));

const visibleServerGroups = computed(() => {
  // 高级筛选保留全部游戏区服：已选游戏分组置前，但仍可直接跨游戏点具体区服。
  const selected = new Set(selectedGameIds.value);
  return [...serverGroups.value].sort(
    (a, b) => Number(selected.has(b.game.id)) - Number(selected.has(a.game.id)),
  );
});

const advancedSummary = computed(() => {
  const server = props.selectedGameServerIds.length ? `区服 ${props.selectedGameServerIds.length}` : '全部区服';
  const kind = props.selectedKinds.length ? `类型 ${props.selectedKinds.length}` : '全部类型';
  const status = props.selectedStatuses.length ? `状态 ${props.selectedStatuses.length}` : '全部状态';
  const window = TIME_WINDOW_OPTIONS.find((option) => option.value === props.timeWindow)?.label ?? '';
  return [server, kind, status, window, props.includeStale ? '含过期' : ''].filter(Boolean).join(' · ');
});
// 日历页默认 includeStale=true、默认时间窗；这两个是基线，不计入“更多筛选”数量。
const advancedActive = computed(() => props.selectedKinds.length + props.selectedStatuses.length + (props.selectedGameServerIds.length > 0 ? 1 : 0));

/** 只展示启用的区服，并按游戏分组（catalog 顺序即展示顺序）。 */
const serverGroups = computed(() =>
  props.games
    .map((game) => ({ game, servers: game.servers.filter((server) => server.enabled) }))
    .filter((group) => group.servers.length > 0));

const chipBase =
  'inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors'
  + ' focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60';

function chipClass(selected: boolean): string {
  return cn(
    chipBase,
    selected
      ? 'border-primary bg-accent text-accent-foreground'
      : 'border-border bg-card text-muted-foreground hover:bg-muted hover:text-foreground',
  );
}

</script>

<template>
  <section class="space-y-2 rounded-lg border border-border bg-card/95 p-2 backdrop-blur sm:p-3" aria-label="日历筛选">
    <!-- 第一层：游戏；全部/多选均在一行回绕，390px 不用横向滑动 -->
    <div class="flex items-center justify-between gap-2">
      <p class="text-2xs font-medium text-muted-foreground">游戏</p>
      <div class="flex items-center gap-1">
        <Button
          variant="outline"
          size="sm"
          class="h-8 shrink-0 whitespace-nowrap"
          :aria-expanded="advancedOpen"
          :disabled="loading"
          @click="advancedOpen = !advancedOpen"
        >
          更多筛选{{ advancedActive ? ` (${advancedActive})` : '' }}
        </Button>
        <Button
          variant="outline"
          size="sm"
          class="h-8 shrink-0 whitespace-nowrap"
          :disabled="loading"
          :aria-label="loading ? '刷新中' : '刷新日历'"
          @click="emit('refresh')"
        >
          <RefreshCw :class="['size-3.5', loading ? 'animate-spin' : '']" />
          刷新
        </Button>
      </div>
    </div>

    <div class="flex flex-wrap items-center gap-1.5" role="group" aria-label="按游戏筛选（可多选）">
      <button type="button" :class="chipClass(selectedGameServerIds.length === 0)" :aria-pressed="selectedGameServerIds.length === 0" @click="emit('select-all-games')">
        全部游戏
      </button>
      <button
        v-for="game in games"
        :key="game.id"
        type="button"
        :class="cn(
          chipClass(gameSelection(game).selected > 0),
          gameSelection(game).selected > 0 && gameSelection(game).selected < gameSelection(game).total ? 'border-primary/50 bg-accent/40' : '',
        )"
        :aria-pressed="gameSelection(game).selected > 0"
        :title="game.servers.filter((server) => server.enabled).map((server) => server.label).join(' / ')"
        @click="emit('toggle-game', game.id)"
      >
        <!-- 游戏色点与月视图事件 chip 同色（gameIdentityFor：目录色 → 内置品牌色 → 默认色） -->
        <span class="size-2 shrink-0 rounded-full" :style="{ backgroundColor: gameIdentityFor(game).color }" aria-hidden="true" />
        <GameIcon :game-id="game.id" :name="game.name" :icon-url="game.iconUrl" :color="game.color" size="xs" />
        {{ game.name }}
      </button>
    </div>

    <div v-show="advancedOpen" class="space-y-2 border-t border-border pt-2">
      <p class="text-2xs text-muted-foreground">{{ advancedSummary }}</p>

      <!-- 第二层：区服（只列出已选游戏；未选游戏时列出全部） -->
      <div class="flex min-w-0 items-start gap-2">
        <span class="hidden w-8 shrink-0 pt-1 text-2xs font-medium text-muted-foreground sm:inline">区服</span>
        <div class="-mx-1 min-w-0 flex-1 space-y-1.5 overflow-x-auto px-1 [scrollbar-width:none]">
          <Badge v-if="visibleServerGroups.length === 0" variant="muted">目录未加载</Badge>
          <div
            v-for="group in visibleServerGroups"
            :key="group.game.id"
            :class="['flex min-w-0 max-w-full items-center gap-1.5', advancedOpen ? 'w-full flex-wrap' : 'shrink-0']"
            role="group"
            :aria-label="group.game.name"
          >
            <GameIcon :game-id="group.game.id" :name="group.game.name" :icon-url="group.game.iconUrl" :color="group.game.color" size="xs" />
            <span class="shrink-0 max-w-24 truncate text-2xs font-medium text-muted-foreground">{{ group.game.name }}</span>
            <button
              v-for="server in group.servers"
              :key="server.id"
              type="button"
              :class="chipClass(serverSelection.has(server.id))"
              :aria-pressed="serverSelection.has(server.id)"
              :title="`${group.game.name} · ${server.label}`"
              @click="emit('toggle-game-server', server.id)"
            >
              {{ server.label }}
            </button>
          </div>
        </div>
      </div>

      <div class="flex min-w-0 items-start gap-2">
        <span class="hidden w-8 shrink-0 pt-1 text-2xs font-medium text-muted-foreground sm:inline">类型</span>
        <div class="flex flex-1 flex-wrap items-center gap-1.5">
          <button
            v-for="kind in EVENT_KINDS"
            :key="kind"
            type="button"
            :class="chipClass(kindSelection.has(kind))"
            :aria-pressed="kindSelection.has(kind)"
            @click="emit('toggle-kind', kind)"
          >
            <component :is="KIND_META[kind].icon" class="size-3.5 shrink-0" aria-hidden="true" />
            {{ KIND_META[kind].label }}
          </button>
        </div>
      </div>

      <div class="flex min-w-0 items-start gap-2">
        <span class="hidden w-8 shrink-0 pt-1 text-2xs font-medium text-muted-foreground sm:inline">状态</span>
        <div class="flex flex-1 flex-wrap items-center gap-1.5" role="group" aria-label="按状态筛选（可多选，未选为全部）">
          <button
            v-for="option in EVENT_STATUS_FILTER_OPTIONS"
            :key="option.value"
            type="button"
            :class="chipClass(statusSelection.has(option.value))"
            :aria-pressed="statusSelection.has(option.value)"
            @click="emit('toggle-status', option.value)"
          >
            {{ option.label }}
          </button>
        </div>
      </div>

      <div class="flex min-w-0 items-start gap-2">
        <span class="hidden w-8 shrink-0 pt-1 text-2xs font-medium text-muted-foreground sm:inline">更多</span>
        <div class="flex flex-1 flex-wrap items-center gap-1.5">
          <button
            type="button"
            :class="chipClass(includeStale)"
            :aria-pressed="includeStale"
            title="打开后展示 stale（源站本轮失败、沿用上次成功数据）的排期"
            @click="emit('update:include-stale', !includeStale)"
          >
            <Hourglass class="size-3.5 shrink-0" aria-hidden="true" />
            显示过期数据
          </button>
          <span class="mx-1 hidden h-4 w-px shrink-0 bg-border sm:inline" aria-hidden="true" />
          <button
            v-for="option in TIME_WINDOW_OPTIONS"
            :key="option.value"
            type="button"
            :class="chipClass(timeWindow === option.value)"
            :aria-pressed="timeWindow === option.value"
            @click="emit('update:time-window', option.value)"
          >
            {{ option.label }}
          </button>
        </div>
      </div>
    </div>

    <p v-if="catalogError" class="flex flex-wrap items-center gap-2 pl-0 text-2xs text-muted-foreground sm:pl-10">
      <span class="text-destructive">游戏目录加载失败：{{ catalogError }}</span>
      <Button variant="outline" size="sm" class="h-9" @click="emit('retry-catalog')">重试目录</Button>
    </p>
  </section>
</template>
