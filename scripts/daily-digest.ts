// daily-digest：只读聚合近期排期、待办、月卡到期、断源告警，输出纯文本简报。
//
// 契约（Hermes 只负责调度与投递）：
//   · 有事项 → stdout 输出简报，exit 0；
//   · 全部查询成功且无事项 → stdout 静默（空），exit 0；
//   · 任一关键数据源请求失败 → stderr 明确报错，stdout 不输出半份简报，exit 1。
//
// 环境变量：
//   GACHA_API_BASE（必填，如 http://192.0.2.20:8080）
//   GACHA_TOKEN（必填，需 read scope）
//   GACHA_DIGEST_WINDOW_DAYS（默认 7）
//   GACHA_DIGEST_TZ（默认 Asia/Shanghai）
//   GACHA_DIGEST_SUBSCRIPTION_DAYS（默认 7，只报剩余天数 ≤ 此值的 active 月卡）
//   GACHA_DIGEST_MAX_TEXT（默认 1500）
//
// 用法：GACHA_API_BASE=... GACHA_TOKEN=... node scripts/daily-digest.ts

export interface DigestSection {
  key: 'events_ending' | 'todos' | 'subscriptions' | 'events_starting' | 'source_alerts';
  title: string;
  items: string[];
}

export interface DigestResult {
  date: string;
  timezone: string;
  sections: DigestSection[];
  text: string;
}

export class DigestSourceError extends Error {
  readonly source: string;
  constructor(source: string, cause: unknown) {
    super(`${source}: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'DigestSourceError';
    this.source = source;
  }
}

export class DigestConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DigestConfigError';
  }
}

type Json = Record<string, unknown>;
type FetchLike = typeof fetch;

const WINDOW_DEFAULT_DAYS = 7;
const SUB_WITHIN_DEFAULT_DAYS = 7;
const MAX_TEXT_DEFAULT = 1500;
const MAX_ITEMS_PER_SECTION = 10;

function isObject(value: unknown): value is Json {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/** 校验来源响应契约；合法空列表才允许静默，缺字段/类型不符按来源报错。 */
function expectItems(
  source: string,
  body: Json,
  checkItem: (item: Json) => string | null,
  checkBody?: (body: Json) => string | null,
): Json[] {
  const bodyError = checkBody?.(body);
  if (bodyError) throw new DigestSourceError(source, `响应契约不符：${bodyError}`);
  if (typeof body.generatedAt !== 'string') throw new DigestSourceError(source, '响应契约不符：缺少 generatedAt');
  if (!Array.isArray(body.items)) throw new DigestSourceError(source, '响应契约不符：缺少 items 数组');
  const items: Json[] = [];
  for (const [i, item] of body.items.entries()) {
    if (!isObject(item)) throw new DigestSourceError(source, `响应契约不符：items[${i}] 不是对象`);
    const err = checkItem(item);
    if (err) throw new DigestSourceError(source, `响应契约不符：items[${i}] ${err}`);
    items.push(item);
  }
  return items;
}

function requireString(item: Json, keys: string[]): string | null {
  for (const key of keys) if (typeof item[key] !== 'string') return `缺少字符串字段 ${key}`;
  return null;
}

function eventItemCheck(item: Json): string | null {
  return requireString(item, ['gameServerId', 'title', 'status'])
    ?? (typeof item.stale !== 'boolean' ? 'stale 必须是布尔' : null);
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function localDateTime(iso: string | null, tz: string): string {
  if (!iso) return '待定';
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: tz, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

function localDate(ms: number, tz: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(ms));
}

function daysUntil(iso: string | null, now: number): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return Math.ceil((ms - now) / 86_400_000);
}

async function getJson(
  source: string, base: string, pathAndQuery: string, token: string, fetchImpl: FetchLike,
): Promise<Json> {
  let res: Response;
  try {
    res = await fetchImpl(`${base.replace(/\/+$/, '')}${pathAndQuery}`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e) {
    throw new DigestSourceError(source, e);
  }
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.text()).slice(0, 200); } catch { /* ignore */ }
    throw new DigestSourceError(source, `HTTP ${res.status}${detail ? ` ${detail}` : ''}`);
  }
  try {
    const body = await res.json();
    if (body == null || typeof body !== 'object') throw new Error('响应不是 JSON 对象');
    return body as Json;
  } catch (e) {
    throw new DigestSourceError(source, e);
  }
}

/** 收集四个只读数据源并渲染；任一源失败则抛 DigestSourceError，绝不输出半份简报。 */
export async function collectDigest(opts: {
  base: string; token: string; now: number; windowDays: number; timezone: string;
  subscriptionWithinDays: number; fetchImpl?: FetchLike; maxText?: number;
}): Promise<DigestResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const from = new Date(opts.now).toISOString();
  const to = new Date(opts.now + opts.windowDays * 86_400_000).toISOString();
  const tz = opts.timezone;

  const [eventsRes, todosRes, subsRes, alertsRes] = await Promise.all([
    getJson('events', opts.base, `/api/v1/events?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&includeStale=true&includeNeedsReview=false&limit=500`, opts.token, fetchImpl),
    getJson('todos', opts.base, '/api/v1/todos?limit=200&includeNeedsReview=false', opts.token, fetchImpl),
    getJson('subscriptions', opts.base, '/api/v1/subscriptions', opts.token, fetchImpl),
    getJson('source_alerts', opts.base, '/api/v1/ops/alerts', opts.token, fetchImpl),
  ]);

  const events = expectItems('events', eventsRes, eventItemCheck).filter((e) => e.needsReview !== true);
  const todos = expectItems('todos', todosRes, eventItemCheck).filter((t) => t.needsReview !== true);
  const subsAll = expectItems('subscriptions', subsRes, (s) =>
    requireString(s, ['gameServerId', 'planName', 'status', 'expiresOn'])
    ?? (typeof s.daysRemaining !== 'number' || !Number.isFinite(s.daysRemaining) ? 'daysRemaining 必须是数字' : null));
  const alertAll = expectItems('source_alerts', alertsRes, (a) =>
    requireString(a, ['gameServerId', 'side', 'severity'])
    ?? (typeof a.failStreak !== 'number' || !Number.isFinite(a.failStreak) ? 'failStreak 必须是数字' : null),
  (b) => typeof b.threshold !== 'number' ? '缺少 threshold' : null);

  const ending = events
    .filter((e) => {
      const ends = Date.parse(String(e.endsAt ?? ''));
      return Number.isFinite(ends) && ends > opts.now && ends <= opts.now + opts.windowDays * 86_400_000
        && String(e.status ?? '') !== 'cancelled';
    })
    .sort((a, b) => Date.parse(String(a.endsAt)) - Date.parse(String(b.endsAt)));
  const starting = events
    .filter((e) => {
      const starts = Date.parse(String(e.startsAt ?? ''));
      return Number.isFinite(starts) && starts > opts.now && starts <= opts.now + opts.windowDays * 86_400_000
        && String(e.status ?? '') !== 'cancelled';
    })
    .sort((a, b) => Date.parse(String(a.startsAt)) - Date.parse(String(b.startsAt)));

  const todoItems = todos
    .filter((t) => ['not_started', 'in_progress'].includes(String((t.progress as Json | null)?.status ?? 'not_started')))
    .sort((a, b) => {
      const ae = Date.parse(String(a.endsAt ?? ''));
      const be = Date.parse(String(b.endsAt ?? ''));
      return (Number.isFinite(ae) ? ae : Number.MAX_SAFE_INTEGER) - (Number.isFinite(be) ? be : Number.MAX_SAFE_INTEGER);
    });

  const subs = subsAll
    .filter((s) => String(s.status) === 'active' && Number(s.daysRemaining) <= opts.subscriptionWithinDays)
    .sort((a, b) => Number(a.daysRemaining) - Number(b.daysRemaining));

  const alerts = [...alertAll].sort((a, b) => Number(b.failStreak) - Number(a.failStreak));

  const fmtEvent = (e: Json, dateField: 'endsAt' | 'startsAt'): string => {
    const ends = daysUntil(text(e[dateField]), opts.now);
    const stale = e.stale === true ? '（陈旧）' : '';
    const when = localDateTime(text(e[dateField]), tz);
    const suffix = dateField === 'endsAt'
      ? `${when} 截止${ends == null ? '' : `（剩 ${Math.max(ends, 0)} 天）`}`
      : `${when} 开始${ends == null ? '' : `（${Math.max(ends, 0)} 天后）`}`;
    return `[${String(e.gameServerId ?? '?')}] ${String(e.title ?? '未命名')} · ${suffix}${stale}`;
  };

  const sections: DigestSection[] = [];
  const push = (key: DigestSection['key'], title: string, items: string[]) => {
    if (items.length > 0) sections.push({ key, title, items });
  };
  push('events_ending', '即将结束', ending.map((e) => fmtEvent(e, 'endsAt')));
  push('todos', '待办', todoItems.slice(0, MAX_ITEMS_PER_SECTION).map((t) => {
    const ends = daysUntil(text(t.endsAt), opts.now);
    const status = String((t.progress as Json | null)?.status ?? 'not_started');
    return `[${String(t.gameServerId ?? '?')}] ${String(t.title ?? '未命名')}${ends == null ? '' : ` · 剩 ${Math.max(ends, 0)} 天`}${status === 'in_progress' ? ' · 进行中' : ''}`;
  }));
  push('subscriptions', `月卡（≤${opts.subscriptionWithinDays} 天到期）`, subs.map((s) =>
    `[${String(s.gameServerId ?? '?')}] ${String(s.planName ?? '月卡')} · ${String(s.expiresOn ?? '未知')}（剩 ${Number(s.daysRemaining)} 天）`));
  push('source_alerts', '断源告警', alerts.map((a) =>
    `[${String(a.gameServerId ?? '?')}/${String(a.side ?? '?')}] 连续 ${Number(a.failStreak)} 轮失败${text(a.lastError) ? `：${String(a.lastError).slice(0, 120)}` : ''}`));
  push('events_starting', '即将开始', starting.map((e) => fmtEvent(e, 'startsAt')));

  if (sections.length === 0) return { date: localDate(opts.now, tz), timezone: tz, sections, text: '' };

  const header = `【游戏简报 ${localDate(opts.now, tz)}】`;
  const maxText = opts.maxText ?? MAX_TEXT_DEFAULT;
  const byKey = new Map(sections.map((section) => [section.key, section]));
  // 优先保留紧急事项（断源/月卡），再排期/待办；每段有独立额度，超出时给计数。
  const order: DigestSection['key'][] = ['source_alerts', 'subscriptions', 'events_ending', 'todos', 'events_starting'];
  let used = header.length;
  const parts: string[] = [header];
  const omittedSections: string[] = [];
  const footerReserve = 80;   // 为“整段未展示”的计数留空间
  for (const key of order) {
    const section = byKey.get(key);
    if (!section) continue;
    if (used >= maxText - footerReserve) {
      omittedSections.push(`${section.title} ${section.items.length} 条`);
      continue;
    }
    const budget = Math.min(maxText - used - footerReserve, 480);
    const rendered = renderSection(section, Math.max(budget, 120));
    if (!rendered.text) {
      omittedSections.push(`${section.title} ${section.items.length} 条`);
      continue;
    }
    parts.push(rendered.text);
    used += rendered.text.length + 1;
  }
  if (omittedSections.length > 0) {
    const footer = `\n… 未展示段落：${omittedSections.join('；')}`;
    if (used + footer.length <= maxText) parts.push(footer);
  }
  const textOut = parts.join('\n');
  return { date: localDate(opts.now, tz), timezone: tz, sections, text: textOut };
}

/** 单段渲染：标题 + 最多 10 条；超出额度/条目上限时给出“另有 N 条未展示”。 */
function renderSection(section: DigestSection, budget: number): { text: string } {
  const title = `\n${section.title}`;
  if (title.length > budget) return { text: '' };
  const lines = [title];
  let used = title.length;
  let shown = 0;
  const maxItems = Math.min(section.items.length, MAX_ITEMS_PER_SECTION);
  for (let i = 0; i < maxItems; i += 1) {
    const line = `\n• ${section.items[i]}`;
    if (used + line.length > budget) break;
    lines.push(line);
    used += line.length;
    shown += 1;
  }
  let omitted = section.items.length - shown;
  if (omitted > 0) {
    let note = `\n… 另有 ${omitted} 条未展示`;
    // 为计数行腾空间：必要时回退最后一条已显示项
    while (shown > 0 && used + note.length > budget) {
      const removed = lines.pop() as string;
      used -= removed.length;
      shown -= 1;
      omitted = section.items.length - shown;
      note = `\n… 另有 ${omitted} 条未展示`;
    }
    if (used + note.length <= budget) lines.push(note);
    else return { text: '' };
  }
  return { text: lines.join('') };
}

function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new DigestConfigError(`${name} 必须是 ${min}–${max} 的整数`);
  }
  return n;
}

export async function runDailyDigest(env: NodeJS.ProcessEnv = process.env): Promise<DigestResult> {
  const base = env.GACHA_API_BASE;
  const token = env.GACHA_TOKEN;
  if (!base) throw new DigestConfigError('缺少 GACHA_API_BASE');
  if (!token) throw new DigestConfigError('缺少 GACHA_TOKEN');
  return collectDigest({
    base, token, now: Date.now(),
    windowDays: envInt('GACHA_DIGEST_WINDOW_DAYS', WINDOW_DEFAULT_DAYS, 1, 30),
    timezone: env.GACHA_DIGEST_TZ || 'Asia/Shanghai',
    subscriptionWithinDays: envInt('GACHA_DIGEST_SUBSCRIPTION_DAYS', SUB_WITHIN_DEFAULT_DAYS, 0, 365),
    maxText: envInt('GACHA_DIGEST_MAX_TEXT', MAX_TEXT_DEFAULT, 200, 4000),
  });
}

const isMain = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try { return new URL(`file://${entry}`).pathname === new URL(import.meta.url).pathname; } catch { return false; }
})();

if (isMain) {
  runDailyDigest().then((result) => {
    if (result.text) process.stdout.write(`${result.text}\n`);
  }).catch((e: unknown) => {
    const source = e instanceof DigestSourceError ? e.source : 'config';
    const message = e instanceof Error ? e.message : String(e);
    process.stderr.write(`[daily-digest] ${source} 请求/配置失败：${message}\n`);
    process.exitCode = 1;
  });
}
