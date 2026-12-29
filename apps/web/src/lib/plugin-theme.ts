// 插件主题与实际采集范围的纯逻辑（P3，可单测，不依赖浏览器）。
//
// - resolveTheme：字段级覆盖 + 缺省回退。缺 iconUrl → null（让 GameIcon 走首字回退）；
//   brandColor 必须是 #RRGGBB，非法回退默认；crop 归一化到 0..1 且不越界。
// - effectiveScope：由「平台范围 + 关注列表 + 区服来源开关」共同决定实际采集范围。
//
// 本文件不读写 localStorage；持久化见 theme-overrides.ts。

export interface ThemeCrop {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 插件声明或用户覆盖的主题（字段均可缺省）。 */
export interface PluginTheme {
  backgroundUrl?: string | null;
  iconUrl?: string | null;
  brandColor?: string | null;
  crop?: ThemeCrop | null;
}

/** 用户覆盖：与插件主题同形；`undefined` = 不覆盖，`null` / `''` = 显式清空。 */
export type ThemeOverride = PluginTheme;

/** 解析后的可样式化主题：url 为 null 表示缺图，crop 为 null 表示不裁切。 */
export interface EffectiveTheme {
  backgroundUrl: string | null;
  iconUrl: string | null;
  brandColor: string;
  crop: ThemeCrop | null;
}

/** 品牌色缺省值（与 Web 内置游戏身份默认一致）。 */
export const DEFAULT_BRAND_COLOR = '#7c6cff';

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

/** 是否合法的 `#RRGGBB` 品牌色。 */
export function isValidBrandColor(value: unknown): value is string {
  return typeof value === 'string' && HEX_COLOR.test(value.trim());
}

function cleanUrl(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

/**
 * 归一化裁切区：各分量夹到 0..1，并保证 x+width / y+height 不越过 1。
 * 宽或高归一化后不为正 → 返回 null（视为不裁切）。
 */
export function normalizeCrop(crop: ThemeCrop | null | undefined): ThemeCrop | null {
  if (!crop || typeof crop !== 'object') return null;
  const x = clamp01(Number(crop.x));
  const y = clamp01(Number(crop.y));
  const width = Math.min(clamp01(Number(crop.width)), 1 - x);
  const height = Math.min(clamp01(Number(crop.height)), 1 - y);
  if (!(width > 0) || !(height > 0)) return null;
  return { x: round4(x), y: round4(y), width: round4(width), height: round4(height) };
}

function resolveBrandColor(override: string | null | undefined, base: string | null | undefined): string {
  if (override === undefined) {
    return isValidBrandColor(base) ? base.trim() : DEFAULT_BRAND_COLOR;
  }
  if (isValidBrandColor(override)) return override.trim();
  // 覆盖值非法：回退插件默认色，再回退全局默认色。
  return isValidBrandColor(base) ? base.trim() : DEFAULT_BRAND_COLOR;
}

function resolveCrop(override: ThemeCrop | null | undefined, base: ThemeCrop | null | undefined): ThemeCrop | null {
  if (override === undefined) return normalizeCrop(base);
  if (override === null) return null;
  return normalizeCrop(override) ?? normalizeCrop(base);
}

/**
 * 计算有效主题。
 * @param base 插件声明主题（可为空）
 * @param overrides 用户覆盖（字段级；`undefined` 表示沿用插件值）
 */
export function resolveTheme(
  base: PluginTheme | null | undefined,
  overrides?: ThemeOverride | null,
): EffectiveTheme {
  const b = base ?? {};
  const o = overrides ?? {};
  return {
    backgroundUrl: o.backgroundUrl === undefined ? cleanUrl(b.backgroundUrl) : cleanUrl(o.backgroundUrl),
    iconUrl: o.iconUrl === undefined ? cleanUrl(b.iconUrl) : cleanUrl(o.iconUrl),
    brandColor: resolveBrandColor(o.brandColor, b.brandColor),
    crop: resolveCrop(o.crop, b.crop),
  };
}

/**
 * 把归一化裁切区转成 CSS 背景样式。
 * - 默认：`cover` + 居中 + 不重复（铺满卡片且保持原图宽高比）。
 * - 手工裁切：在 `cover` 基础上用 `transform: scale()` 缩放（保持图片宽高比），
 *   以裁切区中心为 `transform-origin`；`width/height` 越小，缩放越大。
 *   这样完整图与中心 25% 区域会产生不同的 CSS / 实际取景，而不会把图片拉伸。
 */
export function cropBackgroundStyle(crop: ThemeCrop | null): Record<string, string> {
  const c = normalizeCrop(crop);
  const base = { backgroundSize: 'cover', backgroundPosition: 'center', backgroundRepeat: 'no-repeat' };
  if (!c) return base;
  const scale = Math.min(10, Math.max(1, 1 / Math.min(c.width, c.height)));
  const centerX = (c.x + c.width / 2) * 100;
  const centerY = (c.y + c.height / 2) * 100;
  return {
    ...base,
    transform: `scale(${round4(scale)})`,
    transformOrigin: `${round4(centerX)}% ${round4(centerY)}%`,
  };
}

// ───────────────────────────── 实际采集范围 ─────────────────────────────

export interface ScopeSource {
  id: string;
}

export interface ScopeServer {
  id: string;
  sources: ScopeSource[];
}

export interface EffectiveScopeInput {
  /** 平台采集范围：all=全部已注册；followed=仅关注区服 */
  syncScope: 'all' | 'followed';
  followedServerIds: readonly string[];
  /** 区服来源开关；缺省 / 非 false = 启用（只有显式 false 才关闭）。 */
  sourceToggles?: Record<string, boolean> | null;
  /** 插件声明的区服及其来源。 */
  pluginServers: readonly ScopeServer[];
}

export interface EffectiveScope {
  /** 实际参与采集的区服 id（至少有一个启用来源）。 */
  serverIds: string[];
  /** 被来源开关显式关闭的来源 id。 */
  disabledSources: string[];
  /** 面向用户的中文摘要。 */
  summary: string;
}

/**
 * 由平台范围 + 关注列表 + 来源开关计算实际采集范围。纯函数，不读任何存储。
 * 口径：先按平台范围选区服（followed 时再取关注集合），再按来源开关过滤来源；
 * 一个区服的所有来源都被关闭时，该区服不计入实际范围。
 */
export function effectiveScope(input: EffectiveScopeInput): EffectiveScope {
  const toggles = input.sourceToggles ?? {};
  const followed = new Set(input.followedServerIds ?? []);

  const scoped = (input.pluginServers ?? []).filter((server) =>
    input.syncScope === 'followed' ? followed.has(server.id) : true,
  );

  const disabledSources: string[] = [];
  const serverIds: string[] = [];
  let activeSourceCount = 0;

  for (const server of scoped) {
    let active = 0;
    for (const source of server.sources ?? []) {
      if (toggles[source.id] === false) {
        disabledSources.push(source.id);
      } else {
        active += 1;
        activeSourceCount += 1;
      }
    }
    if (active > 0) serverIds.push(server.id);
  }

  disabledSources.sort((a, b) => a.localeCompare(b));
  const scopeLabel = input.syncScope === 'followed' ? '仅关注' : '全部已注册';
  let summary: string;
  if (serverIds.length === 0) {
    summary = input.syncScope === 'followed' && followed.size === 0
      ? '仅关注：暂无关注区服，本轮不采集'
      : `${scopeLabel}：实际采集 0 个区服（来源均已关闭）`;
  } else {
    const closed = disabledSources.length > 0 ? `；已关闭 ${disabledSources.length} 个来源` : '';
    summary = `${scopeLabel}：实际采集 ${serverIds.length} 个区服 / ${activeSourceCount} 个来源${closed}`;
  }

  return { serverIds, disabledSources, summary };
}
