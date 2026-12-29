<script setup lang="ts">
// 桌面端待办表格（≥1024px）：区服 / 事项 / 剩余 / 起止 / 状态 / 操作。
// 按时间桶分组（组头行）+ 每组默认只渲染前 N 条（渐进披露），表头吸顶在 AppShell 顶栏之下。
import type { ProgressStatus } from '@gacha-center/shared';
import Badge from '@/components/ui/Badge.vue';
import Button from '@/components/ui/Button.vue';
import KindBadge from '@/components/state/KindBadge.vue';
import ReviewBadge from '@/components/state/ReviewBadge.vue';
import StaleBadge from '@/components/state/StaleBadge.vue';
import TodoActionButtons from './TodoActionButtons.vue';
import { progressLabel, progressVariant, remainingClass } from './todo-meta';
import { todoRemainingLabel, type TodoGroupSlice } from '@/lib/todo-groups';
import type { TodoItem } from '@/stores/personal';
import { eventTimeText } from '@/lib/utils';

// AppShell 顶栏是 sticky top-0（h1 28px / 图标按钮 36px + py-2.5 + 边框 ≈ 57px），表头吸在它下面。
const STICKY_TOP = 'top-[57px]';

withDefaults(defineProps<{
  groups: TodoGroupSlice<TodoItem>[];
  serverLabelFor: (gameServerId: string) => string;
  busyId: number | null;
  urgentIds?: number[];
}>(), { urgentIds: () => [] });
const emit = defineEmits<{
  progress: [item: TodoItem, status: ProgressStatus];
  clear: [item: TodoItem];
  expand: [key: string];
}>();
</script>

<template>
  <!-- overflow-x-clip：不产生滚动容器（否则 sticky 表头失效），同时兜住极端窄屏的溢出 -->
  <div class="overflow-x-clip rounded-lg border border-border bg-card">
    <table class="w-full text-sm">
      <thead>
        <tr class="text-left text-xs text-muted-foreground">
          <th :class="['sticky z-10 border-b border-border bg-card px-3 py-2 font-medium', STICKY_TOP]">游戏 · 区服</th>
          <th :class="['sticky z-10 border-b border-border bg-card px-3 py-2 font-medium', STICKY_TOP]">事项</th>
          <th :class="['sticky z-10 border-b border-border bg-card px-3 py-2 font-medium', STICKY_TOP]">剩余</th>
          <!-- 起止时间在 <1280px 隐藏（6 列会把标题列挤到 ~90px）；剩余时间列始终保留 -->
          <th :class="['sticky z-10 hidden border-b border-border bg-card px-3 py-2 font-medium xl:table-cell', STICKY_TOP]">起止</th>
          <th :class="['sticky z-10 border-b border-border bg-card px-3 py-2 font-medium', STICKY_TOP]">状态</th>
          <th :class="['sticky z-10 border-b border-border bg-card px-3 py-2 text-right font-medium', STICKY_TOP]">操作</th>
        </tr>
      </thead>
      <tbody>
        <template v-for="group in groups" :key="group.key">
          <tr class="bg-muted/50">
            <th colspan="6" scope="colgroup" class="px-3 py-1.5 text-left">
              <div class="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <span class="text-xs font-semibold text-foreground">{{ group.label }}</span>
                <span class="text-2xs font-normal text-muted-foreground">共 {{ group.items.length }} 项</span>
                <span v-if="group.hint" class="text-2xs font-normal text-muted-foreground">· {{ group.hint }}</span>
                <span v-if="group.hiddenCount > 0" class="text-2xs font-normal text-muted-foreground">
                  · 已显示 {{ group.visible.length }} 条
                </span>
              </div>
            </th>
          </tr>
          <tr
            v-for="item in group.visible"
            :key="item.id"
            :class="['border-b border-border/60 align-top transition-colors hover:bg-muted/50', urgentIds.includes(item.id) ? 'bg-warning/[0.03]' : '']"
          >
            <td class="px-3 py-2 text-xs whitespace-nowrap text-muted-foreground">{{ serverLabelFor(item.gameServerId) }}</td>
            <td class="max-w-[26rem] px-3 py-2">
              <div class="flex flex-wrap items-center gap-1.5">
                <KindBadge :kind="item.kind" />
                <StaleBadge v-if="item.stale" />
                <ReviewBadge v-if="item.needsReview" />
              </div>
              <p class="mt-1 break-words font-medium">{{ item.title }}</p>
              <p v-if="item.progress?.note" class="mt-0.5 line-clamp-1 break-words text-xs text-muted-foreground">
                备注：{{ item.progress.note }}
              </p>
            </td>
            <td class="px-3 py-2 text-xs whitespace-nowrap font-medium" :class="remainingClass(item.endsConfidence === 'exact' ? item.remainingMinutes : null)">
              {{ todoRemainingLabel(item) }}
            </td>
            <td class="hidden px-3 py-2 text-xs whitespace-nowrap text-muted-foreground xl:table-cell">
              {{ eventTimeText(item.startsAt, item.endsAt, item.startsConfidence, item.endsConfidence) }}
            </td>
            <td class="px-3 py-2">
              <Badge :variant="progressVariant(item.progress?.status)">{{ progressLabel(item.progress?.status) }}</Badge>
            </td>
            <td class="px-3 py-2 text-right">
              <!-- 窄屏只留图标（按钮仍有 aria-label / title），宽屏补上文字 -->
              <TodoActionButtons
                class="justify-end"
                label-class="hidden xl:inline"
                :item="item"
                :busy="busyId === item.id"
                @progress="emit('progress', item, $event)"
                @clear="emit('clear', item)"
              />
            </td>
          </tr>
          <tr v-if="group.hiddenCount > 0" class="border-b border-border/60">
            <td colspan="6" class="px-3 py-2 text-center">
              <Button variant="outline" size="sm" class="h-9" @click="emit('expand', group.key)">
                显示更多「{{ group.label }}」（还有 {{ group.hiddenCount }} 条）
              </Button>
            </td>
          </tr>
        </template>
      </tbody>
    </table>
  </div>
</template>
