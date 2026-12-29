<script setup lang="ts">
import { computed, onMounted } from 'vue';
import { RouterLink } from 'vue-router';
import { CalendarClock, RefreshCw } from 'lucide-vue-next';
import Button from '@/components/ui/Button.vue';
import GameIcon from '@/components/game/GameIcon.vue';
import { useCatalogStore } from '@/stores/catalog';
import { useRecurringStore } from '@/stores/recurring';
import { useGamePrefsStore } from '@/stores/game-prefs';
import { formatResetAt, resetCountdown } from '@/lib/recurring-tasks';

const props = defineProps<{ now: number }>();
const catalog = useCatalogStore();
const recurring = useRecurringStore();
const gamePrefs = useGamePrefsStore();
const ready = computed(() => catalog.loaded && gamePrefs.loaded);
const catalogFailed = computed(() => !catalog.loaded && Boolean(catalog.error));
const followedTasks = computed(() => recurring.tasks.filter((task) =>
  gamePrefs.isServerVisible(task.gameServerId, catalog.games)));
const items = computed(() => [...followedTasks.value]
  .sort((a, b) => Date.parse(a.nextResetAt) - Date.parse(b.nextResetAt))
  .slice(0, 6));
async function refresh(): Promise<void> {
  await catalog.load(true);
  if (catalog.loaded) await gamePrefs.ensure(catalog.games, true);
  await recurring.load();
}
function gameName(id: string): string { return catalog.gameOfServer(id)?.name ?? id; }
onMounted(() => {
  if (!catalog.loaded) void catalog.load();
  if (!recurring.loaded) void recurring.load();
});
</script>

<template>
  <section aria-labelledby="recurring-resets" class="min-w-0 rounded-xl border border-border bg-card p-3 shadow-soft sm:p-4">
    <div class="flex items-center justify-between gap-2">
      <div>
        <h2 id="recurring-resets" class="flex items-center gap-1.5 text-sm font-semibold">
          <CalendarClock class="size-4 text-primary" /> 周常 / 月常重置
        </h2>
        <p class="mt-0.5 text-2xs text-muted-foreground">按 04:00 游戏日结算 · 规则来自服务端</p>
      </div>
      <RouterLink to="/recurring" class="inline-flex shrink-0 items-center gap-1 text-2xs text-primary hover:underline">全部</RouterLink>
    </div>
    <p v-if="gamePrefs.remoteReadFailed" class="mt-3 flex flex-wrap items-center gap-2 text-2xs text-warning-foreground">
      关注偏好读取失败，当前按本机缓存/默认范围显示。
      <Button variant="outline" size="sm" class="ml-auto h-7 px-2 text-2xs" @click="refresh">重试</Button>
    </p>
    <p v-if="catalogFailed" class="mt-3 flex flex-wrap items-center gap-2 text-2xs text-destructive">
      游戏目录加载失败：{{ catalog.error }}
      <Button variant="outline" size="sm" class="ml-auto h-7 px-2 text-2xs" :disabled="catalog.loading" @click="refresh">
        <RefreshCw class="size-3" /> 重试
      </Button>
    </p>
    <p v-else-if="recurring.error && recurring.tasks.length === 0" class="mt-3 flex flex-wrap items-center gap-2 text-2xs text-warning-foreground">
      加载失败：{{ recurring.error }}
      <Button variant="outline" size="sm" class="ml-auto h-7 px-2 text-2xs" :disabled="recurring.loading" @click="refresh">重试</Button>
    </p>
    <div v-else-if="!ready || (recurring.loading && recurring.tasks.length === 0)" class="mt-3 rounded-lg border border-dashed border-border px-3 py-4 text-center text-2xs text-muted-foreground">
      加载中…
    </div>
    <div v-else-if="followedTasks.length === 0" class="mt-3 rounded-lg border border-dashed border-border px-3 py-4 text-center text-2xs text-muted-foreground">
      暂无周期任务
    </div>
    <div v-else class="mt-3 grid gap-2 sm:grid-cols-2">
      <RouterLink v-for="item in items" :key="item.id" to="/recurring" class="group flex items-center gap-2.5 rounded-lg border border-border px-2.5 py-2 transition-colors hover:border-primary/40">
        <GameIcon :game-id="catalog.gameOfServer(item.gameServerId)?.id ?? item.gameServerId" :name="gameName(item.gameServerId)" :icon-url="catalog.gameOfServer(item.gameServerId)?.iconUrl" :color="catalog.gameOfServer(item.gameServerId)?.color" size="sm" />
        <span class="min-w-0 flex-1">
          <span class="block truncate text-xs font-medium">{{ gameName(item.gameServerId) }} · {{ item.title }}</span>
          <span class="block truncate text-2xs text-muted-foreground">{{ formatResetAt(Date.parse(item.nextResetAt)) }} · {{ resetCountdown(Date.parse(item.nextResetAt), props.now) }}</span>
        </span>
      </RouterLink>
    </div>
  </section>
</template>
