// P8：SDK 采集器 → plugin-registry 采集执行入口（CollectorFactory）的边界适配。
//
// 插件作者只写 `@gacha-center/plugin-sdk` 的 `SideCollectorDefinition`；核心在这里把
// 「返回纯数据」的 SDK 结果映射回 syncAll 既有的 RecordOverride 形状（不把 CoreGameRecord
// / RecordOverride 这些核心内部类型暴露给插件）。
import type {
  CollectorFailure,
  CollectorItem,
  CollectorResult,
  EntryCollectorDefinition,
  EntryCollectorResult,
  SideCollectorDefinition,
} from '@gacha-center/plugin-sdk';
import type { CoreGameRecord, CoreSideFail, CoreSideItem, RecordOverride } from '@gacha-center/calendar-adapter';
import type { CollectorFactory } from './collection-runtime.ts';

function toCoreItems(items: readonly CollectorItem[]): CoreSideItem[] {
  return items.map((item) => ({ ...item }));
}

function failureOf(result: CollectorResult, items: CoreSideItem[]): CoreSideFail | null {
  if (result.fail !== undefined) {
    return result.fail === null ? null : { kind: result.fail.kind, reason: result.fail.reason };
  }
  return items.length === 0 ? { kind: 'nomatch', reason: 'collector returned no items' } : null;
}

function applySideResult(rec: CoreGameRecord, def: SideCollectorDefinition, result: CollectorResult): CoreGameRecord {
  const items = toCoreItems(result.items);
  const fail = failureOf(result, items);
  if (def.side === 'event') {
    return {
      ...rec,
      events: items,
      eventFail: fail,
      ...(result.stale === undefined ? {} : { eventStale: result.stale }),
    };
  }
  return {
    ...rec,
    gacha: items,
    gachaFail: fail,
    ...(result.stale === undefined ? {} : { gachaStale: result.stale }),
  };
}

/**
 * 把一个 SDK `SideCollectorDefinition` 适配为核心 `CollectorFactory`：
 *   · 核心只向 collect 提供 `{ fetch, now }`（不泄漏数据库/存储/服务端）；
 *   · collect 抛错 → 该侧 `down`（另一侧原样保留）；空 items → `nomatch`（除非显式 fail）。
 */
export function createSdkCollectorFactory(def: SideCollectorDefinition): CollectorFactory {
  const factory: CollectorFactory = ({ fetchImpl, now }) => {
    const override: RecordOverride = {
      gameServerId: def.gameServerId,
      side: def.side,
      async refresh(rec: CoreGameRecord): Promise<CoreGameRecord> {
        try {
          const result = await def.collect({ fetch: fetchImpl, now });
          return applySideResult(rec, def, result);
        } catch (error) {
          const fail: CoreSideFail = { kind: 'down', reason: (error as Error)?.message ?? String(error) };
          return def.side === 'event' ? { ...rec, eventFail: fail } : { ...rec, gachaFail: fail };
        }
      },
    };
    return { kind: 'record-override', override };
  };
  return Object.assign(factory, {
    binding: { ref: def.id, gameServerId: def.gameServerId, side: def.side },
  });
}

/** 插件模块的 `collectors` 数组 → `createPluginCollectionRuntime` 的 `collectorFactories` 表。 */
export function createSdkCollectorFactories(
  definitions: readonly SideCollectorDefinition[],
): Record<string, CollectorFactory> {
  const factories: Record<string, CollectorFactory> = {};
  for (const def of definitions) {
    if (Object.hasOwn(factories, def.id)) throw new Error(`重复的 SDK 采集器 id：${def.id}`);
    factories[def.id] = createSdkCollectorFactory(def);
  }
  return factories;
}

export type { CollectorFailure };

function toCoreRecord(result: EntryCollectorResult): CoreGameRecord {
  const gacha = toCoreItems(result.gacha ?? []);
  const events = toCoreItems(result.events ?? []);
  return {
    gacha,
    events,
    gachaFail: result.gachaFail === undefined
      ? (gacha.length ? null : { kind: 'nomatch', reason: 'entry collector returned no gacha items' })
      : result.gachaFail,
    eventFail: result.eventFail === undefined
      ? (events.length ? null : { kind: 'nomatch', reason: 'entry collector returned no event items' })
      : result.eventFail,
    ...(result.gachaStale === undefined ? {} : { gachaStale: result.gachaStale }),
    ...(result.eventStale === undefined ? {} : { eventStale: result.eventStale }),
  };
}

/** SDK 整区服采集器 → 核心 `custom-entry` CollectorFactory（entry 由 runtime 提供）。 */
export function createSdkEntryCollectorFactory(def: EntryCollectorDefinition): CollectorFactory {
  const factory: CollectorFactory = ({ fetchImpl, now, entry }) => {
    if (!entry) throw new Error(`SDK 整区服采集器 ${def.id} 缺少运行时 entry 上下文`);
    const provider = {
      entry,
      async refresh(): Promise<CoreGameRecord> {
        try {
          const result = await def.collect({ fetch: fetchImpl, now });
          return toCoreRecord(result);
        } catch (error) {
          const fail: CoreSideFail = { kind: 'down', reason: (error as Error)?.message ?? String(error) };
          return { gachaFail: fail, eventFail: fail };
        }
      },
    };
    return { kind: 'custom-entry', provider };
  };
  return Object.assign(factory, {
    binding: { ref: def.id, gameServerId: def.gameServerId },
  });
}

export function createSdkEntryCollectorFactories(
  definitions: readonly EntryCollectorDefinition[],
): Record<string, CollectorFactory> {
  const factories: Record<string, CollectorFactory> = {};
  for (const def of definitions) {
    if (Object.hasOwn(factories, def.id)) throw new Error(`重复的 SDK 整区服采集器 id：${def.id}`);
    factories[def.id] = createSdkEntryCollectorFactory(def);
  }
  return factories;
}
