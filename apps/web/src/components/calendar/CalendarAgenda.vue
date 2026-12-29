<script setup lang="ts">
// 周议程 / 按活动聚合列表：不再用 FullCalendar 的 timeGrid/list 逐日重复长活动。
import { computed, ref } from 'vue';
import type { EventDto } from '@gacha-center/shared';
import GameIcon from '@/components/game/GameIcon.vue';
import Badge from '@/components/ui/Badge.vue';
import Card from '@/components/ui/Card.vue';
import { KIND_META } from './eventMeta';
import { useCatalogStore } from '@/stores/catalog';
import { eventTimeText, remainingText } from '@/lib/utils';
import { agendaDayKey, agendaWeekStart } from '@/lib/calendar-agenda';

const props = defineProps<{
  items: EventDto[];
  mode: 'week' | 'list';
  anchor: number;
}>();
const emit = defineEmits<{ open: [eventId: number] }>();
const catalog = useCatalogStore();
const expanded = ref<Set<string>>(new Set());
const persistentExpanded = ref(false);
const persistentShown = computed(() => persistentExpanded.value ? persistent.value : persistent.value.slice(0, 6));

const dayKey = agendaDayKey;
function dayStart(key: string): number { return Date.parse(`${key}T00:00:00+08:00`); }
function fmtDay(key: string): string {
  return new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', weekday: 'short' }).format(new Date(dayStart(key)));
}
function fmtFull(ms: number): string {
  return new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}
const weekStart = computed(() => agendaWeekStart(props.anchor));
const weekEnd = computed(() => weekStart.value + 7 * 86_400_000);
const weekDays = computed(() => Array.from({ length: 7 }, (_, i) => {
  const ms = weekStart.value + i * 86_400_000;
  return { key: dayKey(ms), label: fmtDay(dayKey(ms)) };
}));
function startOf(e: EventDto): number {
  const v = e.startsAt ?? e.endsAt;
  return v ? Date.parse(v) : Number.NaN;
}
function endOf(e: EventDto): number {
  const v = e.endsAt ?? e.startsAt;
  return v ? Date.parse(v) : Number.NaN;
}
const weekItems = computed(() => props.items
  .filter((e) => { const s = startOf(e); const en = endOf(e); return Number.isFinite(s) && Number.isFinite(en) && s < weekEnd.value && en > weekStart.value; })
  .sort((a, b) => startOf(a) - startOf(b)));
const persistent = computed(() => weekItems.value.filter((e) => startOf(e) < weekStart.value));
const dayGroups = computed(() => weekDays.value.map((day) => ({
  ...day,
  items: weekItems.value.filter((e) => !persistent.value.includes(e) && dayKey(startOf(e)) === day.key),
})).filter((day) => day.items.length > 0));
const listGroups = computed(() => {
  const groups = new Map<string, EventDto[]>();
  for (const e of [...props.items].sort((a, b) => startOf(a) - startOf(b))) {
    const s = startOf(e);
    if (!Number.isFinite(s)) continue;
    const key = dayKey(s);
    const list = groups.get(key) ?? [];
    list.push(e);
    groups.set(key, list);
  }
  return [...groups.entries()].map(([key, items]) => ({ key, label: fmtDay(key), items }));
});
function visibleItems(items: EventDto[], key: string): EventDto[] {
  return expanded.value.has(key) ? items : items.slice(0, 3);
}
function toggle(key: string): void {
  const next = new Set(expanded.value);
  if (next.has(key)) next.delete(key); else next.add(key);
  expanded.value = next;
}
function label(e: EventDto): string { return catalog.labelOfServer(e.gameServerId); }
function kind(e: EventDto): string { return KIND_META[e.kind]?.label ?? e.kind; }
function time(e: EventDto): string { return eventTimeText(e.startsAt, e.endsAt, e.startsConfidence, e.endsConfidence); }
/** 「剩余 N 天」单独成段（模板里包成 whitespace-nowrap），窄屏下不拆成两行。 */
function remaining(e: EventDto): string {
  return e.endsConfidence === 'exact' && e.remainingMinutes != null ? `剩余 ${remainingText(e.remainingMinutes)}` : '';
}
</script>

<template>
  <!-- 容器统一成 Card 观感（border + bg-card + shadow-soft）；圆角保持 rounded-xl。 -->
  <Card class="overflow-hidden rounded-xl" role="region" aria-label="日历议程">
    <!-- 区间标题与条数由外层日历头给出，这里只留说明文字（周模式补一个与列表一致的本周条数）。 -->
    <header class="border-b border-border/60 px-3 py-2">
      <p class="text-2xs text-muted-foreground">
        {{ mode === 'week' ? `按天列关键事件；长活动只出现一次 · 本周 ${weekItems.length} 项` : '同一活动只显示一次，不按天重复' }}
      </p>
    </header>

    <div v-if="items.length === 0" class="px-3 py-8 text-center text-xs text-muted-foreground">当前筛选下没有排期。</div>

    <template v-else-if="mode === 'week'">
      <div v-if="persistent.length" class="border-b border-border/60 bg-muted/20 px-3 py-2">
        <p class="text-2xs font-medium text-muted-foreground">本周持续（{{ persistent.length }}）</p>
        <div class="mt-1 flex flex-wrap gap-1.5">
          <button v-for="e in persistentShown" :key="e.id" type="button" class="inline-flex min-w-0 max-w-full items-center gap-1 rounded-full border border-border px-2 py-1 text-2xs hover:bg-accent" @click="emit('open', e.id)">
            <GameIcon :game-id="catalog.gameOfServer(e.gameServerId)?.id ?? e.gameServerId" :name="label(e)" :icon-url="catalog.gameOfServer(e.gameServerId)?.iconUrl" :color="catalog.gameOfServer(e.gameServerId)?.color" size="xs" />
            <span class="truncate">{{ e.title }}</span>
            <span class="shrink-0 text-muted-foreground">{{ fmtFull(startOf(e)) }}–{{ fmtFull(endOf(e)) }}</span>
          </button>
          <button v-if="persistent.length > 6" type="button" class="rounded-full border border-border px-2 py-1 text-2xs text-primary hover:bg-accent" @click="persistentExpanded = !persistentExpanded">
            {{ persistentExpanded ? '收起' : `另外 ${persistent.length - 6} 项` }}
          </button>
        </div>
      </div>
      <div class="divide-y divide-border/60">
        <section v-for="day in dayGroups" :key="day.key" class="px-3 py-2">
          <h4 class="text-xs font-medium text-muted-foreground">{{ day.label }}</h4>
          <div class="mt-1.5 space-y-1">
            <button v-for="e in visibleItems(day.items, day.key)" :key="e.id" type="button" class="flex w-full min-w-0 items-start gap-2 rounded-md px-1.5 py-1 text-left hover:bg-muted/40" @click="emit('open', e.id)">
              <GameIcon :game-id="catalog.gameOfServer(e.gameServerId)?.id ?? e.gameServerId" :name="label(e)" :icon-url="catalog.gameOfServer(e.gameServerId)?.iconUrl" :color="catalog.gameOfServer(e.gameServerId)?.color" size="xs" />
              <span class="min-w-0 flex-1">
                <span class="flex flex-wrap items-center gap-1"><Badge variant="muted">{{ kind(e) }}</Badge><span class="truncate text-xs font-medium">{{ e.title }}</span></span>
                <span class="mt-0.5 block text-2xs text-muted-foreground">{{ label(e) }} · {{ time(e) }}<template v-if="remaining(e)"> · <span class="whitespace-nowrap">{{ remaining(e) }}</span></template></span>
              </span>
            </button>
            <button v-if="day.items.length > 3 && !expanded.has(day.key)" type="button" class="text-2xs text-primary hover:underline" @click="toggle(day.key)">另外 {{ day.items.length - 3 }} 项</button>
            <button v-else-if="expanded.has(day.key)" type="button" class="text-2xs text-muted-foreground hover:underline" @click="toggle(day.key)">收起</button>
          </div>
        </section>
      </div>
    </template>

    <div v-else class="divide-y divide-border/60">
      <section v-for="group in listGroups" :key="group.key" class="px-3 py-2">
        <h4 class="text-xs font-medium text-muted-foreground">{{ group.label }}</h4>
        <div class="mt-1.5 space-y-1">
          <button v-for="e in group.items" :key="e.id" type="button" class="flex w-full min-w-0 items-start gap-2 rounded-md px-1.5 py-1 text-left hover:bg-muted/40" @click="emit('open', e.id)">
            <GameIcon :game-id="catalog.gameOfServer(e.gameServerId)?.id ?? e.gameServerId" :name="label(e)" :icon-url="catalog.gameOfServer(e.gameServerId)?.iconUrl" :color="catalog.gameOfServer(e.gameServerId)?.color" size="xs" />
            <span class="min-w-0 flex-1">
              <span class="flex flex-wrap items-center gap-1"><Badge variant="muted">{{ kind(e) }}</Badge><span class="truncate text-xs font-medium">{{ e.title }}</span></span>
              <span class="mt-0.5 block text-2xs text-muted-foreground">{{ label(e) }} · {{ time(e) }}<template v-if="remaining(e)"> · <span class="whitespace-nowrap">{{ remaining(e) }}</span></template></span>
            </span>
          </button>
        </div>
      </section>
    </div>
  </Card>
</template>
