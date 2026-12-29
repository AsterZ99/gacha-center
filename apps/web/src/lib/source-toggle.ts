// 区服来源开关的纯逻辑（可单测，不依赖浏览器 / 存储）。
//
// 来源开关以**服务端偏好**为准（`GET/PUT /api/v1/preferences` 的 `sourceToggles`），
// localStorage 只作离线缓存与读取失败回退。key 为 `sourceKey`（`${gameServerId}:${side}`），
// 只有显式 `false` 才关闭来源；缺省 / `true` 均视为启用。
//
// 本文件不读写任何存储；持久化由 game-prefs store 负责。

export type SourceToggleMap = Record<string, boolean>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 只保留「非空字符串键 + 布尔值」的条目；非法值丢弃，容错不抛错。 */
export function sanitizeSourceToggles(value: unknown): SourceToggleMap {
  if (!isRecord(value)) return {};
  const out: SourceToggleMap = {};
  for (const [key, enabled] of Object.entries(value)) {
    if (typeof key === 'string' && key.trim() !== '' && typeof enabled === 'boolean') {
      out[key] = enabled;
    }
  }
  return out;
}

/**
 * 合并来源开关：`primary` 覆盖 `fallback` 的同名键，`fallback` 独有键保留。
 * 典型用法：服务端有记录时以服务端为 primary，本机缓存为 fallback 仅兜底缺失项；
 * 迁移「服务端从未保存」的本机偏好时，以本机为 primary。
 */
export function mergeSourceToggles(
  primary: SourceToggleMap | null | undefined,
  fallback?: SourceToggleMap | null,
): SourceToggleMap {
  return { ...sanitizeSourceToggles(fallback), ...sanitizeSourceToggles(primary) };
}

/** 来源是否启用：只有显式 `false` 才关闭，缺省视为启用。 */
export function isSourceEnabled(
  toggles: SourceToggleMap | null | undefined,
  sourceKey: string,
): boolean {
  return (toggles ?? {})[sourceKey] !== false;
}

/** 切换某来源开关，返回新 map（不修改入参）。 */
export function setSourceToggle(
  toggles: SourceToggleMap | null | undefined,
  sourceKey: string,
  enabled: boolean,
): SourceToggleMap {
  return { ...sanitizeSourceToggles(toggles), [sourceKey]: enabled };
}
