// 类型化 API 客户端（浏览器 fetch）：Bearer token + 统一错误 + 幂等键。
//
// 契约真源是 packages/shared 的 zod schema（OpenAPI 由它生成；src/api/schema.ts 保留用于类型对照）。
import type {
  AckResponse, CapabilitiesResponse, DueResponse, EventDto, EventsResponse, GamesResponse,
  GamePreferencesDto, HealthDetailed, ProgressDto, RenewalDto, RenewalResponse, ReminderBacklog, ReminderRuleDto,
  CandidateListResponse, CandidateReviewResponse, SubscriptionDto, SubscriptionListResponse, SyncStatusResponse, TodoResponse,
  RecurringResponse, RecurringCompletionResponse, PluginsResponse,
} from '@gacha-center/shared';
import {
  setupStatusResponseSchema, setupCompleteResponseSchema,
  pluginsResponseSchema,
  type SetupStatusResponse, type SetupCompleteRequest, type SetupCompleteResponse,
} from '@gacha-center/shared';

const TOKEN_KEY = 'gc_token';
let memoryToken: string | null = null;
let loadedToken = false;

export function getToken(): string | null {
  if (!loadedToken) {
    loadedToken = true;
    try { memoryToken = localStorage.getItem(TOKEN_KEY); } catch { memoryToken = null; }
  }
  // 仅开发模式：允许用 VITE_DEV_TOKEN 注入临时 token（本地联调/截图用，不写入 localStorage、不参与生产构建）
  if (!memoryToken && import.meta.env.DEV) {
    const devToken = import.meta.env.VITE_DEV_TOKEN as string | undefined;
    if (devToken) return devToken;
  }
  return memoryToken;
}

export function setToken(token: string | null): void {
  memoryToken = token && token.trim() ? token.trim() : null;
  loadedToken = true;
  try {
    if (memoryToken) localStorage.setItem(TOKEN_KEY, memoryToken);
    else localStorage.removeItem(TOKEN_KEY);
  } catch { /* 隐私模式忽略 */ }
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  query?: Record<string, string | number | boolean | string[] | null | undefined>;
  body?: unknown;
  idempotencyKey?: string;
}

function buildUrl(path: string, query?: RequestOptions['query']): string {
  const url = new URL(path, window.location.origin);
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v == null || v === '') continue;
    if (Array.isArray(v)) v.forEach((item) => url.searchParams.append(k, String(item)));
    else url.searchParams.append(k, String(v));
  }
  return url.pathname + url.search;
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  const token = getToken();
  if (token) headers.authorization = `Bearer ${token}`;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (options.idempotencyKey) headers['idempotency-key'] = options.idempotencyKey;

  let res: Response;
  try {
    res = await fetch(buildUrl(path, options.query), {
      method: options.method ?? 'GET',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
  } catch (e) {
    throw new ApiError(0, 'network_error', `无法连接服务：${(e as Error).message}`);
  }
  const text = await res.text();
  const data = text ? (() => { try { return JSON.parse(text); } catch { return null; } })() : null;
  if (!res.ok) {
    const err = (data ?? {}) as { error?: string; message?: string; details?: unknown };
    throw new ApiError(res.status, err.error ?? `http_${res.status}`, err.message ?? `请求失败（HTTP ${res.status}）`, err.details);
  }
  return data as T;
}

/** 公开请求（不带 Bearer）：首次设置的两个端点必须能在没有 token 时调用。 */
async function publicRequest<T>(
  path: string,
  schema: { safeParse: (value: unknown) => { success: true; data: unknown } | { success: false } },
  options: RequestOptions = {},
): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (options.body !== undefined) headers['content-type'] = 'application/json';

  let res: Response;
  try {
    res = await fetch(buildUrl(path, options.query), {
      method: options.method ?? 'GET',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
  } catch (e) {
    throw new ApiError(0, 'network_error', `无法连接服务：${(e as Error).message}`);
  }
  const text = await res.text();
  const data = text ? (() => { try { return JSON.parse(text); } catch { return null; } })() : null;
  if (!res.ok) {
    const err = (data ?? {}) as { error?: string; message?: string; details?: unknown };
    throw new ApiError(res.status, err.error ?? `http_${res.status}`, err.message ?? `请求失败（HTTP ${res.status}）`, err.details);
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    throw new ApiError(res.status, 'invalid_response', '服务返回的数据格式不符合契约');
  }
  return parsed.data as T;
}

const MUTATION_KEY = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);

export const api = {
  health: () => request<{ status: string; app: string; version: string }>('/health'),
  capabilities: () => request<CapabilitiesResponse>('/api/v1/capabilities'),
  healthDetailed: () => request<HealthDetailed>('/health/detailed'),

  // 首次设置（公开端点，无需 Bearer）：查状态 + 用一次性口令创建初始客户端。
  setupStatus: () => publicRequest<SetupStatusResponse>('/api/v1/setup/status', setupStatusResponseSchema),
  setupComplete: (body: SetupCompleteRequest) =>
    publicRequest<SetupCompleteResponse>('/api/v1/setup/complete', setupCompleteResponseSchema, { method: 'POST', body }),

  games: () => request<GamesResponse>('/api/v1/games'),
  /** 插件目录与配置定义（需求 scope read）；用 zod 解析，契约不符直接报错。 */
  plugins: async (): Promise<PluginsResponse> => pluginsResponseSchema.parse(await request('/api/v1/plugins')),
  preferences: () => request<GamePreferencesDto>('/api/v1/preferences'),
  putPreferences: (body: { followedServerIds: string[]; syncScope: 'all' | 'followed'; showForeignServers: boolean; onboardingDone: boolean; expectedVersion?: number | null; sourceToggles?: Record<string, boolean> }) =>
    request<GamePreferencesDto>('/api/v1/preferences', { method: 'PUT', body, idempotencyKey: MUTATION_KEY() }),

  events: (query: RequestOptions['query']) => request<EventsResponse>('/api/v1/events', { query }),
  todos: (query?: RequestOptions['query']) => request<TodoResponse>('/api/v1/todos', { query }),
  setProgress: (eventId: number, body: { status: string; note?: string }) =>
    request<ProgressDto>(`/api/v1/events/${eventId}/progress`, { method: 'POST', body, idempotencyKey: MUTATION_KEY() }),
  deleteProgress: (eventId: number) =>
    request<{ eventId: number; deleted: boolean }>(`/api/v1/events/${eventId}/progress`, { method: 'DELETE' }),

  subscriptions: () => request<SubscriptionListResponse>('/api/v1/subscriptions'),
  createSubscription: (body: Record<string, unknown>) =>
    request<SubscriptionDto>('/api/v1/subscriptions', { method: 'POST', body, idempotencyKey: MUTATION_KEY() }),
  patchSubscription: (id: number, body: Record<string, unknown>) =>
    request<SubscriptionDto>(`/api/v1/subscriptions/${id}`, { method: 'PATCH', body, idempotencyKey: MUTATION_KEY() }),
  renewSubscription: (id: number, body: Record<string, unknown>) =>
    request<RenewalResponse>(`/api/v1/subscriptions/${id}/renewals`, { method: 'POST', body, idempotencyKey: MUTATION_KEY() }),
  renewals: (id: number) => request<{ items: RenewalDto[] }>(`/api/v1/subscriptions/${id}/renewals`),

  recurring: () => request<RecurringResponse>('/api/v1/recurring'),
  setRecurringCompletion: (taskId: string, body: { periodStart: string; completed: boolean }) =>
    request<RecurringCompletionResponse>(`/api/v1/recurring/${encodeURIComponent(taskId)}/completion`, { method: 'PUT', body, idempotencyKey: MUTATION_KEY() }),

  reminderRules: () => request<{ items: ReminderRuleDto[] }>('/api/v1/reminder-rules'),
  remindersDue: (query?: RequestOptions['query']) => request<DueResponse>('/api/v1/reminders/due', { query }),
  ackReminder: (id: number, body: { claimToken: string; result: 'sent' | 'failed' | 'skipped'; providerMsgId?: string; error?: string }) =>
    request<AckResponse>(`/api/v1/reminders/${id}/ack`, { method: 'POST', body }),

  // limit：列表页要 100 条；只要计数时传 1（响应里的 total 才是真实总数，items 可能被 limit 截断）。
  eventCandidates: (status: 'pending' | 'accepted' | 'rejected' | 'all' = 'pending', limit = 100) =>
    request<CandidateListResponse>('/api/v1/event-candidates', { query: { status, limit } }),
  confirmCandidate: (id: number, expectedTargetVersion?: number, note?: string) =>
    request<CandidateReviewResponse>(`/api/v1/event-candidates/${id}/confirm`, {
      method: 'POST', body: { note, ...(expectedTargetVersion == null ? {} : { expectedTargetVersion }) },
    }),
  rejectCandidate: (id: number, note?: string) =>
    request<CandidateReviewResponse>(`/api/v1/event-candidates/${id}/reject`, { method: 'POST', body: { note } }),

  syncStatus: () => request<SyncStatusResponse>('/api/v1/ops/sync-status'),
  reminderBacklog: () => request<ReminderBacklog>('/api/v1/ops/reminders/backlog'),
};

export type { EventDto };
