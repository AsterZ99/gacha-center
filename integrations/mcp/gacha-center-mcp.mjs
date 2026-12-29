#!/usr/bin/env node
// Gacha Center MCP server（薄封装 REST/OpenAPI；零依赖，stdio JSON-RPC）
//
// 读工具：近期排期、只读应提醒事项、月卡、待办、同步健康、断源告警
// 写工具：提交候选排期（不直接改 events，需人工核对）
//
// 环境变量：GACHA_API_BASE（必填，如 http://192.0.2.20:8080）、GACHA_TOKEN（必填）
// 启动：node integrations/mcp/gacha-center-mcp.mjs
import readline from 'node:readline';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

const API_BASE = (process.env.GACHA_API_BASE ?? '').replace(/\/$/, '');
const TOKEN = process.env.GACHA_TOKEN ?? '';
const TIMEOUT_MS = Number(process.env.GACHA_TIMEOUT_MS ?? 15000);
const SERVER_INFO = { name: 'gacha-center', version: '0.1.0' };
const PROTOCOL_VERSION = '2024-11-05';

const MAX_RESPONSE_BYTES = (() => {
  const n = Number(process.env.GACHA_MCP_MAX_BYTES ?? 30000);
  return Number.isInteger(n) && n >= 4096 && n <= 200000 ? n : 30000;
})();
const DEFAULT_MAX_BYTES = Math.min(30000, MAX_RESPONSE_BYTES);


if (!API_BASE || !TOKEN) {
  console.error('[gacha-mcp] 缺少 GACHA_API_BASE / GACHA_TOKEN');
  process.exit(2);
}

async function api(method, path, body, idempotencyKey) {
  const headers = { Authorization: `Bearer ${TOKEN}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  const res = await fetch(`${API_BASE}${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok) {
    let detail = text.slice(0, 300);
    try {
      const body = JSON.parse(text);
      const cleanMessage = (value) => String(value ?? '')
        .replace(/\/[^\s]{8,}\/[a-z]*/gi, '[正则省略]')
        .slice(0, 200);
      const issues = Array.isArray(body.details)
        ? body.details.slice(0, 8).map((d) => ({ path: d.path, message: cleanMessage(d.message) }))
        : undefined;
      detail = [body.error, body.message].filter(Boolean).join(': ') || detail;
      if (issues?.length) detail += ` | ${JSON.stringify(issues)}`;
    } catch { /* 非 JSON 错误保留截断文本 */ }
    throw new Error(`HTTP ${res.status}: ${detail}`);
  }
  return text ? JSON.parse(text) : {};
}

function qs(params) {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) v.forEach((x) => u.append(k, String(x)));
    else u.set(k, String(v));
  }
  const s = u.toString();
  return s ? `?${s}` : '';
}

const TOOLS = [
  {
    name: 'list_upcoming_events',
    description: '读取近期活动/卡池排期（按结束时间排序，endsAt 为空排最后；startsAt/endsAt 都可能为 null）。kinds 可直接筛选卡池/活动；endsFrom/endsTo 按结束时间筛选。默认 limit=30、上限=500，响应 total/hasMore；compact=true 默认省略 status/source/rawTimeText/progress，只保留 effectiveStatus——判断是否进行/结束必须以 effectiveStatus 为准，status 是数据库存储值，可能过时。needsReview=true 是排期身份待核对，不是正式排期。',
    inputSchema: { type: 'object', properties: {
      from: { type: 'string', description: 'RFC3339 起始（可省略）；必须带 Z 或时区偏移；必须早于或等于 to' },
      to: { type: 'string', description: 'RFC3339 结束（可省略）；必须带 Z 或时区偏移' },
      endsFrom: { type: 'string', description: '按 endsAt >= 此时间筛选（RFC3339 带偏移；筛选时排除 endsAt=null）' },
      endsTo: { type: 'string', description: '按 endsAt <= 此时间筛选（RFC3339 带偏移；筛选时排除 endsAt=null）' },
      kinds: { type: 'array', minItems: 1, items: { type: 'string', enum: ['event', 'gacha', 'maintenance', 'version', 'code', 'other'] }, description: '例如 ["gacha"] 只查卡池' },
      gameServerIds: { type: 'array', minItems: 1, items: { type: 'string' } },
      includeNeedsReview: { type: 'boolean', default: false, description: '默认 false：正式列表排除身份待核对行；需要排查时设 true' },
      compact: { type: 'boolean', default: true, description: '默认 true；false 返回完整 source/rawTimeText/progress' },
      cursor: { type: 'string', description: '上一页返回的 nextCursor；省略表示第一页' },
      maxBytes: { type: 'integer', minimum: 4096, maximum: MAX_RESPONSE_BYTES, default: DEFAULT_MAX_BYTES, description: `单次响应字节预算；部署上限 ${MAX_RESPONSE_BYTES}，默认 ${DEFAULT_MAX_BYTES}` },
      limit: { type: 'integer', minimum: 1, maximum: 500, default: 30, description: '默认 30，服务端上限 500' },
    }, additionalProperties: false },
  },
  {
    name: 'list_upcoming_reminders',
    description: '只读「应提醒事项」：返回 occurrenceId、targetType、gameServerId、eventId/subscriptionId/taskId、到期时间；不领取、不改租约。支持 cursor 续读和 maxBytes 预算；默认 limit=20、上限=100，响应 total/hasMore/truncatedByBytes/nextCursor。',
    inputSchema: { type: 'object', properties: {
      windowHours: { type: 'integer', minimum: 1, maximum: 720, default: 168 },
      channel: { type: 'string', enum: ['feishu', 'qq', 'webhook', 'webpush'], description: '渠道过滤；未知渠道会报错' },
      cursor: { type: 'string', description: '上一页返回的 nextCursor；省略表示第一页' },
      maxBytes: { type: 'integer', minimum: 4096, maximum: MAX_RESPONSE_BYTES, default: DEFAULT_MAX_BYTES, description: `单次响应字节预算；部署上限 ${MAX_RESPONSE_BYTES}，默认 ${DEFAULT_MAX_BYTES}` },
      limit: { type: 'integer', minimum: 1, maximum: 100, default: 20, description: '默认 20，服务端上限 100' },
    }, additionalProperties: false },
  },
  {
    name: 'list_subscriptions',
    description: '读取月卡列表与到期日',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'list_todos',
    description: '读取待办（活动 + 个人进度）；与 list_upcoming_events 是同一事件的不同视角，跨工具合并时按 event id 去重。支持 cursor 续读和 maxBytes 字节预算；默认 limit=30、上限=200，响应 total/hasMore/truncatedByBytes/nextCursor。',
    inputSchema: { type: 'object', properties: {
      statuses: { type: 'array', minItems: 1, items: { type: 'string', enum: ['not_started', 'in_progress', 'completed', 'reward_claimed', 'ignored'] } },
      gameServerIds: { type: 'array', minItems: 1, items: { type: 'string' } },
      includeNeedsReview: { type: 'boolean', default: false, description: '默认 false：正式待办排除身份待核对行' },
      compact: { type: 'boolean', default: true, description: '默认 true；省略 source/rawTimeText/status，保留 effectiveStatus' },
      cursor: { type: 'string', description: '上一页返回的 nextCursor；省略表示第一页' },
      maxBytes: { type: 'integer', minimum: 4096, maximum: MAX_RESPONSE_BYTES, default: DEFAULT_MAX_BYTES, description: `单次响应字节预算；部署上限 ${MAX_RESPONSE_BYTES}，默认 ${DEFAULT_MAX_BYTES}` },
      limit: { type: 'integer', minimum: 1, maximum: 200, default: 30, description: '默认 30，服务端上限 200' },
    }, additionalProperties: false },
  },
  {
    name: 'get_sync_health',
    description: '读取采集健康摘要（调度器状态、最近同步、范围内/范围外逐源计数）。默认不返回逐源明细；includeItems=true 时返回明细，支持 scope 过滤、maxBytes 预算和 cursor 续读。空告警不等于健康，仍需看本摘要。',
    inputSchema: { type: 'object', properties: {
      includeItems: { type: 'boolean', default: false, description: 'true 时返回逐源明细；默认只返回摘要' },
      scope: { type: 'string', enum: ['all', 'inScope', 'outOfScope'], default: 'all', description: '明细范围；inScope 只返回当前采集范围内来源' },
      cursor: { type: 'string', description: '上一页返回的 nextCursor；省略表示第一页' },
      maxBytes: { type: 'integer', minimum: 4096, maximum: MAX_RESPONSE_BYTES, default: DEFAULT_MAX_BYTES, description: `明细响应字节预算；部署上限 ${MAX_RESPONSE_BYTES}，默认 ${DEFAULT_MAX_BYTES}` },
    }, additionalProperties: false },
  },
  {
    name: 'list_source_alerts',
    description: '读取当前符合条件的单源断源告警。空数组仅表示没有最近仍在检查且 failStreak≥3 的源，不代表采集调度正常；请同时看 get_sync_health。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'list_games',
    description: '读取游戏/区服目录，用于把 gameServerId 翻成用户可读名称/标签。默认 compact=true 只返回 id/name/区服标签；传 gameServerId 可单查一个区服。',
    inputSchema: { type: 'object', properties: {
      gameServerId: { type: 'string', description: '可选；只查包含该区服的游戏' },
      compact: { type: 'boolean', default: true, description: '默认 true，省略 iconUrl/sources 等元数据' },
    }, additionalProperties: false },
  },
  {
    name: 'list_event_candidates',
    description: '读取候选排期及其审核状态；默认只看 pending（待审）。查历史请传 status=all。响应带 total/hasMore。',
    inputSchema: { type: 'object', properties: {
      status: { type: 'string', enum: ['pending', 'accepted', 'rejected', 'all'], default: 'pending' },
      limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
    }, additionalProperties: false },
  },
  {
    name: 'submit_event_candidate',
    description: '提交候选排期（新活动/时间变更建议），带来源与证据；不直接改公开排期，需人工核对',
    inputSchema: { type: 'object', required: ['gameServerId', 'kind', 'title', 'sourceUrl', 'sourceLabel'], properties: {
      gameServerId: { type: 'string' },
      kind: { type: 'string', enum: ['event', 'gacha', 'maintenance', 'version', 'code', 'other'] },
      title: { type: 'string' },
      subtitle: { type: 'string' },
      startsAt: { type: 'string', description: 'RFC3339，必须带 Z 或时区偏移（与 endsAt 至少一个）' },
      endsAt: { type: 'string', description: 'RFC3339，必须带 Z 或时区偏移' },
      startsConfidence: { type: 'string', enum: ['exact', 'inferred', 'unknown'], description: '提供 startsAt 时必须为 exact 或 inferred；startsAt 为空时用 unknown' },
      endsConfidence: { type: 'string', enum: ['exact', 'inferred', 'unknown'], description: '提供 endsAt 时必须为 exact 或 inferred；endsAt 为空时用 unknown' },
      sourceUrl: { type: 'string' },
      sourceLabel: { type: 'string' },
      sourceTrust: { type: 'string', enum: ['official', 'community', 'third_party', 'manual'] },
      evidence: { type: 'string' },
      sourceKey: { type: 'string', description: '可选；来源键，新活动需 sourceKey 或稳定三件套之一' },
      sourceNamespace: { type: 'string' },
      sourceNoticeId: { type: 'string' },
      sourceItemId: { type: 'string' },
      targetEventId: { type: 'integer' },
      idempotencyKey: { type: 'string', description: '可选；写入幂等键' },
    }, additionalProperties: false },
  },
];

function validateNonEmptyArray(value, name) {
  if (value !== undefined && Array.isArray(value) && value.length === 0) {
    throw new Error(`${name} 不能为空数组；省略参数表示不限`);
  }
}

async function validateGameServerIds(ids) {
  validateNonEmptyArray(ids, 'gameServerIds');
  if (!Array.isArray(ids) || ids.length === 0) return;
  const result = await api('GET', '/api/v1/games');
  const known = new Set((result.items ?? []).flatMap((game) => (game.servers ?? []).map((server) => server.id)));
  const unknown = ids.filter((id) => !known.has(id));
  if (unknown.length) throw new Error(`未知 gameServerId: ${unknown.join(', ')}；请先调用 list_games 获取有效区服 ID`);
}

function resolveMaxBytes(raw) {
  if (raw === undefined) return DEFAULT_MAX_BYTES;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 4096) {
    throw new Error('maxBytes 必须是 4096 以上的整数');
  }
  if (raw > MAX_RESPONSE_BYTES) {
    throw new Error(`maxBytes 不能超过部署上限 ${MAX_RESPONSE_BYTES}`);
  }
  return raw;
}

const CURSOR_SECRET = process.env.GACHA_MCP_CURSOR_SECRET || TOKEN;

/** 稳定序列化：对象键排序、数组元素排序（区服/类型数组顺序不影响身份）。 */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).sort().join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function filterFingerprint(filters) {
  return createHash('sha256').update(canonical(filters)).digest('base64url');
}

function encodeCursor(tool, offset, filters) {
  const payload = { v: 1, tool, offset, f: filterFingerprint(filters) };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', CURSOR_SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function decodeCursor(cursor, tool, filters) {
  if (cursor == null || cursor === '') return 0;
  if (typeof cursor !== 'string') throw new Error('cursor 非法；请省略 cursor 重新查询');
  const parts = cursor.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error('cursor 非法；请省略 cursor 重新查询');
  }
  const canonicalBase64Url = (value) => /^[A-Za-z0-9_-]+$/.test(value)
    && Buffer.from(value, 'base64url').toString('base64url') === value;
  if (!canonicalBase64Url(parts[0]) || !canonicalBase64Url(parts[1])) {
    throw new Error('cursor 非法；请省略 cursor 重新查询');
  }
  const expected = createHmac('sha256', CURSOR_SECRET).update(parts[0]).digest();
  const actual = Buffer.from(parts[1], 'base64url');
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    throw new Error('cursor 签名无效；请省略 cursor 重新查询');
  }
  let payload;
  try { payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')); } catch {
    throw new Error('cursor 非法；请省略 cursor 重新查询');
  }
  if (payload?.v !== 1 || payload.tool !== tool || !Number.isSafeInteger(payload.offset) || payload.offset < 0) {
    throw new Error('cursor 与当前工具不匹配；请省略 cursor 重新查询');
  }
  if (payload.f !== filterFingerprint(filters)) {
    throw new Error('cursor 与当前过滤条件不匹配；请省略 cursor 重新查询');
  }
  return payload.offset;
}

function eventFilters(args) {
  return {
    from: args.from ?? null, to: args.to ?? null,
    endsFrom: args.endsFrom ?? null, endsTo: args.endsTo ?? null,
    kinds: args.kinds ?? null, gameServerIds: args.gameServerIds ?? null,
    includeNeedsReview: args.includeNeedsReview ?? false,
  };
}

function todoFilters(args) {
  return {
    statuses: args.statuses ?? null, gameServerIds: args.gameServerIds ?? null,
    includeNeedsReview: args.includeNeedsReview ?? false,
  };
}

function reminderFilters(args) {
  return { windowHours: Number(args.windowHours ?? 168), channel: args.channel ?? null };
}

function applyByteBudget(result, maxBytes, tool, filters) {
  const original = Array.isArray(result.items) ? result.items : [];
  let items = original;
  let truncatedByBytes = false;
  const build = () => {
    const nextOffset = Number(result.offset ?? 0) + items.length;
    const hasMore = Boolean(result.hasMore || result.total > nextOffset || truncatedByBytes);
    return {
      ...result,
      items,
      hasMore,
      nextCursor: hasMore ? encodeCursor(tool, nextOffset, filters) : null,
      truncatedByBytes,
    };
  };
  let output = build();
  while (items.length > 0 && Buffer.byteLength(JSON.stringify(output), 'utf8') > maxBytes) {
    items = items.slice(0, -1);
    truncatedByBytes = true;
    output = build();
  }
  if (items.length === 0 && original.length > 0) {
    throw new Error(`单条排期超过 maxBytes=${maxBytes}；请使用 compact=true 或提高 maxBytes`);
  }
  if (Buffer.byteLength(JSON.stringify(output), 'utf8') > maxBytes) {
    throw new Error(`响应无法压缩到 maxBytes=${maxBytes}；请提高 maxBytes`);
  }
  return output;
}

function assertToolArgs(toolName, args) {
  const tool = TOOLS.find((t) => t.name === toolName);
  if (!tool) throw new Error(`未知工具：${toolName}`);
  if (args == null || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error(`${toolName} 的 arguments 必须是对象`);
  }
  const declared = Object.keys(tool.inputSchema?.properties ?? {});
  const extra = Object.keys(args).filter((key) => !declared.includes(key));
  if (extra.length) {
    throw new Error(`${toolName} 不支持参数 ${extra.join(', ')}；可用参数：${declared.join(', ') || '无'}`);
  }
  if (toolName === 'get_sync_health') {
    if (args.includeItems !== undefined && typeof args.includeItems !== 'boolean') {
      throw new Error('get_sync_health 的 includeItems 必须是布尔值');
    }
    if (args.scope !== undefined && !['all', 'inScope', 'outOfScope'].includes(args.scope)) {
      throw new Error('get_sync_health 的 scope 必须是 all、inScope 或 outOfScope');
    }
    if (args.includeItems !== true) {
      const detailKeys = ['scope', 'cursor', 'maxBytes'].filter((key) => args[key] !== undefined);
      if (detailKeys.length) {
        throw new Error(`get_sync_health 摘要模式不支持参数 ${detailKeys.join(', ')}；请设置 includeItems=true`);
      }
    }
  }
}

async function callTool(name, args = {}) {
  switch (name) {
    case 'list_upcoming_events': {
      validateNonEmptyArray(args.kinds, 'kinds');
      await validateGameServerIds(args.gameServerIds);
      const filters = eventFilters(args);
      const offset = decodeCursor(args.cursor, 'events', filters);
      const maxBytes = resolveMaxBytes(args.maxBytes);
      const result = await api('GET', `/api/v1/events${qs({
        from: args.from, to: args.to, endsFrom: args.endsFrom, endsTo: args.endsTo,
        kind: args.kinds, gameServerId: args.gameServerIds,
        includeStale: true, includeNeedsReview: args.includeNeedsReview ?? false,
        offset, limit: args.limit ?? 30,
      })}`);
      const shaped = args.compact === false ? result : {
        ...result,
        items: (result.items ?? []).map((item) => {
          const { source, rawTimeText, progress, status, ...rest } = item;
          return { ...rest, sourceLabel: source?.label ?? null };
        }),
      };
      return applyByteBudget({ ...shaped, offset }, maxBytes, 'events', filters);
    }
    case 'list_upcoming_reminders': {
      const filters = reminderFilters(args);
      const offset = decodeCursor(args.cursor, 'reminders', filters);
      const maxBytes = resolveMaxBytes(args.maxBytes);
      const result = await api('GET', `/api/v1/reminders/upcoming${qs({
        windowHours: args.windowHours, channel: args.channel, offset, limit: args.limit ?? 20,
      })}`);
      return applyByteBudget({ ...result, offset }, maxBytes, 'reminders', filters);
    }
    case 'list_subscriptions':
      return api('GET', '/api/v1/subscriptions');
    case 'list_todos': {
      validateNonEmptyArray(args.statuses, 'statuses');
      await validateGameServerIds(args.gameServerIds);
      const filters = todoFilters(args);
      const offset = decodeCursor(args.cursor, 'todos', filters);
      const maxBytes = resolveMaxBytes(args.maxBytes);
      const result = await api('GET', `/api/v1/todos${qs({
        status: args.statuses, gameServerId: args.gameServerIds,
        includeNeedsReview: args.includeNeedsReview ?? false,
        offset, limit: args.limit ?? 30,
      })}`);
      const shaped = args.compact === false ? result : {
        ...result,
        items: (result.items ?? []).map((item) => {
          const { source, rawTimeText, status, ...rest } = item;
          return { ...rest, sourceLabel: source?.label ?? null };
        }),
      };
      return applyByteBudget({ ...shaped, offset }, maxBytes, 'todos', filters);
    }
    case 'get_sync_health': {
      const [health, sources] = await Promise.all([
        api('GET', '/health/detailed'),
        api('GET', '/api/v1/ops/sync-status'),
      ]);
      const healthCounts = health.counts ?? {};
      const sourceItems = sources?.items ?? [];
      const inScope = sourceItems.filter((i) => i.inSyncScope === true);
      const outOfScope = sourceItems.filter((i) => i.inSyncScope !== true);
      const generatedAtMs = Date.parse(health.generatedAt ?? '') || Date.now();
      const intervalMinutes = Number(health.sync?.scheduler?.intervalMinutes ?? 20);
      const overdueAfterMs = (Number.isFinite(intervalMinutes) && intervalMinutes > 0 ? intervalMinutes : 20) * 2 * 60_000;
      const isOverdue = (item) => item.lastCheckedAt == null
        || generatedAtMs - Date.parse(item.lastCheckedAt) > overdueAfterMs;
      const summaryOf = (items) => ({
        total: items.length,
        down: items.filter((i) => i.lastStatus === 'down').length,
        nomatch: items.filter((i) => i.lastStatus === 'nomatch').length,
        unknown: items.filter((i) => i.lastStatus === 'unknown').length,
      });
      const inScopeSummary = { ...summaryOf(inScope), overdue: inScope.filter(isOverdue).length };
      const summary = {
        generatedAt: health.generatedAt,
        sync: health.sync,
        counts: { ...healthCounts, note: 'events 是库内总量；列表 total 是当前筛选匹配量，二者不可直接比较' },
        sourceSummary: {
          inScope: inScopeSummary,
          outOfScope: summaryOf(outOfScope),
          total: sourceItems.length,
          note: args.includeItems ? 'items 已包含逐源明细与 inSyncScope' : '需要逐源明细时传 includeItems=true',
        },
      };
      if (!args.includeItems) return summary;
      const scope = args.scope ?? 'all';
      // 默认 all：先 inScope、再 outOfScope，组内保持 API 原始稳定顺序；
      // 字节截断时范围内来源优先出现在首屏，不会先被历史范围外记录占满。
      const scopeFilter = scope === 'inScope' ? inScope
        : scope === 'outOfScope' ? outOfScope
          : [...inScope, ...outOfScope];
      // scope=all 的排序已从原始顺序改为 inScope 优先；把排序版本加入指纹，
      // 部署前生成的旧游标必须报错重查，不能静默跳过条目。
      const filters = scope === 'all' ? { scope, sort: 'inScopeFirst-v1' } : { scope };
      const offset = decodeCursor(args.cursor, 'sync_health', filters);
      const maxBytes = resolveMaxBytes(args.maxBytes);
      const page = scopeFilter.slice(offset);
      return applyByteBudget({
        ...summary,
        scope,
        total: scopeFilter.length,
        items: page.map((item) => ({ ...item, overdue: item.inSyncScope === true && isOverdue(item) })),
        offset,
      }, maxBytes, 'sync_health', filters);
    }
    case 'list_source_alerts':
      return api('GET', '/api/v1/ops/alerts');
    case 'list_games': {
      const result = await api('GET', '/api/v1/games');
      const games = (result.items ?? []).filter((game) =>
        !args.gameServerId || (game.servers ?? []).some((server) => server.id === args.gameServerId));
      if (args.gameServerId && games.length === 0) {
        throw new Error(`未知 gameServerId: ${args.gameServerId}；请调用 list_games（不传 gameServerId）查看有效区服 ID`);
      }
      if (args.compact === false) return { ...result, items: games };
      return {
        ...result,
        items: games.map((game) => ({
          id: game.id, name: game.name,
          servers: (game.servers ?? []).filter((server) => !args.gameServerId || server.id === args.gameServerId)
            .map((server) => ({ id: server.id, label: server.label, timezone: server.timezone })),
        })),
      };
    }
    case 'list_event_candidates':
      return api('GET', `/api/v1/event-candidates${qs({ status: args.status, limit: args.limit })}`);
    case 'submit_event_candidate': {
      const { idempotencyKey, ...body } = args;
      return api('POST', '/api/v1/event-candidates', body, idempotencyKey);
    }
    default:
      throw new Error(`未知工具：${name}`);
  }
}

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handle(req) {
  const { id, method, params } = req;
  if (method === 'initialize') {
    return { jsonrpc: '2.0', id, result: {
      protocolVersion: params?.protocolVersion ?? PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: SERVER_INFO,
    } };
  }
  if (method === 'notifications/initialized' || method?.startsWith('notifications/')) return null;
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
  if (method === 'tools/call') {
    try {
      assertToolArgs(params?.name, params?.arguments ?? {});
      const result = await callTool(params?.name, params?.arguments ?? {});
      return { jsonrpc: '2.0', id, result: {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        isError: false,
      } };
    } catch (e) {
      return { jsonrpc: '2.0', id, result: {
        content: [{ type: 'text', text: `[gacha-mcp] ${e.message}` }],
        isError: true,
      } };
    }
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  let req;
  try { req = JSON.parse(line); } catch { console.error('[gacha-mcp] 非法 JSON 行，忽略'); return; }
  if (Array.isArray(req)) { req.forEach(async (r) => { const res = await handle(r); if (res) send(res); }); return; }
  void handle(req).then((res) => { if (res) send(res); }).catch((e) => {
    if (req?.id !== undefined) send({ jsonrpc: '2.0', id: req.id, error: { code: -32603, message: String(e?.message ?? e) } });
  });
});
// stdin EOF 后不要立即 exit：等待在途 tools/call 完成，让事件循环自然退出
rl.on('close', () => {});
