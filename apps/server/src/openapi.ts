// OpenAPI 3.1 规格生成：**从 packages/shared 的 zod schema 派生**（AGENTS §5 单一真源）。
//
// 产物 `apps/server/openapi.json` 进仓库；CI 重新生成并与仓库比对，diff 即契约变更，必须 review。
import { z } from 'zod';
import {
  APP_NAME, PROJECT_VERSION, API_VERSION,
  ackBodySchema, ackResponseSchema, capabilitiesResponseSchema, candidateCreateSchema, candidateDtoSchema,
  candidateListResponseSchema, candidateReviewBodySchema, candidateReviewResponseSchema,
  dueQuerySchema, dueResponseSchema, upcomingRemindersResponseSchema,
  errorResponseSchema, eventDtoSchema, eventsQuerySchema, eventsResponseSchema, gamesResponseSchema, healthDetailedSchema,
  healthResponseSchema, healthReadySchema, progressDtoSchema, progressUpsertSchema, reminderBacklogSchema,
  gamePreferencesDtoSchema, gamePreferencesPutSchema,
  recurringResponseSchema, recurringCompletionPutSchema, recurringCompletionResponseSchema,
  reminderItemSchema, reminderRulesResponseSchema, renewalCreateSchema, renewalListResponseSchema,
  renewalResponseSchema, subscriptionCreateSchema, subscriptionDtoSchema, subscriptionListResponseSchema,
  subscriptionPatchSchema, syncStatusResponseSchema, opsAlertsResponseSchema, todoItemSchema, todoQuerySchema, todoResponseSchema,
  setupStatusResponseSchema, setupCompleteRequestSchema, setupCompleteResponseSchema,
  pluginsResponseSchema,
} from '@gacha-center/shared';

type JsonSchema = Record<string, unknown>;

function clean(schema: JsonSchema): JsonSchema {
  const { $schema, ...rest } = schema;
  void $schema;
  return rest;
}

const output = (schema: z.ZodType): JsonSchema => clean(z.toJSONSchema(schema, { io: 'output' }) as JsonSchema);
const input = (schema: z.ZodType): JsonSchema => clean(z.toJSONSchema(schema, { io: 'input' }) as JsonSchema);

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const jsonBody = (name: string) => ({ 'application/json': { schema: ref(name) } });
const ok = (description: string, name: string) => ({ description, content: jsonBody(name) });
const err = { description: '错误响应', content: jsonBody('ErrorResponse') };

const arrayParam = (name: string, values: readonly string[], description: string) => ({
  name, in: 'query', required: false, description,
  style: 'form', explode: true,
  schema: { type: 'array', items: { type: 'string', enum: values } },
});

const pathId = (name = 'id') => ({
  name, in: 'path', required: true, schema: { type: 'integer', minimum: 1 },
});

const bearer = [{ bearerAuth: [] }];

export function buildOpenApi(): JsonSchema {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Gacha Center API',
      version: PROJECT_VERSION,
      description:
        '个人游戏活动与月卡管理中心。M1 只读日历；M2 增加个人进度、月卡/续费、提醒领取/回执与运维接口。' +
        '时间一律 RFC3339 带偏移；写接口支持 Idempotency-Key。',
    },
    servers: [{ url: '/', description: '同源（web 经 nginx 反代）' }],
    tags: [
      { name: 'ops', description: '健康检查与能力发现' },
      { name: 'setup', description: '首次设置（公开；一次性口令保护）' },
      { name: 'calendar', description: '活动/卡池日历（只读）' },
      { name: 'plugins', description: '插件目录与配置定义（只读）' },
      { name: 'personal', description: '个人进度 / 月卡（写接口）' },
      { name: 'reminders', description: '提醒领取与回执（Hermes 使用）' },
      { name: 'admin', description: '运维只读' },
    ],
    security: bearer,
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', description: 'API token（数据库只存 sha256）；scope: read/write/reminders/review/admin' },
      },
      schemas: {
        Event: output(eventDtoSchema),
        GamesResponse: output(gamesResponseSchema),
        EventsResponse: output(eventsResponseSchema),
        HealthResponse: output(healthResponseSchema),
        HealthDetailed: output(healthDetailedSchema),
        HealthReady: output(healthReadySchema),
        CapabilitiesResponse: output(capabilitiesResponseSchema),
        ErrorResponse: output(errorResponseSchema),
        Progress: output(progressDtoSchema),
        ProgressUpsert: input(progressUpsertSchema),
        TodoResponse: output(todoResponseSchema),
        Subscription: output(subscriptionDtoSchema),
        GamePreferences: output(gamePreferencesDtoSchema),
        RecurringResponse: output(recurringResponseSchema),
        RecurringCompletionPut: input(recurringCompletionPutSchema),
        RecurringCompletionResponse: output(recurringCompletionResponseSchema),
        GamePreferencesPut: input(gamePreferencesPutSchema),
        SubscriptionCreate: input(subscriptionCreateSchema),
        SubscriptionPatch: input(subscriptionPatchSchema),
        SubscriptionListResponse: output(subscriptionListResponseSchema),
        RenewalCreate: input(renewalCreateSchema),
        RenewalResponse: output(renewalResponseSchema),
        RenewalListResponse: output(renewalListResponseSchema),
        ReminderItem: output(reminderItemSchema),
        DueResponse: output(dueResponseSchema),
        AckBody: input(ackBodySchema),
        AckResponse: output(ackResponseSchema),
        ReminderRulesResponse: output(reminderRulesResponseSchema),
        ReminderBacklog: output(reminderBacklogSchema),
        SyncStatusResponse: output(syncStatusResponseSchema),
        UpcomingRemindersResponse: output(upcomingRemindersResponseSchema),
        Candidate: output(candidateDtoSchema),
        CandidateCreate: input(candidateCreateSchema),
        CandidateListResponse: output(candidateListResponseSchema),
        CandidateReviewBody: input(candidateReviewBodySchema),
        CandidateReviewResponse: output(candidateReviewResponseSchema),
        OpsAlertsResponse: output(opsAlertsResponseSchema),
        SetupStatusResponse: output(setupStatusResponseSchema),
        SetupCompleteRequest: input(setupCompleteRequestSchema),
        SetupCompleteResponse: output(setupCompleteResponseSchema),
        PluginsResponse: output(pluginsResponseSchema),
      },
    },
    paths: {
      '/health': {
        get: {
          tags: ['ops'], summary: '进程健康（不查库，不暴露库名/主机）', security: [],
          responses: { 200: ok('进程存活', 'HealthResponse') },
        },
      },
      '/health/ready': {
        get: {
          tags: ['ops'], summary: '就绪探针：数据库可用返回 200，否则 503', security: [],
          responses: { 200: ok('就绪', 'HealthReady'), 503: err },
        },
      },
      '/health/detailed': {
        get: {
          tags: ['ops'], summary: 'DB/同步/积压计数（degraded 仍返 200）',
          responses: { 200: ok('详细健康', 'HealthDetailed'), 401: err, 403: err },
        },
      },
      '/api/v1/capabilities': {
        get: {
          tags: ['ops'], summary: '能力发现：Agent 据此决定调什么', security: [],
          responses: { 200: ok('版本、特性开关、端点清单', 'CapabilitiesResponse') },
        },
      },
      '/api/v1/setup/status': {
        get: {
          tags: ['setup'], summary: '首次设置状态：是否需要设置、一次性口令是否就绪（公开）', security: [],
          responses: { 200: ok('设置状态', 'SetupStatusResponse') },
        },
      },
      '/api/v1/setup/complete': {
        post: {
          tags: ['setup'], summary: '完成首次设置：一次性口令换初始客户端令牌（公开；明文 token 仅本次返回）', security: [],
          requestBody: { required: true, content: jsonBody('SetupCompleteRequest') },
          responses: { 200: ok('设置完成', 'SetupCompleteResponse'), 400: err, 403: err, 409: err },
        },
      },
      '/api/v1/events': {
        get: {
          tags: ['calendar'], summary: '活动/卡池区间查询（只读）',
          parameters: [
            {
              name: 'gameServerId', in: 'query', required: false,
              description: '区服 id（可重复，如 genshin / hsr / hl）',
              style: 'form', explode: true, schema: { type: 'array', items: { type: 'string' } },
            },
            { name: 'kind', in: 'query', required: false, description: '事项类型', style: 'form', explode: true, schema: { type: 'array', items: { type: 'string', enum: ['event', 'gacha', 'maintenance', 'version', 'code', 'other'] } } },
            { name: 'status', in: 'query', required: false, description: '排期状态', style: 'form', explode: true, schema: { type: 'array', items: { type: 'string', enum: ['scheduled', 'active', 'ended', 'cancelled', 'postponed', 'vanished'] } } },
            { name: 'from', in: 'query', required: false, description: '窗口开始（RFC3339 带偏移）', schema: { type: 'string', format: 'date-time' } },
            { name: 'to', in: 'query', required: false, description: '窗口结束（RFC3339 带偏移）', schema: { type: 'string', format: 'date-time' } },
            { name: 'includeStale', in: 'query', required: false, description: '包含本轮未刷新（is_stale=1）的行，默认 false', schema: { type: 'boolean', default: false } },
            { name: 'offset', in: 'query', required: false, description: '分页偏移；响应 nextCursor 是数字偏移字符串，MCP 会包装为不透明 cursor。offset 分页在结果集变化时可能重复/漏项', schema: { type: 'integer', minimum: 0, default: 0 } },
            { name: 'limit', in: 'query', required: false, description: '最多返回条数（1..500，默认 100）', schema: { type: 'integer', minimum: 1, maximum: 500, default: 100 } },
          ],
          responses: { 200: ok('活动/卡池列表', 'EventsResponse'), 400: err, 401: err },
        },
      },
      '/api/v1/games': {
        get: {
          tags: ['calendar'], summary: '游戏/区服/来源目录（Web 筛选与标签）',
          responses: { 200: ok('目录', 'GamesResponse'), 401: err },
        },
      },
      '/api/v1/plugins': {
        get: {
          tags: ['plugins'], summary: '插件目录与配置定义（主题 / 来源开关 / 周期任务与月卡预设）',
          security: bearer,
          responses: { 200: ok('插件目录', 'PluginsResponse'), 401: err, 403: err },
        },
      },
      '/api/v1/todos': {
        get: {
          tags: ['personal'], summary: '待办（未完成/进行中，带个人进度）',
          parameters: [
            { name: 'status', in: 'query', required: false, description: '进度状态（可重复）', style: 'form', explode: true, schema: { type: 'array', items: { type: 'string', enum: ['not_started', 'in_progress', 'completed', 'reward_claimed', 'ignored'] } } },
            { name: 'gameServerId', in: 'query', required: false, description: '区服过滤', style: 'form', explode: true, schema: { type: 'array', items: { type: 'string' } } },
            { name: 'offset', in: 'query', required: false, description: '分页偏移（MCP 包装为不透明 cursor）', schema: { type: 'integer', minimum: 0, default: 0 } },
            { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 200, default: 100 } },
          ],
          responses: { 200: ok('待办列表', 'TodoResponse'), 400: err, 401: err },
        },
      },
      '/api/v1/events/{id}/progress': {
        post: {
          tags: ['personal'], summary: '五态 upsert（写接口，支持 Idempotency-Key）',
          parameters: [pathId()],
          requestBody: { required: true, content: jsonBody('ProgressUpsert') },
          responses: { 200: ok('个人进度', 'Progress'), 400: err, 401: err, 403: err, 404: err, 409: err },
        },
        delete: {
          tags: ['personal'], summary: '清除个人进度（回到未开始）',
          parameters: [pathId()],
          responses: { 200: { description: '删除结果' }, 401: err, 403: err, 404: err },
        },
      },
      '/api/v1/recurring': {
        get: {
          tags: ['personal'], summary: '周期任务规则、下次重置与本期完成状态',
          responses: { 200: ok('周期任务列表', 'RecurringResponse'), 401: err, 403: err },
        },
      },
      '/api/v1/recurring/{taskId}/completion': {
        put: {
          tags: ['personal'], summary: '标记/取消某周期任务本期完成（支持 Idempotency-Key）',
          parameters: [{ name: 'taskId', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: { required: true, content: jsonBody('RecurringCompletionPut') },
          responses: { 200: ok('完成状态', 'RecurringCompletionResponse'), 400: err, 401: err, 403: err, 404: err, 409: err },
        },
      },
      '/api/v1/preferences': {
        get: {
          tags: ['personal'],
          summary: '读取游戏关注偏好',
          security: bearer,
          responses: { '200': ok('偏好', 'GamePreferences'), '401': err, '503': err },
        },
        put: {
          tags: ['personal'],
          summary: '保存游戏关注偏好',
          security: bearer,
          requestBody: { required: true, content: jsonBody('GamePreferencesPut') },
          responses: { '200': ok('偏好', 'GamePreferences'), '400': err, '401': err, '403': err, '503': err },
        },
      },
      '/api/v1/subscriptions': {
        get: {
          tags: ['personal'], summary: '月卡列表 + 剩余天数',
          responses: { 200: ok('月卡列表', 'SubscriptionListResponse'), 401: err },
        },
        post: {
          tags: ['personal'], summary: '新建月卡（写接口，支持 Idempotency-Key）',
          requestBody: { required: true, content: jsonBody('SubscriptionCreate') },
          responses: { 201: ok('已创建', 'Subscription'), 400: err, 401: err, 403: err, 409: err },
        },
      },
      '/api/v1/subscriptions/{id}': {
        patch: {
          tags: ['personal'], summary: '修改到期日/提醒设置（写接口，支持 Idempotency-Key）',
          parameters: [pathId()],
          requestBody: { required: true, content: jsonBody('SubscriptionPatch') },
          responses: { 200: ok('已更新', 'Subscription'), 400: err, 401: err, 403: err, 404: err, 409: err },
        },
      },
      '/api/v1/subscriptions/{id}/renewals': {
        get: {
          tags: ['personal'], summary: '续费历史（只增）',
          parameters: [pathId()],
          responses: { 200: ok('续费历史', 'RenewalListResponse'), 401: err, 404: err },
        },
        post: {
          tags: ['personal'], summary: '登记续费（单事务：更新周期 + 作废旧周期未发提醒；支持 Idempotency-Key）',
          parameters: [pathId()],
          requestBody: { required: true, content: jsonBody('RenewalCreate') },
          responses: { 200: ok('续费结果（订阅 + 历史）', 'RenewalResponse'), 400: err, 401: err, 403: err, 404: err, 409: err },
        },
      },
      '/api/v1/reminder-rules': {
        get: {
          tags: ['reminders'], summary: '提醒规则（默认月卡 7/3/1 天、活动 3d/1d/6h）',
          responses: { 200: ok('规则列表', 'ReminderRulesResponse'), 401: err },
        },
      },
      '/api/v1/reminders/due': {
        get: {
          tags: ['reminders'], summary: '领取待发提醒（返回 120s 租约 claimToken；空列表应静默退出）',
          parameters: [
            { name: 'channel', in: 'query', required: false, schema: { type: 'string', maxLength: 24 } },
            { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 50, default: 10 } },
          ],
          responses: { 200: ok('待发提醒', 'DueResponse'), 400: err, 401: err, 403: err },
        },
      },
      '/api/v1/reminders/{id}/ack': {
        post: {
          tags: ['reminders'], summary: '回执（sent 必须带 providerMsgId；token 不匹配 409）',
          parameters: [pathId()],
          requestBody: { required: true, content: jsonBody('AckBody') },
          responses: { 200: ok('回执结果', 'AckResponse'), 400: err, 401: err, 403: err, 404: err, 409: err },
        },
      },
      '/api/v1/ops/sync-status': {
        get: {
          tags: ['admin'], summary: '逐游戏逐侧同步健康（failStreak/nomatchStreak/stale）',
          responses: { 200: ok('同步状态', 'SyncStatusResponse'), 401: err, 403: err },
        },
      },
      '/api/v1/reminders/upcoming': {
        get: {
          tags: ['reminders'], summary: '只读应提醒事项（不领取、不改租约；stable occurrenceId）',
          parameters: [
            { name: 'windowHours', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 720, default: 168 } },
            { name: 'channel', in: 'query', required: false, schema: { type: 'string' } },
            { name: 'offset', in: 'query', required: false, description: '分页偏移（MCP 包装为不透明 cursor）', schema: { type: 'integer', minimum: 0, default: 0 } },
            { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 } },
          ],
          responses: { 200: ok('应提醒事项', 'UpcomingRemindersResponse'), 400: err, 401: err, 403: err },
        },
      },
      '/api/v1/event-candidates': {
        get: {
          tags: ['calendar'], summary: 'Agent 候选排期列表（默认 pending）',
          parameters: [
            { name: 'status', in: 'query', required: false, schema: { type: 'string', enum: ['pending', 'accepted', 'rejected', 'all'], default: 'pending' } },
            { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 } },
          ],
          responses: { 200: ok('候选列表', 'CandidateListResponse'), 400: err, 401: err, 403: err },
        },
        post: {
          tags: ['calendar'], summary: 'Agent 提交候选排期（不直接写 events；需人工核对）',
          requestBody: { required: true, content: jsonBody('CandidateCreate') },
          responses: { 201: ok('已创建候选', 'Candidate'), 200: ok('同内容重复提交，返回已有候选', 'Candidate'), 400: err, 401: err, 403: err, 404: err },
        },
      },
      '/api/v1/event-candidates/{id}': {
        get: {
          tags: ['calendar'], summary: '候选详情（含目标事件当前值）',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer', minimum: 1 } }],
          responses: { 200: ok('候选', 'Candidate'), 400: err, 401: err, 403: err, 404: err },
        },
      },
      '/api/v1/event-candidates/{id}/confirm': {
        post: {
          tags: ['admin'], summary: '确认候选（review scope）：单事务更新正式排期+候选状态+event_changes，并锁定人工时间',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer', minimum: 1 } }],
          requestBody: { required: false, content: jsonBody('CandidateReviewBody') },
          responses: { 200: ok('确认结果', 'CandidateReviewResponse'), 400: err, 401: err, 403: err, 404: err, 409: err, 422: err },
        },
      },
      '/api/v1/event-candidates/{id}/reject': {
        post: {
          tags: ['admin'], summary: '驳回候选（review scope）',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer', minimum: 1 } }],
          requestBody: { required: false, content: jsonBody('CandidateReviewBody') },
          responses: { 200: ok('驳回结果', 'CandidateReviewResponse'), 400: err, 401: err, 403: err, 404: err, 409: err },
        },
      },
      '/api/v1/ops/alerts': {
        get: {
          tags: ['admin'], summary: '断源告警：连续失败 ≥3 轮的源（warning/critical）',
          responses: { 200: ok('告警列表（空数组=无告警）', 'OpsAlertsResponse'), 401: err, 403: err },
        },
      },
      '/api/v1/ops/reminders/backlog': {
        get: {
          tags: ['admin'], summary: '提醒积压（待发条数 + oldestDueAt）',
          responses: { 200: ok('积压', 'ReminderBacklog'), 401: err, 403: err },
        },
      },
    },
  };
}

export const API_TITLE = APP_NAME;
export const API_VERSION_TAG = API_VERSION;
export { input, arrayParam, dueQuerySchema };
