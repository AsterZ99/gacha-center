// 参考 dsh-gacha-calendar 的游戏/区服目录（仅元数据；排期源由 API sources 决定）。
// 这是“支持目录”，不代表每个区服都有采集源：`serverAvailable` 为 false 的显示“待接入”。
import type { CatalogGame, CatalogServer } from '@gacha-center/shared';
import data from './game-catalog.json' with { type: 'json' };
import { gameIdentityOfId } from './game-identity.ts';

interface StaticServer { id: string; code: string; label: string; timezone: string }
export type CatalogServerWithOrigin = CatalogServer & { staticallyAdded?: boolean };
interface StaticGame { id: string; name: string; sort: number; servers: StaticServer[] }

const STATIC = data as { games: StaticGame[] };

function toServer(server: StaticServer): CatalogServerWithOrigin {
  return {
    id: server.id, gameId: '', code: server.code, label: server.label, timezone: server.timezone,
    coreEntryId: null, isDefault: server.code === 'cn', enabled: true, sources: [], staticallyAdded: true,
  };
}
function toGame(game: StaticGame): CatalogGame {
  const iconUrl = gameIdentityOfId(game.id).iconUrl || null;
  return {
    id: game.id, name: game.name, nameEn: null, iconUrl, color: null, sortOrder: game.sort,
    servers: game.servers.map((server) => ({ ...toServer(server), gameId: game.id })),
  };
}

/** API 目录 + 参考插件目录：已有游戏补外服，新游戏追加；已有 sources 不改。 */
export function mergeCatalog(apiGames: CatalogGame[]): CatalogGame[] {
  const byId = new Map(apiGames.map((game) => [game.id, { ...game, servers: [...game.servers] }]));
  for (const game of STATIC.games) {
    const existing = byId.get(game.id);
    if (!existing) {
      byId.set(game.id, toGame(game));
      continue;
    }
    const known = new Set(existing.servers.map((server) => server.id));
    for (const server of game.servers) {
      if (!known.has(server.id)) {
        existing.servers.push({ ...toServer(server), gameId: game.id, isDefault: existing.servers.length === 0 });
      }
    }
  }
  return [...byId.values()].sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name, 'zh-CN'));
}

/** 有 active source 才视为当前有排期数据。 */
export function serverAvailable(server: CatalogServer): boolean {
  return server.enabled && server.sources.length > 0;
}

export function availableServerIds(games: CatalogGame[], code = 'cn'): string[] {
  return games.flatMap((game) => game.servers
    .filter((server) => server.code === code && serverAvailable(server))
    .map((server) => server.id));
}
