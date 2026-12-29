// P9：生产执行路径使用官方插件包的装配入口。
//
// - 注册表：外部插件接管 genshin/wuwa；其余 48 个仍由 core 生成（过渡期回退）。
// - 采集器：SDK 的 SideCollectorDefinition 经 createSdkCollectorFactories 接入统一 runtime。
import {
  createOfficialRegistry,
  createPluginCollectionRuntime,
  createSdkCollectorFactories,
  createSdkEntryCollectorFactories,
  type CollectionTransport,
} from '@gacha-center/plugin-registry';
import type { CoreCompatEngine } from '@gacha-center/plugin-registry';
import { OFFICIAL_PLUGIN_MODULES } from './plugin-modules.ts';

export interface BuildPluginRuntimeOptions {
  engine: CoreCompatEngine;
  now: () => number;
  transport?: CollectionTransport;
  fetchImpl?: typeof fetch;
}

export async function buildPluginRuntime(options: BuildPluginRuntimeOptions) {
  const externalPlugins = OFFICIAL_PLUGIN_MODULES.map((module) => module.plugin);
  const registry = await createOfficialRegistry({ externalPlugins });
  const sideCollectors = OFFICIAL_PLUGIN_MODULES.flatMap((module) => module.collectors ?? []);
  const entryCollectors = OFFICIAL_PLUGIN_MODULES.flatMap((module) => module.entryCollectors ?? []);
  const runtime = await createPluginCollectionRuntime({
    registry,
    engine: options.engine,
    now: options.now,
    transport: options.transport,
    fetchImpl: options.fetchImpl,
    collectorFactories: {
      ...createSdkCollectorFactories(sideCollectors),
      ...createSdkEntryCollectorFactories(entryCollectors),
    },
  });
  return { registry, runtime };
}
