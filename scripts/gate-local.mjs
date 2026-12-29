// 本地门禁（沙箱友好）：**单进程**依次 import 各测试文件，不做子进程/多线程。
// 沙箱里 `node --test`（多进程）与 `pnpm/npm`（spawn）都会被 EPERM 拦掉；CI（Gitea Actions）用 `pnpm test` 即可。
//
// 用法：node scripts/gate-local.mjs
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, relative } from 'node:path';
import { readdirSync } from 'node:fs';

const here = dirname(fileURLToPath(import.meta.url));
const suites = [
  '../packages/calendar-adapter/test/transport.test.mjs',
  '../packages/calendar-adapter/test/upsert.test.mjs',
  '../packages/database/test/migrate.test.mjs',
  '../packages/database/test/idempotency.test.mjs',
  '../packages/database/test/ping.test.mjs',
  '../packages/database/test/alerts.test.mjs',
  '../packages/database/test/candidates.test.mjs',
  '../packages/database/test/upcoming.test.mjs',
  '../packages/database/test/override.test.mjs',
  '../packages/database/test/reminders-reschedule.test.mjs',
  '../packages/database/test/todos.test.mjs',
  '../packages/database/test/sync-status.test.mjs',
  '../packages/database/test/reminders-claim.test.mjs',
  '../packages/database/test/recurring-completion.test.mjs',
  '../packages/database/test/preferences.test.mjs',
  '../scripts/test/daily-digest.test.mjs',
  '../scripts/test/sync-once-wiring.test.mjs',
  '../scripts/test/probe-sources.test.mjs',
  '../scripts/test/sync-targets.test.mjs',
  '../apps/web/test/candidate-review.test.mjs',
  '../apps/web/test/candidate-history.test.mjs',
  '../apps/web/test/candidate-summary.test.mjs',
  '../apps/web/test/preferences-save.test.mjs',
  '../apps/web/test/event-time-text.test.mjs',
  '../apps/web/test/game-identity.test.mjs',
  '../apps/web/test/overview-agenda.test.mjs',
  '../apps/web/test/recurring-tasks.test.mjs',
  '../apps/web/test/calendar-game-filter.test.mjs',
  '../apps/web/test/game-route.test.mjs',
  '../apps/web/test/game-catalog.test.mjs',
  '../apps/web/test/calendar-link.test.mjs',
  '../apps/web/test/calendar-agenda.test.mjs',
  '../packages/calendar-adapter/test/sync.test.mjs',
  '../packages/calendar-adapter/test/bstar.test.mjs',
  '../packages/calendar-adapter/test/wuwa-event.test.mjs',
  '../packages/calendar-adapter/test/hl-gacha.test.mjs',
  '../packages/calendar-adapter/test/wuwa-override-sync.test.mjs',
  '../apps/server/test/api.test.mjs',
  '../apps/web/test/utils.test.mjs',
  '../apps/server/test/auth.test.mjs',
  '../apps/server/test/scheduler.test.mjs',
  '../apps/server/test/games.test.mjs',
  '../apps/server/test/preferences.test.mjs',
  '../apps/server/test/progress.test.mjs',
  '../apps/server/test/subscriptions.test.mjs',
  '../apps/server/test/reminders.test.mjs',
  '../apps/server/test/ops.test.mjs',
  '../apps/server/test/todo-read.test.mjs',
  '../apps/server/test/health-scheduler.test.mjs',
  '../apps/server/test/sync-scope.test.mjs',
  '../apps/server/test/recurring.test.mjs',
  '../packages/calendar-adapter/test/reminders.test.mjs',
];

for (const rel of suites) {
  await import(pathToFileURL(join(here, rel)).href);
}

// 自动补齐：上面是手工维护的清单，新增的 *.test.mjs 容易漏登记（根 `pnpm test` 用 glob 会跑到，本脚本不会）。
// 这里按与根 `pnpm test` 相同的目录约定再扫一遍，只补 import 清单里没有的文件，避免「本地门禁绿、实际没跑」。
const listed = new Set(suites.map((rel) => join(here, rel)));
const extraDirs = [
  '../packages/calendar-adapter/test', '../packages/database/test', '../packages/shared/test',
  '../packages/plugin-registry/test', '../packages/plugin-sdk/test',
  '../apps/server/test', '../apps/web/test', '../scripts/test',
];
const extras = [];
for (const dir of extraDirs) {
  let names = [];
  try { names = readdirSync(join(here, dir)); } catch { continue; /* 目录不存在则跳过 */ }
  for (const name of names.filter((n) => n.endsWith('.test.mjs')).sort()) {
    const abs = join(here, dir, name);
    if (!listed.has(abs)) { listed.add(abs); extras.push(abs); }
  }
}
if (extras.length > 0) {
  console.log(`\n[gate] 清单外自动纳入 ${extras.length} 个测试文件：`);
  for (const abs of extras) console.log(`  - ${relative(here, abs)}`);
  for (const abs of extras) await import(pathToFileURL(abs).href);
}
console.log('\n[gate] 本地门禁：以上全部用例（node:test 汇总见末尾）');
