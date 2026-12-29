// 分析 refresh.json：把 ts 转成 Asia/Shanghai 可读时间，校验 start<end、是否覆盖当前时刻。
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const raw = JSON.parse(await readFile(join(HERE, 'out', 'refresh.json'), 'utf8'));
const fmt = (ts) => ts == null
  ? 'null'
  : new Date(ts).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
const now = Date.now();
const IDS = ['genshin', 'hsr', 'zzz', 'wuwa', 'nte', 'ba-cn', 'hl'];
let problems = [];

for (const id of IDS) {
  const g = raw.games[id];
  if (!g) { console.log(`!! ${id} 不在结果里`); continue; }
  console.log(`\n=== ${id} ${g.name} ===  okAt=${fmt(g.okAt)}  stale: gacha=${g.gachaStale} event=${g.eventStale}`);
  for (const kind of ['gacha', 'events']) {
    const list = Array.isArray(g[kind]) ? g[kind] : [];
    console.log(`  -- ${kind} (${list.length}) --`);
    for (const it of list) {
      const st = Number(it.startTs), en = Number(it.endTs);
      const flags = [];
      if (!Number.isFinite(st) || !Number.isFinite(en)) flags.push('TS_INVALID');
      else {
        if (st > en) flags.push('START_AFTER_END');
        if (en < now) flags.push('已结束');
        if (st > now) flags.push('未开始');
      }
      if (flags.length) problems.push(`${id}/${kind}/${it.title}: ${flags.join(',')}`);
      console.log(
        `     ${String(it.title).slice(0, 34).padEnd(36)} ${fmt(it.startTs)} -> ${fmt(it.endTs)}` +
        ` [${it.raw || ''}] src=${it.source || ''} cat=${it.category || ''} ${flags.join(' ')}`,
      );
    }
  }
  if (g.gachaFail) console.log('  gachaFail =', JSON.stringify(g.gachaFail));
  if (g.eventFail) console.log('  eventFail =', JSON.stringify(g.eventFail));
}

console.log('\n=== 校验问题 ===');
console.log(problems.length ? problems.join('\n') : '（无 start>end / 非法 ts）');
