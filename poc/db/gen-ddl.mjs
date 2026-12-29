// 离线生成 MariaDB DDL：不调 drizzle-kit CLI（CLI 会 spawn esbuild，沙箱里 spawn EPERM），
// 改走 drizzle-kit/api 的纯函数接口（in-process，无子进程）。
import { readFile, writeFile } from 'node:fs/promises';
import { generateMySQLDrizzleJson, generateMySQLMigration } from 'drizzle-kit/api';

const ts = await readFile(new URL('./schema.ts', import.meta.url), 'utf8');
// schema.ts 里唯一的 TS 注解就是 now() 的参数类型，去掉即可在 Node 24 下直接跑（ESM + type stripping 也行，
// 但这里显式降级成 JS 更稳）
const js = ts
  .replace('(name: string)', '(name)')
  .replace(/import \{([\s\S]*?)\} from 'drizzle-orm\/mysql-core';/m, "import {$1} from 'drizzle-orm/mysql-core';");
await writeFile(new URL('./schema.gen.mjs', import.meta.url), js, 'utf8');

const schema = await import('./schema.gen.mjs?t=' + Date.now());
const tables = Object.fromEntries(Object.entries(schema).filter(([, v]) => typeof v === 'object' && v !== null));

const prev = await generateMySQLDrizzleJson({});
const cur = await generateMySQLDrizzleJson(tables);
const statements = await generateMySQLMigration(prev, cur);
console.log(statements.join('\n'));
await writeFile(new URL('./out-ddl.sql', import.meta.url), statements.join('\n') + '\n', 'utf8');
console.log('\n-- 语句数：', statements.length);
