// 统一游戏图标解析入口：**用户覆盖 → 插件主题图标（catalog store 从 /api/v1/plugins 取得）→ API iconUrl → 首字回退**。
// P10 起核心不再保留重复的本地图标素材（`public/game-icons` 已删除）；图标默认由官方插件包
// 通过 `/api/v1/plugin-assets/...` 提供，`GameIcon` 的 `pluginIconFor` 优先，`game.iconUrl` 兜底。
import type { CatalogGame } from '@gacha-center/shared';

export interface GameIdentity {
  iconUrl: string;
  color: string;
  initials: string;
  name: string;
}

/** 内置品牌色与首字（无图标 URL；图标由插件包 / API 目录提供）。 */
const BUILTIN: Record<string, Omit<GameIdentity, 'name' | 'iconUrl'>> = {
  genshin: { color: '#4f7ea8', initials: '原' },
  hsr: { color: '#7b61d9', initials: '星' },
  zzz: { color: '#e8a53a', initials: '绝' },
  ba: { color: '#48b9e8', initials: '蔚' },
  hl: { color: '#3f5fae', initials: '碧' },
  wuwa: { color: '#4b7f8f', initials: '鸣' },
  nte: { color: '#b65bc9', initials: '异' },
  bstar: { color: '#4f8fd8', initials: '蓝' },
};

export interface GameIdentityOptions {
  /** 用户显式覆盖的图标：undefined=未设置（走 插件 → API → 首字）；null/''=显式清空（首字回退）。 */
  userIconUrl?: string | null;
  /** 插件主题声明的默认图标（P9/P10）：优先于 API 目录图标。 */
  pluginIconUrl?: string | null;
}

export function gameIdentityFor(
  game: Pick<CatalogGame, 'id' | 'name' | 'iconUrl' | 'color'>,
  options: GameIdentityOptions = {},
): GameIdentity {
  const fallback = BUILTIN[game.id];
  const name = game.name || game.id;
  const iconUrl = options.userIconUrl !== undefined
    ? (options.userIconUrl ?? '')
    : (options.pluginIconUrl ?? (game.iconUrl || ''));
  return {
    iconUrl,
    color: game.color || fallback?.color || '#7c6cff',
    initials: fallback?.initials || name.slice(0, 1),
    name,
  };
}

export function gameIdentityOfId(id: string): GameIdentity {
  return gameIdentityFor({ id, name: id, iconUrl: null, color: null });
}

/** 由区服 ID 查目录游戏；目录命中时图标/品牌色/中文名全部以目录为准。 */
export function resolveGameIdentityByServer(games: CatalogGame[], serverId: string): GameIdentity {
  const game = games.find((g) => g.servers.some((server) => server.id === serverId));
  return game ? gameIdentityFor(game) : gameIdentityOfId(serverId);
}
