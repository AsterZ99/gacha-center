// 本机外观偏好（P3）：localStorage 读写，容错。
//
// 只保存**本机外观**偏好：主题覆盖按游戏 id 存，插件文本/下拉/非来源布尔配置按字段 id 存。
// 区服来源开关已改为**服务端偏好**（`sourceToggles`，见 source-toggle.ts / game-prefs store），
// 不再写入 localStorage。
import type { ThemeCrop, ThemeOverride } from './plugin-theme.ts';

export const THEME_OVERRIDES_KEY = 'gc:theme-overrides';
export const PLUGIN_CONFIG_KEY = 'gc:plugin-config';

/** 结构化的 Storage 子集，便于在 Node 单测里传内存实现。 */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export type ThemeOverrideMap = Record<string, ThemeOverride>;
export type PluginConfigValue = string | boolean;
export type PluginConfigValueMap = Record<string, PluginConfigValue>;

function defaultStorage(): StorageLike | null {
  try {
    const candidate = (globalThis as { localStorage?: StorageLike }).localStorage;
    return candidate ?? null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJson(raw: string | null | undefined): unknown {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function sanitizeCrop(value: unknown): ThemeCrop | undefined {
  if (!isRecord(value)) return undefined;
  const { x, y, width, height } = value;
  if ([x, y, width, height].every((n) => typeof n === 'number' && Number.isFinite(n))) {
    return { x: x as number, y: y as number, width: width as number, height: height as number };
  }
  return undefined;
}

/** 只保留已知字段；非法值丢弃，不抛错。 */
function sanitizeOverride(value: unknown): ThemeOverride | null {
  if (!isRecord(value)) return null;
  const out: ThemeOverride = {};
  for (const key of ['backgroundUrl', 'iconUrl', 'brandColor'] as const) {
    const field = value[key];
    if (typeof field === 'string') out[key] = field;
  }
  const crop = sanitizeCrop(value.crop);
  if (crop) out.crop = crop;
  return out;
}

/** 解析主题覆盖 JSON；损坏 / 非对象 / 非法字段一律容错为可用子集。 */
export function parseThemeOverrides(raw: string | null | undefined): ThemeOverrideMap {
  const data = parseJson(raw);
  if (!isRecord(data)) return {};
  const out: ThemeOverrideMap = {};
  for (const [gameId, value] of Object.entries(data)) {
    if (typeof gameId !== 'string' || gameId.trim() === '') continue;
    const override = sanitizeOverride(value);
    if (override && Object.keys(override).length > 0) out[gameId] = override;
  }
  return out;
}

/** 解析插件配置字段值（select / text / 非来源 boolean）；只接受字符串或布尔。 */
export function parsePluginConfigValues(raw: string | null | undefined): PluginConfigValueMap {
  const data = parseJson(raw);
  if (!isRecord(data)) return {};
  const out: PluginConfigValueMap = {};
  for (const [fieldId, value] of Object.entries(data)) {
    if (typeof value === 'string' || typeof value === 'boolean') out[fieldId] = value;
  }
  return out;
}

export function readThemeOverrides(storage: StorageLike | null = defaultStorage()): ThemeOverrideMap {
  if (!storage) return {};
  try {
    return parseThemeOverrides(storage.getItem(THEME_OVERRIDES_KEY));
  } catch {
    return {};
  }
}

/** 写入主题覆盖；空 map 时删除键，避免残留。返回是否写入成功。 */
export function writeThemeOverrides(
  map: ThemeOverrideMap,
  storage: StorageLike | null = defaultStorage(),
): boolean {
  if (!storage) return false;
  try {
    if (!map || Object.keys(map).length === 0) {
      storage.removeItem?.(THEME_OVERRIDES_KEY);
      return true;
    }
    storage.setItem(THEME_OVERRIDES_KEY, JSON.stringify(map));
    return true;
  } catch {
    return false;
  }
}

export function readPluginConfigValues(storage: StorageLike | null = defaultStorage()): PluginConfigValueMap {
  if (!storage) return {};
  try {
    return parsePluginConfigValues(storage.getItem(PLUGIN_CONFIG_KEY));
  } catch {
    return {};
  }
}

export function writePluginConfigValues(
  map: PluginConfigValueMap,
  storage: StorageLike | null = defaultStorage(),
): boolean {
  if (!storage) return false;
  try {
    if (!map || Object.keys(map).length === 0) {
      storage.removeItem?.(PLUGIN_CONFIG_KEY);
      return true;
    }
    storage.setItem(PLUGIN_CONFIG_KEY, JSON.stringify(map));
    return true;
  } catch {
    return false;
  }
}

/** 取某游戏的覆盖（不存在返回 null）。 */
export function getThemeOverride(map: ThemeOverrideMap, gameId: string): ThemeOverride | null {
  return map[gameId] ?? null;
}

/** 设置某游戏的覆盖，返回新 map（不修改入参）。 */
export function setThemeOverride(
  map: ThemeOverrideMap,
  gameId: string,
  override: ThemeOverride,
): ThemeOverrideMap {
  return { ...map, [gameId]: override };
}

/** 移除某游戏的覆盖，返回新 map。 */
export function clearThemeOverride(map: ThemeOverrideMap, gameId: string): ThemeOverrideMap {
  const next = { ...map };
  delete next[gameId];
  return next;
}
