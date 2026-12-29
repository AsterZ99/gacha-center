import type { GamePlugin, PluginCollector } from './contract.ts';
export type CollectorSide = 'gacha' | 'event';
/** 核心给采集器的最小上下文（不暴露数据库/存储/服务端）。 */
export interface CollectorContext {
    /** 核心的统一 transport fetch：受条目级预算约束并计入 attempts 统计。 */
    fetch: typeof fetch;
    now: () => number;
}
/** 一个待入库的排期条目；字段与核心 CoreSideItem 结构兼容（SDK 稳定性约束）。 */
export interface CollectorItem {
    key?: string;
    sourceNamespace?: string | null;
    noticeId?: string | null;
    itemId?: string | null;
    title?: string;
    show?: string;
    roles?: string[];
    startTs?: number | null;
    endTs?: number | null;
    startsConfidence?: 'exact' | 'inferred' | 'unknown';
    endsConfidence?: 'exact' | 'inferred' | 'unknown';
    tz?: string;
    raw?: string;
    source?: string;
    category?: string;
}
export interface CollectorFailure {
    kind: 'down' | 'nomatch';
    reason?: string;
}
export interface CollectorResult {
    items: CollectorItem[];
    /** 显式失败；不填时，items 为空按 nomatch 处理。 */
    fail?: CollectorFailure | null;
    stale?: boolean;
}
/** 单侧采集器：返回该侧的全部条目（未排序/未过滤由核心统一处理）。 */
export type SideCollector = (context: CollectorContext) => Promise<CollectorResult>;
/** 整区服采集器返回：同时提供 gacha/event 两侧（用于 core 未收录的整区服源）。 */
export interface EntryCollectorResult {
    gacha?: CollectorItem[];
    events?: CollectorItem[];
    gachaFail?: CollectorFailure | null;
    eventFail?: CollectorFailure | null;
    gachaStale?: boolean;
    eventStale?: boolean;
}
/** 整区服采集器（自定义 provider）：核心负责构造目录 entry，插件只返回整区服记录。 */
export type EntryCollector = (context: CollectorContext) => Promise<EntryCollectorResult>;
export interface EntryCollectorDefinition {
    id: string;
    gameServerId: string;
    collect: EntryCollector;
}
export declare function defineEntryCollector(definition: EntryCollectorDefinition): EntryCollectorDefinition;
/** 来源级采集器声明：id 即 SourceDescriptor.collector.ref。 */
export interface SideCollectorDefinition {
    id: string;
    gameServerId: string;
    side: CollectorSide;
    collect: SideCollector;
}
/** 恒等 helper：让插件模块获得类型检查与可读的声明形态。 */
export declare function defineSideCollector(definition: SideCollectorDefinition): SideCollectorDefinition;
/** 一个可独立发布的插件模块：manifest + 可选的采集器实现。 */
export interface GamePluginModule {
    plugin: GamePlugin;
    collectors?: readonly SideCollectorDefinition[];
    entryCollectors?: readonly EntryCollectorDefinition[];
}
export declare function definePluginModule(module: GamePluginModule): GamePluginModule;
/** 复用通用 core 采集器的固定引用。 */
export declare const CORE_COLLECTOR_REF = "gacha-calendar-core";
export declare const CORE_COLLECTOR: PluginCollector;
