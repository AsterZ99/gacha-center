// 碧蓝航线国服：core 只有活动侧；卡池用 BWiki「限时建造存档区」补齐。
// 只覆盖 gacha 侧，event 侧仍由 core 提供。
import type { CoreGameRecord, CoreSideItem, RecordOverride } from './sync-types.ts';

const WIKI_URL = 'https://wiki.biligame.com/blhx/api.php?action=parse&prop=wikitext&page=%E5%BB%BA%E9%80%A0%E6%A8%A1%E6%8B%9F%E5%99%A8%2F%E9%99%90%E6%97%B6%E5%BB%BA%E9%80%A0%2F%E5%AD%98%E6%A1%A3%E5%8C%BA&format=json&formatversion=2';
const TZ = 'Asia/Shanghai';
type Json = Record<string, unknown>;

async function fetchJson(fetchImpl: typeof fetch, url: string): Promise<Json> {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`hl-gacha-http-${res.status}`);
  return await res.json() as Json;
}

function localMs(date: string, time = '00:00:00'): number | null {
  const m = /^(\d{4})\.(\d{2})\.(\d{2})$/.exec(date);
  if (!m) return null;
  const ts = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${time}+08:00`);
  return Number.isFinite(ts) ? ts : null;
}

export interface HlGachaParse { items: CoreSideItem[]; windows: number; invalid: boolean }

/** 解析 wikitext 的「日期区间 → 角色名称/概率」存档；返回当前及未来卡池。 */
export function parseHlGachaWikitextDetailed(wikitext: string, now = Date.now()): HlGachaParse {
  const lineRe = /^\{\{建造模拟器\/限时建造\/存档区\|(.+?)\}\}$/;
  const windows: Array<{ start: number; end: number; names: string[]; raw: string }> = [];
  let current: { start: number; end: number; names: string[]; raw: string } | null = null;
  let invalid = false;
  const flush = () => { if (current) windows.push(current); current = null; };
  for (const line of wikitext.split(/\r?\n/)) {
    const m = lineRe.exec(line.trim());
    if (!m) continue;
    const args = m[1].split('|').map((x) => x.trim());
    const first = args[0] ?? '';
    const range = /^(\d{4}\.\d{2}\.\d{2})-(\d{4}\.\d{2}\.\d{2})$/.exec(first);
    // 日期行格式变化（如长横线）时不能当角色名追加到上一期；整轮标记解析失败。
    const dateLike = /\d{4}\s*\.\s*\d{2}\s*\.\s*\d{2}/.test(first);
    if (range) {
      flush();
      // BWiki 只给日期；保留日期用于展示，但两端具体时刻未知（不可触发精确提醒）。
      const start = localMs(range[1], '00:00:00');
      const end = localMs(range[2], '23:59:59');
      if (start != null && end != null && end > start) current = { start, end, names: [], raw: `${range[1]}-${range[2]}` };
    } else if (dateLike) {
      invalid = true;
      break;
    } else if (current && first) {
      current.names.push(first);
    }
  }
  flush();
  const items = invalid ? [] : windows
    .filter((w) => w.end > now)
    .map((w) => ({
      key: `hl:gacha:${w.start}`,
      title: `限时建造：${w.names.join('、') || '存档区'}`,
      show: w.names.join('、'),
      startTs: w.start,
      endTs: w.end,
      startsConfidence: 'unknown' as const,
      endsConfidence: 'unknown' as const,
      tz: TZ,
      raw: w.raw,
      category: '限时建造',
    }));
  return { items, windows: windows.length, invalid };
}

export function parseHlGachaWikitext(wikitext: string, now = Date.now()): CoreSideItem[] {
  return parseHlGachaWikitextDetailed(wikitext, now).items;
}

export async function fetchHlGachaItems(fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<CoreSideItem[]> {
  const body = await fetchJson(fetchImpl, WIKI_URL);
  const parse = body.parse as { wikitext?: unknown } | undefined;
  const wikitext = typeof parse?.wikitext === 'string' ? parse.wikitext : '';
  if (!wikitext) throw new Error('hl-gacha-empty');
  const result = parseHlGachaWikitextDetailed(wikitext, now);
  if (result.invalid || result.windows === 0) throw new Error('hl-gacha-unparsed');
  return result.items;
}

export function createHlGachaOverride(fetchImpl: typeof fetch = fetch, now = () => Date.now()): RecordOverride {
  return {
    gameServerId: 'hl',
    // 单侧独立采集：关闭 `hl:gacha` 后 syncAll 在发请求前跳过本 override（不再请求 BWiki）。
    side: 'gacha',
    async refresh(rec) {
      try {
        const gacha = await fetchHlGachaItems(fetchImpl, now());
        return { ...rec, gacha, gachaFail: gacha.length ? null : { kind: 'nomatch', reason: 'BWiki 存档暂无当前卡池' } };
      } catch (e) {
        return { ...rec, gachaFail: { kind: 'down', reason: (e as Error)?.message ?? String(e) } };
      }
    },
  };
}
