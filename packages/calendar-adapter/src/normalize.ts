// core Result JSON → 我们的排期 DTO（identity / confidence 只在这里推导一次）
//
// 关键约束（AGENTS §3 / ADR-004/012/013）：
//   · core 的 `key` 是位置型（hsr:gacha:0），**绝不**当身份；这里不把它写进任何身份字段。
//   · core 0.14.1 的 Result JSON 没有公告 ID / 子项 ID / 逐条公告 URL ⇒ 按 ADR-012 选 C：
//     不伪造稳定 ID（sourceNamespace/noticeId/itemId 一律 null），走 ② 严格回退匹配；
//     `sourceKey` 只表示"同源"（区服+侧）。
//   · 分侧可信度：`raw` 里起点写「版本更新后 / 维护结束后」等 ⇒ start 标 inferred（ADR-013 允许的有证据推算），
//     start 缺失 ⇒ unknown；end 有明确钟点 ⇒ exact，缺失 ⇒ unknown。
//   · 社区/wiki 来源不得标 official：trust 由来源 label 推导（sources.trust）。
import { normalizeTitle, type Confidence, type IncomingEvent } from './upsert.ts';
import type {
  CatalogEntry, CatalogSource, CoreGameRecord, CoreGameSummary, CoreSideFail, CoreSideItem,
  Side, SourceTrust,
} from './sync-types.ts';

// ───────────────────────────── 来源与区服映射 ─────────────────────────────

/** docs/data-sources.md §1 的实测来源 URL（core 不暴露逐条公告链接，只能到"来源页"粒度）。 */
const PRIMARY_SOURCE_URLS: Record<string, { url: string; label?: string }> = {
  'genshin:gacha': { url: 'https://wiki.biligame.com/ys/api.php?action=parse&page=%E5%BE%80%E6%9C%9F%E7%A5%88%E6%84%BF&prop=text&format=json&formatversion=2' },
  'genshin:event': { url: 'https://wiki.biligame.com/ys/api.php?action=ask&query=%E5%88%86%E7%B1%BB%3A%E6%B4%BB%E5%8A%A8' },
  'hsr:gacha': { url: 'https://api-takumi-static.mihoyo.com/content_v2_user/app/a1b1d8f9d1f6a2b1/getContentList?iChanId=257' },
  'hsr:event': { url: 'https://wiki.biligame.com/sr/api.php?action=parse&page=%E6%B4%BB%E5%8A%A8%E4%B8%80%E8%A7%88&prop=text&format=json&formatversion=2' },
  'zzz:gacha': { url: 'https://api-takumi-static.mihoyo.com/content_v2_user/app/getContentList?iChanId=279' },
  'zzz:event': { url: 'https://api-takumi-static.mihoyo.com/content_v2_user/app/getContentList?iChanId=279' },
  'wuwa:gacha': { url: 'https://aki-gm-resources-back.aki-game.com/gamenotice/G152/entrypoint.json' },
  'wuwa:event': { url: 'https://aki-gm-resources-back.aki-game.com/gamenotice/G152/entrypoint.json' },
  'hl:event': { url: 'https://api.biligame.com/news/list?gameExtensionId=103&positionId=2&typeId=1' },
  'hl:gacha': { url: 'https://wiki.biligame.com/blhx/api.php?action=parse&prop=wikitext&page=%E5%BB%BA%E9%80%A0%E6%A8%A1%E6%8B%9F%E5%99%A8%2F%E9%99%90%E6%97%B6%E5%BB%BA%E9%80%A0%2F%E5%AD%98%E6%A1%A3%E5%8C%BA&format=json&formatversion=2' },
  'hl-jp:event': { url: 'https://www.azurlane.jp/api/news/list?index=1&size=10' },
  'hl-jp:gacha': { url: 'https://www.azurlane.jp/api/news/list?index=1&size=10' },
  'nte:gacha': { url: 'https://yh.wanmei.com/news/gamebroad/' },
  'nte:event': { url: 'https://yh.wanmei.com/news/gamebroad/' },
  'ba-cn:gacha': { url: 'https://bluearchive-cn.com/api/news/list?pageIndex=1&pageNum=30' },
  'ba-cn:event': { url: 'https://bluearchive-cn.com/api/news/list?pageIndex=1&pageNum=30' },
  'ba-global:gacha': { url: 'https://www.gamekee.com/ba/huodong/15' },
  'ba-global:event': { url: 'https://www.gamekee.com/ba/huodong/15' },
  'ba-jp:gacha': { url: 'https://api-web.bluearchive.jp/api/news/list' },
  'ba-jp:event': { url: 'https://www.gamekee.com/ba/huodong/15' },
};

const SERVER_LABELS: Record<string, string> = {
  cn: '国服', jp: '日服', global: '国际服', tw: '台服', kr: '韩服', sea: '东南亚服',
};

/** 区服时区（ADR-003：只按 IANA，不统一 +08:00）。 */
const SERVER_TIMEZONES: Record<string, string> = {
  global: 'UTC', jp: 'Asia/Tokyo', tw: 'Asia/Taipei', kr: 'Asia/Seoul', sea: 'Asia/Shanghai',
};

export function trustOfLabel(label: string | null | undefined): SourceTrust {
  const s = String(label ?? '');
  if (/官方|官网|official/i.test(s)) return 'official';
  if (/bwiki|biligame|gamekee|prts|wiki|社区|萌娘|米游社/i.test(s)) return 'community';
  if (s.trim() === '') return 'official';
  return 'third_party';
}

function splitCoreEntryId(entryId: string): { gameId: string; suffix: string } {
  const i = entryId.lastIndexOf('-');
  if (i < 0) return { gameId: entryId, suffix: 'cn' };
  return { gameId: entryId.slice(0, i), suffix: entryId.slice(i + 1) };
}

/** 从 core 的 listGames() 结果构建目录条目（含每侧来源）。 */
export function buildCatalog(entries: CoreGameSummary[]): CatalogEntry[] {
  const out: CatalogEntry[] = [];
  for (const g of entries) {
    const { gameId, suffix } = splitCoreEntryId(g.id);
    const sources: CatalogSource[] = [];
    const sideOf = (side: Side, label: string | undefined, alts: Array<{ label: string; value: string }> | undefined) => {
      if (!label) return;                       // 该侧未配置来源（如 hl 国服卡池）
      const primary = PRIMARY_SOURCE_URLS[`${g.id}:${side}`];
      const alt = alts && alts.length ? alts[0].value : null;
      sources.push({
        side,
        sourceKey: `${g.id}:${side}`,
        label,
        url: primary?.url ?? alt ?? null,
        trust: trustOfLabel(label),
      });
    };
    sideOf('gacha', g.source, g.altSources);
    sideOf('event', g.eventSource, g.eventAltSources);
    // hl 国服 core 只有活动侧；BWiki 存档补 gacha 侧（社区来源，不冒充官方）。
    if (g.id === 'hl' && !sources.some((s) => s.side === 'gacha')) {
      sources.push({ side: 'gacha', sourceKey: 'hl:gacha', label: 'BWiki 限时建造存档', url: PRIMARY_SOURCE_URLS['hl:gacha'].url, trust: 'community' });
    }
    if (!sources.length) continue;              // 两侧都没来源：不登记（core 里 rarity）
    out.push({
      gameServerId: g.id,
      gameId,
      // core 的 name 里常带区服后缀（「蔚蓝档案·国服」）；games 表按"游戏本体"存，去掉后缀避免 UI 出现「· 国服 · 国服」
      gameName: String(g.name ?? gameId).replace(/[·・]\s*(国服|日服|国际服|台服|韩服|东南亚服)\s*$/, '').trim() || gameId,
      serverLabel: SERVER_LABELS[suffix] ?? suffix,
      serverCode: suffix,
      timezone: SERVER_TIMEZONES[suffix] ?? (g.id.includes('jp') ? 'Asia/Tokyo' : 'Asia/Shanghai'),
      coreEntryId: g.id,
      iconUrl: g.icon ?? null,
      sources,
    });
  }
  return out;
}

// ───────────────────────────── 侧状态 ─────────────────────────────

function failOf(rec: CoreGameRecord, side: Side): CoreSideFail | null {
  return (side === 'gacha' ? rec.gachaFail : rec.eventFail) ?? null;
}

/** 一侧本轮结论：ok / nomatch / down（unconfigured 由目录层决定，不放这里）。 */
export function sideStatusOf(rec: CoreGameRecord, side: Side): { status: 'ok' | 'nomatch' | 'down'; error: string | null } {
  const fail = failOf(rec, side);
  if (!fail) return { status: 'ok', error: null };
  if (fail.kind === 'nomatch') return { status: 'nomatch', error: fail.reason ?? null };
  return { status: 'down', error: fail.reason ?? '抓取异常' };
}

// ───────────────────────────── 时间可信度 ─────────────────────────────

/** ADR-013 允许的推算规则：同一条公告给出"版本更新后 / 维护结束后"的起点。 */
export function inferConfidenceFromRaw(raw: string | null | undefined, endpoint: 'start' | 'end', ts: number | null | undefined): { confidence: Confidence; rule: string | null } {
  if (ts == null) return { confidence: 'unknown', rule: null };
  const text = String(raw ?? '');
  // 兼容 core/自定义源的多种区间分隔符；未加空格的日期连字符（2026-12-17）不能被当成区间分隔。
  // `–`/`—` 无空格也要切；ASCII `-` 只在两侧有空格时切，避免拆开日期 2026-12-17。
  const parts = text.split(/\s*(?:[~〜～]|至|[–—])\s*|\s+-\s*|\s*-\s+/);
  const segment = endpoint === 'start' ? (parts[0] ?? '') : (parts[parts.length - 1] ?? '');
  if (/版本更新后|维护结束后|维护后|更新后/.test(segment)) {
    return { confidence: 'inferred', rule: endpoint === 'start' ? 'after-maintenance-or-version-update' : 'after-maintenance' };
  }
  return { confidence: 'exact', rule: null };
}

/** 活动侧类别 → events.kind（ADR-013：兑换/领奖截止单独建模，**不**拿来填活动结束）。 */
export function kindOfEventSide(item: CoreSideItem): string {
  const cat = String(item.category ?? '');
  if (/维护/.test(cat)) return 'maintenance';
  if (/版本|更新/.test(cat)) return 'version';
  if (/兑换|领奖|奖励/.test(cat)) return 'code';
  return 'event';
}

// ───────────────────────────── 单侧归一 ─────────────────────────────

/**
 * 一侧的 core 数据 → 待写入的排期列表。
 * 注意：`sourceKey` 只用于"同源"，稳定身份一律 null（core 无公告/子项 ID，ADR-012 选 C）。
 */
export function normalizeSide(entry: CatalogEntry, rec: CoreGameRecord, source: CatalogSource): IncomingEvent[] {
  const items = source.side === 'gacha' ? (rec.gacha ?? []) : (rec.events ?? []);
  const out: IncomingEvent[] = [];
  for (const item of items) {
    const title = String(item.title ?? item.show ?? '').trim();
    if (!title) continue;                       // 无标题的行无法建身份，直接跳过（不伪造）
    const raw = item.raw ?? null;
    const start = item.startsConfidence
      ? { confidence: item.startsConfidence, rule: 'source-declared' as const }
      : inferConfidenceFromRaw(raw, 'start', item.startTs);
    const end = item.endsConfidence
      ? { confidence: item.endsConfidence, rule: 'source-declared' as const }
      : inferConfidenceFromRaw(raw, 'end', item.endTs);
    const subtitle = source.side === 'gacha'
      ? (item.show ?? (Array.isArray(item.roles) && item.roles.length ? item.roles.join('、') : null))
      : (item.show ?? null);
    out.push({
      gameServerId: entry.gameServerId,
      kind: source.side === 'gacha' ? 'gacha' : kindOfEventSide(item),
      title,
      subtitle,
      category: item.category ?? null,
      startsAt: item.startTs ?? null,
      endsAt: item.endTs ?? null,
      rawTimeText: raw,
      sourceKey: source.sourceKey,
      sourceNamespace: item.sourceNamespace ?? null,
      noticeId: item.noticeId ?? null,
      itemId: item.itemId ?? null,
      startsConfidence: start.confidence,
      endsConfidence: end.confidence,
      sourceTrust: source.trust,
    });
  }
  return mergeMainAndDetail(out);
}

/**
 * 同批「主条 + 明细」合并去重（AGENTS §10 已知坑）：
 * core 会把一个卡池拆成多行（同窗口，一行是主条、其余是同前缀的明细行）。
 * 只在**同一批、同一侧、完全相同窗口**且标题存在前缀关系时合并 —— 保留归一标题更短的"主条"，
 * 把明细行更具体的副标题补进主条。这发生在入库前，不涉及跨轮身份判定（ADR-004 不受影响）。
 */
export function mergeMainAndDetail(items: IncomingEvent[]): IncomingEvent[] {
  const kept: IncomingEvent[] = [];
  const identityOf = (item: IncomingEvent): string | null => {
    const tuple = [item.sourceNamespace ?? null, item.noticeId ?? null, item.itemId ?? null];
    return tuple.some((v) => v != null) ? tuple.map((v) => v ?? '').join('|') : null;
  };
  for (const item of items) {
    const norm = normalizeTitle(item.title);
    const twin = kept.find((k) => {
      if (k.startsAt !== item.startsAt || k.endsAt !== item.endsAt) return false;
      const identity = identityOf(item);
      const twinIdentity = identityOf(k);
      // 稳定身份参与去重：不同公告即使标题/窗口相同也不能合并；core 无身份时保持旧行为。
      if (identity !== null || twinIdentity !== null) {
        if (identity === null || twinIdentity === null || identity !== twinIdentity) return false;
      }
      return normalizeTitle(k.title).startsWith(norm) || norm.startsWith(normalizeTitle(k.title));
    });
    if (!twin) { kept.push({ ...item }); continue; }
    const twinNorm = normalizeTitle(twin.title);
    if (norm.length < twinNorm.length) {
      // 本行才是主条：替换，并保留明细的副标题信息
      item.subtitle = twin.subtitle ?? item.subtitle;
      const idx = kept.indexOf(twin);
      kept[idx] = { ...item };
    } else if (!twin.subtitle && item.subtitle) {
      twin.subtitle = item.subtitle;
    }
  }
  return kept;
}

/** 给测试与 CLI 用：core 条目 id → 目录条目。 */
export function catalogFor(games: CoreGameSummary[], serverIds?: string[]): CatalogEntry[] {
  const all = buildCatalog(games);
  return serverIds?.length ? all.filter((e) => serverIds.includes(e.gameServerId)) : all;
}
