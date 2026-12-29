// 导出 core 的来源注册表（每个条目的 gacha/event 来源、URL、备选源），供 docs/data-sources.md 使用。
import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEngine } from './vendor/gacha-calendar-core/core.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const engine = createEngine({
  transport: { async fetchRaw() { throw new Error('offline'); }, async fetchViaProxy() { throw new Error('offline'); } },
  storage: { async get() {}, async set() {} },
  now: () => Date.now(),
});

const SOURCES = engine.__test.SOURCES;
console.log('SOURCES 类型:', Array.isArray(SOURCES) ? 'array' : typeof SOURCES);
const ids = Array.isArray(SOURCES) ? SOURCES.map((s) => s.id) : Object.keys(SOURCES);
console.log('来源数量:', ids.length);
console.log('第一个来源的键:', JSON.stringify(Object.keys(Array.isArray(SOURCES) ? SOURCES[0] : SOURCES[ids[0]])));

const games = await engine.listGames();
const target = ['genshin', 'hsr', 'zzz', 'wuwa', 'hl', 'hl-jp', 'nte', 'ba-cn', 'ba-global', 'ba-jp'];
const out = [];
for (const id of target) {
  const g = games.find((x) => x.id === id);
  if (!g) continue;
  const snap = SOURCES.find((s) => s.id === id);
  out.push({ id, name: g.name, source: g.source, eventSource: g.eventSource, altSources: g.altSources, snap });
}
await writeFile(join(HERE, 'out', 'sources.json'), JSON.stringify({ sample: Array.isArray(SOURCES) ? SOURCES[0] : Object.values(SOURCES)[0], target: out }, null, 2), 'utf8');
console.log(JSON.stringify(out.map((o) => ({ id: o.id, name: o.name, gacha: o.source, event: o.eventSource })), null, 1));
