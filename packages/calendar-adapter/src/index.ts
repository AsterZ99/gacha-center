// @gacha-center/calendar-adapter —— B1/B3 的落地入口
//
// 职责边界（见 docs/architecture.md §3）：
//   · 唯一 import `gacha-calendar-core` 的地方
//   · 把 core 的 Result JSON 归一成我们的领域对象（events + 来源/可信度）
//   · 身份判定与写入决策（纯函数，可穷举测试）
//   · 出网：超时 / 重试预算 / 限速 / 条目级截止时间
//
// 当前已完成：transport（B1）、upsert（B3）
// 待完成：storage（B2，等隔离库）、sync 编排（B4）、normalize（B3 另一半）
export * from './transport.ts';
export * from './upsert.ts';
export * from './normalize.ts';
export * from './sync-types.ts';
export * from './sync.ts';
export * from './memory-store.ts';
export * from './reminders.ts';
export * from './core-engine.ts';
export * from './custom-bstar.ts';
export { createSyncRecordOverrides, createWuwaEventOverride, fetchWuwaEventItems, parseWuwaEventPayload } from './wuwa-event.ts';

export { createHlGachaOverride, fetchHlGachaItems, parseHlGachaWikitext } from './hl-gacha.ts';
