# API 设计

> 版本：`/api/v1`（M1 只读日历 + M2 个人进度/月卡/提醒/运维）｜OpenAPI：3.1，**从 zod schema 生成**（`apps/server/openapi.json`，CI 做 diff）
> 可执行 PoC：[`poc/api/server.mjs`](../poc/api/server.mjs)（10 个端点，`/docs` 可交互）

## 1. 通用约定

| 项 | 约定 |
|---|---|
| 基址 | `http://<部署机>:8787/api/v1`（内网；web 容器经 nginx 反代） |
| 鉴权 | `Authorization: Bearer <token>`；`api_clients.scopes` ∈ `read` / `write` / `reminders` / `admin` |
| 时间 | **RFC 3339 带偏移**（`2026-11-24T17:59:00+08:00`）；响应同时给 `timezone`（IANA） |
| 日期 | 月卡到期日用纯日期 `2026-11-29`（游戏本地日，无时区歧义） |
| 分页 | `?limit=&cursor=`，响应 `{ items, nextCursor, hasMore }`；当前 events 使用 **offset** 分页，结果集在翻页期间变化时可能重复/漏项；MCP 的 cursor 是带工具/筛选指纹的签名令牌，换条件或换工具会报错，不能复用 |
| 幂等 | 所有写接口接受 `Idempotency-Key`（24h；**先占位后执行**，并发同 key 只执行一次；同 payload 复放、异 payload `409 idempotency_conflict`、执行中 `409 idempotency_in_progress`） |
| 错误 | `{ error: "<snake_case_code>", message: "<人类可读>", details?: ... }`；HTTP 用标准码 |
| 版本 | `/api/v1` 冻结后**只加不减**；破坏性变更升 v2；`Sunset` 头表达弃用 |
| 能力发现 | `GET /api/v1/capabilities` → 版本、scope、特性开关（Agent 据此决定调什么） |

## 2. 端点清单

### 2.1 运维（公开/半公开）

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/health` | 无 | 进程活否，不查库，<5 ms |
| GET | `/health/detailed` | read | DB / 调度器 / 最后同步时间；`degraded` 仍返 200 |
| GET | `/api/v1/capabilities` | read | 版本、scope、feature flags |
| GET | `/api/v1/ops/sync-status` | read | 逐来源：`sourceId/sourceKey/inSyncScope`、最后检查、failStreak、nomatch、stale |
| GET | `/api/v1/ops/reminders/backlog` | read | 待发积压条数 + **`oldestDueAt`**（最值得告警的指标） |
| GET | `/api/v1/ops/errors?since=` | admin | 近期错误摘要（脱敏） |
| GET | `/api/v1/ops/alerts` | read | 连续 ≥3 轮断源告警（空数组=正常；M5-a） |

### 2.2 目录与日历

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/games` | 游戏/区服/来源目录（Web 筛选与标签；M3 实现） |
| GET | `/api/v1/plugins` | 插件目录与配置定义（P3）：games / servers / sources / config / theme / recurringTasks / monthlyCards，需 `read` |
| GET | `/api/v1/recurring` | 周期任务（周常/月常）与本期完成状态 |
| PUT | `/api/v1/recurring/{taskId}/completion` | 标记/取消周期任务本期完成（write + 幂等） |
| GET | `/api/v1/preferences` | 游戏关注偏好（关注区服/采集范围 `all|followed`/外服显示/引导完成/来源开关 `sourceToggles`） |
| PUT | `/api/v1/preferences` | 保存游戏关注偏好（write + 幂等 + expectedVersion 乐观锁；`syncScope` 默认 all；`sourceToggles` 可选，省略保持已有值） |
| GET | `/api/v1/events` | 区间查询（日历数据源）：`gameServerId[]`、`kind`、`status`、`from`、`to`、`endsFrom`、`endsTo`、`includeStale`、`includeNeedsReview`、`offset`、`limit` |
| GET | `/api/v1/events/{id}` | 单条详情（含来源、原始时间文本、变更历史摘要） |
| GET | `/api/v1/events` | 区间查询（简报/日历主力）：`from`、`to`、`gameServerId[]`、`kind`、`status`、`includeStale` |
| ~~`/api/v1/events?from=&to=`、`/events/ending-soon`~~ | **规划中，当前未注册**；简报用 `/events?from=&to=` 后按 `startsAt`/`endsAt` 过滤 |

游戏关注偏好 DTO（`GamePreferencesDto`）含 `followedServerIds`、`syncScope`、`showForeignServers`、
`onboardingDone`、`updatedAt`、`version`，以及 **`sourceToggles`**（`Record<string, boolean>`，key 为
`${gameServerId}:${side}` 的 `sourceKey`，`false` = 该来源停用；缺省视为启用，只影响采集执行、不删除历史数据）。

#### `GET /api/v1/plugins`（P3，只读，scope `read`）

按插件返回声明层内容，供设置页生成控件与展示「实际采集范围」：

- `plugins[]`：每个插件含 `id`、可选 `collector`、`games`、`servers`、`sources`，以及可选的
  `config`（`{id,label,type:'boolean'|'select'|'text',options?,defaultValue?,description?}`）、
  `theme`（`{backgroundUrl?,iconUrl?,brandColor?,crop?}`）、`recurringTasks`、`monthlyCards`。
- `sources[]` 只含 `{id,label,kind,trust,dateOnly?}`；来源与区服的关联沿用 id 约定
  `${serverId}:${side}`。`dateOnly:true` 表示仅日期精度，只展示日期、不进入具体时刻提醒（ADR-020）。
- 该端点**只读**：主题覆盖与插件文本配置保存在浏览器本机 localStorage；区服来源开关改由
  `GET/PUT /api/v1/preferences` 的 `sourceToggles` 服务端持久化并参与采集过滤。
- 契约真源为 `packages/shared/src/plugins.ts` 的 `pluginsResponseSchema`，OpenAPI 由此派生。

### 2.3 个人进度

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/todos` | 待办（未完成 / 待领取 / 已忽略，三 tab 数据；不含卡池，卡池只在排期展示与提醒中）；`offset/limit` 分页 |
| POST | `/api/v1/events/{id}/progress` | 五态 upsert：`not_started` / `in_progress` / `completed` / `reward_claimed` / `ignored` |
| DELETE | `/api/v1/events/{id}/progress` | 清除个人状态（回到"未开始"） |

### 2.4 月卡

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/subscriptions` | 列表 + `daysRemaining` + `nextReminderStage` |
| POST | `/api/v1/subscriptions` | 新建 |
| PATCH | `/api/v1/subscriptions/{id}` | 改到期日 / 提醒设置 / 状态 |
| POST | `/api/v1/subscriptions/{id}/renewals` | 登记续费（按 `stackRule` 计算新到期日，写历史） |
| GET | `/api/v1/subscriptions/{id}/renewals` | 续费历史 |
| POST | `/api/v1/subscriptions/{id}/claim` | （可选）记录"今日已领月卡奖励" |

### 2.5 提醒

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/reminder-rules` / PATCH | 全局/按游戏的提前量、渠道、优先级 |
| GET | `/api/v1/reminders/due?channel=&limit=` | **领取**待发提醒（返回 `claimToken`，租约 120 s） |
| POST | `/api/v1/reminders/{occurrenceId}/ack` | 回执：`{claimToken, result: sent\|failed\|skipped, providerMsgId?, error?}` |
| POST | `/api/v1/reminders/{occurrenceId}/ack` 重放 | 同 token 二次 ack → 409（幂等保护） |
| POST | `/api/v1/reminders/snooze` | （可选）稍后提醒：`{occurrenceId, minutes}` |

## 3. 关键契约（PoC 已实测）

### 3.1 `GET /api/v1/events`（区间查询）

```
GET /api/v1/events?from=2026-11-24T00:00:00+08:00&to=2026-12-01T00:00:00+08:00&includeStale=true
```

```json
{
  "generatedAt": "2026-11-23T17:52:00+08:00",
  "total": 339,
  "hasMore": true,
  "nextCursor": "100",
  "items": [
    {
      "id": 42,
      "gameServerId": "genshin",
      "kind": "event",
      "title": "「压力方块粉碎计划」",
      "subtitle": null,
      "category": "常规活动",
      "startsAt": "2026-11-20T10:00:00+08:00",
      "endsAt": "2026-11-30T03:59:00+08:00",
      "timezone": "Asia/Shanghai",
      "startsConfidence": "exact",
      "endsConfidence": "exact",
      "needsReview": false,
      "status": "active",
      "remainingMinutes": 9248,
      "rawTimeText": "11-20 10:00 ~ 11-30 03:59",
      "stale": false,
      "progress": null,
      "source": { "label": "Bwiki 活动一览", "url": "…", "trust": "community" }
    }
  ]
}
```

**字段语义（消费方必读）**
- `startsConfidence` / `endsConfidence` **分开**（`exact` / `inferred` / `unknown`）：`inferred` 的开始不触发开始提醒，`unknown` 的结束不触发结束提醒；
- `startsAt: null` + `startsConfidence: "unknown"` → **不要**当作已确认时间，只展示「维护后开始，具体时间待定」；**但若 `endsConfidence="exact"`，仍应发结束前提醒**；
- `needsReview: true` → 排期身份未确认（ADR-004 的兜底桶）：**不进提醒**，UI 标注为「排期待核对」，等人工核对；这与候选提交接口的 `pending`（候选待审）不是同一队列。
- `stale: true` → 该行本轮未刷新（源站失败），时间可能已变；文案里必须提示。
- `remainingMinutes` 由服务端算（避免客户端时区/时钟误差导致"还剩 -3 分钟"）。

### 3.2 `GET /api/v1/reminders/due`

```json
{
  "generatedAt": "2026-11-23T17:52:00+08:00",
  "items": [
    {
      "occurrenceId": "2:sub:1d:feishu",
      "targetType": "subscription",
      "targetId": "2",
      "stageKey": "sub:1d",
      "priority": "high",
      "dueAt": "2026-11-23T17:52:00+08:00",
      "claimToken": "c_9f2a1b3c",
      "title": "崩坏：星穹铁道 月卡还有 1 天到期",
      "message": "列车补给凭证 将于 2026-11-24 到期（剩 1 天），记得续费。"
    }
  ]
}
```

**语义**
- 一次调用 = 一次"领取"：同一条 `occurrenceId + stageKey + channel` **不会被第二方再领到**（120 s 租约，超时自动可再领）。
- 调用方**必须**在真正投递成功后 `ack`，否则 120 s 后可被其它调用方重领（at-least-once）。
- 空 `items` = 现在没有要发的东西（**Hermes 脚本应静默退出**，不要发"无事发生"）。

### 3.3 `POST /api/v1/reminders/{id}/ack`

```json
{ "claimToken": "c_9f2a1b3c", "result": "sent", "providerMsgId": "om_1234567890" }
```

| 场景 | 响应 |
|---|---|
| token 正确 + `result=sent` | `200 {occurrenceId, status:"sent"}` |
| token 错误 / 已被处理 | `409 {error:"claim_conflict"}`（**不要**重试发送，先重新 `due`） |
| 投递失败 | `200 {status:"failed"}`，下一轮 `due` 会重新给出（带 `attempts` 递增） |
| 租约过期 | `409 {error:"claim_expired", claimedUntil}` |

### 3.4 幂等写示例

```http
POST /api/v1/subscriptions/2/renewals
Idempotency-Key: 7f3c1e2d-renew-2026-11-23
Content-Type: application/json

{ "daysAdded": 30, "renewedOn": "2026-11-23" }
```

服务端语义（M3.1 起）：
1. 请求到达即 `INSERT IGNORE` 占位（`status_code=0` = 执行中）；**只有成功插入或原子接管过期 completed 的请求才执行**；
   并发同 key（含占位被释放的瞬间重试）只有一个拿到 `fresh` 进入业务；
2. 业务成功 → 写回 status/response；业务失败/4xx → 释放占位（可重试）；
3. 业务已成功但结果写入失败 → 重试后标记 `unknown` 并返回业务结果（响应头 `Idempotency-Recorded: false`），
   同 key 重试得到 `409 idempotency_uncertain`；
4. `unknown` **永不因 TTL 自动恢复**；若结果与 unknown 都写不回（`status=0`），该占位**过期后同样永不自动放行**
   （返回 `409 idempotency_uncertain`），必须人工对账后删除该 key；
5. **已完成**记录在完成时刻 + 24h 内：同 payload 复放、异 payload 冲突；超过 24h 按契约失效，
   后续同 key（同/异 payload）视为新请求。过期清理只删除已完成过期记录，不清理 unknown/status=0。


同 key 重放 → 返回**第一次**的结果（不重复加 30 天），响应头 `Idempotent-Replayed: true`。

## 4. OpenAPI 生成

- 单一真源：`packages/shared/src/schemas/*.ts`（zod）。
- 服务端用 `fastify-type-provider-zod` 注册路由；`@fastify/swagger` 从 schema 生成 `openapi.json`。
- 产物进仓库：`apps/server/openapi.json`（CI 里生成并与仓库对比，**diff 即契约变更**，必须 review）。
- 前端用 `openapi-typescript` 生成类型；Hermes 侧直接读 `/openapi.json` 或我们的 MCP 薄壳。

## 5. 鉴权与 scope

| scope | 允许 | 典型客户端 |
|---|---|---|
| `read` | 所有 GET | Web（也可只读）、Hermes 简报 |
| `reminders` | `/reminders/*` 的读取与 ack | Hermes cron 脚本 |
| `write` | 进度/月卡/设置的写 | Web、Hermes 自然语言操作 |
| `admin` | `/ops/errors`、客户端管理 | 你本人 / CLI |

- token 只存 `sha256`；创建时一次性明文返回（不可再查）。
- 每个 token 记录 `last_used_at`；90 天未用 → 运维面板提示轮换。
- 失败限流：同 IP 10 次/分钟 → 429。

## 6. 错误码表

| code | HTTP | 含义 |
|---|---|---|
| `unauthorized` | 401 | 缺/错 token |
| `forbidden` | 403 | scope 不足 |
| `not_found` | 404 | 资源不存在 |
| `validation_failed` | 400 | zod 校验失败（`details` 带字段路径） |
| `claim_conflict` | 409 | 提醒已被领取/已处理 |
| `idempotency_conflict` | 409 | 同 key 不同 payload |
| `idempotency_in_progress` | 409 | 同 key 的请求正在执行；稍后用同 key 重试（不会重复执行） |
| `idempotency_uncertain` | 409 | 上一次执行结果未知（业务抛错但可能已提交）；已保留占位并禁止自动重试，需对账后清除 key |
| `stale_write` | 409 | 乐观锁冲突（重读重试） |
| `rate_limited` | 429 | 触发限流 |
| `dependency_unavailable` | 503 | DB/调度器不可用（`/health/detailed` 有细节） |

## 7. M1 实现状态

| 端点 | 状态 | 备注 |
|---|---|---|
| `GET /health` | ✅ 已实现 | 只返回 `{status, app, version}`，**不查库、不暴露库名/主机** |
| `GET /api/v1/capabilities` | ✅ 已实现 | `features` 标记 M1 只读；`endpoints` 供 Agent 发现 |
| `GET /api/v1/events` | ✅ 已实现 | 区服/类型/状态/窗口/`includeStale`/`limit`；DTO 含分侧 confidence、`needsReview`、`stale`、`remainingMinutes`、每行 IANA 时区 |
| `GET /openapi.json` | ✅ 已实现 | 由 `packages/shared` 的 zod schema 生成；CI 重新生成并比对 diff |
| `GET /health/detailed` | ✅ M2 | DB/同步/积压计数；degraded 仍 200 |
| `GET /api/v1/todos` | ✅ M2 | 待办 + 个人进度（默认未完成两态）；未来到期优先、刚结束次之，避免旧待办挤掉临期 |
| `POST/DELETE /api/v1/events/{id}/progress` | ✅ M2 | 五态 upsert / 清除；写接口需 `write` scope |
| `GET/POST /api/v1/subscriptions`、`PATCH /{id}` | ✅ M2 | 月卡 CRUD（`daysRemaining` 按区服时区算） |
| `GET/POST /api/v1/subscriptions/{id}/renewals` | ✅ M2 | 续费单事务：更新周期 + 作废旧周期未发提醒 + 历史 |
| `GET /api/v1/reminder-rules` | ✅ M2（只读） | 默认 7/3/1 天与 3d/1d/6h |
| `GET /api/v1/reminders/due` + `POST /{id}/ack` | ✅ M2 | 120s 租约；ack 必须 `providerMsgId`；409 冲突/过期 |
| `GET /api/v1/ops/sync-status`、`/ops/reminders/backlog` | ✅ M2 | 逐区服逐侧健康 / 积压与 oldestDueAt |
| `GET /api/v1/games` | ✅ M3 | 游戏/区服/来源目录（M5 后 20 paths / 30 schemas） |
| `GET /api/v1/plugins` | ✅ P3 | 插件目录与配置定义（config/theme/预设）；只读、需 read |
| 其余端点（简报/digest、规则 PATCH、snooze、/ops/errors） | 📐 | M4/M5 |

> **鉴权（M2 起生效）**：除 `/health`、`/api/v1/capabilities`、`/openapi.json` 外均需 `Authorization: Bearer <token>`；
> scope：`read` / `write` / `reminders` / **`review`**（人工核对）/ `admin`。token 只存 sha256；写接口支持 `Idempotency-Key`（同 key 同 payload 复放，异 payload 409）。

## 8. 与 §9-4 需求清单的对照

| 你要求 | 本设计 | 状态 |
|---|---|---|
| `GET /api/v1/events/upcoming` | ❌ 未注册；用 `/events?from=&to=` 过滤 | 历史 PoC 形态 |
| `GET /api/v1/subscriptions` | ✅ 同名 | PoC 已实现 |
| `GET /api/v1/reminders/due` | ✅ 同名（含 claimToken） | PoC 已实现 |
| `GET /api/v1/reminders/upcoming` | ✅ M5 新增（只读、无租约） | Agent 读路径；开始需 starts_at+exact，结束需 ends_at+exact |
| `POST /api/v1/event-candidates` | ✅ M5 新增 | Agent 写路径（候选，不直接改 events） |
| `GET /api/v1/todos/today` | ✅ 改为 `/todos?date=today`（语义更通用） | 待实现 |
| `POST /api/v1/events/{id}/progress` | ✅ 同名 | PoC 已实现 |
| `POST /api/v1/subscriptions/{id}/renewals` | ✅ 同名 | PoC 已实现 |
| `POST /api/v1/reminders/{id}/ack` | ✅ 同名（强制 claimToken + providerMsgId） | PoC 已实现 |
| 防并发领取/重复发送 | ✅ claim 租约 + 唯一键 + 409 | PoC 已验证 |
| 逐渠道投递状态 | ✅ `notification_log` + ack 落库 | 设计完成 |
| 人工核对后的采集保护 | ✅ `events.manual_override` + sync keep/clear 决策 | 隔离库/单测验证 |
| OpenAPI 文档 | ✅ 从 zod 生成、CI 比对 diff | PoC 已验证生成 |
