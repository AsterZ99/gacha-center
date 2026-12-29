// 统一插件采集执行入口（P4）。
//
// 目标：定时采集（apps/server buildSyncTask）与手动同步（scripts/sync-once.ts）都从**同一份**
// 插件注册表取得目录、解析本轮启用的区服和来源，并找到对应采集器。
//
// 本文件是"注册表声明 → syncAll 输入"的唯一装配点：
//   · `catalog`：主体由注册表声明派生（不复用 buildCatalog 的目录口径），但 `gameName`
//     沿用旧 `buildCatalog` 的 `summary.name` 公式（见 gameNameOf）；
//   · `customEntries` / `recordOverrides`：按来源级 `collector` 的 ref 在
//     `DEFAULT_COLLECTOR_FACTORIES` 找到实现后装配；
//   · 执行控制、来源健康、匹配与入库仍由 `syncAll` 负责，这里不重复任何匹配逻辑。
import type {
  CatalogEntry,
  CatalogSource,
  CustomEntryProvider,
  RecordOverride,
} from '@gacha-center/calendar-adapter';
import { CORE_COLLECTOR_REF } from './collector-refs.ts';
import type { GamePlugin, PluginCollector, SourceDescriptor } from './contract.ts';
import type { PluginRegistry, RegisteredServer } from './registry.ts';
import { CollectorBindingMismatchError, type CollectorBindingDescriptor } from './errors.ts';

/** 采集执行入口只需要 listGames() 的公共面（server 的 core engine 与本模块解耦）。 */
export interface CollectionRuntimeEngine {
  listGames(): Promise<Array<Record<string, unknown>>>;
}

/** 采集器工厂上下文：网络与时钟可注入（测试不触网、不读系统时钟）。 */
export interface CollectorFactoryContext {
  fetchImpl: typeof fetch;
  now: () => number;
  /** 整区服 SDK 采集器需要构造 provider entry；来源级工厂可忽略。 */
  entry?: CatalogEntry;
}

/**
 * 统一 transport 的最小结构面（`NodeTransport` 结构上满足，避免本包依赖其具体类型）。
 * 自定义采集器的 HTTP 请求经 `transport.fetchRaw` 发出：与 core 共用同一条目预算
 * （`withEntry` 的截止时间）并计入 `transport.stats.attempts`（→ 该侧 requestCount）。
 */
export interface CollectionTransport {
  fetchRaw(url: string | URL, init?: RequestInit): Promise<Response>;
}

/**
 * 由统一 transport 派生 `fetchImpl`：
 * 自定义采集器（来自官方插件包或未来插件）发出的请求因此与 core 走同一个 transport ——
 * 受 `withEntry` 的条目预算（截止时间）约束，每次尝试也计入 `transport.stats.attempts`。
 * `RequestInfo` 为 `Request` 时取 `.url`；`URL` 直接透传。
 */
function transportFetch(transport: CollectionTransport): typeof fetch {
  return (input: string | URL | Request, init?: RequestInit) =>
    transport.fetchRaw(typeof input === 'string' ? input : input instanceof URL ? input : input.url, init);
}

/**
 * 一个 collector 的实现绑定：
 *   · none          → 无绑定，syncAll 走 `engine.refresh()` 默认路径（core）；
 *   · custom-entry  → 整区服 `CustomEntryProvider`（如 bstar）；
 *   · record-override → 单侧 `RecordOverride`（如 wuwa event / hl gacha）。
 */
export type CollectorBinding =
  | { kind: 'none' }
  | { kind: 'custom-entry'; provider: CustomEntryProvider }
  | { kind: 'record-override'; override: RecordOverride };

export interface CollectorFactoryBindingMeta extends CollectorBindingDescriptor {}

/**
 * 采集器工厂：可附带 `binding` 元数据（ref / gameServerId / side）。
 * 核心装配时会将该元数据与 source 声明比对；错绑直接拒绝加载（P8）。
 */
export type CollectorFactory = ((context: CollectorFactoryContext) => CollectorBinding) & {
  binding?: CollectorFactoryBindingMeta;
};

/**
 * 默认采集器工厂表：键 = `PluginCollector.ref`，可被 `collectorFactories` 覆盖 / 扩展。
 *
 * P10：核心只保留 core 通用采集器（走 `engine.refresh()`）。bstar / hl / wuwa 等自定义采集器
 * 不再内置于核心，改由 50 个官方插件包通过 SDK 采集器（`createSdkCollectorFactories`）在
 * `collectorFactories` 中提供实现。
 */
export const DEFAULT_COLLECTOR_FACTORIES: Readonly<Record<string, CollectorFactory>> = {
  [CORE_COLLECTOR_REF]: () => ({ kind: 'none' }),
};

/** 工厂实际返回的绑定（provider entry / record override）与 source 声明不一致时抛错。 */
function actualBindingMismatches(
  expected: { ref: string; gameServerId: string; sides: Set<string> },
  actual: CollectorFactoryBindingMeta,
): string[] {
  const mismatches: string[] = [];
  if (actual.ref !== undefined && actual.ref !== expected.ref) {
    mismatches.push(`ref 期望 ${expected.ref}，实际 ${actual.ref}`);
  }
  if (actual.gameServerId !== expected.gameServerId) {
    mismatches.push(`gameServerId 期望 ${expected.gameServerId}，实际 ${actual.gameServerId}`);
  }
  if (actual.side !== undefined && !expected.sides.has(actual.side)) {
    mismatches.push(`side 期望 ${[...expected.sides].join('/')}，实际 ${actual.side}`);
  }
  return mismatches;
}

/** 未知采集器引用：来源声明了 `collector.ref`，但工厂表里没有对应实现。 */
export class UnknownCollectorError extends Error {
  readonly code = 'UNKNOWN_COLLECTOR' as const;
  readonly ref: string | null;
  readonly sourceKey: string;

  constructor(ref: string | undefined, sourceKey: string) {
    super(`未知采集器引用 "${ref ?? '(空)'}"（来源 ${sourceKey}）：collectorFactories 中没有实现`);
    this.name = 'UnknownCollectorError';
    this.ref = ref ?? null;
    this.sourceKey = sourceKey;
  }
}

/** 来源 id 不以 `:gacha` / `:event` 结尾：无法判定 side。 */
export class InvalidSourceSideError extends Error {
  readonly code = 'INVALID_SOURCE_SIDE' as const;
  readonly sourceKey: string;

  constructor(sourceKey: string) {
    super(`来源 id 必须以 :gacha 或 :event 结尾：${sourceKey}`);
    this.name = 'InvalidSourceSideError';
    this.sourceKey = sourceKey;
  }
}

export interface PluginCollectionRuntimeOptions {
  registry: PluginRegistry;
  /** 用于补全 gameName（summary.name）/ iconUrl（`engine.listGames()`）。 */
  engine: CollectionRuntimeEngine;
  now?: () => number;
  fetchImpl?: typeof fetch;
  /**
   * 统一 transport（`NodeTransport` 结构上满足）：传了它，自定义采集器与 core 共用
   * 同一条目预算与 attempts 统计（`fetchImpl` 由 `transport.fetchRaw` 派生）。
   * 显式 `fetchImpl` 优先级更高（向后兼容 / 测试注入）。
   */
  transport?: CollectionTransport;
  /** 覆盖 / 扩展默认采集器工厂表。 */
  collectorFactories?: Record<string, CollectorFactory>;
}

export interface PluginCollectionRuntime {
  /** 与旧 `[...buildCatalog(games), BSTAR_ENTRY]` 等价的目录（按 gameServerId 排序）。 */
  catalog: CatalogEntry[];
  /** 整区服自定义 provider（bstar）。 */
  customEntries: CustomEntryProvider[];
  /** 单侧覆盖（wuwa event / hl gacha）。 */
  recordOverrides: RecordOverride[];
  /** catalog 的 gameServerId 顺序（= catalog.map(e => e.gameServerId)）。 */
  serverIds: string[];
  /** Map<sourceKey, 解析后的 collector ref>（如 wuwa:event → 'wuwa-event-override'）。 */
  collectorRefs: Map<string, string>;
  /** Map<sourceKey, 解析后的 PluginCollector>。 */
  sourceCollectors: Map<string, PluginCollector>;
  /** 诊断：某来源解析到的采集器（kind + ref）；未知 sourceKey 返回 undefined。 */
  collectorForSource(sourceKey: string): PluginCollector | undefined;
}

/** 与 core `splitCoreEntryId` 相同的分区约定：`id.lastIndexOf('-')` 后为 suffix；无 '-' 时 `cn`。 */
function serverCodeOf(serverId: string): string {
  const index = serverId.lastIndexOf('-');
  return index < 0 ? 'cn' : serverId.slice(index + 1);
}

/** 旧 `buildCatalog` 的区服后缀正则（注意「繁中服」不在其中，要保持同口径）。 */
const SERVER_SUFFIX_PATTERN = /[·・]\s*(国服|日服|国际服|台服|韩服|东南亚服)\s*$/;

/**
 * `gameName` 沿用旧 `buildCatalog` 的公式：summary 存在且 `name` 非空时取
 * `summary.name` 去区服后缀（去完为空则回退 `server.gameId`）；summary 缺失 / `name`
 * 为空时回退插件 `games[].title`（bstar 无 summary → 仍「蓝色星原：旅谣」）。
 */
function gameNameOf(
  summary: Record<string, unknown> | undefined,
  server: RegisteredServer,
  pluginTitle: string,
): string {
  const rawName = summary?.name;
  if (rawName == null || String(rawName).trim() === '') return pluginTitle;
  return String(rawName).replace(SERVER_SUFFIX_PATTERN, '').trim() || server.gameId;
}

/** side 只从 `source.id` 的 `:gacha` / `:event` 后缀取，并校验合法性（非法即抛错）。 */
function sideOfSourceId(sourceId: string): CatalogSource['side'] {
  const suffix = sourceId.slice(sourceId.lastIndexOf(':') + 1);
  if (suffix !== 'gacha' && suffix !== 'event') throw new InvalidSourceSideError(sourceId);
  return suffix;
}

/**
 * 来源级采集器的解析顺序：`SourceDescriptor.collector` → `GamePlugin.collector` → core。
 * core 的 ref 统一归一为 `gacha-calendar-core`。
 */
interface ResolvedCollector {
  kind: 'core' | 'custom';
  ref: string;
}

function resolveCollector(source: SourceDescriptor, plugin: GamePlugin): ResolvedCollector {
  const declared = source.collector ?? plugin.collector;
  if (!declared) return { kind: 'core', ref: CORE_COLLECTOR_REF };
  if (declared.kind === 'core') return { kind: 'core', ref: declared.ref ?? CORE_COLLECTOR_REF };
  if (!declared.ref) throw new UnknownCollectorError(undefined, source.id);
  return { kind: 'custom', ref: declared.ref };
}

/**
 * 建立统一插件采集执行入口。
 *
 * `catalog` 主体由注册表声明派生（不再调用 `buildCatalog`）：
 *   gameServerId=server.id；gameId=server.gameId；
 *   gameName=旧 buildCatalog 同公式：summary 存在且 name 非空时取 summary.name 去区服后缀，
 *           否则回退插件 games[].title（bstar 无 summary → 蓝色星原：旅谣）；
 *   serverLabel=server.regionLabel；timezone=server.timezone；coreEntryId=server.id；
 *   serverCode=按 core 分区约定；iconUrl=engine.listGames() 的 icon（有才带上）；
 *   sources=registry.listSources(server.id) → { side, sourceKey, label, url, trust }。
 *
 * 采集器装配：某 server 的所有来源共用同一个非 core 整区服 provider → 加入 customEntries；
 * 带 overrides 的来源 → 去重收集 recordOverrides；未知 ref 抛 UnknownCollectorError。
 */
export async function createPluginCollectionRuntime(
  options: PluginCollectionRuntimeOptions,
): Promise<PluginCollectionRuntime> {
  const { registry, engine } = options;
  const now = options.now ?? (() => Date.now());
  // fetchImpl 优先级：显式 options.fetchImpl > options.transport 派生 > globalThis.fetch。
  // 传入 transport 时，自定义采集器与 core 共用同一条目预算与 attempts 统计（见 transportFetch）。
  const fetchImpl: typeof fetch = options.fetchImpl
    ?? (options.transport ? transportFetch(options.transport) : globalThis.fetch);
  const collectorFactories: Record<string, CollectorFactory> = {
    ...DEFAULT_COLLECTOR_FACTORIES,
    ...(options.collectorFactories ?? {}),
  };

  const summaryById = new Map<string, Record<string, unknown>>();
  for (const summary of await engine.listGames()) {
    if (summary && typeof summary.id === 'string') summaryById.set(summary.id, summary);
  }

  const catalog: CatalogEntry[] = [];
  const collectorBySourceKey = new Map<string, ResolvedCollector>();
  const groups: Array<{ server: RegisteredServer; sources: SourceDescriptor[] }> = [];

  // 按 gameServerId 排序：输出稳定，也便于与旧口径 sort 后比较。
  const servers = [...registry.listServers()].sort((a, b) => a.id.localeCompare(b.id));
  for (const server of servers) {
    const plugin = registry.getPlugin(server.pluginId);
    if (!plugin) throw new Error(`插件注册表缺少区服 ${server.id} 的归属插件 ${server.pluginId}`);
    const game = plugin.games.find((candidate) => candidate.id === server.gameId);
    if (!game) throw new Error(`插件 ${plugin.id} 未声明区服 ${server.id} 对应的游戏 ${server.gameId}`);

    const descriptors = registry.listSources(server.id);
    const sources: CatalogSource[] = [];
    for (const descriptor of descriptors) {
      const side = sideOfSourceId(descriptor.id);
      const collector = resolveCollector(descriptor, plugin);
      const factory = collectorFactories[collector.ref];
      if (typeof factory !== 'function') {
        throw new UnknownCollectorError(collector.ref, descriptor.id);
      }
      // P8 边界校验：工厂声明的绑定必须与插件 source 声明一致（ref / 区服 / 来源侧）。
      // 主要覆盖面是 SDK 采集器与内置自定义工厂；未声明 binding 的兼容工厂跳过。
      const binding = factory.binding;
      if (binding) {
        const expected = { gameServerId: server.id, side };
        const mismatches: string[] = [];
        if (binding.ref !== collector.ref) mismatches.push(`ref 期望 ${collector.ref}，实际 ${binding.ref}`);
        if (binding.gameServerId !== expected.gameServerId) {
          mismatches.push(`gameServerId 期望 ${expected.gameServerId}，实际 ${binding.gameServerId}`);
        }
        if (binding.side !== undefined && binding.side !== expected.side) {
          mismatches.push(`side 期望 ${expected.side}，实际 ${binding.side}`);
        }
        if (mismatches.length > 0) {
          throw new CollectorBindingMismatchError(descriptor.id, collector.ref, expected, binding, mismatches);
        }
      }
      collectorBySourceKey.set(descriptor.id, collector);
      sources.push({
        side,
        sourceKey: descriptor.id,
        label: descriptor.label,
        url: descriptor.url ?? null,
        trust: descriptor.trust,
      });
    }

    // gameName 用旧 buildCatalog 的 summary.name 公式（summary 缺失 / name 为空 → 插件 games[].title）；
    // iconUrl 只在 engine.listGames() 认识这个区服时补上（bstar 不在 core 列表 → 不带字段）。
    const summary = summaryById.get(server.id);
    catalog.push({
      gameServerId: server.id,
      gameId: server.gameId,
      gameName: gameNameOf(summary, server, game.title),
      serverLabel: server.regionLabel,
      serverCode: serverCodeOf(server.id),
      timezone: server.timezone,
      coreEntryId: server.id,
      ...(summary ? { iconUrl: (summary.icon as string | null | undefined) ?? null } : {}),
      sources,
    });
    groups.push({ server, sources: descriptors });
  }

  const catalogByServerId = new Map(catalog.map((entry) => [entry.gameServerId, entry]));

  const customEntries: CustomEntryProvider[] = [];
  const recordOverrides: RecordOverride[] = [];
  const seenOverrides = new Set<string>();

  for (const group of groups) {
    const refs = [...new Set(group.sources.map((source) => collectorBySourceKey.get(source.id)!.ref))];
    for (const ref of refs) {
      const binding = collectorFactories[ref]({ fetchImpl, now, entry: catalogByServerId.get(group.server.id) });
      if (binding.kind === 'none') continue;
      // P8 二次守卫：不能只信工厂元数据，必须校验工厂实际返回的 provider.entry / override。
      // 这样没有 binding 元数据的旧式工厂也无法把 other-server 的采集结果塞进本来源。
      const expectedSources = group.sources.filter(
        (source) => collectorBySourceKey.get(source.id)!.ref === ref,
      );
      const expected = {
        ref,
        gameServerId: group.server.id,
        sides: new Set(expectedSources.map((source) => sideOfSourceId(source.id))),
      };
      const allServerSides = new Set(group.sources.map((source) => sideOfSourceId(source.id)));
      const sourceKey = expectedSources[0]?.id ?? ref;
      if (binding.kind === 'custom-entry') {
        // 整区服 provider 只有在覆盖该区服全部来源时才成立（bstar）。
        if (refs.length !== 1) {
          throw new Error(`区服 ${group.server.id} 的整区服采集器 ${ref} 不能与其他来源级采集器混用`);
        }
        const actual = { ref, gameServerId: binding.provider.entry.gameServerId };
        const mismatches = actualBindingMismatches(expected, actual);
        const actualSourceKeys = new Set(binding.provider.entry.sources.map((source) => source.sourceKey));
        for (const source of group.sources) {
          if (!actualSourceKeys.has(source.id)) {
            mismatches.push(`provider 未覆盖来源 ${source.id}（整区服采集器必须覆盖全部来源）`);
          }
        }
        for (const source of binding.provider.entry.sources) {
          if (!expected.sides.has(source.side)) {
            mismatches.push(`provider source ${source.sourceKey} 的 side ${source.side} 不属于本区服声明`);
          }
        }
        if (mismatches.length > 0) {
          throw new CollectorBindingMismatchError(sourceKey, ref, expected, actual, mismatches);
        }
        customEntries.push(binding.provider);
      } else if (binding.kind === 'record-override') {
        const actual = {
          ref,
          gameServerId: binding.override.gameServerId,
          side: binding.override.side,
        };
        const mismatches = actualBindingMismatches(expected, actual);
        // 单侧覆盖必须精确等于该 ref 覆盖的 source side；未声明 side 的旧式采集器
        // 只有在显式 coverage:'all' 且覆盖本区服全部来源时才允许（否则单侧停用仍会执行）。
        if (binding.override.side === undefined) {
          if (binding.override.coverage !== 'all') {
            mismatches.push("未声明 side 的旧式采集器必须声明 coverage: 'all'（整区服覆盖）");
          } else {
            if (refs.length !== 1) mismatches.push('整区服采集器不能与其他来源级采集器混用');
            for (const side of allServerSides) {
              if (!expected.sides.has(side)) {
                mismatches.push(`整区服采集器未覆盖来源侧 ${side}`);
              }
            }
          }
        } else if (expected.sides.size !== 1 || !expected.sides.has(binding.override.side)) {
          mismatches.push(`单侧采集器的 side ${binding.override.side} 必须精确匹配来源侧 ${[...expected.sides].join('/')}`);
        }
        if (mismatches.length > 0) {
          throw new CollectorBindingMismatchError(sourceKey, ref, expected, actual, mismatches);
        }
        const key = `${group.server.id}|${ref}`;
        if (seenOverrides.has(key)) continue;
        seenOverrides.add(key);
        recordOverrides.push(binding.override);
      }
    }
  }

  const collectorRefs = new Map<string, string>();
  for (const [sourceKey, collector] of collectorBySourceKey) {
    if (collector.ref) collectorRefs.set(sourceKey, collector.ref);
  }

  const serverIds = catalog.map((entry) => entry.gameServerId);
  return {
    catalog,
    customEntries,
    recordOverrides,
    serverIds,
    collectorRefs,
    sourceCollectors: new Map<string, PluginCollector>(collectorBySourceKey),
    collectorForSource: (sourceKey: string) => collectorBySourceKey.get(sourceKey),
  };
}
