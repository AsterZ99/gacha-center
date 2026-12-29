// 用 node-sql-parser 的 MySQL 方言校验 drizzle-kit 生成的 DDL 语法。
// 注意：语法通过 ≠ MariaDB 运行时一定通过（JSON 类型是 LONGTEXT 别名、datetime(3) 精度、
// 外键 NO ACTION 等仍需真机验证）。这里的作用是挡住"生成器吐出 MySQL 8 才认的语法"这类事故。
import { readFile } from 'node:fs/promises';
import pkg from 'node-sql-parser';

const { Parser } = pkg;

const sql = await readFile(new URL('./out-ddl.sql', import.meta.url), 'utf8');
const parser = new Parser();
const statements = sql
  .split(/;\s*\n/)
  .map((s) => s.trim())
  .filter((s) => s.length > 0);

let ok = 0;
const failures = [];
for (const stmt of statements) {
  try {
    parser.astify(stmt, { database: 'mysql' });
    ok++;
  } catch (e) {
    failures.push({ stmt: stmt.slice(0, 120), error: String(e.message || e).slice(0, 200) });
  }
}
console.log(`DDL 语句 ${statements.length} 条，MySQL 方言解析通过 ${ok} 条，失败 ${failures.length} 条`);
if (failures.length) {
  for (const f of failures) console.log('✗', f.stmt, '\n   ', f.error);
  process.exitCode = 1;
}