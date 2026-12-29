<script setup lang="ts">
// 待办页：五态多选筛选 + 桌面表格/移动卡片 + 行内进度动作 + 四态（含筛选后为空）。
// 读写全部走 stores/personal；区服显示名来自 stores/catalog。
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import {
  CheckCircle2, Clock3, RefreshCw, TriangleAlert, X, XCircle,
} from 'lucide-vue-next';
import type { ProgressStatus } from '@gacha-center/shared';
import Button from '@/components/ui/Button.vue';
import EmptyState from '@/components/state/EmptyState.vue';
import ErrorState from '@/components/state/ErrorState.vue';
import LoadingState from '@/components/state/LoadingState.vue';
import TodoFilters from '@/components/todos/TodoFilters.vue';
import TodoTable from '@/components/todos/TodoTable.vue';
import TodoCard from '@/components/todos/TodoCard.vue';
import {
  DEFAULT_TODO_STATUSES, isDefaultFilter, progressLabel, toErrorText,
} from '@/components/todos/todo-meta';
import {
  TODO_GROUP_PAGE_SIZE, groupTodos, nextGroupLimit, sliceGroup, sortTodos, todoBucket, todoRemainingLabel,
} from '@/lib/todo-groups';
import { useCatalogStore } from '@/stores/catalog';
import { usePersonalStore, type TodoItem } from '@/stores/personal';
import { useGamePrefsStore } from '@/stores/game-prefs';

interface ToastMessage { kind: 'success' | 'error'; text: string }

const catalog = useCatalogStore();
const personal = usePersonalStore();
const gamePrefs = useGamePrefsStore();

const selectedStatuses = ref<string[]>([...DEFAULT_TODO_STATUSES]);
const busyId = ref<number | null>(null);
const initialized = ref(false);
const toast = ref<ToastMessage | null>(null);
let toastTimer: ReturnType<typeof setTimeout> | undefined;
let filterTimer: ReturnType<typeof setTimeout> | undefined;

// 待办页也必须遵守关注区服过滤；否则未关注的 hl-jp 等原始行会漏到界面。
const todos = computed(() => gamePrefs.filterEvents(personal.todos, catalog.games));
// 临期优先：24 小时内到期排最前，其次按剩余时间，已结束靠后，未知最后（见 lib/todo-groups）。
const sortedTodos = computed(() => sortTodos(todos.value));
// 分组 + 渐进披露：每组默认只渲染前 TODO_GROUP_PAGE_SIZE 条，「显示更多」按组再加一页。
const groupLimits = ref<Record<string, number>>({});
const groups = computed(() => groupTodos(sortedTodos.value).map((group) =>
  sliceGroup(group, groupLimits.value[group.key] ?? TODO_GROUP_PAGE_SIZE)));
const hiddenTotal = computed(() => groups.value.reduce((sum, group) => sum + group.hiddenCount, 0));

function showMore(key: string): void {
  const group = groups.value.find((item) => item.key === key);
  if (!group) return;
  groupLimits.value = { ...groupLimits.value, [key]: nextGroupLimit(groupLimits.value[key], group.items.length) };
}

function showAll(): void {
  const next: Record<string, number> = {};
  for (const group of groups.value) next[group.key] = group.items.length;
  groupLimits.value = next;
}

// 临期集合与分组口径同源（todoBucket），避免「横幅说 N 项临期、分组里却对不上」。
const urgentTodos = computed(() => sortedTodos.value.filter((item) => todoBucket(item) === 'urgent'));
const urgentIds = computed(() => urgentTodos.value.map((item) => item.id));
const defaultFilter = computed(() => isDefaultFilter(selectedStatuses.value));
const staleCount = computed(() => todos.value.filter((item) => item.stale).length);
const reviewCount = computed(() => todos.value.filter((item) => item.needsReview).length);
const showSkeleton = computed(() => (personal.todosLoading || !initialized.value) && todos.value.length === 0);
const showEmpty = computed(() =>
  initialized.value && !personal.todosLoading && !personal.todosError && todos.value.length === 0);

function serverLabelFor(gameServerId: string): string {
  return catalog.labelOfServer(gameServerId);
}

function showToast(kind: ToastMessage['kind'], text: string): void {
  toast.value = { kind, text };
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.value = null; }, 4500);
}

async function reload(): Promise<void> {
  await personal.loadTodos(selectedStatuses.value);
}

async function refresh(): Promise<void> {
  await Promise.all([catalog.load(true), reload()]);
}

function resetFilter(): void {
  selectedStatuses.value = [...DEFAULT_TODO_STATUSES];
}

async function applyProgress(item: TodoItem, status: ProgressStatus): Promise<void> {
  if (busyId.value !== null) return;
  busyId.value = item.id;
  try {
    await personal.setProgress(item.id, status);
    // 非默认筛选（如包含「已完成」）时重新拉取，让改态后的条目落到正确分组。
    if (!defaultFilter.value) await reload();
    showToast('success', `已标记「${item.title}」为${progressLabel(status)}`);
  } catch (e) {
    showToast('error', toErrorText(e));
  } finally {
    busyId.value = null;
  }
}

async function clearProgress(item: TodoItem): Promise<void> {
  if (busyId.value !== null) return;
  busyId.value = item.id;
  try {
    // store.clearProgress 内部按默认两态刷新；若当前是自定义筛选，再按当前筛选拉一次。
    await personal.clearProgress(item.id);
    if (!defaultFilter.value) await reload();
    showToast('success', `已清除「${item.title}」的个人状态（恢复未开始）`);
  } catch (e) {
    showToast('error', toErrorText(e));
  } finally {
    busyId.value = null;
  }
}

watch(selectedStatuses, () => {
  // 连点 chips 时合并请求，避免旧响应覆盖新筛选结果。
  if (filterTimer) clearTimeout(filterTimer);
  filterTimer = setTimeout(() => {
    void reload();
  }, 120);
});

onMounted(() => {
  void Promise.all([catalog.load(), personal.loadTodos(selectedStatuses.value)])
    .finally(() => { initialized.value = true; });
});
onBeforeUnmount(() => {
  if (toastTimer) clearTimeout(toastTimer);
  if (filterTimer) clearTimeout(filterTimer);
});
</script>

<template>
  <div class="space-y-4">
    <!-- 工具栏：筛选 + 刷新（始终可见，错误态也能重试） -->
    <div class="flex flex-wrap items-start justify-between gap-2">
      <div class="min-w-0 space-y-2">
        <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
          <p class="text-sm font-medium">共 {{ todos.length }} 项</p>
          <span v-if="staleCount" class="text-xs text-warning-foreground">· {{ staleCount }} 条数据可能过期</span>
          <span v-if="reviewCount" class="text-xs text-muted-foreground">· {{ reviewCount }} 条待核对（不参与提醒）</span>
          <button
            v-if="hiddenTotal > 0"
            type="button"
            class="text-xs text-primary underline underline-offset-2"
            @click="showAll"
          >
            已折叠 {{ hiddenTotal }} 条，全部显示
          </button>
        </div>
        <TodoFilters v-model="selectedStatuses" />
        <p class="text-2xs text-muted-foreground">
          24 小时内到期的排在最前；完成/忽略后停止提醒。
        </p>
      </div>
      <Button variant="outline" size="sm" class="h-9 shrink-0" :disabled="personal.todosLoading" @click="refresh">
        <RefreshCw class="size-3.5" :class="personal.todosLoading ? 'animate-spin' : ''" /> 刷新
      </Button>
    </div>

    <section v-if="urgentTodos.length > 0" class="rounded-lg border border-warning/30 bg-warning/10 px-3 py-2">
      <p class="flex items-center gap-1.5 text-xs font-medium text-warning-foreground">
        <Clock3 class="size-4 shrink-0" /> 临期优先：{{ urgentTodos.length }} 项 24 小时内到期，已排在最前
      </p>
      <p class="mt-1 truncate text-2xs text-muted-foreground">
        最近：{{ urgentTodos[0].title }} · {{ todoRemainingLabel(urgentTodos[0]) }}
      </p>
    </section>

    <!-- 刷新失败但仍有上次数据（stale：不删数据，只提示） -->
    <div
      v-if="personal.todosError && todos.length > 0"
      class="flex flex-wrap items-center gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning-foreground"
    >
      <TriangleAlert class="size-4 shrink-0" />
      <span class="min-w-0 break-words">刷新失败：{{ personal.todosError }}（以下为上次成功数据）</span>
      <Button variant="outline" size="sm" class="ml-auto h-9" :disabled="personal.todosLoading" @click="reload">重试</Button>
    </div>
    <p v-if="catalog.error" class="rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning-foreground">
      区服目录加载失败（{{ catalog.error }}），区服名称暂以 ID 显示。
      <button type="button" class="ml-1 underline" @click="catalog.load(true)">重试</button>
    </p>

    <!-- 四态：loading / error / empty（区分「没有待办」与「筛选后为空」）/ 列表 -->
    <LoadingState v-if="showSkeleton" :rows="4" />

    <ErrorState
      v-else-if="personal.todosError && todos.length === 0"
      title="待办加载失败"
      :message="personal.todosError"
      @retry="reload"
    />

    <EmptyState
      v-else-if="showEmpty"
      :title="defaultFilter ? '没有待办' : '筛选后为空'"
      :description="defaultFilter
        ? '当前没有未开始或进行中的事项；可切换上方状态查看已完成 / 已忽略。'
        : '当前筛选条件下没有事项，可放宽筛选或恢复默认（未开始 + 进行中）。'"
    >
      <template #action>
        <Button v-if="!defaultFilter" variant="outline" size="sm" class="h-9" @click="resetFilter">
          恢复默认筛选
        </Button>
        <Button v-else variant="outline" size="sm" class="h-9" @click="reload">
          <RefreshCw class="size-3.5" /> 刷新
        </Button>
      </template>
    </EmptyState>

    <template v-else>
      <!-- 桌面表格（≥1024px：768–1023 的内容区只有 ~508px，6 列表格放不下，改用卡片） -->
      <div class="hidden lg:block">
        <TodoTable
          :groups="groups"
          :server-label-for="serverLabelFor"
          :busy-id="busyId"
          :urgent-ids="urgentIds"
          @progress="applyProgress"
          @clear="clearProgress"
          @expand="showMore"
        />
      </div>

      <!-- 移动端卡片：同样按时间桶分组 + 渐进披露 -->
      <div class="space-y-2 lg:hidden">
        <template v-for="group in groups" :key="group.key">
          <p class="px-1 pt-1 text-xs font-semibold text-muted-foreground">
            {{ group.label }}
            <span class="font-normal">· 共 {{ group.items.length }} 项</span>
          </p>
          <TodoCard
            v-for="item in group.visible"
            :key="item.id"
            :item="item"
            :server-label="serverLabelFor(item.gameServerId)"
            :busy="busyId === item.id"
            :urgent="urgentIds.includes(item.id)"
            @progress="applyProgress(item, $event)"
            @clear="clearProgress(item)"
          />
          <Button
            v-if="group.hiddenCount > 0"
            variant="outline"
            size="sm"
            class="h-9 w-full"
            @click="showMore(group.key)"
          >
            显示更多「{{ group.label }}」（还有 {{ group.hiddenCount }} 条）
          </Button>
        </template>
      </div>
    </template>

    <!-- 轻量 toast（无新依赖）：移动端避开底部导航 -->
    <Teleport to="body">
      <div
        v-if="toast"
        role="status"
        aria-live="polite"
        class="fixed inset-x-4 bottom-20 z-50 mx-auto max-w-md sm:bottom-6 sm:left-auto sm:right-6 sm:mx-0"
      >
        <div
          class="flex items-start gap-2 rounded-md border px-3 py-2 text-xs shadow-lg backdrop-blur"
          :class="toast.kind === 'success'
            ? 'border-success/40 bg-success/10 text-success-foreground'
            : 'border-destructive/40 bg-destructive/10 text-destructive'"
        >
          <component :is="toast.kind === 'success' ? CheckCircle2 : XCircle" class="mt-0.5 size-4 shrink-0" />
          <span class="min-w-0 break-words">{{ toast.text }}</span>
          <button type="button" class="ml-auto shrink-0 rounded p-0.5 hover:bg-black/5" aria-label="关闭提示" @click="toast = null">
            <X class="size-3.5" />
          </button>
        </div>
      </div>
    </Teleport>
  </div>
</template>