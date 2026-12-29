// SQLite 版「游戏/区服/来源目录」仓库 —— 与 MariaDB src/repositories/games.ts 同名同返回结构。
// 只读；Web 的筛选与标签数据源。类型直接从 MariaDB 版 `import type` 复用（运行时零依赖）。
import type { AsyncDatabase } from '../connection.ts';
import type {
  CatalogGameRow, CatalogServerRow, CatalogSourceRow,
} from '../../repositories/games.ts';

export type { CatalogGameRow, CatalogServerRow, CatalogSourceRow };

interface Row {
  game_id: string;
  game_name: string;
  game_name_en: string | null;
  icon_url: string | null;
  color: string | null;
  sort_order: number;
  server_id: string;
  server_code: string;
  server_label: string;
  timezone: string;
  core_entry_id: string | null;
  is_default: number;
  enabled: number;
  source_side: string | null;
  source_key: string | null;
  source_label: string | null;
  source_url: string | null;
  source_trust: string | null;
}

export async function listCatalogGames(db: AsyncDatabase): Promise<CatalogGameRow[]> {
  const rows = await db.prepare(
    `SELECT g.id AS game_id, g.name AS game_name, g.name_en AS game_name_en, g.icon_url, g.color, g.sort_order,
            s.id AS server_id, s.code AS server_code, s.label AS server_label, s.timezone, s.core_entry_id,
            s.is_default, s.enabled,
            src.side AS source_side, src.source_key, src.label AS source_label, src.url AS source_url, src.trust AS source_trust
       FROM games g
       JOIN game_servers s ON s.game_id = g.id
       LEFT JOIN sources src ON src.game_server_id = s.id AND src.is_active = 1
      ORDER BY g.sort_order, g.name, s.is_default DESC, s.id, src.side`,
  ).all<Row>();
  const games = new Map<string, CatalogGameRow>();
  for (const r of rows) {
    let game = games.get(r.game_id);
    if (!game) {
      game = {
        id: r.game_id, name: r.game_name, nameEn: r.game_name_en, iconUrl: r.icon_url,
        color: r.color, sortOrder: Number(r.sort_order), servers: [],
      };
      games.set(r.game_id, game);
    }
    let server = game.servers.find((s) => s.id === r.server_id);
    if (!server) {
      server = {
        id: r.server_id, gameId: r.game_id, code: r.server_code, label: r.server_label,
        timezone: r.timezone, coreEntryId: r.core_entry_id,
        isDefault: Number(r.is_default) === 1, enabled: Number(r.enabled) === 1, sources: [],
      };
      game.servers.push(server);
    }
    if (r.source_side) {
      const source: CatalogSourceRow = {
        side: r.source_side as 'gacha' | 'event',
        sourceKey: String(r.source_key ?? ''),
        label: String(r.source_label ?? ''),
        url: r.source_url,
        trust: String(r.source_trust ?? 'third_party'),
      };
      server.sources.push(source);
    }
  }
  return [...games.values()];
}
