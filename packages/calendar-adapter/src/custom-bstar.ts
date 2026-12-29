// 蓝色星原：国服官方公告 → 排期（core 尚未收录该游戏，作为自定义源接入）。
// API 需要 timestamp + 参数排序 MD5 签名；详情 HTML 里解析「观测/活动时间」窗口。
import { createHash } from 'node:crypto';
import type { CatalogEntry, CoreGameRecord, CoreSideItem, CoreGameSummary } from './sync-types.ts';

const API_BASE = 'https://api-grp.manjuu.com';
const LIST_URL = `${API_BASE}/announce/web/announcement/pagelatestlist?page=1&pageSize=10`;
const DETAIL_URL = `${API_BASE}/announce/web/announcement/getdetail`;
const DEFAULT_TZ = 'Asia/Shanghai';

export const BSTAR_ENTRY: CatalogEntry = {
  gameServerId: 'bstar-cn',
  gameId: 'bstar',
  gameName: '蓝色星原：旅谣',
  serverLabel: '国服',
  serverCode: 'cn',
  timezone: DEFAULT_TZ,
  coreEntryId: 'bstar-cn',
  sources: [
    { side: 'gacha', sourceKey: 'bstar-cn:gacha', label: '官方公告', url: LIST_URL, trust: 'official' },
    { side: 'event', sourceKey: 'bstar-cn:event', label: '官方公告', url: LIST_URL, trust: 'official' },
  ],
};

export const BSTAR_SUMMARY: CoreGameSummary = {
  id: 'bstar-cn',
  name: '蓝色星原：旅谣·国服',
  source: '官方公告',
  eventSource: '官方公告',
  altSources: [{ label: '官方公告', value: LIST_URL }],
  eventAltSources: [{ label: '官方公告', value: LIST_URL }],
};

export function manjuuSign(url: string, timestamp: number): string {
  const parsed = new URL(url);
  const params = [...parsed.searchParams.entries()].sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`).join('&');
  return createHash('md5').update(`${timestamp}${params}`).digest('hex');
}

function signedHeaders(url: string, now: number): Record<string, string> {
  return {
    'content-type': 'application/json',
    lang: 'zh',
    timestamp: String(now),
    sign: manjuuSign(url, now),
    'device-id': 'gacha-center-sync',
    'sdk-version': '2.4.1',
    'user-agent': 'Mozilla/5.0 GachaCenter/0.1',
    referer: 'https://azurpromilia.manjuu.com/',
  };
}

interface BstarListRow { id: string; title: string; type: string; startTime: number }
interface BstarListData { rows?: BstarListRow[]; total?: number }

/** 公告列表分页（API 单页最多 10）。 */
async function fetchList(fetchImpl: typeof fetch, page: number, now: number): Promise<BstarListRow[]> {
  const url = `${API_BASE}/announce/web/announcement/pagelatestlist?page=${page}&pageSize=10`;
  const res = await fetchImpl(url, { headers: signedHeaders(url, now), signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`bstar-list-http-${res.status}`);
  const body = await res.json() as { code?: number; data?: BstarListData; msg?: string };
  if (body.code !== 0) throw new Error(`bstar-list-api-${body.code ?? 'unknown'}:${body.msg ?? ''}`);
  return body.data?.rows ?? [];
}

async function fetchDetail(fetchImpl: typeof fetch, id: string, now: number): Promise<string> {
  const url = `${DETAIL_URL}?id=${encodeURIComponent(id)}`;
  const res = await fetchImpl(url, { headers: signedHeaders(url, now), signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`bstar-detail-http-${res.status}`);
  const body = await res.json() as { code?: number; data?: { contentUrl?: string }; msg?: string };
  if (body.code !== 0 || !body.data?.contentUrl) throw new Error(`bstar-detail-api-${body.code ?? 'unknown'}:${body.msg ?? ''}`);
  const html = await fetchImpl(body.data.contentUrl, { signal: AbortSignal.timeout(20_000) });
  if (!html.ok) throw new Error(`bstar-content-http-${html.status}`);
  return html.text();
}

/** 去标签并保留段落边界；不引入 DOM 依赖。 */
export function htmlText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    // 块级标签保留段落边界；strong/span 等行内标签不能把同一句话切成多行。
    .replace(/<\/?(?:p|div|br|li|tr|h[1-6]|section|article|blockquote|figure|figcaption|table|thead|tbody|ul|ol|dl|dt|dd)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/\r/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

export interface ParsedWindow { startTs: number | null; endTs: number; raw: string }
/** 解析公告正文中的 `YYYY年M月D日[时间][开服后] - YYYY年M月D日 HH:MM`。 */
export function parseWindowFromText(text: string): ParsedWindow | null {
  const re = /(\d{4})年(\d{1,2})月(\d{1,2})日(?:\s*(\d{1,2}):(\d{2}))?(?:\s*(?:开服后|维护后|更新后))?\s*[-~～—至]\s*(\d{4})年(\d{1,2})月(\d{1,2})日\s*(\d{1,2}):(\d{2})/;
  for (const line of text.split('\n').map((s) => s.trim()).filter(Boolean)) {
    const m = re.exec(line);
    if (!m) continue;
    const [, sy, sm, sd, sh, smin, ey, em, ed, eh, emin] = m;
    const endTs = Date.parse(`${ey}-${em.padStart(2, '0')}-${ed.padStart(2, '0')}T${eh.padStart(2, '0')}:${emin}:00+08:00`);
    const startTs = sh && smin
      ? Date.parse(`${sy}-${sm.padStart(2, '0')}-${sd.padStart(2, '0')}T${sh.padStart(2, '0')}:${smin}:00+08:00`)
      : null;
    if (!Number.isFinite(endTs)) continue;
    if (startTs != null && (!Number.isFinite(startTs) || endTs <= startTs)) continue;
    return { startTs: startTs != null && Number.isFinite(startTs) ? startTs : null, endTs, raw: line };
  }
  return null;
}

function isIgnored(title: string): boolean {
  return /概率公示|说明|常见问题|定档|预下载|版本更新|测试|福利|激励计划|企业微信|充值返还|云·|配置需求/i.test(title);
}
function isGacha(title: string): boolean {
  return /观测|卡池|祈愿|扭蛋/i.test(title);
}

export async function fetchBstarRecord(fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<CoreGameRecord> {
  const rows: BstarListRow[] = [];
  for (const page of [1, 2]) rows.push(...await fetchList(fetchImpl, page, now));
  const gacha: CoreSideItem[] = [];
  const events: CoreSideItem[] = [];
  for (const row of rows) {
    if (!row.id || !row.title || isIgnored(row.title)) continue;
    const html = await fetchDetail(fetchImpl, row.id, now);
    const parsed = parseWindowFromText(htmlText(html));
    if (!parsed) continue;
    const item: CoreSideItem = {
      key: `bstar:${row.id}`,
      sourceNamespace: 'manjuu-bstar-announcement',
      noticeId: row.id,
      itemId: 'window',
      title: row.title,
      startTs: parsed.startTs,
      endTs: parsed.endTs,
      tz: DEFAULT_TZ,
      raw: parsed.raw,
      category: row.type,
    };
    (isGacha(row.title) ? gacha : events).push(item);
  }
  return {
    name: '蓝色星原：旅谣·国服',
    gacha,
    events,
    gachaFail: gacha.length ? null : { kind: 'nomatch', reason: '官方公告暂无卡池窗口' },
    eventFail: events.length ? null : { kind: 'nomatch', reason: '官方公告暂无活动窗口' },
  };
}

export interface BstarProvider { entry: CatalogEntry; refresh: () => Promise<CoreGameRecord> }
export function createBstarProvider(fetchImpl: typeof fetch = fetch, now = () => Date.now()): BstarProvider {
  return { entry: BSTAR_ENTRY, refresh: () => fetchBstarRecord(fetchImpl, now()) };
}
