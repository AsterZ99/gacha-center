// Gacha Center Phase 0 PoC — 在**纯 Node（无 DSH Desktop）**里跑 gacha-calendar-core
//
// 目的：验证 core 的三项硬约束是否真的成立
//   ① 零依赖：单独 core.mjs 一个文件就能 import（不装任何 npm 包）
//   ② 零宿主依赖：不碰 window/document/DSH API，只靠注入的 transport/storage/now
//   ③ 能产出结构化数据：refresh() 的 Result JSON 里有 gacha[] / events[]（带 ts 的数据层数组）
//
// 用法：
//   node run.mjs list
//   node run.mjs refresh [--ids genshin,hsr,zzz,wuwa,hl,nte,ba-cn] [--mode refresh|selfcheck]
//   node run.mjs selfcheck [--ids ...]
//
// 产出：poc/out/games.json、poc/out/refresh.json、poc/out/selfcheck.json、poc/out/requests.jsonl

import { writeFile, mkdir, appendFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createEngine } from './vendor/gacha-calendar-core/core.mjs';
import { createNodeTransport } from '../../packages/calendar-adapter/src/transport.ts';
import { createFileStorage } from './storage.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'out');

// 首批七款游戏在 core 里的条目 id（见 src/client/30-game-*.js 的 registerEntry）
const TARGET_IDS = ['genshin', 'hsr', 'zzz', 'wuwa', 'hl', 'nte', 'ba-cn'];

function arg(name, fallback = '') {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const cmd = process.argv[2] || 'list';
const ids = (arg('ids') || '').split(',').map((s) => s.trim()).filter(Boolean);

await mkdir(OUT, { recursive: true });

// ── transport：每个请求一行 JSONL，便于事后统计"到底打了多少个域名"──────────────
// 只在真正联网的模式下清空日志（list 模式不联网，不该抹掉上一轮的证据）。
const reqLog = join(OUT, 'requests.jsonl');
if (cmd !== 'list') await writeFile(reqLog, '', 'utf8');
const baseTransport = createNodeTransport({
  onRequest(r) {
    appendFile(reqLog, JSON.stringify({ ...r, at: Date.now() }) + '\n', 'utf8').catch(() => {});
  },
});

// --break：把所有出网请求变成硬失败，用来验证「源站故障时不得清空已存数据」
// （需求 §5-B-7 / §11-9）。core 的预期行为是保留旧数组并置 gachaStale/eventStale。
const transport = process.argv.includes('--break')
  ? {
      stats: baseTransport.stats,
      async fetchRaw() { throw new Error('simulated-network-down'); },
      async fetchViaProxy() { throw new Error('simulated-network-down'); },
    }
  : baseTransport;

const storageFile = join(OUT, 'storage.json');
const storage = createFileStorage(storageFile);

const engine = createEngine({ transport, storage, now: () => Date.now() });

console.log('[poc] core schemaVersion =', engine.schemaVersion);
console.log('[poc] core.mjs 单独 import 成功（零 npm 依赖、未加载 DSH 任何包）');

const games = await engine.listGames();
console.log(`[poc] listGames() -> ${games.length} 个条目`);

if (cmd === 'list') {
  await writeFile(join(OUT, 'games.json'), JSON.stringify(games, null, 2), 'utf8');
  for (const g of games) {
    const flag = TARGET_IDS.includes(g.id) ? '★' : ' ';
    console.log(
      `${flag} ${g.id.padEnd(18)} ${g.name.padEnd(14)} gacha=${(g.source || '-').padEnd(16)} ` +
      `event=${(g.eventSource || '-').padEnd(16)} alts=${g.altSources.map((a) => a.value).join('|') || '-'}` +
      `${g.hidden ? ' [出厂隐藏]' : ''}`,
    );
  }
  const missing = TARGET_IDS.filter((id) => !games.some((g) => g.id === id));
  console.log('\n[poc] 目标七款缺失条目：', missing.length ? missing.join(', ') : '（无，全部存在）');
  process.exit(0);
}

// ── 只跑指定条目：core 用 `hidden` 反选（refresh/selfCheck 都只处理 getVisibleEntries）──
const hidden = arg('ids')
  ? games.filter((g) => !ids.includes(g.id)).map((g) => g.id)
  : [];
if (arg('ids')) {
  await storage.set('hidden', hidden);
  await storage.set('shown', ids); // 覆盖 defaultHidden
}

const t0 = Date.now();
if (cmd === 'selfcheck') {
  const report = await engine.selfCheck();
  await writeFile(join(OUT, 'selfcheck.json'), JSON.stringify(report, null, 2), 'utf8');
  console.log(`\n[poc] selfCheck() 用时 ${Date.now() - t0}ms  summary=${JSON.stringify(report.summary)}`);
  for (const [id, g] of Object.entries(report.games)) {
    console.log(
      `  ${id.padEnd(10)} ${String(g.name).padEnd(12)} gacha=${g.gacha.state.padEnd(12)} ` +
      `event=${g.event.state.padEnd(12)} ${(g.gacha.text || '').slice(0, 40)} | ${(g.event.text || '').slice(0, 40)}`,
    );
  }
  if (report.problems.length) console.log('\n  problems:\n   - ' + report.problems.join('\n   - '));
  console.log('\n[poc] transport 统计：', JSON.stringify(transport.stats));
  process.exit(0);
}

const result = await engine.refresh();
await writeFile(join(OUT, 'refresh.json'), JSON.stringify(result, null, 2), 'utf8');
console.log(`\n[poc] refresh() 用时 ${Date.now() - t0}ms  refreshedAt=${result.refreshedAt}`);

let ok = 0, nomatch = 0, down = 0;
for (const [id, rec] of Object.entries(result.games)) {
  const gachaN = Array.isArray(rec.gacha) ? rec.gacha.length : 0;
  const eventN = Array.isArray(rec.events) ? rec.events.length : 0;
  const gs = rec.gachaFail ? `${rec.gachaFail.kind}:${rec.gachaFail.reason || ''}` : 'ok';
  const es = rec.eventFail ? `${rec.eventFail.kind}:${rec.eventFail.reason || ''}` : 'ok';
  if (gs === 'ok' && es === 'ok') ok++; else if (gs.startsWith('nomatch') || es.startsWith('nomatch')) nomatch++; else down++;
  console.log(
    `  ${id.padEnd(10)} gacha[${String(gachaN).padStart(2)}]=${gs.padEnd(18)} ` +
    `events[${String(eventN).padStart(2)}]=${es.padEnd(18)} stale=${rec.gachaStale ? 'G' : '-'}${rec.eventStale ? 'E' : '-'}`,
  );
  // 数据层数组的元素形状抽一行出来看
  if (gachaN) console.log('       gacha[0] =', JSON.stringify(rec.gacha[0]).slice(0, 240));
  if (eventN) console.log('       events[0] =', JSON.stringify(rec.events[0]).slice(0, 240));
}
console.log(`\n[poc] 条目状态分布（含沿用上轮缓存的隐藏条目）：ok=${ok} nomatch/partial=${nomatch} down=${down}`);
console.log('[poc] transport 统计：', JSON.stringify(transport.stats));
