// P9：插件主题声明的默认图标/品牌色 → 按 gameId 的查找表。
// 由 catalog store 在加载 /api/v1/plugins 时填充；GameIcon 优先于核心本地图标。
import type { PluginEntryDto } from '@gacha-center/shared';

export interface PluginThemeIcon {
  iconUrl: string | null;
  brandColor: string | null;
}

export function pluginThemeIconsByGame(entries: readonly PluginEntryDto[]): Record<string, PluginThemeIcon> {
  const out: Record<string, PluginThemeIcon> = {};
  for (const entry of entries) {
    const theme = entry.theme;
    if (!theme) continue;
    for (const game of entry.games) {
      out[game.id] = {
        iconUrl: theme.iconUrl ?? null,
        brandColor: theme.brandColor ?? null,
      };
    }
  }
  return out;
}
