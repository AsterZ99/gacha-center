// 目录源探测：对静态目录里已知的官方/社区 URL 做可达性探测。
// 只判断 HTTP 可达与内容类型，**不解析排期、不写库**；输出 _local/source-probes.json。
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

interface ProbeDef { side: 'gacha' | 'event'; label: string; url: string; profile?: 'manjuu-signed' }
interface CatalogServer { id: string; gameId: string; code: string; label: string; probes?: ProbeDef[] }
interface CatalogGame { id: string; name: string; servers: CatalogServer[] }

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const catalog = JSON.parse(readFileSync(join(root, 'apps/web/src/lib/game-catalog.json'), 'utf8')) as { games: CatalogGame[] };

export type ProbeStatus = 'ok' | 'redirect' | 'http_error' | 'blocked' | 'requires_key' | 'timeout' | 'network_error' | 'no_definition';
export interface ProbeResult {
  gameId: string; game: string; serverId: string; serverLabel: string;
  side: 'gacha' | 'event'; label: string; url: string | null;
  status: ProbeStatus; httpStatus: number | null; contentType: string | null; latencyMs: number; finalUrl?: string; error?: string;
}

export function classifyProbe(status: number, error?: string, url = ''): ProbeStatus {
  if (error) {
    const text = error.toLowerCase();
    return text.includes('timeout') || text.includes('timed out') || text.includes('aborted') ? 'timeout' : 'network_error';
  }
  if (status === 567 && url.includes('wiki.biligame.com')) return 'blocked';
  if (status === 401 && url.includes('microcms.io')) return 'requires_key';
  if (status >= 200 && status < 300) return 'ok';
  if (status >= 300 && status < 400) return 'redirect';
  return 'http_error';
}

function hostMatches(hostname: string, pattern: string): boolean {
  const normalized = pattern.trim().toLowerCase();
  return normalized !== '' && (hostname === normalized || hostname.endsWith(`.${normalized}`));
}

/** 代理改写只负责「目标地址」；凭证头永远按实际接收请求的主机选。 */
export function targetForProbe(url: string, env: Record<string, string | undefined> = process.env): string {
  let hostname = '';
  try { hostname = new URL(url).hostname.toLowerCase(); } catch { return url; }
  const proxyTemplate = env.PROBE_BWIKI_PROXY;
  return proxyTemplate && hostMatches(hostname, 'wiki.biligame.com')
    ? proxyTemplate.replace('{url}', encodeURIComponent(url))
    : url;
}

/**
 * 含凭证的请求头必须按**实际目标主机**绑定；扁平 headers 不接受，避免把 Authorization
 * 等敏感头带到每一个探测目标。代理场景下先换成代理 URL，再按代理主机选头。
 */
export function headersForTarget(url: string, env: Record<string, string | undefined> = process.env): { headers: Record<string, string>; target: string } {
  const target = targetForProbe(url, env);
  let hostname = '';
  try { hostname = new URL(target).hostname.toLowerCase(); } catch { /* 非法 URL 不带凭证 */ }
  const headers: Record<string, string> = {};
  let targetOrigin = '';
  try { targetOrigin = new URL(target).origin; } catch { /* 非法目标 */ }
  // microCMS key 绑定到配置中的**具体 HTTPS origin**：跨租户、HTTPS→HTTP 一律不发。
  if (env.PROBE_MICROCMS_API_KEY && env.PROBE_MICROCMS_ORIGIN) {
    try {
      const actual = new URL(target);
      const allowed = new URL(env.PROBE_MICROCMS_ORIGIN);
      if (actual.protocol === 'https:' && allowed.protocol === 'https:' && actual.origin === allowed.origin) {
        headers['X-MICROCMS-API-KEY'] = env.PROBE_MICROCMS_API_KEY;
      }
    } catch { /* 非法 origin 配置不发送 */ }
  }
  const raw = env.PROBE_EXTRA_HEADERS_JSON;
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Record<string, Record<string, string>>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [configuredOrigin, extra] of Object.entries(parsed)) {
          // 通用头也绑定精确 origin（含 scheme + host + port）；host-only key 一律忽略。
          let allowed: URL;
          try { allowed = new URL(configuredOrigin); } catch { continue; }
          // 通用凭证头只接受 HTTPS origin；显式 HTTP origin 也不发送。
          if (allowed.protocol !== 'https:') continue;
          if (allowed.origin !== targetOrigin || !extra || typeof extra !== 'object' || Array.isArray(extra)) continue;
          for (const [key, value] of Object.entries(extra)) {
            if (typeof key === 'string' && typeof value === 'string') headers[key] = value;
          }
        }
      }
    } catch { /* 非法 env 按无额外头 */ }
  }
  return { headers, target };
}

/** 蛮啾公告 API：GET 参数按 key 排序拼接，sign = md5(timestamp + params)。 */
export function manjuuSign(url: string, timestamp: number): string {
  const parsed = new URL(url);
  const params = [...parsed.searchParams.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join('&');
  return createHash('md5').update(`${timestamp}${params}`).digest('hex');
}

export async function probeUrl(url: string, timeoutMs: number, env: Record<string, string | undefined> = process.env, profile?: ProbeDef['profile']): Promise<Pick<ProbeResult, 'status' | 'httpStatus' | 'contentType' | 'latencyMs' | 'finalUrl' | 'error'>> {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let current = url;
    for (let hop = 0; hop <= 5; hop += 1) {
      const { headers, target } = headersForTarget(current, env);
      if (profile === 'manjuu-signed') {
        const timestamp = Date.now();
        Object.assign(headers, {
          timestamp: String(timestamp),
          sign: manjuuSign(target, timestamp),
          'device-id': 'gacha-center-probe',
          'sdk-version': '2.4.1',
          lang: 'zh',
          'content-type': 'application/json',
          referer: 'https://azurpromilia.manjuu.com/',
        });
      }
      const res = await fetch(target, {
        redirect: 'manual', signal: controller.signal,
        headers: { 'user-agent': 'gacha-center/0.1 source-probe (personal)', ...headers },
      });
      const location = res.headers.get('location');
      const isRedirect = res.status >= 300 && res.status < 400 && location;
      if (isRedirect && hop < 5) {
        await res.body?.cancel().catch(() => {});
        current = new URL(location!, target).href;
        continue;
      }
      let status = classifyProbe(res.status, undefined, current);
      let error: string | undefined;
      if (profile === 'manjuu-signed') {
        try {
          const body = await res.json() as { code?: number; msg?: string };
          if (body.code !== 0) { status = 'http_error'; error = `api_code_${body.code ?? 'unknown'}:${body.msg ?? ''}`; }
        } catch { status = 'http_error'; error = 'invalid_json'; }
      } else {
        await res.body?.cancel().catch(() => {});
      }
      return { status, httpStatus: res.status, contentType: res.headers.get('content-type'), latencyMs: Date.now() - started, finalUrl: res.url || target, error };
    }
    return { status: 'redirect', httpStatus: null, contentType: null, latencyMs: Date.now() - started, finalUrl: current };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { status: classifyProbe(0, message, url), httpStatus: null, contentType: null, latencyMs: Date.now() - started, error: message };
  } finally {
    clearTimeout(timer);
  }
}

async function main(): Promise<void> {
  const limit = Number(process.env.PROBE_LIMIT ?? 0) || Infinity;
  const concurrency = Number(process.env.PROBE_CONCURRENCY ?? 6) || 6;
  const timeout = Number(process.env.PROBE_TIMEOUT_MS ?? 8000) || 8000;
  const tasks: Array<{ game: CatalogGame; server: CatalogServer; probe: ProbeDef | null }> = [];
  for (const game of catalog.games) {
    for (const server of game.servers) {
      const probes = server.probes?.length ? server.probes : [null];
      for (const probe of probes) tasks.push({ game, server, probe });
    }
  }
  const selected = tasks.slice(0, limit);
  const results: ProbeResult[] = [];
  let cursor = 0;
  async function worker(): Promise<void> {
    while (cursor < selected.length) {
      const task = selected[cursor++];
      if (!task.probe) {
        results.push({ gameId: task.game.id, game: task.game.name, serverId: task.server.id, serverLabel: task.server.label, side: 'gacha', label: '未配置探测 URL', url: null, status: 'no_definition', httpStatus: null, contentType: null, latencyMs: 0 });
        continue;
      }
      const r = await probeUrl(task.probe.url, timeout, process.env, task.probe.profile);
      results.push({ gameId: task.game.id, game: task.game.name, serverId: task.server.id, serverLabel: task.server.label, ...task.probe, ...r });
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, selected.length) }, () => worker()));
  results.sort((a, b) => a.gameId.localeCompare(b.gameId) || a.serverId.localeCompare(b.serverId));
  const summary = results.reduce<Record<string, number>>((acc, r) => { acc[r.status] = (acc[r.status] ?? 0) + 1; return acc; }, {});
  const out = { generatedAt: new Date().toISOString(), catalogGames: catalog.games.length, catalogServers: catalog.games.reduce((n, g) => n + g.servers.length, 0), probed: results.length, summary, results };
  writeFileSync(join(root, '_local/source-probes.json'), JSON.stringify(out, null, 2));
  console.log(JSON.stringify({ generatedAt: out.generatedAt, catalogServers: out.catalogServers, probed: out.probed, summary }, null, 2));
}

if (process.argv[1]?.endsWith('probe-sources.ts')) void main().catch((e) => { console.error(e); process.exit(1); });
