// 目录路由：GET /api/v1/games（scope read）——Web 的筛选/标签数据源
import type { FastifyInstance } from 'fastify';
import { formatRfc3339, gamesResponseSchema } from '@gacha-center/shared';
import type { CatalogGameRow } from '@gacha-center/database';
import { requireScope } from '../auth.ts';

export interface GamesRouteDeps {
  listGames?: () => Promise<CatalogGameRow[]>;
  now?: () => number;
}

export function registerGamesRoutes(app: FastifyInstance, deps: GamesRouteDeps): void {
  const now = deps.now ?? (() => Date.now());
  if (!deps.listGames) return;
  app.get('/api/v1/games', { preHandler: [requireScope('read')] }, async () => {
    const items = await deps.listGames!();
    return gamesResponseSchema.parse({
      generatedAt: formatRfc3339(new Date(now()), 'Asia/Shanghai'),
      items: items.map((g) => ({
        ...g,
        servers: g.servers.map((s) => ({
          ...s,
          sources: s.sources.map((src) => ({ ...src, trust: src.trust as never })),
        })),
      })),
    });
  });
}
