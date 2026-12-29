# Hermes 集成

> 状态：**Phase 4 实施**（当前只做契约设计与探测脚本，**不配置现有 Hermes**）。
> 事实依据：调研存档（含证据 URL 与"确证/推测/未找到"标注）不随公开仓库分发；关键事实以各平台官方文档为准。
>
> 给配置者的一页版：[`hermes-quickstart.md`](hermes-quickstart.md)。

## 0. 职责边界（2026-11-24 调整）

- **Gacha Center**：采集/归一/校验/去重/变更记录；给 Agent 提供 REST/OpenAPI/MCP 读写；页面供人核对。
- **Hermes**：决定何时读、如何组织消息、发给谁、投递结果与去重；**不承担数据采集入库**（可提交候选，由本站核对）。
- 投递桥（`hermes send → providerMsgId → ack`）不在 M5 主线；需要投递对账的消费者仍可用 claim/ack API。
人工核对使用独立 `review` scope；Agent 只能提交候选，不能确认/驳回。

## 1. Hermes 是什么（已确证，不再猜）

| 项 | 结论 |
|---|---|
| 项目 | **`NousResearch/hermes-agent`**，MIT，Python |
| 形态 | **单进程 gateway**：平台适配器 + cron 调度（60s tick）+ OpenAI 兼容 API（:8642）+ dashboard（:9119） |
| 扩展方式 | ① **MCP server**（官方推荐）② Python 插件（工具 = JSON Schema）③ Skills（`SKILL.md` 过程文档，**不是**工具契约）。**没有**"导入 OpenAPI 自动变工具" |
| Cron | 支持 per-job `--timezone`（按墙钟）；**支持 `no_agent=True` + `--script`**：脚本 stdout 原样投递、**空输出=静默**、非零退出/超时=告警，**零 token** |
| 通道 | **飞书**（WebSocket 长连接或 webhook + HMAC-SHA256，5min 防重放）与 **QQ**（官方 Bot API v2，markdown 需显式开启）都是官方内置 |
| 投递语义 | **at-least-once**（durable ledger，崩溃重投并标 `♻️ Recovered reply — may be a duplicate`） |
| 部署 | Docker 多架构镜像 `nousresearch/hermes-agent`，状态挂 `/opt/data` |

**关键推论**：
1. 幂等必须由**我们**做（它承认 at-least-once）。
2. "到期提醒"应走 `no_agent` 脚本（确定性、零成本），**不要**每 10 分钟叫一次大模型。
3. 我们**不持有**飞书/QQ 凭证 —— 那是 Hermes 的平台配置。

## 2. 职责分工（与需求 §10 对齐）

```mermaid
flowchart LR
  subgraph GC["Gacha Center"]
    COL["采集 + 标准化"]
    CALC["日期/优先级计算"]
    PERS["月卡 + 进度"]
    JUDGE["判定该提醒谁（确定性）"]
    LOG["投递台账"]
  end
  subgraph H["Hermes"]
    CRON["Cron（无 LLM 脚本）"]
    LLM["LLM（简报润色/自然语言）"]
    PUSH["飞书 / QQ 适配器"]
    MON["健康监控"]
  end
  COL --> CALC --> JUDGE -->|"GET /reminders/due"| CRON
  CRON --> PUSH
  PUSH -->|"POST /ack + providerMsgId"| LOG
  PERS -->|"读"| LLM
  LLM -->|"写：进度/续费"| JUDGE
  MON -->|"GET /ops/*"| JUDGE
```

**不允许**：Hermes 自己采集游戏数据；Hermes 直连 MariaDB；我们替 Hermes 发飞书/QQ。

## 3. 三个标准脚本（Phase 4 交付物）

### 3.0 MCP server（M5 主线）

`integrations/mcp/gacha-center-mcp.mjs`：零依赖 stdio 薄壳，把 REST 映射为 9 个工具：

| 工具 | 语义 |
|---|---|
| `list_upcoming_events` | 读近期排期；支持 `kinds`/`endsFrom`/`endsTo`、绑定筛选的 cursor、`maxBytes` 字节预算，默认 compact、limit=30、上限=500，返回 `total/hasMore/truncatedByBytes/nextCursor`；默认排除 `needsReview` |
| `list_upcoming_reminders` | 只读应提醒事项；支持 cursor/maxBytes；默认 limit=20、上限=100，带目标回链字段；不改租约 |
| `list_subscriptions` / `list_todos` | 个人数据；todos 支持 cursor/maxBytes，默认 limit=30、上限=200，返回 `total/hasMore/truncatedByBytes/nextCursor`；todos 不含卡池，卡池请用 `list_upcoming_events`/提醒接口 |
| `list_games` | 游戏/区服目录；compact 默认只回显示名/区服标签 |
| `get_sync_health` | 默认返回调度器/最近同步/范围内外汇总；`includeItems=true` 支持 scope/maxBytes/cursor 读明细；未声明参数会报错 |
| `list_source_alerts` | 单源断源告警；空数组不等于采集健康 |
| `list_event_candidates` | 读取候选及其审核状态；默认 pending，查历史传 status=all；带 total/hasMore |
| `submit_event_candidate` | 提交候选排期（来源/证据/可信度） |

启动：`GACHA_API_BASE=... GACHA_TOKEN=... node integrations/mcp/gacha-center-mcp.mjs`；详见 [`hermes-quickstart.md`](hermes-quickstart.md)。
Hermes 侧把 MCP server 注册为 stdio server 即可（示例，未在实机配置）。

### 3.0 `source-alert.sh` —— 断源告警（M5-a 已实现；cron 每 30 分钟，`no_agent`）

```bash
#!/usr/bin/env bash
# 仓库：integrations/hermes/scripts/source-alert.sh
# env：GACHA_API_BASE / GACHA_TOKEN（只读）｜依赖 curl、jq
set -euo pipefail
BASE="${GACHA_API_BASE:?}"; TOKEN="${GACHA_TOKEN:?}"
resp=$(curl -fsS -H "Authorization: Bearer $TOKEN" "$BASE/api/v1/ops/alerts")
count=$(printf '%s' "$resp" | jq -r '.items | length')
[ "$count" -eq 0 ] && exit 0      # 空输出 = Hermes 静默
printf '⚠️ 断源告警：%s 个源连续失败 ≥%s 轮\n' "$count" "$(printf '%s' "$resp" | jq -r '.threshold')"
printf '%s' "$resp" | jq -r '.items[] | "• [\(.severity)] \(.gameServerId)/\(.side)：连续失败 \(.failStreak) 轮｜\(.lastError // "未知错误")"'
```

对应 API：`GET /api/v1/ops/alerts`，返回 `threshold=3`、`items[]`（`kind=source_down`、`severity=warning|critical`）。
阈值语义：`source_health.fail_streak ≥ 3`（连续三轮失败），≥5 标 `critical`；查询只包含 `last_checked_at` 在 `ALERT_MAX_AGE_HOURS`（默认 2h）内、仍在采集的源，已停止检查的旧健康行不会永久告警。
脚本使用 `${GACHA_ALERT_STATE_FILE:-$HOME/.hermes/state/gacha-center/source-alerts.json}` 记录活动源，只在新增断源时输出；恢复（空结果）清空，下一次失败重新通知。

**安装与 cron（官方 script-only 口径）**：

```bash
mkdir -p ~/.hermes/scripts/gacha-center
cp integrations/hermes/scripts/source-alert.sh ~/.hermes/scripts/gacha-center/
hermes cron create "*/30 * * * *" --no-agent \
  --script gacha-center/source-alert.sh --deliver feishu --name "gc-source-alert"
```

- schedule 为位置参数；**没有** `--schedule/--env`；
- 凭据走 profile 的 `.env` + `terminal.env_passthrough`（`GACHA_API_BASE`、`GACHA_TOKEN`）；
- 脚本 exit 0 且空 stdout = 静默；非零 exit = Hermes 错误告警；
- 脚本先校验响应契约（`threshold:number, items:array`），异常 200 不会被当成静默。

### 3.1 `due-reminder.py`（**已移出主线，PR #8 未合并；保留参考**）

**为什么不是 stdout 投递**：Hermes `no_agent` 只把脚本 stdout 交给发送层，**不回传发送结果**；无法拿 `providerMsgId`。
上游飞书适配器成功后返回 `SendResult.message_id`，而官方 CLI `hermes send --json` 会把发送结果 JSON 打出来
（源码：`gateway/outbound/send.py` 成功文本返回 `{"success": true, "message_id": ...}`）。
因此桥接脚本**自己调用 `hermes send --json`**，拿到平台 ID 后再 ack；stdout 保持为空 → Hermes 静默。

```bash
# 安装（脚本必须位于 ~/.hermes/scripts/ 或其子目录）
mkdir -p ~/.hermes/scripts/gacha-center
cp integrations/hermes/bridge/due_reminder.py ~/.hermes/scripts/gacha-center/
python3 ~/.hermes/scripts/gacha-center/due_reminder.py   # 手动验证
```

```bash
# 环境变量（profile .env + terminal.env_passthrough）
GACHA_API_BASE=https://gacha.example.com
GACHA_TOKEN=<read+reminders token>
GACHA_CHANNEL=feishu
GACHA_FEISHU_TARGET=feishu:<chat_id>
# 可选：GACHA_STATE_DIR（默认 ~/.hermes/state/gacha-center）、GACHA_LIMIT、GACHA_SEND_TIMEOUT

# cron（no_agent；脚本自己发送，stdout 为空）
hermes cron create "*/10 * * * *" \
  --no-agent --script gacha-center/due_reminder.py --deliver local --name "gc-due-reminder"
```

**状态机**（`GACHA_STATE_DIR/due-journal.json`）：

| 路径 | 行为 |
|---|---|
| 发送确认 + `message_id` | POST ack（原 claimToken + providerMsgId） |
| 发送成功、ack 暂时失败 | 平台 ID 写入 `pending_acks`；下一轮**先补 ack 再领新**，不重发 |
| 发送结果不明/缺 ID/超时 | 写入 `reconcile`；下一轮跳过该 occurrence，不重发；人工对账 |
| 明确发送失败（`success=false` + error） | ack `failed`（下轮可重发） |

服务端语义：租约过期但行仍 `claimed` 且 claimToken 匹配时，**迟到 ack 被接受**（避免“已发送、ack 超时”导致重复投递）；
若期间被其他领取者重领（token 变化）→ 409，桥转 `reconcile`。

### 3.2 `daily-digest.ts` —— 每日简报（cron 08:00 Asia/Shanghai，`no_agent`）

脚本只读四个现有接口并渲染纯文本，**不调度、不投递**（由 Hermes cron/渠道负责）：

```bash
cd /srv/gacha-center
GACHA_API_BASE=http://127.0.0.1:8080 GACHA_TOKEN=... \
  node scripts/daily-digest.ts
```

| 数据 | 只读接口 |
|---|---|
| 近期排期（结束/开始） | `GET /api/v1/events?from=<now>&to=<now+window>&includeStale=true` |
| 待办 | `GET /api/v1/todos`（默认未完成/进行中） |
| 月卡到期 | `GET /api/v1/subscriptions`（active 且 `daysRemaining ≤ 阈值`） |
| 断源告警 | `GET /api/v1/ops/alerts` |

输出契约：

- **有事项** → stdout 纯文本（≤1500 字，含“即将结束/待办/月卡/断源/即将开始”非空段），exit 0；
- **全部查询成功且无事项** → stdout 为空，exit 0（Hermes `no_agent` 不发送）；
- **任一关键源请求失败/超时/非 2xx** → stdout 为空、stderr `[daily-digest] <source> ...`，exit 1（Hermes 应记录/告警，不得当作“无事”）。

可选环境变量：`GACHA_DIGEST_WINDOW_DAYS`（默认 7）、`GACHA_DIGEST_TZ`（默认 `Asia/Shanghai`）、
`GACHA_DIGEST_SUBSCRIPTION_DAYS`（默认 7）、`GACHA_DIGEST_MAX_TEXT`（默认 1500）。

四个响应都会校验 `generatedAt`/`items`（告警另校验 `threshold`）；200 但结构不符按来源报错，
绝不能把异常空体当作“今天无事”。长文优先保留断源/月卡段，省略条数会明确标注。

### 3.3 `ops-watch.sh` —— 健康告警（cron 每小时，`no_agent`）

只用 §[operations.md](operations.md) §1 的 6 个判据；越线输出、否则静默。

## 4. 契约设计要点（12 条硬决定）

| # | 决定 | 一句话理由 |
|---|---|---|
| 1 | **Bearer token + scope**（`read`/`reminders`/`write`/`admin`，只存 sha256） | 与 Agent 工具的既有习惯零适配，泄露可止损 |
| 2 | `GET /api/v1/capabilities` 能力发现 | 让客户端**发现**能力，而不是猜版本 |
| 3 | 时间 = **RFC 3339 UTC + IANA timezone + local date** 三元组 | Agent 的 cron 按墙钟算，只给 UTC 会差 8 小时 |
| 4 | 增量拉取用 **opaque cursor**（`since` + `nextCursor` + `hasMore`），水位用 `content_hash` | 用 `last_seen_at` 会让 Agent 每天重拉全量 |
| 5 | 提醒 **claim → 投递 → ack/fail** 三段式，租约 120s（上限 600s），409 带 `claimedUntil` | 同时解决"Agent 重试"与"双 Agent 重复推送" |
| 6 | `ack` **必须**带 `providerMsgId` | 不能因为"生成了文本"就算投递成功 |
| 7 | 写接口支持 `Idempotency-Key`（同 key 同 payload 复放、异 payload 409） | 两边共用同一套重试逻辑 |
| 8 | `/health`（公开极简）与 `/health/detailed`（鉴权、degraded 仍 200）分离 | 后者带 `reminders.backlog` + `oldestDueAt`，最常见的静默故障 |
| 9 | 推送正文以**纯文本 `text`** 为主契约（≤1500 字），markdown 可选 | 飞书自动降级、QQ 不开 markdown 时只有纯文本能看 |
| 10 | 未来若直推：`X-Webhook-Signature-V2` + `X-Webhook-Timestamp`（HMAC-SHA256） | 正好命中 Hermes webhook `signature: generic` |
| 11 | **不暴露、不代管**飞书/QQ 凭证 | 凭证属于 Agent 配置，我们只产出"该发什么" |
| 12 | `/api/v1` 冻结后只做加法；用 `capabilities.deprecations` + `Sunset` 头表达弃用 | Agent 侧没人读 CHANGELOG |

## 5. 自然语言操作（MCP 薄壳）

我们提供一个 MCP server（`integrations/hermes/mcp/server.ts`），内部转发同一套 REST；工具定义示例：

| 工具 | 参数 | 内部调用 |
|---|---|---|
| `list_upcoming_events` | `{from, to, gameServerIds, limit}` | `GET /events?from=&to=` |
| `list_upcoming_reminders` | `{windowHours, channel, limit}` | `GET /reminders/upcoming` |
| `list_subscriptions` | `{}` | `GET /subscriptions` |
| `list_todos` | `{statuses, gameServerIds, limit}` | `GET /todos` |
| `get_sync_health` | `{}` | `GET /ops/sync-status` |
| `list_source_alerts` | `{}` | `GET /ops/alerts` |
| `submit_event_candidate` | `{...}` | `POST /event-candidates` |

> 实际 MCP server 见 [`integrations/mcp/gacha-center-mcp.mjs`](../integrations/mcp/gacha-center-mcp.mjs)；MCP 不执行投递。

**写工具必须带幂等键**（由 MCP server 生成 UUID，重试复用），避免"用户说一次、Agent 执行两次"。

## 6. 每日简报的数据契约（`scripts/daily-digest.ts` 输出）

```jsonc
{
  "date": "2026-11-24",
  "timezone": "Asia/Shanghai",
  "sections": [
    { "key": "subscriptions_expiring", "title": "月卡（7 天内到期）",
      "items": [{ "label": "原神 空月祝福", "daysRemaining": 6, "localDate": "2026-11-29" }] },
    { "key": "events_ending", "title": "即将结束",
      "items": [{ "label": "原神「压力方块粉碎计划」", "endsAt": "2026-11-30T03:59:00+08:00",
                  "endsAtLocal": "11-30 03:59", "stale": false, "priority": "normal" }] },
    { "key": "todos_today", "title": "今日待办", "items": [] },
    { "key": "events_starting", "title": "即将开始", "items": [] }
  ],
  "sync": { "healthy": true, "lastSyncAt": "2026-11-24T07:55:00+08:00", "failedSources": 0 }
}
```

设计原则：**脚本读原始只读 DTO 并渲染**（剩余天数/本地时刻/告警由接口算好或脚本计算），Hermes 只负责调度与投递。
首版**不新增** `/api/v1/digest` 端点；上例是脚本内部聚合的段结构说明。

## 7. 接入前需确认的事项（5 项）

| # | 问题 | 建议 |
|---|---|---|
| H1 | 轮询 vs webhook 推送 | **轮询**（Phase 4 保持；推送需公网+签名，收益低） |
| H2 | `channel` 粒度（feishu/qq 还是到"人/群"） | 先 channel，未来加 `target` |
| H3 | 简报文案由谁生成 | **我们给结构化数据 + 默认模板**，LLM 只润色 |
| H4 | 要不要我们自带 `/api/v1/mcp` 形态 | **要**（MCP 薄壳，省掉 Hermes 侧插件开发） |
| H5 | 幂等键保留期 | 7 天（`notification_log` 可承载） |

## 8. 未验证项（Phase 4 上机确认）

| 项 | 状态 |
|---|---|
| Hermes 是否暴露 `/openapi.json`（FastAPI 很可能有） | 🟡 待 `curl` 确认（不影响我们契约） |
| `hermes send` CLI 的确切参数 | ⛔ 文档未给 |
| `no_agent` 脚本默认超时秒数 | ⛔ 文档未给 |
| cron `--deliver feishu:<chat_id>` / `qqbot:<openid>` 串格式 | ⛔ 文档未给 |
| 飞书卡片 vs 纯文本的最终形态 | 🟡 Phase 4 联调决定 |

**不影响当前开发**：我们的契约（§4）不依赖这些细节；上机后只需调整 `integrations/hermes/` 下的脚本参数。