<script setup lang="ts">
// 月卡页：列表（到期日/剩余天数阈值配色）+ 新建/编辑 + 续费/历史 + 四态。
// 读写全部走 stores/personal（不直接 fetch）；区服目录来自 stores/catalog。
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { CalendarClock, CheckCircle2, Plus, RefreshCw, TriangleAlert, X, XCircle } from 'lucide-vue-next';
import type { SubscriptionDto } from '@gacha-center/shared';
import Button from '@/components/ui/Button.vue';
import Badge from '@/components/ui/Badge.vue';
import Skeleton from '@/components/ui/Skeleton.vue';
import EmptyState from '@/components/state/EmptyState.vue';
import ErrorState from '@/components/state/ErrorState.vue';
import SubscriptionCard from '@/components/subscriptions/SubscriptionCard.vue';
import SubscriptionFormDialog from '@/components/subscriptions/SubscriptionFormDialog.vue';
import RenewalDialog from '@/components/subscriptions/RenewalDialog.vue';
import {
  daysRemainingText, daysRemainingVariant,
} from '@/components/subscriptions/subscription-meta';
import { useCatalogStore } from '@/stores/catalog';
import { usePersonalStore } from '@/stores/personal';

interface ToastMessage { kind: 'success' | 'error'; text: string }

const catalog = useCatalogStore();
const personal = usePersonalStore();

const createOpen = ref(false);
const editOpen = ref(false);
const editTarget = ref<SubscriptionDto | null>(null);
const renewOpen = ref(false);
const renewTarget = ref<SubscriptionDto | null>(null);
const refreshing = ref(false);
const initialized = ref(false);
const toast = ref<ToastMessage | null>(null);
let toastTimer: ReturnType<typeof setTimeout> | undefined;

const subscriptions = computed(() =>
  [...personal.subscriptions]
    .sort((a, b) => a.daysRemaining - b.daysRemaining || a.expiresOn.localeCompare(b.expiresOn)));
const dueSoon = computed(() =>
  subscriptions.value.filter((item) => item.status === 'active' && item.daysRemaining >= 0 && item.daysRemaining <= 7));
const expiredSubs = computed(() =>
  subscriptions.value.filter((item) => item.daysRemaining < 0 || item.status === 'expired'));
const showSkeleton = computed(() => (personal.subsLoading || !initialized.value) && personal.subscriptions.length === 0);
const showEmpty = computed(() =>
  initialized.value && !personal.subsLoading && !personal.subsError && subscriptions.value.length === 0);

function serverLabel(gameServerId: string): string {
  return catalog.labelOfServer(gameServerId);
}
function colorOf(gameServerId: string): string {
  return catalog.colorOfServer(gameServerId);
}

function showToast(kind: ToastMessage['kind'], text: string): void {
  toast.value = { kind, text };
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.value = null; }, 4500);
}

async function load(forceCatalog = false): Promise<void> {
  await Promise.all([catalog.load(forceCatalog), personal.loadSubscriptions()]);
}
async function refresh(): Promise<void> {
  if (refreshing.value) return;
  refreshing.value = true;
  try {
    await load(true);
  } finally {
    refreshing.value = false;
  }
}

function openCreate(): void {
  createOpen.value = true;
}
function openEdit(subscription: SubscriptionDto): void {
  editTarget.value = subscription;
  editOpen.value = true;
}
function openRenew(subscription: SubscriptionDto): void {
  renewTarget.value = subscription;
  renewOpen.value = true;
}
function onSaved(payload: { mode: 'create' | 'edit'; planName: string }): void {
  showToast('success', payload.mode === 'edit'
    ? `已保存月卡「${payload.planName}」`
    : `已新建月卡「${payload.planName}」`);
}
function onRenewed(payload: { expiresOn: string; daysAdded: number }): void {
  showToast('success', payload.expiresOn
    ? `已续费 ${payload.daysAdded} 天，新到期日 ${payload.expiresOn}`
    : `已续费 ${payload.daysAdded} 天`);
}

onMounted(() => {
  void load().finally(() => { initialized.value = true; });
});
onBeforeUnmount(() => { if (toastTimer) clearTimeout(toastTimer); });
</script>

<template>
  <div class="space-y-4">
    <!-- 工具栏（始终可见：加载/错误态也能新建或刷新） -->
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="min-w-0">
        <p class="text-sm font-medium">
          共 {{ subscriptions.length }} 张月卡
          <span v-if="dueSoon.length" class="text-warning-foreground"> · {{ dueSoon.length }} 张 7 天内到期</span>
        </p>
        <p class="mt-0.5 text-xs text-muted-foreground">
          到期日按游戏本地日记录；续费后自动更新到期日并写入历史。
        </p>
      </div>
      <div class="flex items-center gap-1.5">
        <Button variant="outline" size="sm" class="h-9" :disabled="refreshing || personal.subsLoading" @click="refresh">
          <RefreshCw class="size-3.5" :class="refreshing ? 'animate-spin' : ''" /> 刷新
        </Button>
        <Button size="sm" class="h-9" @click="openCreate">
          <Plus class="size-3.5" /> 新建月卡
        </Button>
      </div>
    </div>

    <!-- 数据源失败但仍有旧数据：显示旧数据 + 提示（stale） -->
    <div
      v-if="personal.subsError && subscriptions.length > 0"
      class="flex flex-wrap items-center gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning-foreground"
    >
      <TriangleAlert class="size-4 shrink-0" />
      <span class="min-w-0 break-words">刷新失败：{{ personal.subsError }}（以下为上次成功数据）</span>
      <Button variant="outline" size="sm" class="ml-auto h-9" :disabled="personal.subsLoading" @click="refresh">重试</Button>
    </div>
    <p v-if="catalog.error" class="rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning-foreground">
      区服目录加载失败（{{ catalog.error }}），区服名称暂以 ID 显示。
      <button type="button" class="ml-1 underline" @click="catalog.load(true)">重试</button>
    </p>

    <!-- 即将到期 / 已过期提示区 -->
    <section v-if="dueSoon.length > 0" class="rounded-lg border border-warning/30 bg-warning/10 p-3">
      <p class="flex items-center gap-1.5 text-xs font-medium text-warning-foreground">
        <CalendarClock class="size-4 shrink-0" /> 即将到期：{{ dueSoon.length }} 张月卡将在 7 天内到期，记得续费
      </p>
      <ul class="mt-2 flex flex-wrap gap-1.5">
        <li
          v-for="item in dueSoon"
          :key="item.id"
          class="inline-flex max-w-full items-center gap-1.5 rounded-md border border-warning/25 bg-card px-2 py-1 text-xs"
        >
          <span class="truncate font-medium">{{ item.planName }}</span>
          <span class="truncate text-muted-foreground">{{ serverLabel(item.gameServerId) }} · {{ item.expiresOn }}</span>
          <Badge :variant="daysRemainingVariant(item.daysRemaining)">{{ daysRemainingText(item.daysRemaining) }}</Badge>
        </li>
      </ul>
    </section>

    <section v-if="expiredSubs.length > 0" class="rounded-lg border border-destructive/30 bg-destructive/5 p-3">
      <p class="flex items-center gap-1.5 text-xs font-medium text-destructive">
        <TriangleAlert class="size-4 shrink-0" /> 已过期：{{ expiredSubs.length }} 张月卡需要处理（编辑到期日或续费）
      </p>
      <ul class="mt-2 flex flex-wrap gap-1.5">
        <li
          v-for="item in expiredSubs"
          :key="item.id"
          class="inline-flex max-w-full items-center gap-1.5 rounded-md border border-destructive/20 bg-card px-2 py-1 text-xs"
        >
          <span class="truncate font-medium">{{ item.planName }}</span>
          <span class="truncate text-muted-foreground">{{ serverLabel(item.gameServerId) }}</span>
          <Badge variant="destructive">{{ daysRemainingText(item.daysRemaining) }}</Badge>
        </li>
      </ul>
    </section>

    <!-- 四态：loading / error / empty / 列表 -->
    <div v-if="showSkeleton" class="grid gap-3 md:grid-cols-2" role="status" aria-label="月卡加载中">
      <div v-for="i in 2" :key="i" class="rounded-lg border border-border bg-card p-4 shadow-soft">
        <Skeleton class="mb-2 h-4 w-1/2" />
        <Skeleton class="mb-2 h-6 w-2/3" />
        <Skeleton class="mb-3 h-3 w-1/2" />
        <div class="flex gap-2">
          <Skeleton class="h-9 w-20" />
          <Skeleton class="h-9 w-20" />
        </div>
      </div>
    </div>

    <ErrorState
      v-else-if="personal.subsError && subscriptions.length === 0"
      title="月卡加载失败"
      :message="personal.subsError"
      @retry="load(true)"
    />

    <EmptyState
      v-else-if="showEmpty"
      title="还没有月卡"
      description="记录月卡的到期日，到期前按区服插件默认（可在表单里修改）提前提醒；每次续费都会留下可追溯的历史。"
    >
      <template #action>
        <Button size="sm" class="h-9" @click="openCreate">
          <Plus class="size-3.5" /> 新建第一张月卡
        </Button>
      </template>
    </EmptyState>

    <div v-else class="grid gap-3 md:grid-cols-2">
      <SubscriptionCard
        v-for="item in subscriptions"
        :key="item.id"
        :subscription="item"
        :server-label="serverLabel(item.gameServerId)"
        :color="colorOf(item.gameServerId)"
        @edit="openEdit"
        @renew="openRenew"
      />
    </div>

    <!-- 新建 / 编辑 -->
    <SubscriptionFormDialog v-model:open="createOpen" mode="create" @saved="onSaved" />
    <SubscriptionFormDialog
      v-if="editTarget"
      v-model:open="editOpen"
      mode="edit"
      :subscription="editTarget"
      @saved="onSaved"
    />
    <RenewalDialog
      v-if="renewTarget"
      v-model:open="renewOpen"
      :subscription="renewTarget"
      @renewed="onRenewed"
    />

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
