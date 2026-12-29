<script setup lang="ts">
// 候选核对/历史页（M3.2）：状态 tab + 搜索 + 时间范围；手机优先对照“正式值 / 确认后值 / 证据”。
import { computed, onMounted, ref, watch } from 'vue';
import { CheckCircle2, ClipboardCheck, ExternalLink, RefreshCw, XCircle } from 'lucide-vue-next';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import type { CandidateDto } from '@gacha-center/shared';
import Badge from '@/components/ui/Badge.vue';
import Button from '@/components/ui/Button.vue';
import Select from '@/components/ui/Select.vue';
import EmptyState from '@/components/state/EmptyState.vue';
import ErrorState from '@/components/state/ErrorState.vue';
import LoadingState from '@/components/state/LoadingState.vue';
import GameIcon from '@/components/game/GameIcon.vue';
import CandidateComparison from '@/components/candidates/CandidateComparison.vue';
import CandidateEvidence from '@/components/candidates/CandidateEvidence.vue';
import CandidateHistoryComparison from '@/components/candidates/CandidateHistoryComparison.vue';
import { candidateCalendarLink } from '@/lib/candidate-review';
import { candidateSummary } from '@/lib/candidate-summary';
import { KIND_META } from '@/components/calendar/eventMeta';
import { useCatalogStore } from '@/stores/catalog';
import { useCandidatesStore } from '@/stores/candidates';
import {
  CANDIDATE_TABS, candidateStatusLabel, candidateTabLabel, filterCandidates, isCandidateTab,
  type CandidateTab,
} from '@/lib/candidate-history';
import { api } from '@/api/client';

const route = useRoute();
const router = useRouter();
const catalog = useCatalogStore();
const candidatesStore = useCandidatesStore();
const initialStatus: CandidateTab = isCandidateTab(route.query.status) ? route.query.status : 'pending';
const activeStatus = ref<CandidateTab>(initialStatus);
const search = ref('');
const range = ref<'all' | '7' | '30'>('all');
const rangeOptions = [
  { value: 'all', label: '全部时间' },
  { value: '7', label: '近 7 天' },
  { value: '30', label: '近 30 天' },
];
const items = ref<CandidateDto[]>([]);
// 接口有 limit 上限：total 是真实总数，hasMore 表示列表被截断（标题不能让人以为「就这么多」）。
const total = ref(0);
const hasMore = ref(false);
const loading = ref(false);
const error = ref<string | null>(null);
const busyId = ref<number | null>(null);
const notes = ref<Record<number, string>>({});
const lastReviewed = ref<'accepted' | 'rejected' | null>(null);
const toast = ref<{ kind: 'success' | 'error'; text: string } | null>(null);

let requestSeq = 0;
const filtered = computed(() => filterCandidates(items.value, {
  status: activeStatus.value,
  query: search.value,
  days: range.value === 'all' ? null : Number(range.value),
}));
const isPendingTab = computed(() => activeStatus.value === 'pending');
const emptyTitle = computed(() => {
  if (items.value.length > 0 && filtered.value.length === 0) return '没有符合筛选的候选';
  return activeStatus.value === 'pending' ? '没有候选待审' : `没有${candidateTabLabel(activeStatus.value)}记录`;
});

function gameOf(serverId: string) {
  return catalog.gameOfServer(serverId);
}
function gameLabel(serverId: string): string {
  return catalog.games.length ? catalog.labelOfServer(serverId) : serverId;
}

function fmt(iso: string | null): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  });
}

async function load(): Promise<void> {
  const seq = ++requestSeq;
  loading.value = true;
  error.value = null;
  try {
    const res = await api.eventCandidates(activeStatus.value);
    // 迟到的旧 tab 响应不得覆盖当前 tab（快速切换时 URL 已变）。
    if (seq !== requestSeq) return;
    items.value = res.items;
    total.value = res.total;
    hasMore.value = res.hasMore;
  } catch (e) {
    if (seq !== requestSeq) return;
    error.value = (e as Error).message;
  } finally {
    if (seq === requestSeq) loading.value = false;
  }
}

function selectStatus(tab: CandidateTab): void {
  if (tab === activeStatus.value) return;
  activeStatus.value = tab;
  items.value = [];
  search.value = '';
  range.value = 'all';
  lastReviewed.value = null;
  const query = { ...route.query };
  if (tab === 'pending') delete query.status;
  else query.status = tab;
  void router.replace({ query });
  void load();
}

async function review(item: CandidateDto, action: 'confirm' | 'reject'): Promise<void> {
  if (busyId.value !== null) return;
  busyId.value = item.id;
  const note = notes.value[item.id]?.trim() || undefined;
  try {
    if (action === 'confirm') {
      if (item.targetEvent && !item.targetEvent.version) throw new Error('缺少目标事件版本，请刷新后重试');
      await api.confirmCandidate(item.id, item.targetEvent?.version, note);
    } else {
      await api.rejectCandidate(item.id, note);
    }
    lastReviewed.value = action === 'confirm' ? 'accepted' : 'rejected';
    toast.value = {
      kind: 'success',
      text: action === 'confirm'
        ? (item.targetEvent ? `已确认候选 #${item.id}，正式排期已更新` : `已确认候选 #${item.id}，已创建正式排期`)
        : `已驳回候选 #${item.id}`,
    };
    delete notes.value[item.id];
    await load();
    // 审核成功后刷新侧栏 / 总览共用的待审计数，否则徽标会停在旧值。
    void candidatesStore.loadPending();
  } catch (e) {
    toast.value = { kind: 'error', text: (e as Error).message };
  } finally {
    busyId.value = null;
  }
}

onMounted(() => { void catalog.load(); void load(); });

watch(() => route.query.status, (value) => {
  const next: CandidateTab = isCandidateTab(value) ? value : 'pending';
  if (next === activeStatus.value) return;
  activeStatus.value = next;
  items.value = [];
  search.value = '';
  range.value = 'all';
  void load();
});
</script>

<template>
  <div class="space-y-4">
    <div class="flex flex-wrap items-start justify-between gap-2">
      <div class="min-w-0">
        <h2 class="flex items-center gap-1.5 text-sm font-semibold sm:text-base">
          <ClipboardCheck class="size-4 text-primary" /> {{ candidateTabLabel(activeStatus) }}候选 · {{ filtered.length }}
          <span v-if="filtered.length !== items.length" class="text-xs font-normal text-muted-foreground">/ {{ items.length }}</span>
          <span v-if="hasMore" class="text-xs font-normal text-muted-foreground">（共 {{ total }} 条，仅显示最近 {{ items.length }} 条）</span>
        </h2>
        <p class="mt-0.5 hidden text-xs text-muted-foreground sm:block">
          {{ isPendingTab ? '先看变化摘要，再核对来源与完整对照；确认会原子更新/创建正式排期。' : '审核历史：可回查确认/驳回记录、审核备注，并跳转正式排期。' }}
        </p>
      </div>
      <Button variant="outline" size="sm" :disabled="loading" @click="load">
        <RefreshCw class="size-4" :class="loading ? 'animate-spin' : ''" /> 刷新
      </Button>
    </div>

    <div role="tablist" aria-label="候选状态" class="flex gap-1 overflow-x-auto rounded-lg border border-border bg-muted/30 p-1">
      <button
        v-for="tab in CANDIDATE_TABS"
        :key="tab.value"
        role="tab"
        :aria-selected="activeStatus === tab.value"
        :class="[
          'shrink-0 rounded-md px-3 py-1.5 text-xs font-medium transition-colors',
          activeStatus === tab.value ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground',
        ]"
        @click="selectStatus(tab.value)"
      >
        {{ tab.label }}
      </button>
    </div>

    <div v-if="toast" :class="toast.kind === 'success' ? 'border-success/30 bg-success/10 text-success-foreground' : 'border-destructive/30 bg-destructive/10 text-destructive'" class="rounded-lg border px-3 py-2 text-xs">
      {{ toast.text }}
      <RouterLink
        v-if="lastReviewed"
        :to="{ path: '/candidates', query: { status: lastReviewed } }"
        class="ml-2 underline underline-offset-2"
      >
        查看{{ candidateTabLabel(lastReviewed) }}记录
      </RouterLink>
    </div>

    <div class="flex flex-col gap-2 sm:flex-row sm:items-center">
      <input
        v-model="search"
        class="h-9 min-w-0 flex-1 rounded-md border border-input bg-background px-2.5 text-xs"
        placeholder="搜索标题 / 区服 / 来源 / 审核备注"
        aria-label="搜索候选"
      />
      <div class="flex items-center gap-2">
        <Select v-model="range" :options="rangeOptions" class="w-28 shrink-0 text-xs" aria-label="审核时间范围" />
        <span class="shrink-0 text-2xs text-muted-foreground">按{{ isPendingTab ? '提交' : '审核' }}时间 · 最近 100 条</span>
      </div>
    </div>

    <LoadingState v-if="loading && items.length === 0" />
    <ErrorState v-else-if="error" :message="error" @retry="load" />
    <EmptyState v-else-if="filtered.length === 0" :title="emptyTitle" :description="items.length > 0 ? '调整搜索词或时间范围。' : 'Agent 提交候选后会出现在这里；确认/驳回后可切换到历史 tab 回查。'" />

    <div v-else class="space-y-3">
      <article v-for="item in filtered" :key="item.id" class="rounded-xl border border-border bg-card p-3 shadow-sm sm:p-4">
        <div class="flex flex-wrap items-start justify-between gap-2">
          <div class="min-w-0 flex-1">
            <div class="flex flex-wrap items-center gap-1.5">
              <Badge :variant="item.status === 'accepted' ? 'success' : item.status === 'rejected' ? 'destructive' : item.targetEvent ? 'warning' : 'success'">
                {{ item.status === 'pending' ? (item.targetEvent ? '改期建议' : '新活动') : candidateStatusLabel(item.status) }}
              </Badge>
              <Badge variant="muted">#{{ item.id }}</Badge>
              <span class="inline-flex min-w-0 items-center gap-1 text-2xs text-muted-foreground">
                <GameIcon
                  :game-id="gameOf(item.gameServerId)?.id ?? item.gameServerId"
                  :name="gameLabel(item.gameServerId)"
                  :icon-url="gameOf(item.gameServerId)?.iconUrl"
                  :color="gameOf(item.gameServerId)?.color"
                  size="xs"
                />
                <span class="truncate">{{ gameLabel(item.gameServerId) }} · {{ KIND_META[item.kind].label }}</span>
              </span>
            </div>
            <h3 class="mt-1 break-words text-sm font-semibold sm:text-base">{{ item.title }}</h3>
            <p class="mt-0.5 text-2xs text-muted-foreground">
              提交 {{ fmt(item.createdAt) }} · {{ item.sourceLabel }}
              <template v-if="item.status !== 'pending'">
                · 审核 {{ item.reviewedBy ?? '—' }} {{ fmt(item.reviewedAt) }}
              </template>
            </p>
            <p v-if="item.reviewNote" class="mt-1 rounded-md bg-muted/40 px-2 py-1 text-2xs text-muted-foreground">
              审核备注：{{ item.reviewNote }}
            </p>
          </div>
          <RouterLink
            v-if="item.targetEvent"
            :to="candidateCalendarLink(item)"
            class="inline-flex shrink-0 items-center gap-1 rounded-md border border-border px-2 py-1 text-2xs text-primary hover:bg-muted"
          >
            在日历查看 <ExternalLink class="size-3" />
          </RouterLink>
        </div>

        <p
          class="mt-2 rounded-md border px-2.5 py-1.5 text-xs leading-snug"
          :class="candidateSummary(item).tone === 'change' || candidateSummary(item).tone === 'new'
            ? 'border-primary/20 bg-primary/5 text-primary'
            : 'border-border/60 bg-muted/30 text-muted-foreground'"
        >
          {{ candidateSummary(item).text }}
        </p>
        <CandidateEvidence :candidate="item" />
        <p class="mt-2.5 text-2xs font-medium uppercase tracking-wide text-muted-foreground">完整对照</p>
        <div class="mt-1">
          <CandidateComparison v-if="item.status === 'pending'" :candidate="item" :target="item.targetEvent" />
          <CandidateHistoryComparison v-else :candidate="item" :target="item.targetEvent" />
        </div>

        <div v-if="item.status === 'pending'" class="mt-2.5 flex flex-col gap-2 sm:flex-row sm:items-center">
          <input
            v-model="notes[item.id]"
            class="h-9 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-xs"
            placeholder="审核备注（可选，确认/驳回都会记录）"
            :aria-label="`候选 #${item.id} 审核备注`"
          />
          <div class="grid grid-cols-2 gap-2 sm:flex">
            <Button size="sm" :disabled="busyId !== null" @click="review(item, 'confirm')">
              <CheckCircle2 class="size-4" /> {{ item.targetEvent ? '确认改期' : '确认新建' }}
            </Button>
            <Button variant="outline" size="sm" :disabled="busyId !== null" @click="review(item, 'reject')">
              <XCircle class="size-4" /> 驳回
            </Button>
          </div>
        </div>
        <p v-else class="mt-2.5 rounded-md border border-border/60 bg-muted/20 px-2.5 py-1.5 text-2xs text-muted-foreground">
          {{ item.status === 'accepted' ? '已写入正式排期；如需改动请提交新的候选。' : '已驳回，正式排期未改动。' }}
        </p>
      </article>
    </div>
  </div>
</template>
