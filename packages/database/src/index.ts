// @gacha-center/database —— MariaDB 访问层入口
//
// 边界（docs/architecture.md §3）：
//   · 只有本包知道 drizzle schema 与 SQL；apps/server 不得直写 SQL（AGENTS §4）
//   · 迁移只由显式命令执行，应用启动时只校验版本（docs/database.md §8）
export * from './schema.ts';
export * from './connection.ts';
export * from './preflight.ts';
export * from './migrate.ts';
export * from './sync-store.ts';
export * from './repositories/events.ts';
export * from './repositories/games.ts';
export * from './repositories/api-clients.ts';
export * from './repositories/idempotency.ts';
export * from './repositories/reminders.ts';
export * from './repositories/ops.ts';
export * from './repositories/candidates.ts';
export * from './repositories/subscriptions.ts';
export * from './repositories/progress.ts';
export * from './repositories/preferences.ts';
export * from './repositories/recurring.ts';

// SQLite 旁路后端（D3）：用命名空间导出，避免与上面 MariaDB 同名仓库函数/错误类冲突。
export * as sqlite from './sqlite/index.ts';
// 平台无关的仓库契约类型（与 MariaDB 实现同构）。
export type * from './contract/types.ts';

// 应用级默认后端选择与统一仓库绑定（D4）：SQLite 默认 / MariaDB 显式（ADR-019）。
export * from './app-backend.ts';
