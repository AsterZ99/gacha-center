// 采集器引用常量（`PluginCollector.ref`）：与统一执行入口的采集器工厂表键一致。
//
// P10：旧 first-party / game-plugins / compat 插件生成函数已删除。核心不再内置 bstar / hl /
// wuwa 的采集器实现（它们由 50 个官方插件包通过 SDK 采集器提供）；这里只保留生产仍需要的
// 采集器 ref 常量（供来源声明与 `collectorFactories` 键复用）与最小引擎类型。

/** core 采集执行入口只需要 listGames()；与 `CollectionRuntimeEngine` 的公共面一致。 */
export interface CoreCompatEngine {
  listGames(): Promise<Array<Record<string, unknown>>>;
}

/** core 通用采集器（`gacha-calendar-core`）：走 syncAll 的 `engine.refresh()` 默认路径。 */
export const CORE_COLLECTOR_REF = 'gacha-calendar-core';
/** 蓝色星原整区服自定义采集器 ref（现由官方 `@gacha-center/plugin-bstar` 包提供实现）。 */
export const BSTAR_COLLECTOR_REF = 'custom-bstar';
/** 鸣潮活动侧覆盖采集器 ref（现由官方 `@gacha-center/plugin-wuwa` 包提供实现）。 */
export const WUWA_EVENT_COLLECTOR_REF = 'wuwa-event-override';
/** 碧蓝航线卡池侧覆盖采集器 ref（现由官方 `@gacha-center/plugin-azur-lane` 包提供实现）。 */
export const HL_GACHA_COLLECTOR_REF = 'hl-gacha-override';
