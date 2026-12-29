// @gacha-center/plugin-registry —— 内部插件注册表
//
// P1：版本化契约（contract）、类型化错误（errors）、注册表（registry）。
// P2：「声明 → 采集目标」兼容桥（collection-plan）。
// P4：统一插件采集执行入口（collection-runtime）——目录 / 采集器 / overrides 从注册表派生。
// P5：周期任务与月卡规则插件化（recurring-rules）——rule → 平台可计算任务 / 月卡默认。
// P8：SDK 采集器 → 采集执行入口边界适配（sdk-collectors）。
// P9/P10：生产走 `createOfficialRegistry` + 50 个官方插件包；旧的第一方插件与生成器实现
//         （含兼容生成函数）已删除，只保留采集器 ref 常量（collector-refs）。
// 只做声明层与解析层：不接数据库、不改服务端启动、不发起网络请求。
export * from './contract.ts';
export * from './errors.ts';
export * from './registry.ts';
export * from './collector-refs.ts';
export * from './collection-plan.ts';
export * from './collection-runtime.ts';
export * from './sdk-collectors.ts';
export * from './recurring-rules.ts';
export * from './official-registry.ts';
