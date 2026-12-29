<script setup lang="ts">
// 周期任务：规则与本期完成状态来自服务端；移动端/桌面端共用。
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { CheckCircle2, Circle, RefreshCw, TriangleAlert } from 'lucide-vue-next';
import Badge from '@/components/ui/Badge.vue';
import Button from '@/components/ui/Button.vue';
import GameIcon from '@/components/game/GameIcon.vue';
import { useCatalogStore } from '@/stores/catalog';
import { useRecurringStore } from '@/stores/recurring';
import { useGamePrefsStore } from '@/stores/game-prefs';
import { formatResetAt, resetCountdown, type RecurringTaskDto } from '@/lib/recurring-tasks';
import { cn } from '@/lib/utils';

const catalog = useCatalogStore();
const recurring = useRecurringStore();
const gamePrefs = useGamePrefsStore();
const ready = computed(() => catalog.loaded && gamePrefs.loaded);
const catalogFailed = computed(() => !catalog.loaded && Boolean(catalog.error));
const now = ref(Date.now());
const gameFilter = ref<string>('all');
const busy = ref<string | null>(null);
const toast = ref<{ kind: 'success' | 'error'; text: string } | null>(null);
let timer: ReturnType<typeof setInterval> | undefined;
let toastTimer: ReturnType<typeof setTimeout> | undefined;

const followedTasks = computed(() => recurring.tasks.filter((task) =>
  gamePrefs.isServerVisible(task.gameServerId, catalog.games)));
const games = computed(() => {
  const ids = [...new Set(followedTasks.value.map((task) => task.gameServerId))];
  return ids.map((id) => ({ id, name: catalog.gameOfServer(id)?.name ?? id }));
});
const visible = computed(() => followedTasks.value
  .filter((task) => gameFilter.value === 'all' || task.gameServerId === gameFilter.value)
  .sort((a, b) => Date.parse(a.nextResetAt) - Date.parse(b.nextResetAt)));
const dueSoon = computed(() => visible.value.filter((task) => Date.parse(task.nextResetAt) - now.value <= 7 * 86_400_000));
const completedCount = computed(() => visible.value.filter((task) => task.completed).length);
function gameName(id: string): string { return catalog.gameOfServer(id)?.name ?? id; }
function showToast(kind: 'success' | 'error', text: string): void {
  toast.value = { kind, text };
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.value = null; }, 4000);
}
async function refresh(): Promise<void> {
  await catalog.load(true);
  if (catalog.loaded) await gamePrefs.ensure(catalog.games, true);
  await recurring.load();
  now.value = Date.now();
}

async function toggle(task: RecurringTaskDto): Promise<void> {
  if (busy.value) return;
  busy.value = task.id;
  try {
    await recurring.setCompleted(task, !task.completed);
    showToast('success', task.completed ? '已取消本期完成' : '已标记本期完成');
  } catch (e) {
    showToast('error', (e as Error).message);
  } finally { busy.value = null; }
}
onMounted(() => {
  void (async () => {
    await catalog.load();
    if (catalog.loaded) await gamePrefs.ensure(catalog.games);
    await recurring.load();
  })();
  timer = setInterval(() => { now.value = Date.now(); }, 60_000);
});
onBeforeUnmount(() => {
  if (timer) clearInterval(timer);
  if (toastTimer) clearTimeout(toastTimer);
});
</script>

<template>
  <div class="space-y-4">
    <div class="flex flex-wrap items-start justify-between gap-3">
      <div class="min-w-0">
        <!-- 页面标题已在 AppShell 顶栏（周期任务），这里不再重复 h2 -->
        <p class="text-2xs font-medium tracking-wider text-primary">周常 / 月常</p>
        <p class="mt-0.5 text-2xs text-muted-foreground">按上海时间 04:00 结算；完成状态已同步到服务端。</p>
      </div>
      <Button variant="outline" size="sm" class="shrink-0" :disabled="recurring.loading" @click="refresh">
        <RefreshCw class="size-3.5" :class="recurring.loading ? 'animate-spin' : ''" /> 刷新
      </Button>
    </div>

    <div class="grid gap-2 sm:grid-cols-3">
      <div class="rounded-xl border border-border bg-card p-3 shadow-soft">
        <p class="text-2xs text-muted-foreground">7 天内重置</p>
        <p class="mt-1 text-xl font-semibold">{{ dueSoon.length }} <span class="text-xs font-normal text-muted-foreground">项</span></p>
      </div>
      <div class="rounded-xl border border-border bg-card p-3 shadow-soft">
        <p class="text-2xs text-muted-foreground">当前列表已完成</p>
        <p class="mt-1 text-xl font-semibold">{{ completedCount }} <span class="text-xs font-normal text-muted-foreground">/ {{ visible.length }}</span></p>
      </div>
      <div class="rounded-xl border border-border bg-card p-3 shadow-soft">
        <p class="text-2xs text-muted-foreground">覆盖游戏</p>
        <p class="mt-1 text-xl font-semibold">{{ games.length }} <span class="text-xs font-normal text-muted-foreground">款</span></p>
      </div>
    </div>

    <p v-if="gamePrefs.remoteReadFailed" class="flex flex-wrap items-center gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-foreground">
      <TriangleAlert class="size-4 shrink-0" /> 关注偏好读取失败，当前按本机缓存/默认范围显示；点「刷新」重试。
    </p>
    <p v-if="catalogFailed" class="flex flex-wrap items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
      <TriangleAlert class="size-4 shrink-0" /> 游戏目录加载失败：{{ catalog.error }}
      <Button variant="outline" size="sm" class="ml-auto h-8" :disabled="catalog.loading" @click="refresh">重试目录</Button>
    </p>
    <p v-if="recurring.error" class="flex flex-wrap items-center gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-foreground">
      <TriangleAlert class="size-4 shrink-0" /> 周期任务加载失败：{{ recurring.error }}
      <Button variant="outline" size="sm" class="ml-auto h-8" :disabled="recurring.loading" @click="refresh">重试</Button>
    </p>
    <div v-if="!catalogFailed && (!ready || recurring.loading) && recurring.tasks.length === 0" class="space-y-2">
      <div v-for="i in 4" :key="i" class="h-20 animate-pulse rounded-xl bg-muted" />
    </div>
    <template v-else>
      <div class="flex flex-wrap gap-1.5">
        <button type="button" :class="cn('rounded-full border px-2.5 py-1 text-2xs', gameFilter === 'all' ? 'border-primary/40 bg-accent text-accent-foreground' : 'border-border text-muted-foreground')" @click="gameFilter = 'all'">全部</button>
        <button v-for="game in games" :key="game.id" type="button" :class="cn('rounded-full border px-2.5 py-1 text-2xs', gameFilter === game.id ? 'border-primary/40 bg-accent text-accent-foreground' : 'border-border text-muted-foreground')" @click="gameFilter = game.id">{{ game.name }}</button>
      </div>

      <section v-if="ready && visible.length === 0" class="rounded-xl border border-dashed border-border px-4 py-10 text-center text-sm text-muted-foreground">
        当前关注范围内暂无周期任务。
      </section>
      <div v-else class="space-y-2">
        <article v-for="task in visible" :key="task.id" class="rounded-xl border bg-card p-3 shadow-soft sm:p-4" :class="task.completed ? 'border-success/30 bg-success/[0.03]' : 'border-border'">
          <div class="flex items-start gap-3">
            <GameIcon :game-id="catalog.gameOfServer(task.gameServerId)?.id ?? task.gameServerId" :name="gameName(task.gameServerId)" :icon-url="catalog.gameOfServer(task.gameServerId)?.iconUrl" :color="catalog.gameOfServer(task.gameServerId)?.color" size="md" />
            <div class="min-w-0 flex-1">
              <div class="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
                <span class="font-medium text-foreground/80">{{ gameName(task.gameServerId) }}</span>
                <Badge variant="muted">{{ task.subtitle }}</Badge>
                <Badge :variant="task.trust === 'official' ? 'success' : 'outline'">{{ task.trust === 'official' ? '官方' : '社区规则' }}</Badge>
                <Badge v-if="task.completed" variant="success">本期已完成</Badge>
              </div>
              <h3 class="mt-1 text-sm font-semibold">{{ task.title }}</h3>
              <p class="mt-1 text-2xs text-muted-foreground">
                {{ task.cadenceLabel }} · 下次 {{ formatResetAt(Date.parse(task.nextResetAt)) }} · <span class="font-medium text-foreground/80">{{ resetCountdown(Date.parse(task.nextResetAt), now) }}</span>
              </p>
              <p v-if="task.note" class="mt-1 text-2xs text-muted-foreground">{{ task.note }}</p>
            </div>
            <button type="button" class="shrink-0 rounded-md p-1.5 transition-colors disabled:opacity-50" :class="task.completed ? 'text-success-foreground' : 'text-muted-foreground hover:text-foreground'" :disabled="busy === task.id" :aria-pressed="task.completed" :aria-label="task.completed ? `取消完成 ${task.title}` : `标记 ${task.title} 本期完成`" @click="toggle(task)">
              <CheckCircle2 v-if="task.completed" class="size-5" />
              <Circle v-else class="size-5" />
            </button>
          </div>
        </article>
        <p class="pt-1 text-2xs text-muted-foreground">完成状态按“任务 + 本期重置时刻”保存到服务端；规则来源为游戏内说明与社区整理。</p>
      </div>
    </template>

    <!-- toast：实底卡片 + 语义色描边/文字（--success-foreground 之前未定义，深色下文字与底色几乎同亮） -->
    <div v-if="toast" role="status" class="fixed bottom-20 left-1/2 z-40 -translate-x-1/2 rounded-lg border px-3 py-2 text-xs shadow-lg backdrop-blur md:bottom-6" :class="toast.kind === 'success' ? 'border-success/40 bg-card/95 text-success-foreground' : 'border-destructive/40 bg-card/95 text-destructive'">{{ toast.text }}</div>
  </div>
</template>
