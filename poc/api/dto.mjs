// Phase 0 PoC — 把 core 的 Result JSON 归一成 API DTO（纯函数，可单测）
//
// 关键设计点（来自实测）：
//   ① core 的 gacha[]/events[] 元素 key 是**位置型**（`genshin:gacha:0`）→ 不能当业务主键，
//      这里用 content key（kind + 归一标题 + 起始桶）派生稳定 id；
//   ② `startTs` 可能是 null（真实案例：星铁「重返群星之旅」源站只写「4.7版本更新后」）
//      → DTO 必须允许 startsAt=null，并标 timeConfidence=unknown，**不允许**拿 endsAt 兜底；
//   ③ 时间统一用带偏移的 ISO-8601 输出（tz 来自 core 条目的 tz 字段），
//      前端不做时区猜测，Hermes 也不需要自己算。

import { createHash } from 'node:crypto';

const pad = (n) => String(n).padStart(2, '0');

/** 把「某时区的墙上时间」转成绝对时刻（毫秒）。core 已给出绝对 ts，这里只做展示。 */
export function formatInZone(ts, tz = 'Asia/Shanghai') {
  if (ts == null) return null;
  // Intl 输出形如 2026/11/24 17:59:00
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(ts));
  const get = (t) => parts.find((p) => p.type === t)?.value ?? '00';
  const iso = `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}:${get('second')}`;
  // 计算偏移：用该时刻在目标时区的墙上时间与 UTC 的差
  const asUtc = Date.parse(`${iso}Z`);
  const offsetMin = Math.round((asUtc - ts) / 60000);
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return `${iso}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** 标题归一：去书名号/引号/空白/全半角，供稳定 key 与模糊匹配用。 */
export function normalizeTitle(s) {
  return String(s ?? '')
    .normalize('NFKC')
    .replace(/[「」『』【】\[\]（）()《》〈〉"'"'、,，。．.·•\s]/g, '')
    .toLowerCase();
}

/** 稳定内容键：同一条目只要标题和起始日不变，多轮刷新后 id 不变。 */
export function contentKey({ gameServerId, kind, title, startTs }) {
  const bucket = startTs == null ? 'na' : new Date(startTs).toISOString().slice(0, 10);
  return createHash('sha1').update(`${gameServerId}|${kind}|${normalizeTitle(title)}|${bucket}`).digest('hex');
}

function timeConfidenceOf(item) {
  if (item.startTs == null) return 'unknown';
  if (item.endTs == null) return 'unknown';
  return 'exact';
}

function statusOf(item, now) {
  const s = item.startTs == null ? null : Number(item.startTs);
  const e = item.endTs == null ? null : Number(item.endTs);
  if (e != null && e < now) return 'ended';
  if (s != null && s > now) return 'scheduled';
  return 'active';
}

/** core 的一个条目 → 若干 DTO（gacha 与 events 两条通道，kind 区分）。 */
export function toDtos(entry, { gameServerId, sourceLabel, sourceUrl, now = Date.now() } = {}) {
  const tz = entry.tz || 'Asia/Shanghai';
  const out = [];
  const push = (kind, item, sideStale) => {
    const startTs = item.startTs == null ? null : Number(item.startTs);
    const endTs = item.endTs == null ? null : Number(item.endTs);
    out.push({
      id: contentKey({ gameServerId, kind, title: item.title, startTs }),
      gameServerId,
      kind,
      title: item.title,
      subtitle: item.show && item.show !== item.title ? item.show : null,
      category: item.category || null,
      startsAt: formatInZone(startTs, tz),
      endsAt: formatInZone(endTs, tz),
      startsAtMs: startTs,
      endsAtMs: endTs,
      timezone: tz,
      timeConfidence: timeConfidenceOf(item),
      status: statusOf(item, now),
      remainingMinutes: endTs == null ? null : Math.round((endTs - now) / 60000),
      rawTimeText: item.raw || null,
      source: { label: sourceLabel || null, url: sourceUrl || null, trust: 'official', itemSource: item.source || null },
      stale: !!sideStale,
    });
  };
  for (const it of Array.isArray(entry.gacha) ? entry.gacha : []) push('gacha', it, entry.gachaStale);
  for (const it of Array.isArray(entry.events) ? entry.events : []) push('event', it, entry.eventStale);
  return out;
}

/** 提醒候选：未来 N 天内结束、且未完成/未忽略的事项（需求 §5-E）。 */
export function dueReminders(dtos, progressByEventId = {}, { withinHours = 72, now = Date.now() } = {}) {
  const horizon = now + withinHours * 3600_000;
  return dtos
    .filter((d) => d.endsAtMs != null && d.endsAtMs > now && d.endsAtMs <= horizon)
    .filter((d) => {
      const p = progressByEventId[d.id];
      return !p || (p !== 'completed' && p !== 'reward_claimed' && p !== 'ignored');
    })
    .sort((a, b) => a.endsAtMs - b.endsAtMs);
}
