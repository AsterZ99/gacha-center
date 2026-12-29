// 游戏插件设置页的纯视图逻辑（可单测，不依赖 vue / DOM / localStorage）。
//
// 设置页把「一个插件的每个游戏」折叠成一行摘要，再用搜索 / 过滤 / 批量展开控制。
// 这里只放判定与筛选：
// - pluginViewKey：稳定的行 key（`${pluginId}:${gameId}`）。
// - visibleSourceCount：当前来源开关下仍启用的来源数量（只有显式 false 才算关闭）。
// - hasPluginCustomization：该行是否有本机/服务端自定义（主题覆盖、来源关闭、非来源配置偏离默认）。
// - filterPluginViews：按关键词与过滤模式筛选，供组件直接消费。
//
// 组件用 `GameView` 结构满足 `PluginSettingView`，不反向依赖组件类型。
import type { PluginConfigValueMap, ThemeOverrideMap } from './theme-overrides.ts';

/** 视图里参与搜索 / 计数的最小来源形状。 */
export interface PluginSettingViewSource {
  id: string;
  label: string;
}

/** 视图里参与搜索 / 自定义判定的最小配置字段形状。 */
export interface PluginSettingViewConfigField {
  id: string;
  label: string;
  type: string;
  defaultValue?: string | boolean;
}

/**
 * 组件渲染所需的插件视图（一个插件的某个游戏一行）。
 * 使用结构类型而非 shared DTO，避免纯逻辑层耦合契约层。
 */
export interface PluginSettingView {
  entry: {
    id: string;
    servers?: readonly { id: string; regionLabel?: string }[];
  };
  gameId: string;
  gameTitle: string;
  config?: readonly PluginSettingViewConfigField[] | null;
  sources?: readonly PluginSettingViewSource[] | null;
  recurringTasks?: readonly unknown[] | null;
  monthlyCards?: readonly unknown[] | null;
}

/** 过滤模式：全部 / 有自定义 / 已关注（插件任一区服在关注列表）。 */
export type PluginFilterMode = 'all' | 'customized' | 'followed';

export interface PluginCustomizationContext {
  themeOverrides?: ThemeOverrideMap | null;
  sourceToggles?: Record<string, boolean> | null;
  configValues?: PluginConfigValueMap | null;
}

export interface PluginFilterInput extends PluginCustomizationContext {
  /** 搜索词；trim 后为空表示不过滤。 */
  query?: string | null;
  filter?: PluginFilterMode | null;
  followedServerIds?: readonly string[] | null;
}

/** 稳定行 key：同一插件不同游戏各不相同。 */
export function pluginViewKey(view: PluginSettingView): string {
  return `${view.entry.id}:${view.gameId}`;
}

/** 非来源配置字段（来源布尔开关在来源区单独渲染，不参与配置自定义判定）。 */
export function nonSourceConfigFields(
  config: readonly PluginSettingViewConfigField[] | null | undefined,
): PluginSettingViewConfigField[] {
  return (config ?? []).filter((field) => !(field.type === 'boolean' && field.id.startsWith('source:')));
}

/** 当前来源开关下仍启用的来源数量：只有显式 false 才关闭，缺省视为启用。 */
export function visibleSourceCount(
  view: PluginSettingView,
  sourceToggles?: Record<string, boolean> | null,
): number {
  const toggles = sourceToggles ?? {};
  return (view.sources ?? []).filter((source) => toggles[source.id] !== false).length;
}

/** 字段默认值：布尔缺省 true，其余缺省空串（与设置页展示口径一致）。 */
function configDefault(field: PluginSettingViewConfigField): string | boolean {
  return field.defaultValue ?? (field.type === 'boolean' ? true : '');
}

/** 存储值是否与字段默认不同（只比较非来源字段；未存储 = 跟随默认）。 */
function configValueDiffers(
  values: PluginConfigValueMap,
  field: PluginSettingViewConfigField,
): boolean {
  if (!Object.prototype.hasOwnProperty.call(values, field.id)) return false;
  return String(values[field.id]) !== String(configDefault(field));
}

/**
 * 该行是否「已自定义」：满足任一即真。
 * 1. 该 gameId 有主题覆盖；
 * 2. 该插件任一来源被显式关闭；
 * 3. 非来源配置值与默认不同。
 */
export function hasPluginCustomization(
  view: PluginSettingView,
  context: PluginCustomizationContext = {},
): boolean {
  const override = context.themeOverrides?.[view.gameId];
  if (override && Object.keys(override).length > 0) return true;

  const toggles = context.sourceToggles ?? {};
  if ((view.sources ?? []).some((source) => toggles[source.id] === false)) return true;

  const values = context.configValues ?? {};
  return nonSourceConfigFields(view.config).some((field) => configValueDiffers(values, field));
}

/** 关键词是否命中该行：游戏名 / gameId / 插件 id / 区服 id / 来源 id·label / 配置 label。 */
export function matchesPluginQuery(view: PluginSettingView, query: string | null | undefined): boolean {
  const needle = (query ?? '').trim().toLowerCase();
  if (needle === '') return true;

  const haystack = [
    view.gameTitle,
    view.gameId,
    view.entry.id,
    ...(view.entry.servers ?? []).flatMap((server) => [server.id, server.regionLabel ?? '']),
    ...(view.sources ?? []).flatMap((source) => [source.id, source.label]),
    ...nonSourceConfigFields(view.config).map((field) => field.label),
  ]
    .join('\n')
    .toLowerCase();

  return haystack.includes(needle);
}

/** 插件任一区服是否在关注列表里。 */
export function isPluginFollowed(
  view: PluginSettingView,
  followedServerIds: readonly string[] | null | undefined,
): boolean {
  const followed = new Set(followedServerIds ?? []);
  return (view.entry.servers ?? []).some((server) => followed.has(server.id));
}

/**
 * 批量展开：把当前可见行的 key 并进已有展开集合，**不影响筛选范围外的行**。
 */
export function expandVisibleKeys(
  current: Iterable<string>,
  visibleKeys: Iterable<string>,
): Set<string> {
  const next = new Set(current);
  for (const key of visibleKeys) next.add(key);
  return next;
}

/**
 * 批量收起：只从已有展开集合中移除当前可见行的 key，**不影响筛选范围外的行**。
 */
export function collapseVisibleKeys(
  current: Iterable<string>,
  visibleKeys: Iterable<string>,
): Set<string> {
  const visible = new Set(visibleKeys);
  return new Set([...current].filter((key) => !visible.has(key)));
}

/**
 * 按搜索词与过滤模式筛选视图，保持原顺序。纯函数，不修改入参。
 * 过滤模式缺省 / `all` 时不过滤；关键词 trim 后为空时不过滤。
 */
export function filterPluginViews<T extends PluginSettingView>(
  views: readonly T[],
  input: PluginFilterInput = {},
): T[] {
  const mode: PluginFilterMode = input.filter ?? 'all';
  return views.filter((view) => {
    if (!matchesPluginQuery(view, input.query)) return false;
    if (mode === 'customized') return hasPluginCustomization(view, input);
    if (mode === 'followed') return isPluginFollowed(view, input.followedServerIds);
    return true;
  });
}
