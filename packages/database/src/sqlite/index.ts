// SQLite 旁路实现汇总导出（与现有 MariaDB 实现并存，互不影响）。
//
// 用法（测试/后续服务端接线）：
//   import { openSqlite, toAsyncDatabase, initSqliteSchema } from '@gacha-center/database/src/sqlite/index.ts';
// 或按文件相对导入。注意：本目录**不**改动 packages/database/src/index.ts，需由 lead 决定是否加一行导出。
export * from './connection.ts';
export * from './schema.ts';
export * from './migrate.ts';
export * from './backup.ts';
export * from './repositories/preferences.ts';
export * from './repositories/progress.ts';
export * from './repositories/events.ts';
export * from './repositories/subscriptions.ts';
export * from './repositories/recurring.ts';
export * from './repositories/reminders.ts';
export * from './repositories/ops.ts';
export * from './repositories/api-clients.ts';
export * from './repositories/candidates.ts';
export * from './repositories/idempotency.ts';
export * from './repositories/games.ts';
export * from './sync-store.ts';
export type * from '../contract/types.ts';
