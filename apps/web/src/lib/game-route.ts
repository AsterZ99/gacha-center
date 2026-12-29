// 单游戏入口路由解析：/games/<gameId> 优先；兼容旧 /games/<serverId>。
import type { CatalogGame, CatalogServer } from '@gacha-center/shared';

export interface GameRouteTarget {
  game: CatalogGame;
  server: CatalogServer;
  /** game = /games/hsr；server = 旧链接 /games/hsr-cn */
  mode: 'game' | 'server';
}

export function resolveGameRoute(
  games: CatalogGame[],
  serverById: Map<string, CatalogServer>,
  param: string | null,
  queryServer: string | null,
): GameRouteTarget | null {
  if (!param) return null;
  const game = games.find((item) => item.id === param);
  const legacyServer = serverById.get(param);
  // 无 query 时优先把参数当旧区服 ID：旧收藏 /games/hl 保留 hl 国服，
  // 即使游戏默认区服后来改成了 hl-jp；新单游戏入口统一带 ?server= 显式声明。
  if (legacyServer && !queryServer) {
    const owningGame = games.find((item) => item.servers.some((s) => s.id === legacyServer.id));
    if (owningGame) return { game: owningGame, server: legacyServer, mode: 'server' };
  }
  if (game) {
    const server = game.servers.find((item) => item.id === queryServer && item.enabled)
      ?? game.servers.find((item) => item.isDefault && item.enabled)
      ?? game.servers.find((item) => item.enabled)
      ?? game.servers[0];
    return server ? { game, server, mode: 'game' } : null;
  }
  if (!legacyServer) return null;
  const server = legacyServer;
  const owningGame = games.find((item) => item.servers.some((s) => s.id === server.id));
  return owningGame ? { game: owningGame, server, mode: 'server' } : null;
}
