// 离线生成 MariaDB DDL（不连数据库、不 spawn）：用 drizzle-kit/api 的纯函数接口。
// 用法：node scripts/gen-ddl.mjs
// 产物：migrations/0000_init.up.sql / .down.sql（进 Git、人工 review 后由 src/migrate.ts 执行）
import { writeFile } from 'node:fs/promises';
import { generateMySQLDrizzleJson, generateMySQLMigration } from 'drizzle-kit/api';
import * as schema from '../src/schema.ts';

const here = new URL('../', import.meta.url);

// schema_migrations 由迁移执行器自己 CREATE TABLE IF NOT EXISTS，不放进业务迁移
const tableNames = [
  'games', 'gameServers', 'sources', 'events', 'eventChanges',
  'userPreferences', 'gameSubscriptions', 'subscriptions', 'subscriptionRenewals', 'eventProgress',
  'reminderRules', 'reminderOccurrences', 'notificationLog',
  'syncRuns', 'syncRunItems', 'sourceHealth', 'apiClients', 'idempotencyKeys',
];
const picked = Object.fromEntries(tableNames.map((n) => [n, schema[n]]));

const prev = await generateMySQLDrizzleJson({});
const cur = await generateMySQLDrizzleJson(picked);
const upStatements = await generateMySQLMigration(prev, cur);
const downStatements = await generateMySQLMigration(cur, prev);

const headerUp = `-- Gacha Center — 0000_init（自动生成，勿手改；改 schema 后重跑 node scripts/gen-ddl.mjs）
-- 生成自 packages/database/src/schema.ts（ADR-004/005/012 已并入）
-- 方言：MariaDB（真机 13.0.2 验证；见 docs/database.md）
`;
const up = headerUp + '\n' + upStatements.join('\n\n') + '\n';
await writeFile(new URL('migrations/0000_init.up.sql', here), up, 'utf8');

const headerDown = `-- Gacha Center — 0000_init 回滚（仅开发库 gacha_center_dev 使用；生产回滚必须走备份）
-- 破坏性 DDL：必须单独评审 + 人工确认（AGENTS §4）
-- 顺序倒放 + 关闭外键检查（MariaDB 的 DROP TABLE 受 FK 约束限制）
SET FOREIGN_KEY_CHECKS = 0;
`;
const footerDown = '\nSET FOREIGN_KEY_CHECKS = 1;';
const down = headerDown + '\n' + [...downStatements].reverse().join('\n\n') + footerDown + '\n';
await writeFile(new URL('migrations/0000_init.down.sql', here), down, 'utf8');

console.log(`[gen-ddl] up 语句 ${upStatements.length} 条；down 语句 ${downStatements.length} 条`);
console.log(`[gen-ddl] 表 ${Object.keys(picked).length} 张`);