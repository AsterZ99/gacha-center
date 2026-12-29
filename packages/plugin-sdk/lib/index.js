// @gacha-center/plugin-sdk —— P8 插件 SDK 公共入口
//
// 这是插件作者唯一需要 import 的包：声明契约（contract） + 采集器接口（collector）。
// 本包不依赖 `@gacha-center/calendar-adapter` / `database` / `server` / `plugin-registry`，
// 因此插件可以脱离核心源码独立开发与测试（见 docs/plugin-sdk.md）。
export * from './contract.js';
export * from './collector.js';
