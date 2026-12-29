// 插件声明 → 现有采集目标的兼容桥（P2 接线前）。
//
// 现有同步编排（apps/server / calendar-adapter）以"区服 id"（`game_server_id`，
// 对应 `SYNC_TARGET_IDS`）作为采集目标。P2 在真正把注册表接到调度之前，先用本文件把
// 插件声明映射回这套既有 id 列表，并输出一份只读目录快照供设置页 / 排障使用。
//
// 本文件是**纯函数**：不读数据库、不发网络请求、不修改注册表。
import type {
  MonthlyCardPreset,
  PluginCollector,
  PluginConfigField,
  RecurringTaskPreset,
  SourceDescriptor,
  SourceKind,
  SourceTrust,
  ThemeDescriptor,
} from './contract.ts';
import type { PluginRegistry } from './registry.ts';

/**
 * 该来源是否可用于"精确时刻"用途（具体时刻提醒、小时倒计时）。
 * `dateOnly: true` 的来源只给日期范围，端点具体时刻未知（ADR-020），一律排除出精确时刻用途。
 */
export function isPreciseSource(source: Pick<SourceDescriptor, 'dateOnly'>): boolean {
  return source.dateOnly !== true;
}

/**
 * 把"本轮要采集的区服"映射回现有采集目标 id 列表。
 *
 * - 输入为区服 id（= 现有 `SYNC_TARGET_IDS` 语义 = `CatalogEntry.gameServerId`）；
 * - 每个 id 必须已在注册表中登记，否则抛 `UnknownServerError`（不返回部分结果）；
 * - 去重并保持首次出现顺序；没有来源的区服没有采集目标，跳过。
 */
export function toSyncTargets(registry: PluginRegistry, serverIds: readonly string[]): string[] {
  const plan = registry.resolveCollectionPlan({ serverIds });
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of plan) {
    if (item.sources.length === 0) continue;
    if (seen.has(item.serverId)) continue;
    seen.add(item.serverId);
    out.push(item.serverId);
  }
  return out;
}

/** 目录快照里的来源。 */
export interface PluginCatalogSource {
  id: string;
  serverId: string;
  kind: SourceKind;
  trust: SourceTrust;
  label: string;
  url?: string;
  /** 是否仅日期精度（与 `SourceDescriptor.dateOnly` 语义一致，统一归一成布尔）。 */
  dateOnly: boolean;
}

/** 目录快照里的区服（带归属插件与来源）。 */
export interface PluginCatalogServer {
  id: string;
  gameId: string;
  regionLabel: string;
  timezone: string;
  pluginId: string;
  sources: PluginCatalogSource[];
}

/** 目录快照里的游戏（带其下区服 id）。 */
export interface PluginCatalogGame {
  id: string;
  title: string;
  aliases?: string[];
  serverIds: string[];
}

/** 单插件条目里的游戏（只暴露 API 需要的 id / title）。 */
export interface PluginCatalogEntryGame {
  id: string;
  title: string;
}

/** 单插件条目里的区服（公开字段，不含内部归属）。 */
export interface PluginCatalogEntryServer {
  id: string;
  gameId: string;
  regionLabel: string;
  timezone: string;
}

/**
 * 单个插件的目录条目（P3）：在游戏 / 区服 / 来源之外，携带该插件声明的
 * 配置字段、主题、周期任务与月卡预设。供 `GET /api/v1/plugins` 直接映射为 DTO。
 */
export interface PluginCatalogEntry {
  id: string;
  collector?: PluginCollector;
  games: PluginCatalogEntryGame[];
  servers: PluginCatalogEntryServer[];
  sources: PluginCatalogSource[];
  config?: PluginConfigField[];
  theme?: ThemeDescriptor;
  recurringTasks?: RecurringTaskPreset[];
  monthlyCards?: MonthlyCardPreset[];
}

/** 游戏 / 区服 / 来源目录快照。 */
export interface PluginCatalogSnapshot {
  games: PluginCatalogGame[];
  servers: PluginCatalogServer[];
  /** 扁平来源列表，便于按来源 id 检索。 */
  sources: PluginCatalogSource[];
  /** 按插件分组的完整目录条目（含 config / theme / 预设）；P3 新增，向后兼容。 */
  plugins: PluginCatalogEntry[];
}

function toCatalogSource(source: SourceDescriptor): PluginCatalogSource {
  const out: PluginCatalogSource = {
    id: source.id,
    serverId: source.serverId,
    kind: source.kind,
    trust: source.trust,
    label: source.label,
    dateOnly: source.dateOnly === true,
  };
  if (source.url) out.url = source.url;
  return out;
}

/**
 * 输出注册表的目录快照（游戏 / 区服 / 来源），按 id 排序保证确定性。
 * 纯函数：只读注册表，不改变其状态。
 */
export function pluginCatalog(registry: PluginRegistry): PluginCatalogSnapshot {
  const servers: PluginCatalogServer[] = registry
    .listServers()
    .map((server) => ({
      id: server.id,
      gameId: server.gameId,
      regionLabel: server.regionLabel,
      timezone: server.timezone,
      pluginId: server.pluginId,
      sources: registry
        .listSources(server.id)
        .map(toCatalogSource)
        .sort((a, b) => a.id.localeCompare(b.id)),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));

  // 游戏来自插件声明；区服 id 从已注册区服聚合（同一游戏可能跨插件 / 多区服）。
  const games = new Map<string, PluginCatalogGame>();
  for (const plugin of registry.listPlugins()) {
    for (const game of plugin.games) {
      if (!games.has(game.id)) {
        const entry: PluginCatalogGame = { id: game.id, title: game.title, serverIds: [] };
        if (game.aliases) entry.aliases = [...game.aliases];
        games.set(game.id, entry);
      }
    }
  }
  for (const server of servers) {
    const game = games.get(server.gameId);
    if (game && !game.serverIds.includes(server.id)) game.serverIds.push(server.id);
  }

  const gameList = [...games.values()].sort((a, b) => a.id.localeCompare(b.id));
  for (const game of gameList) game.serverIds.sort();

  const sources = servers.flatMap((server) => server.sources).sort((a, b) => a.id.localeCompare(b.id));

  // 按插件分组的完整条目：id 排序保证确定性。只复制声明字段，不触发采集。
  const pluginEntries: PluginCatalogEntry[] = registry
    .listPlugins()
    .map((plugin) => {
      const entry: PluginCatalogEntry = {
        id: plugin.id,
        games: plugin.games.map((game) => ({ id: game.id, title: game.title })),
        servers: plugin.servers
          .map((server) => ({
            id: server.id,
            gameId: server.gameId,
            regionLabel: server.regionLabel,
            timezone: server.timezone,
          }))
          .sort((a, b) => a.id.localeCompare(b.id)),
        sources: plugin.sources
          .map(toCatalogSource)
          .sort((a, b) => a.id.localeCompare(b.id)),
      };
      if (plugin.collector) entry.collector = plugin.collector;
      if (plugin.config) entry.config = plugin.config;
      if (plugin.theme) entry.theme = plugin.theme;
      if (plugin.recurringTasks) entry.recurringTasks = plugin.recurringTasks;
      if (plugin.monthlyCards) entry.monthlyCards = plugin.monthlyCards;
      return entry;
    })
    .sort((a, b) => a.id.localeCompare(b.id));

  return { games: gameList, servers, sources, plugins: pluginEntries };
}
