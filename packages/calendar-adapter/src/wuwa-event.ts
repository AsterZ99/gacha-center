// 鸣潮活动侧适配：官方 `zh-Hans.json` 的结构已变化。
//
// 2026-11-30 样本：
//   · `recommend` 只剩 tag 7（卡池）和少量 tag 3，且部分条目没有 tabTitle；
//   · 活动条目出现在 `game` 数组的 tag 5（限时活动）和 tag 3（活动）。
// core 0.14.1 仍只扫 `recommend` tag=5，导致 wuwa/event 长期 nomatch。
//
// 这里只替换活动侧：卡池仍由 core 提供，override 不增删 `rec.gacha`。
import type { CatalogEntry, CoreGameRecord, CoreSideItem, RecordOverride } from './sync-types.ts';
import { createHlGachaOverride } from './hl-gacha.ts';

const ENTRY_URL = 'https://aki-gm-resources-back.aki-game.com/gamenotice/G152/76402e5b20be2c39f095a152090afddc/entrypoint.json';
const DEFAULT_TZ = 'Asia/Shanghai';

type Json = Record<string, unknown>;

async function fetchJson(fetchImpl: typeof fetch, url: string): Promise<Json> {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`wuwa-event-http-${res.status}`);
  return await res.json() as Json;
}

function textOf(value: unknown): string {
  return String(value ?? '')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&')
    .replace(/&hellip;/gi, '…').replace(/&mdash;/gi, '—').replace(/&ndash;/gi, '–')
    .replace(/&ldquo;/gi, '“').replace(/&rdquo;/gi, '”').replace(/&lsquo;/gi, '‘').replace(/&rsquo;/gi, '’')
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"')
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
}

function titleOf(item: Json): string | null {
  const tabTitle = item.tabTitle;
  // 当前 zh-Hans 的 tabTitle 是字符串；旧结构可能是 { "zh-Hans": ... }。
  if (typeof tabTitle === 'string') {
    const value = textOf(tabTitle).replace(/\n+/g, ' ').trim();
    if (value) return value;
  }
  if (tabTitle && typeof tabTitle === 'object') {
    const titles = tabTitle as Record<string, unknown>;
    for (const key of ['zh-Hans', 'zh-Hant', 'en', 'ja']) {
      const value = textOf(titles[key]).replace(/\n+/g, ' ').trim();
      if (value) return value;
    }
  }
  const content = textOf(item.content).split('\n').map((s) => s.trim()).find(Boolean);
  return content ? content.slice(0, 120) : null;
}

/** 从 entrypoint → 同目录 zh-Hans.json（失败则 notice.json）提取活动条目。 */
export async function fetchWuwaEventItems(fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<CoreSideItem[]> {
  const entry = await fetchJson(fetchImpl, ENTRY_URL);
  const contentUrl = Array.isArray(entry.contentUrl) ? String(entry.contentUrl[0] ?? '') : '';
  const dir = contentUrl ? contentUrl.replace(/[^/]*$/, '') : ENTRY_URL.replace(/[^/]*$/, '');
  let payload: Json;
  try {
    payload = await fetchJson(fetchImpl, `${dir}zh-Hans.json`);
  } catch {
    payload = await fetchJson(fetchImpl, `${dir}notice.json`);
  }
  return parseWuwaEventPayload(payload, now);
}

/** 缺失/空值/非法时间必须是 null，不能把 null 强转成 0（1970）。 */
function timestampOf(value: unknown): number | null {
  // 只接受数字或非空数字字符串；0/空白/布尔值/其他类型均按缺失处理。
  let n: number;
  if (typeof value === 'number') {
    n = value;
  } else if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    n = Number(value.trim());
  } else {
    return null;
  }
  // MariaDB DATETIME 支持 1000-01-01 ~ 9999-12-31；超出范围按缺失处理，不能抛 Date 异常。
  if (!Number.isFinite(n) || n <= 0 || n < Date.UTC(1000, 0, 1) || n > Date.UTC(9999, 11, 31, 23, 59, 59, 999)) return null;
  return n;
}

/** 纯解析函数，供离线 fixture 回归；不发起网络请求。 */
export function parseWuwaEventPayload(payload: Json, now = Date.now()): CoreSideItem[] {
  const seen = new Set<string>();
  const out: CoreSideItem[] = [];
  const groups = [payload.game, payload.recommend].filter(Array.isArray) as Json[][];
  for (const group of groups) {
    for (const raw of group) {
      if (!raw || typeof raw !== 'object') continue;
      const item = raw as Json;
      const tag = Number(item.tag);
      // 5=限时活动，3=常规活动；7=卡池明确排除，1/4=公告/商城。
      if (tag !== 3 && tag !== 5) continue;
      const id = item.id == null ? null : String(item.id);
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      const title = titleOf(item);
      if (!title) continue;
      const start = timestampOf(item.startTimeMs);
      const end = timestampOf(item.endTimeMs);
      // 明确倒序的窗口不进入排期；缺时间不伪造，保留原文。
      if (start != null && end != null && start > end) continue;
      // 已结束的旧公告不再进入当前活动侧；没有结束时间的条目保留原文。
      if (end != null && end <= now) continue;
      const rawText = start != null && end != null
        ? `${new Date(start).toISOString()} ~ ${new Date(end).toISOString()}`
        : textOf(item.content).split('\n').slice(0, 2).join('\n') || null;
      out.push({
        key: id ? `wuwa:event:${id}` : undefined,
        title,
        startTs: start,
        endTs: end,
        tz: DEFAULT_TZ,
        raw: rawText ?? undefined,
        category: tag === 5 ? '限时活动' : '活动',
      });
    }
  }
  return out;
}

/** 定时入口与手动 `pnpm sync` 共用同一组 record override。 */
export function createSyncRecordOverrides(fetchImpl: typeof fetch = fetch): RecordOverride[] {
  return [createWuwaEventOverride(fetchImpl), createHlGachaOverride(fetchImpl)];
}

export function createWuwaEventOverride(fetchImpl: typeof fetch = fetch, now = () => Date.now()): RecordOverride {
  return {
    gameServerId: 'wuwa',
    // 单侧独立采集：关闭 `wuwa:event` 后 syncAll 在发请求前跳过本 override（不再请求官方公告）。
    side: 'event',
    async refresh(rec) {
      try {
        const events = await fetchWuwaEventItems(fetchImpl, now());
        return {
          ...rec,
          events,
          eventFail: events.length ? null : { kind: 'nomatch', reason: '官方公告暂无活动' },
        };
      } catch (e) {
        // 只降级活动侧；卡池 gacha 原样保留，不把整条区服标 down。
        return { ...rec, eventFail: { kind: 'down', reason: (e as Error)?.message ?? String(e) } };
      }
    },
  };
}
