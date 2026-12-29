// P9/P10：生产官方插件注册表 —— 只注册来自独立插件包的插件。
//
// 生产 `buildPluginRuntime` 使用本函数注册 50 个官方插件包；核心不再执行任何
// first-party / generated 旧实现（P10 已删除那些源码）。
import type { GamePlugin } from './contract.ts';
import { PluginRegistry } from './registry.ts';

export async function createOfficialRegistry(options: { externalPlugins: readonly GamePlugin[] }): Promise<PluginRegistry> {
  const registry = new PluginRegistry();
  for (const plugin of options.externalPlugins) registry.register(plugin);
  return registry;
}
