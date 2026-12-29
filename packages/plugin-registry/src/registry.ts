// 内部插件注册表（P1）。
//
// 只保存**声明**，不做采集、不写数据库。自动调度与手动同步都从同一份注册表
// 解析本轮采集范围（resolveCollectionPlan），避免"登记完整目录"和"选择本轮范围"混淆。
import { PLUGIN_CONTRACT_VERSION, isIanaTimezone } from './contract.ts';
import type { GamePlugin, ServerDescriptor, SourceDescriptor } from './contract.ts';
import {
  ContractVersionError,
  DuplicatePluginError,
  DuplicateServerError,
  DuplicateSourceError,
  InvalidPluginError,
  InvalidTimezoneError,
  UnknownServerError,
  UnknownServerReferenceError,
} from './errors.ts';

/** 已注册的区服：声明字段 + 来源插件 id。 */
export interface RegisteredServer extends ServerDescriptor {
  pluginId: string;
}

/** 采集范围解析结果：一个区服 + 归属插件 + 本轮要采集的来源。 */
export interface CollectionPlanItem {
  serverId: string;
  pluginId: string;
  sources: SourceDescriptor[];
}

export interface ResolveCollectionPlanInput {
  serverIds: readonly string[];
}

export interface GapsInput {
  requiredServerIds: readonly string[];
}

function assertPluginShape(plugin: GamePlugin): void {
  if (!plugin || typeof plugin !== 'object') throw new InvalidPluginError('', '插件必须是对象');
  if (typeof plugin.id !== 'string' || plugin.id.trim() === '') {
    throw new InvalidPluginError(String(plugin.id ?? ''), '缺少非空 id');
  }
  if (typeof plugin.contractVersion !== 'number') {
    throw new InvalidPluginError(plugin.id, 'contractVersion 必须是数字');
  }
  if (!Array.isArray(plugin.games) || !Array.isArray(plugin.servers) || !Array.isArray(plugin.sources)) {
    throw new InvalidPluginError(plugin.id, 'games / servers / sources 必须是数组');
  }

  const gameIds = new Set<string>();
  for (const game of plugin.games) {
    if (!game || typeof game.id !== 'string' || game.id.trim() === '') {
      throw new InvalidPluginError(plugin.id, 'game 缺少非空 id');
    }
    if (gameIds.has(game.id)) throw new InvalidPluginError(plugin.id, `game id 重复：${game.id}`);
    gameIds.add(game.id);
  }

  for (const server of plugin.servers) {
    if (!server || typeof server.id !== 'string' || server.id.trim() === '') {
      throw new InvalidPluginError(plugin.id, 'server 缺少非空 id');
    }
    if (typeof server.gameId !== 'string' || server.gameId.trim() === '') {
      throw new InvalidPluginError(plugin.id, `server ${server.id} 缺少 gameId`);
    }
    if (typeof server.timezone !== 'string') {
      throw new InvalidPluginError(plugin.id, `server ${server.id} 缺少 timezone`);
    }
  }

  for (const source of plugin.sources) {
    if (!source || typeof source.id !== 'string' || source.id.trim() === '') {
      throw new InvalidPluginError(plugin.id, 'source 缺少非空 id');
    }
    if (typeof source.serverId !== 'string' || source.serverId.trim() === '') {
      throw new InvalidPluginError(plugin.id, `source ${source.id} 缺少 serverId`);
    }
  }
}

export class PluginRegistry {
  private readonly plugins = new Map<string, GamePlugin>();
  private readonly servers = new Map<string, RegisteredServer>();
  private readonly sources = new Map<string, SourceDescriptor & { pluginId: string }>();

  /**
   * 注册一个插件。校验顺序：
   * 结构 → 契约版本 → 本插件内 server 唯一 → 跨插件 server 唯一 → 时区合法 →
   * 本插件内 / 跨插件 source 唯一 → source 引用的 server 存在。
   * 全部通过后才写入内部映射，失败不改变注册表状态。
   */
  register(plugin: GamePlugin): void {
    assertPluginShape(plugin);
    if (this.plugins.has(plugin.id)) throw new DuplicatePluginError(plugin.id);
    if (plugin.contractVersion !== PLUGIN_CONTRACT_VERSION) {
      throw new ContractVersionError(plugin.id, PLUGIN_CONTRACT_VERSION, plugin.contractVersion);
    }

    const newServers = new Map<string, RegisteredServer>();
    for (const server of plugin.servers) {
      if (newServers.has(server.id)) throw new DuplicateServerError(server.id, plugin.id);
      const existing = this.servers.get(server.id);
      if (existing) throw new DuplicateServerError(server.id, plugin.id, existing.pluginId);
      if (!isIanaTimezone(server.timezone)) {
        throw new InvalidTimezoneError(plugin.id, server.id, server.timezone);
      }
      newServers.set(server.id, { ...server, pluginId: plugin.id });
    }

    const newSources = new Map<string, SourceDescriptor & { pluginId: string }>();
    for (const source of plugin.sources) {
      if (newSources.has(source.id)) throw new DuplicateSourceError(plugin.id, source.id);
      const existing = this.sources.get(source.id);
      if (existing) throw new DuplicateSourceError(plugin.id, source.id, existing.pluginId);
      const serverExists = newServers.has(source.serverId) || this.servers.has(source.serverId);
      if (!serverExists) throw new UnknownServerReferenceError(plugin.id, source.id, source.serverId);
      newSources.set(source.id, { ...source, pluginId: plugin.id });
    }

    // 校验全部通过，才提交。
    this.plugins.set(plugin.id, plugin);
    for (const [id, server] of newServers) this.servers.set(id, server);
    for (const [id, source] of newSources) this.sources.set(id, source);
  }

  listPlugins(): GamePlugin[] {
    return [...this.plugins.values()];
  }

  getPlugin(id: string): GamePlugin | undefined {
    return this.plugins.get(id);
  }

  getServer(id: string): RegisteredServer | undefined {
    return this.servers.get(id);
  }

  listServers(): RegisteredServer[] {
    return [...this.servers.values()];
  }

  /** 已注册来源；传 serverId 时只返回该区服的来源。 */
  listSources(serverId?: string): SourceDescriptor[] {
    const all = [...this.sources.values()]
      .filter((source) => serverId === undefined || source.serverId === serverId)
      // 对外只暴露契约字段，不泄漏内部归属信息。
      .map((source) => {
        const { pluginId, ...descriptor } = source;
        void pluginId;
        return descriptor;
      });
    return all;
  }

  hasServer(id: string): boolean {
    return this.servers.has(id);
  }

  /**
   * 把"本轮要采集的 server id 列表"解析成采集计划：每个区服带上归属插件与来源。
   * 任一 serverId 未注册即抛 UnknownServerError（不返回部分计划）。
   */
  resolveCollectionPlan(input: ResolveCollectionPlanInput): CollectionPlanItem[] {
    const ids = input?.serverIds ?? [];
    if (!Array.isArray(ids)) throw new InvalidPluginError('', 'serverIds 必须是数组');
    return ids.map((serverId) => {
      const server = this.servers.get(serverId);
      if (!server) throw new UnknownServerError(serverId);
      return { serverId, pluginId: server.pluginId, sources: this.listSources(serverId) };
    });
  }

  /** 返回 requiredServerIds 中尚未注册的 server id 集合。 */
  gaps(input: GapsInput): Set<string> {
    const missing = new Set<string>();
    for (const id of input?.requiredServerIds ?? []) {
      if (!this.servers.has(id)) missing.add(id);
    }
    return missing;
  }
}
