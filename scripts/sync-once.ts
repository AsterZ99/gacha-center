// 手动/一次性同步 CLI（M1 真库验收用；正式调度在 apps/server 内）
//
// 用法：
//   node scripts/sync-once.ts                     # 同步 core 全部已配置来源的条目
//   node scripts/sync-once.ts --ids hsr,hl        # 只同步指定区服（也支持 --ids=hsr,hl）
//   node scripts/sync-once.ts --ids hsr --trigger manual
//
// 后端由 ADR-019 决定：未显式配置 MariaDB 时用 SQLite（DATA_DIR/gacha.sqlite，可用 SQLITE_PATH 覆盖），
// 显式配置 MariaDB 时沿用 GC_DEV_DB_* / DATABASE_URL。凭据只在进程环境里，不打印。
//
// 为什么在仓库根而不是 apps/：它同时需要 core（只在 adapter 依赖）、adapter 的编排、database 的存储。
// 放在根脚本可以一次 import 三者而不制造包间循环依赖。
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEngine } from 'gacha-calendar-core';
import { syncAll, createNodeTransport } from '@gacha-center/calendar-adapter';
import { buildPluginRuntime } from '@gacha-center/server/plugin-runtime';
import { openAppBackend } from '@gacha-center/database';
import { parseIdsArg, readArg } from './sync-targets.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const CORE_STATE = join(HERE, '..', '_local', 'core-state.json');

/** core 的配置/缓存存储（JSON 文件；MariaDB 版是 backlog B2，不在 M1 范围）。 */
function createFileStorage(filePath: string) {
  let cache: Record<string, unknown> = {};
  let loaded = false;
  return {
    async get(key: string) {
      if (!loaded) {
        loaded = true;
        try { cache = JSON.parse(await readFile(filePath, 'utf8')); } catch { cache = {}; }
      }
      return cache[key];
    },
    async set(key: string, value: unknown) {
      cache[key] = value;
      await mkdir(dirname(filePath), { recursive: true });
      await writeFile(filePath, JSON.stringify(cache), 'utf8');
    },
  };
}

if (process.argv.includes('--check')) {
  console.log('[sync-once] imports ok（生产插件装配入口可解析）');
  process.exit(0);
}

const ids = parseIdsArg(process.argv);
const trigger = (readArg(process.argv, 'trigger', 'manual') as 'cron' | 'manual' | 'startup' | 'api');

const storage = createFileStorage(CORE_STATE);
const transport = createNodeTransport({ timeoutMs: 45_000, entryBudgetMs: 25_000, maxAttempts: 3 });
const now = () => Date.now();
const engine = createEngine({ transport, storage, now });

// 统一插件采集执行入口：与定时采集同一生产装配（包含独立仓库的官方插件包）。
const { runtime } = await buildPluginRuntime({ engine, now, transport });
const catalog = runtime.catalog;
const allIds = catalog.map((entry) => entry.gameServerId);

// 逐条目隔离：core 只抓"可见 = 不在 hidden 里"的条目，所以每轮把其它条目都隐藏。
async function prepareEntry(currentId: string) {
  await storage.set('hidden', allIds.filter((id: string) => id !== currentId));
  await storage.set('shown', [currentId]);
}

const backend = await openAppBackend(process.env);
try {
  const store = backend.createSyncStore();
  // 以与调度同一份目录口径采集；读取偏好里的来源开关，停用来源本轮不采集（旧数据保持）。
  const prefs = await backend.getGamePreferences({ userId: 'me' });
  const sourceToggles = (prefs as { sourceToggles?: Record<string, boolean> }).sourceToggles ?? {};
  const enabledSourceKeys = catalog
    .flatMap((entry) => entry.sources.map((source) => source.sourceKey))
    .filter((key) => sourceToggles[key] !== false);
  const report = await syncAll({
    engine,
    store,
    transport,
    targetIds: ids,
    customEntries: runtime.customEntries,
    recordOverrides: runtime.recordOverrides,
    entries: catalog,
    enabledSourceKeys,
    trigger,
    coreVersion: '0.14.1',
    prepareEntry,
    now,
    log: console.log,
  });
  console.log('\n[sync-once] 结果：');
  console.log(JSON.stringify(report, null, 2));
  console.log('[sync-once] transport 统计：', JSON.stringify(transport.stats));
  process.exitCode = report.status === 'failed' ? 1 : 0;
} finally {
  await backend.close().catch(() => {});
}
