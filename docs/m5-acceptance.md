# M5 验收（Hermes / Agent 读写）

> 方向（2026-11-24 调整）：**Gacha Center 负责整理数据、提供 Agent 读写；Hermes 负责何时读、如何组织、发给谁、投递结果。**
> 到期提醒桥（`hermes send → providerMsgId → ack`）已移出 M5 主线，PR #8 关闭、分支 `feat/m5-due-reminder` 保留备查。
> 环境：MariaDB **13.0.2** 隔离库；CI 含 MCP 测试。

## M5-a · 断源告警（已合并）

`GET /api/v1/ops/alerts`：`source_health.fail_streak ≥3` → `source_down`（≥5 critical）；Hermes `source-alert.sh`（no_agent，空输出静默）。证据见历史 PR #7。

## M5-b · 到期提醒桥（**已移出主线**，不合并）

- 方向成立但属于投递链路；两处竞态（发送后进程中断重发、补 ack 失败后重领换 token）已复现记录。
- 生产投递由 Hermes 负责；Gacha Center 不把飞书消息 ID/发送状态纳入核心流程。

## M5-c · Agent 读写（本 PR）

| 能力 | 端点 / 工具 | 说明 |
|---|---|---|
| 读排期 | `GET /events`；MCP `list_upcoming_events` | 公开结构化数据（含 stale/needsReview/confidence） |
| 读应提醒 | **`GET /api/v1/reminders/upcoming`**；MCP `list_upcoming_reminders` | **只读**、不改租约；稳定 `occurrenceId`、阶段、到期；供 Hermes 自行去重 |
| 读月卡/待办 | `/subscriptions`、`/todos`；MCP 对应工具 | 个人数据 |
| 读健康/告警 | `/ops/sync-status`、`/ops/alerts`；MCP 对应工具 | 数据源健康与断源 |
| 写候选 | **`POST /api/v1/event-candidates`**；MCP `submit_event_candidate` | 区服/类型/标题/开始/结束/分侧可信度/来源 URL/来源标签/可信度/证据；`content_hash` 去重；不直接写 `events` |
| 候选列表/详情 | `GET /event-candidates`、`/{id}` | 含正式排期当前值（核对页 diff） |
| 候选核对 | `POST /event-candidates/{id}/confirm|reject` | `review` scope；确认单事务写正式排期 |

- 迁移 `0003_event_candidates`：up/down 已在隔离 MariaDB 13.0.2 验证；不对 `game_servers` 建 FK（跨 collation 恢复安全），区服存在性由仓库层校验。
- MCP：`integrations/mcp/gacha-center-mcp.mjs`（零依赖 stdio 薄壳，7 个工具；读工具只读语义，候选提交可幂等）。
- 真实 API 演练：候选 POST **201**、MCP 提交成功落库 `pending`；`/reminders/upcoming` 200。

## 复审修复（2026-11-24 晚）

| 问题 | 修法 | 证据 |
|---|---|---|
| 只读提醒返回失效事项 | SQL 沿用领取规则：月卡必须 `sub:%@%` 且周期=当前 `expires_on`、`expires_on >= CURRENT_DATE()`、due ≥ now-24h；活动 due ≥ now-6h + 结束/开始 30min 宽限 | 隔离库造「当前周期/旧周期/无周期/过期事件」4 条 → `/upcoming` 仅返回**当前周期 1 条** |
| 候选接受冲突数据 | 来源仅 http(s)；`startsAt/endsAt` 与 confidence 一致（空→unknown，非空→不得 unknown）；`targetEventId` 不存在/区服类型不匹配 → 404/422（不再 503） | 实 API：ftp→400、null+exact→400、target 999999→404；单元测试覆盖 target_mismatch |
| 候选绕过幂等 unknown | 写入/回读异常抛 `CandidateWriteAmbiguousError`，由 `withIdempotency` 标记 unknown；同 key 重试 409，不再执行 | 单测：第一次 500 + unknown=1，第二次 409 idempotency_uncertain，业务执行仅 1 次 |
| MCP 待办筛选被忽略 | MCP `statuses` → REST `status` | MCP 协议测试断言 `/todos?...status=completed&...` |
| **不同目标事件被合并为同一候选** | `content_hash` 纳入 `targetEventId`：同内容不同目标各自成候选，同目标重复才去重 | 实 API：同内容 target 12→201 id1、target 13→201 id2、target 12 复投→200 id1；库中两条分别指向 12/13 |

## M5-d · 候选核对与发布闭环（本 PR）

| 能力 | 实现 |
|---|---|
| 审核权限 | 新增独立 **`review`** scope；确认/驳回路由要求 `review`，Agent 仍用 `write` 提交 |
| 核对页 | `/candidates`：候选 vs 正式排期（时间/分侧可信度）、来源链接/证据；确认/驳回 + 备注 |
| 确认（单事务） | 锁候选 + 目标事件 → 重校验目标/区服/类型/时间 → 更新 `events`（时间/可信度/content_hash）→ 候选 accepted → 写 `event_changes(manual_confirmed)` |
| 人工时间保护 | `events.manual_override=1`；同步 `updateEvent` 决定 `keep/clear/none`：上游仍是旧值 → 保留人工时间（记 `manual_override_kept`），上游追平 → 自动解除 |
| 驳回 | 只更新候选 rejected + 审核元数据，不动正式排期 |
| 并发 | 同一候选同时确认：一个 200、另一个 **409 review_conflict** |
| 升级边界 | 旧指纹（不含 targetEventId）同目标复投 → 原子改写当前指纹并复用；不同目标不合并；既有重复可用 `scripts/reconcile-candidate-hashes.ts [--apply]` 整理（冲突只报告） |
| 新建候选 | 首版确认仅支持**明确目标事件改期**；新建候选返回 422 留待下一阶段 |

### 隔离库实演（MariaDB 13.0.2）

- 改期候选 → confirm 200：事件时间/分侧可信度更新、`manual_override=1`、候选 accepted、`event_changes manual_confirmed`（candidateId 可查）
- 并发两次 confirm：**1×200 + 1×409**
- 旧指纹行 + 当前版本同目标提交：复用并改写指纹（单测）；不同目标分别创建（单测/实 API）
- 页面桌面/移动截图 0 console error（演示候选核对后已驳回清理）
- 乐观并发实测：A 确认 200；B 用旧版本确认 **409 target_changed**；B 刷新版本后 200
- 状态推导实测：ended 事件确认到未来 → status **scheduled**、`review_version +1`；`/events?status=scheduled` 可读到；随后用旧版本确认 → 409
- 采集探针：旧窗口 keep 时 status 由人工时间推导为 scheduled（版本 +1），上游追平 clear；再次相同内容 `noop` 时 `review_version` 不变
- 提醒改期实测：已有 `evt:end:6h` pending 提醒 → 确认结束时间 +48h → `due_at` 随之 +48h；`/upcoming` 的 dueAt 与正文均为新时间；等待重新物化后仍**1 条**且 due 不变
- 开始提醒资格实测：已有 `evt:start:1d` pending（exact）→ 确认开始 +48h 且 inferred → 行置 **skipped/start_confidence_not_exact**，`/upcoming` 与 `/due` 均不包含；仅 `starts_confidence='inferred'` 的 pending 行也只读/领取均排除
- 结束提醒对齐实测：ends exact 时物化 3 阶段（1d/3d/6h）→ 确认降为 inferred → 3 行全部 skipped/end_confidence_not_exact；再物化不新增；`/upcoming` 与 `/due` 均排除。物化器已收紧为**仅 exact**，与查询/领取/改期一致
- **采集保护实探针**（`scripts/probe-manual-override.mjs`，走 `loadExisting → planUpsert → commitEntry`，含身份匹配）：上游仍返回旧值 → `update` 同一事件、行数不变、时间保持、`manual_override=1`、写 `manual_override_kept`；上游追平 → `update` + `manual_override` 清 0

### 完整演示（同一事件，隔离 MariaDB 13.0.2）

```text
MCP read_before  : id=12 active 2026-11-23 04:00 → 2026-12-07 03:59
MCP submit       : candidate #1 pending, target=12, version=1
页面等价确认      : POST confirm 200（expectedTargetVersion=1）
上游旧值再同步    : planUpsert→commitEntry，old_plan=update target=12，库中仍 8 条
MCP read_after   : id=12 scheduled 2026-12-02 10:00 → 2026-12-06 03:59（inferred/exact）
```

- 上游旧窗口不再新增 needs_review；审核期间状态按最终时间推导为 scheduled；
- 上游追平后 `manual_override` 清 0；相同内容再同步 noop 且 `review_version` 不变。

## M5-e · 无目标候选的新建确认（本 PR）

| 验收 | 实现 |
|---|---|
| **只有明确的新活动才创建** | 确认事务内重新查询正式排期：稳定三件套命中唯一 → **409 matched_existing**；命中多条，或同源同名池中存在**任一侧时间缺失**的正式事件（无法判断是否同一活动）→ **409 identity_ambiguous**（候选保持 pending）；无 sourceKey/稳定身份，或候选缺一侧时间 → **422 identity_required**；全部不写库。只有窗口完整且明确不重叠的旧事件才允许新建新一期 |
| **防重复创建** | 同一新身份用 `GET_LOCK` 串行化；锁在**取得它的同一条连接**上、提交/回滚后释放（withTransaction onDone）；来源键路径锁键只含“来源+标题”，重叠窗口（+1h~+3h 与 +2h~+4h）串行后重检 → 一个 200、一个 409，库中仅一条；不重叠新一期仍可创建独立事件；同候选并发 200/409 |
| **完整采集链路** | 新事件写入稳定来源身份、source_id、来源 URL/可信度、`manual_override=1`、`event_changes(created)`；采集以相同稳定身份/来源键命中时复用原事件 ID（plan update，不新增行） |
| **页面/API** | 新候选按钮“确认新建”（无需目标版本）；改期仍要求 `expectedTargetVersion`；MCP 工具可带 `sourceKey/sourceNamespace/sourceNoticeId/sourceItemId` |

### 隔离库实演

- MCP 提交带稳定身份的新活动 → 确认 **200** → 创建事件（stable fields/source_url/trust/manual_override/created 审计），MCP 再读可见；
- 同稳定身份重复候选确认 → **409 matched_existing**，事件数不变；
- 两条同身份候选并发确认 → **200 + 409**，仅 1 条事件；同候选并发 → **200 + 409**；
- 已有事件缺开始时间（只有结束）→ 同源同名候选补开始时间确认 → **409 identity_ambiguous**，候选 pending、事件仍 1 条；窗口完整且不重叠的新一期仍可新建；
- 重叠窗口（+1h~+3h / +2h~+4h）并发 → **200 + 409 matched_existing**，事件数 1；锁释放后 `IS_FREE_LOCK=1`；不重叠新一期确认 200、创建第二个独立 ID；
- 无身份确认 → **422 identity_required**；缺一侧时间 + sourceKey → **422 identity_required**（不创建）；两条同名/同源/重叠排期 → **409 identity_ambiguous**，候选保持 pending；
- 采集复用：稳定身份与 sourceKey-only 两种新事件，`loadExisting → planUpsert → commitEntry` 均为 `update` 原 ID，行数不变。

## 验证

- Node 单测 **196**（评审/覆盖/身份/候选/路由）；MCP 协议测试 2 例；lint/typecheck/Web 构建/OpenAPI diff。
- 隔离 MariaDB 13.0.2：迁移 0000–0003、up/down/up；候选 + MCP e2e。
