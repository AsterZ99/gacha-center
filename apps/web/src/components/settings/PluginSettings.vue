<script setup lang="ts">
// 游戏来源与外观（P3）：按插件声明生成主题 / 来源开关 / 规则预设控件。
//
// 主题覆盖与规则文本配置是**本机外观偏好**（localStorage：theme-overrides / plugin-config）；
// 区服来源开关改为**服务端偏好**（`gamePrefs.sourceToggles`，随 `PUT /api/v1/preferences` 保存），
// 并参与服务端采集过滤（`syncAll.enabledSourceKeys`）。
import { computed, onMounted, ref } from 'vue';
import { ChevronRight, Palette, RotateCcw, Search } from 'lucide-vue-next';
import Card from '@/components/ui/Card.vue';
import CardHeader from '@/components/ui/CardHeader.vue';
import CardTitle from '@/components/ui/CardTitle.vue';
import CardDescription from '@/components/ui/CardDescription.vue';
import CardContent from '@/components/ui/CardContent.vue';
import Input from '@/components/ui/Input.vue';
import Label from '@/components/ui/Label.vue';
import Badge from '@/components/ui/Badge.vue';
import Button from '@/components/ui/Button.vue';
import Select from '@/components/ui/Select.vue';
import Separator from '@/components/ui/Separator.vue';
import GameIcon from '@/components/game/GameIcon.vue';
import LoadingState from '@/components/state/LoadingState.vue';
import ErrorState from '@/components/state/ErrorState.vue';
import EmptyState from '@/components/state/EmptyState.vue';
import { api, ApiError } from '@/api/client';
import { useCatalogStore } from '@/stores/catalog';
import { useGamePrefsStore } from '@/stores/game-prefs';
import { resolveTheme, effectiveScope, type EffectiveTheme, type ScopeServer } from '@/lib/plugin-theme';
import { isSourceEnabled } from '@/lib/source-toggle';
import { collapseVisibleKeys, expandVisibleKeys } from '@/lib/plugin-settings-view';
import {
  THEME_OVERRIDES_KEY,
  clearThemeOverride,
  readPluginConfigValues,
  readThemeOverrides,
  setThemeOverride,
  writePluginConfigValues,
  writeThemeOverrides,
  type PluginConfigValueMap,
  type ThemeOverrideMap,
} from '@/lib/theme-overrides';
import {
  filterPluginViews,
  hasPluginCustomization,
  pluginViewKey,
  visibleSourceCount,
  type PluginFilterMode,
} from '@/lib/plugin-settings-view';
import type {
  PluginConfigFieldDto,
  PluginEntryDto,
  PluginMonthlyCardDto,
  PluginRecurringTaskDto,
  PluginsResponse,
  PluginSourceDto,
  PluginThemeDto,
} from '@gacha-center/shared';

const catalog = useCatalogStore();
const gamePrefs = useGamePrefsStore();

const plugins = ref<PluginsResponse | null>(null);
const loading = ref(false);
const error = ref<string | null>(null);
const savedAt = ref<string | null>(null);

// 折叠状态按行 key（`${pluginId}:${gameId}`）保存；过滤结果变化时**不**自动展开/收起。
const expandedKeys = ref<Set<string>>(new Set());
const filterQuery = ref('');
const filterMode = ref<PluginFilterMode>('all');
const FILTER_OPTIONS: Array<{ value: PluginFilterMode; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'customized', label: '有修改' },
  { value: 'followed', label: '已关注' },
];

const themeOverrides = ref<ThemeOverrideMap>(readThemeOverrides());
const configValues = ref<PluginConfigValueMap>(readPluginConfigValues());

const entries = computed<PluginEntryDto[]>(() => plugins.value?.plugins ?? []);

interface GameView {
  entry: PluginEntryDto;
  gameId: string;
  gameTitle: string;
  theme: PluginThemeDto | null;
  config: PluginConfigFieldDto[];
  sources: PluginSourceDto[];
  recurringTasks: PluginRecurringTaskDto[];
  monthlyCards: PluginMonthlyCardDto[];
}

/** 只把带主题 / 配置 / 预设的游戏展开成可编辑行（纯目录游戏不展开）。 */
const gameViews = computed<GameView[]>(() => {
  const out: GameView[] = [];
  for (const entry of entries.value) {
    const rich = Boolean(
      entry.theme
      || (entry.config && entry.config.length > 0)
      || (entry.recurringTasks && entry.recurringTasks.length > 0)
      || (entry.monthlyCards && entry.monthlyCards.length > 0),
    );
    if (!rich) continue;
    const games = entry.games.length > 0 ? entry.games : [{ id: entry.id, title: entry.id }];
    for (const game of games) {
      out.push({
        entry,
        gameId: game.id,
        gameTitle: catalog.games.find((g) => g.id === game.id)?.name ?? game.title ?? game.id,
        theme: entry.theme ?? null,
        config: entry.config ?? [],
        sources: entry.sources ?? [],
        recurringTasks: entry.recurringTasks ?? [],
        monthlyCards: entry.monthlyCards ?? [],
      });
    }
  }
  return out;
});

/** 当前搜索 / 过滤结果（纯逻辑见 lib/plugin-settings-view.ts）。 */
const filteredViews = computed<GameView[]>(() => filterPluginViews(gameViews.value, {
  query: filterQuery.value,
  filter: filterMode.value,
  followedServerIds: gamePrefs.followedServerIds,
  sourceToggles: gamePrefs.sourceToggles,
  themeOverrides: themeOverrides.value,
  configValues: configValues.value,
}));

const customizationContext = computed(() => ({
  themeOverrides: themeOverrides.value,
  sourceToggles: gamePrefs.sourceToggles,
  configValues: configValues.value,
}));

function isCustomized(view: GameView): boolean {
  return hasPluginCustomization(view, customizationContext.value);
}
function isExpanded(view: GameView): boolean {
  return expandedKeys.value.has(pluginViewKey(view));
}
function toggleExpanded(view: GameView): void {
  const key = pluginViewKey(view);
  const next = new Set(expandedKeys.value);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  expandedKeys.value = next;
}
/** 批量展开 / 收起只作用于当前过滤结果。 */
function expandAll(): void {
  expandedKeys.value = expandVisibleKeys(expandedKeys.value, filteredViews.value.map((view) => pluginViewKey(view)));
}
function collapseAll(): void {
  expandedKeys.value = collapseVisibleKeys(expandedKeys.value, filteredViews.value.map((view) => pluginViewKey(view)));
}
function resetFilters(): void {
  filterQuery.value = '';
  filterMode.value = 'all';
}
function onFilterModeChange(value: string): void {
  filterMode.value = value as PluginFilterMode;
}
/** 折叠内容唯一 id（gameId / pluginId 可能含 `:`，统一替换成 `-`）。 */
function pluginBodyId(view: GameView): string {
  return `plugin-settings-body-${pluginViewKey(view).replace(/[^a-zA-Z0-9_-]+/g, '-')}`;
}

const scopeServers = computed<ScopeServer[]>(() => entries.value.flatMap((entry) =>
  entry.servers.map((server) => ({
    id: server.id,
    sources: entry.sources
      .filter((source) => source.id === server.id || source.id.startsWith(`${server.id}:`))
      .map((source) => ({ id: source.id })),
  })),
));

const scope = computed(() => effectiveScope({
  syncScope: gamePrefs.syncScope,
  followedServerIds: gamePrefs.followedServerIds,
  sourceToggles: gamePrefs.sourceToggles,
  pluginServers: scopeServers.value,
}));

function flashSaved(): void {
  const now = new Date();
  savedAt.value = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
}

function persistThemes(): void {
  writeThemeOverrides(themeOverrides.value);
  flashSaved();
}
function persistConfig(): void {
  writePluginConfigValues(configValues.value);
  flashSaved();
}

type ThemeTextKey = 'backgroundUrl' | 'iconUrl' | 'brandColor';
function themeValue(gameId: string, key: ThemeTextKey): string {
  const value = themeOverrides.value[gameId]?.[key];
  return typeof value === 'string' ? value : '';
}
function onThemeInput(gameId: string, key: ThemeTextKey, value: string | number): void {
  const current = themeOverrides.value[gameId] ?? {};
  themeOverrides.value = setThemeOverride(themeOverrides.value, gameId, { ...current, [key]: String(value) });
  persistThemes();
}

type CropKey = 'x' | 'y' | 'width' | 'height';
function cropValue(gameId: string, key: CropKey): number | string {
  const value = themeOverrides.value[gameId]?.crop?.[key];
  return typeof value === 'number' ? value : '';
}
function onCropInput(gameId: string, key: CropKey, raw: string | number): void {
  const fallback = key === 'width' || key === 'height' ? 1 : 0;
  const num = raw === '' ? fallback : Number(raw);
  const value = Number.isFinite(num) ? num : fallback;
  const current = themeOverrides.value[gameId] ?? {};
  const crop = { x: 0, y: 0, width: 1, height: 1, ...(current.crop ?? {}), [key]: value };
  themeOverrides.value = setThemeOverride(themeOverrides.value, gameId, { ...current, crop });
  persistThemes();
}
function resetTheme(gameId: string): void {
  themeOverrides.value = clearThemeOverride(themeOverrides.value, gameId);
  persistThemes();
}

/** 预览有效主题：插件默认 + 本机覆盖（用于色块 / 图标 / 背景预览）。 */
function previewTheme(view: GameView): EffectiveTheme {
  const catalogGame = catalog.games.find((g) => g.id === view.gameId);
  return resolveTheme(
    {
      ...(view.theme ?? {}),
      // 主题缺 iconUrl 时回退目录的官方图标（`games.icon_url`），与日历 / 详情页的 GameIcon 对齐。
      iconUrl: view.theme?.iconUrl ?? catalogGame?.iconUrl ?? undefined,
      brandColor: view.theme?.brandColor ?? catalogGame?.color ?? undefined,
    },
    themeOverrides.value[view.gameId] ?? null,
  );
}

function sourceEnabled(sourceId: string): boolean {
  return isSourceEnabled(gamePrefs.sourceToggles, sourceId);
}
function onSourceToggle(sourceId: string, checked: boolean): void {
  // 走 store 的统一保存链：localStorage 缓存 + PUT 服务端偏好（串行/期望版本/409 冲突处理）。
  gamePrefs.setSourceToggle(sourceId, checked);
  flashSaved();
}

function nonSourceConfig(config: PluginConfigFieldDto[]): PluginConfigFieldDto[] {
  return config.filter((field) => !(field.type === 'boolean' && field.id.startsWith('source:')));
}
function configFieldValue(field: PluginConfigFieldDto): string | boolean {
  const stored = configValues.value[field.id];
  if (stored !== undefined) return stored;
  return field.defaultValue ?? (field.type === 'boolean' ? true : '');
}
function configChecked(field: PluginConfigFieldDto): boolean {
  return configFieldValue(field) === true;
}
function configText(field: PluginConfigFieldDto): string {
  const value = configFieldValue(field);
  return typeof value === 'string' ? value : '';
}
function onConfigBoolean(field: PluginConfigFieldDto, checked: boolean): void {
  configValues.value = { ...configValues.value, [field.id]: checked };
  persistConfig();
}
function onConfigText(field: PluginConfigFieldDto, value: string | number): void {
  configValues.value = { ...configValues.value, [field.id]: String(value) };
  persistConfig();
}

const unconfiguredCount = computed(() => entries.value.filter((entry) => !gameViews.value.some((view) => view.entry.id === entry.id)).length);

function errorText(errorValue: unknown): string {
  return errorValue instanceof ApiError ? `${errorValue.code}：${errorValue.message}` : (errorValue as Error).message;
}

async function load(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    plugins.value = await api.plugins();
  } catch (errorValue) {
    error.value = errorText(errorValue);
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  // 目录加载完成后初始化关注/采集范围与来源开关（ensure 幂等，已加载时直接返回）。
  void catalog.load().then(() => gamePrefs.ensure(catalog.games));
  void load();
});
</script>

<template>
  <Card>
    <CardHeader>
      <CardTitle class="flex items-center gap-2">
        <Palette class="size-4" /> 游戏来源与外观
      </CardTitle>
      <CardDescription>
        按游戏折叠、展开编辑：采集来源开关、主题（背景 / 图标 / 品牌色 / 裁切）、规则与预设。
        来源开关<strong>保存到服务端偏好</strong>并决定实际采集范围；主题与规则配置仍是
        <strong>仅本机外观偏好</strong>（保存到浏览器 localStorage）。
      </CardDescription>
    </CardHeader>
    <CardContent class="space-y-4">
      <!-- 实际采集范围摘要 -->
      <div class="rounded-md border border-border/70 bg-muted/20 px-3 py-2">
        <div class="flex flex-wrap items-center gap-2">
          <span class="text-xs font-medium">实际采集范围</span>
          <Badge variant="outline">{{ gamePrefs.syncScope === 'followed' ? '仅关注' : '全部已注册' }}</Badge>
          <Badge variant="muted" :title="`关注 ${gamePrefs.followedServerIds.length} 个区服`">关注 {{ gamePrefs.followedServerIds.length }}</Badge>
        </div>
        <p class="mt-1 text-2xs text-muted-foreground">{{ scope.summary }}</p>
        <p class="mt-1 text-2xs text-muted-foreground">
          口径 = 平台范围（{{ gamePrefs.syncScope === 'followed' ? '仅关注' : '全部已注册' }}）+ 关注列表 + 区服来源开关。
          来源开关保存到服务端偏好，并由服务端采集按其过滤（<code class="rounded bg-muted px-1">syncAll.enabledSourceKeys</code>）。
        </p>
        <!-- 来源开关保存状态（异步四态：保存中 / 待同步 / 冲突或失败 / 已同步） -->
        <p v-if="gamePrefs.syncing" class="mt-1 text-2xs text-muted-foreground">正在保存到服务端…</p>
        <p v-else-if="gamePrefs.syncError" class="mt-1 text-2xs text-warning-foreground">
          服务端保存失败：{{ gamePrefs.syncError }}
          <button type="button" class="ml-1 underline" @click="gamePrefs.retrySync()">重试</button>
        </p>
        <p v-else-if="gamePrefs.pendingSync" class="mt-1 text-2xs text-muted-foreground">本机修改待同步到服务端。</p>
        <p v-else-if="gamePrefs.remoteReadFailed" class="mt-1 text-2xs text-muted-foreground">未能读取服务端偏好，当前展示本机缓存。</p>
      </div>

      <!-- stale：刷新失败但仍有上次成功数据时提示并继续展示 -->
      <div v-if="error && plugins" class="rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning-foreground">
        游戏配置刷新失败，展示上次成功数据（可能过期）：{{ error }}
        <button type="button" class="ml-1 underline" @click="load">重试</button>
      </div>
      <LoadingState v-if="loading && !plugins" :rows="2" />
      <ErrorState
        v-else-if="error && !plugins"
        :message="`${error}（本机偏好仍可编辑；游戏配置不可用时无法生成新控件）`"
        title="游戏配置加载失败"
        @retry="load"
      />
      <div v-else-if="gameViews.length === 0" class="space-y-2">
        <EmptyState title="暂无可配置的游戏" description="当前游戏只提供目录与采集声明，没有主题或规则配置。" />
      </div>

      <template v-else>
        <!-- 搜索 / 过滤 / 批量展开（批量操作只作用于当前过滤结果） -->
        <div class="flex flex-col gap-2 rounded-lg border border-border/70 p-2.5 sm:flex-row sm:flex-wrap sm:items-center">
          <div class="relative min-w-0 flex-1 sm:max-w-sm">
            <Search class="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
            <Input v-model="filterQuery" class="pl-7" type="search" aria-label="搜索游戏" v-bind="{ placeholder: '搜索游戏 / 区服 / 来源 / 配置' }" />
          </div>
          <Select
            class="sm:w-36"
            :model-value="filterMode"
            :options="FILTER_OPTIONS"
            aria-label="过滤游戏"
            @update:model-value="onFilterModeChange"
          />
          <div class="flex flex-wrap items-center gap-1.5">
            <Button variant="outline" size="sm" @click="expandAll">全部展开</Button>
            <Button variant="outline" size="sm" @click="collapseAll">全部收起</Button>
            <span class="text-2xs text-muted-foreground">显示 {{ filteredViews.length }} / {{ gameViews.length }}</span>
          </div>
        </div>

        <EmptyState
          v-if="filteredViews.length === 0"
          title="没有匹配的游戏"
          description="调整搜索关键词或过滤条件后重试。"
        >
          <template #action>
            <Button variant="outline" size="sm" :disabled="!filterQuery.trim() && filterMode === 'all'" @click="resetFilters">
              清空搜索与过滤
            </Button>
          </template>
        </EmptyState>

        <div v-for="view in filteredViews" :key="pluginViewKey(view)" class="rounded-lg border border-border/70">
          <!-- 折叠头：整行可点击，键盘 Enter / Space 可展开 -->
          <button
            type="button"
            class="flex w-full flex-wrap items-center gap-2 p-3 text-left"
            :aria-expanded="isExpanded(view)"
            :aria-controls="pluginBodyId(view)"
            @click="toggleExpanded(view)"
          >
            <ChevronRight
              class="size-4 shrink-0 text-muted-foreground transition-transform"
              :class="isExpanded(view) ? 'rotate-90' : ''"
              aria-hidden="true"
            />
            <GameIcon :game-id="view.gameId" :name="view.gameTitle" :icon-url="previewTheme(view).iconUrl" :user-icon-url="themeOverrides[view.gameId]?.iconUrl" :color="previewTheme(view).brandColor" size="md" />
            <span class="min-w-0 truncate text-sm font-medium" :title="view.entry.id">{{ view.gameTitle }}</span>
            <span class="text-2xs text-muted-foreground">来源 {{ view.sources.length }} / 启用 {{ visibleSourceCount(view, gamePrefs.sourceToggles) }}</span>
            <Badge v-if="view.recurringTasks.length" variant="outline">周期 {{ view.recurringTasks.length }}</Badge>
            <Badge v-if="view.monthlyCards.length" variant="outline">月卡 {{ view.monthlyCards.length }}</Badge>
            <Badge v-if="isCustomized(view)" variant="success">已修改</Badge>
            <span class="ml-auto inline-flex items-center gap-1 text-2xs text-muted-foreground">
              <span class="inline-block size-3 rounded-full ring-1 ring-border" :style="{ backgroundColor: previewTheme(view).brandColor }" aria-hidden="true" />
              <span class="hidden sm:inline">{{ previewTheme(view).brandColor }}</span>
            </span>
          </button>

          <div v-if="isExpanded(view)" :id="pluginBodyId(view)" class="space-y-3 border-t border-border/60 p-3">
            <div class="flex flex-wrap items-center gap-2">
              <span class="text-2xs text-muted-foreground">主题与规则</span>
              <Button variant="ghost" size="sm" class="ml-auto h-7 px-2 text-2xs" @click="resetTheme(view.gameId)">
                <RotateCcw class="size-3" /> 恢复默认外观
              </Button>
            </div>

            <!-- 主题覆盖 -->
            <div class="grid gap-2 sm:grid-cols-2">
              <div class="space-y-1">
                <Label :for="`${view.gameId}-bg`">背景图 URL</Label>
                <Input
                  :model-value="themeValue(view.gameId, 'backgroundUrl')"
                  :placeholder="view.theme?.backgroundUrl ?? '默认无背景'"
                  @update:model-value="(v) => onThemeInput(view.gameId, 'backgroundUrl', v)"
                />
              </div>
              <div class="space-y-1">
                <Label :for="`${view.gameId}-icon`">图标 URL</Label>
                <Input
                  :model-value="themeValue(view.gameId, 'iconUrl')"
                  :placeholder="view.theme?.iconUrl ?? '留空走首字回退'"
                  @update:model-value="(v) => onThemeInput(view.gameId, 'iconUrl', v)"
                />
              </div>
              <div class="space-y-1">
                <Label :for="`${view.gameId}-brand`">品牌色（#RRGGBB）</Label>
                <Input
                  :model-value="themeValue(view.gameId, 'brandColor')"
                  :placeholder="view.theme?.brandColor ?? '#7c6cff'"
                  @update:model-value="(v) => onThemeInput(view.gameId, 'brandColor', v)"
                />
              </div>
              <div class="space-y-1">
                <Label>裁切区（归一化 0–1，留空 = 默认）</Label>
                <div class="grid grid-cols-4 gap-1.5">
                  <Input type="number" :min="0" :max="1" step="0.05" :model-value="cropValue(view.gameId, 'x')" placeholder="x" @update:model-value="(v) => onCropInput(view.gameId, 'x', v)" />
                  <Input type="number" :min="0" :max="1" step="0.05" :model-value="cropValue(view.gameId, 'y')" placeholder="y" @update:model-value="(v) => onCropInput(view.gameId, 'y', v)" />
                  <Input type="number" :min="0" :max="1" step="0.05" :model-value="cropValue(view.gameId, 'width')" placeholder="w" @update:model-value="(v) => onCropInput(view.gameId, 'width', v)" />
                  <Input type="number" :min="0" :max="1" step="0.05" :model-value="cropValue(view.gameId, 'height')" placeholder="h" @update:model-value="(v) => onCropInput(view.gameId, 'height', v)" />
                </div>
              </div>
            </div>

            <!-- 来源开关 -->
            <div v-if="view.sources.length" class="space-y-1.5">
              <p class="text-2xs font-medium text-muted-foreground">来源开关（保存到服务端偏好，决定实际采集范围）</p>
              <div class="flex flex-wrap gap-x-4 gap-y-1.5">
                <label v-for="source in view.sources" :key="source.id" class="inline-flex items-center gap-1.5 text-xs">
                  <input
                    type="checkbox"
                    class="size-3.5 rounded border-border"
                    :checked="sourceEnabled(source.id)"
                    @change="onSourceToggle(source.id, ($event.target as HTMLInputElement).checked)"
                  />
                  <span>{{ source.label }}</span>
                  <Badge v-if="source.dateOnly" variant="warning" class="text-2xs">仅日期</Badge>
                  <span class="text-2xs text-muted-foreground">{{ source.id }}</span>
                </label>
              </div>
              <p class="text-2xs text-muted-foreground">
                关闭来源后该侧不再入库、旧排期保留。独立单侧来源（如 <code class="rounded bg-muted px-1">hl:gacha</code> /
                <code class="rounded bg-muted px-1">wuwa:event</code>）的开关会避免本轮对该来源发请求；
                整区服采集器（core 引擎与 <code class="rounded bg-muted px-1">bstar</code>）一次抓取整个区服，
                关闭其中一侧<strong>只影响入库</strong>，仍会发一次整区服请求。
              </p>
            </div>

            <!-- 规则与预设配置字段（下拉 / 文本 / 非来源布尔） -->
            <div v-if="nonSourceConfig(view.config).length" class="grid gap-2 sm:grid-cols-2">
              <div v-for="field in nonSourceConfig(view.config)" :key="field.id" class="space-y-1">
                <Label :for="`${view.gameId}-${field.id}`">{{ field.label }}</Label>
                <label v-if="field.type === 'boolean'" class="inline-flex items-center gap-1.5 text-xs">
                  <input type="checkbox" class="size-3.5 rounded border-border" :checked="configChecked(field)" @change="onConfigBoolean(field, ($event.target as HTMLInputElement).checked)" />
                  <span class="text-muted-foreground">{{ field.description ?? '启用' }}</span>
                </label>
                <Select
                  v-else-if="field.type === 'select'"
                  :model-value="configText(field)"
                  :options="field.options ?? []"
                  @update:model-value="(v) => onConfigText(field, v)"
                />
                <Input v-else :model-value="configText(field)" :placeholder="field.description ?? ''" @update:model-value="(v) => onConfigText(field, v)" />
                <p v-if="field.description && field.type !== 'boolean'" class="text-2xs text-muted-foreground">{{ field.description }}</p>
              </div>
            </div>

            <!-- 周期任务 / 月卡预设展示 -->
            <Separator v-if="view.recurringTasks.length || view.monthlyCards.length" />
            <div v-if="view.recurringTasks.length" class="space-y-1">
              <p class="text-2xs font-medium text-muted-foreground">周期任务预设</p>
              <ul class="flex flex-wrap gap-1.5">
                <li v-for="task in view.recurringTasks" :key="task.id" class="inline-flex items-center gap-1 rounded border border-border/60 px-1.5 py-0.5 text-2xs">
                  <span>{{ task.label }}</span>
                  <Badge variant="outline" class="text-2xs">{{ task.cadence }}</Badge>
                  <span v-if="task.schedule" class="text-muted-foreground">{{ task.schedule }}</span>
                </li>
              </ul>
            </div>
            <div v-if="view.monthlyCards.length" class="space-y-1">
              <p class="text-2xs font-medium text-muted-foreground">月卡预设</p>
              <ul class="flex flex-wrap gap-1.5">
                <li v-for="card in view.monthlyCards" :key="card.id" class="inline-flex items-center gap-1 rounded border border-border/60 px-1.5 py-0.5 text-2xs">
                  <span>{{ card.label }}</span>
                  <span class="text-muted-foreground">{{ card.durationDays }} 天</span>
                  <span v-if="card.renewBeforeDays != null" class="text-muted-foreground">续费前 {{ card.renewBeforeDays }} 天提醒</span>
                </li>
              </ul>
            </div>
          </div>
        </div>
        <p v-if="unconfiguredCount > 0" class="text-2xs text-muted-foreground">
          另有 {{ unconfiguredCount }} 个游戏只提供目录与采集声明，没有主题或规则配置。
        </p>
        <p class="text-2xs text-muted-foreground">
          主题与规则配置保存在本机（<code class="rounded bg-muted px-1">{{ THEME_OVERRIDES_KEY }}</code> 等）；
          来源开关保存到服务端偏好；
          <span v-if="savedAt">已保存 {{ savedAt }}</span>
          <span v-else>修改后自动保存</span>。
        </p>
      </template>
    </CardContent>
  </Card>
</template>
