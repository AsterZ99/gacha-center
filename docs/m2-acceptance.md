# M2 验收报告（个人数据 + 提醒）

> 验收对象：Phase 1 · M2 = 个人进度五态、月卡/续费、提醒链路、鉴权与运维接口。
> 环境：WSL2 / Node 24.21.0 / MariaDB 13.0.2（`gacha_center_dev`，`gc_app`）/ 分支 `feat/m2-personal-reminders`。
> 验收时间：2026-11-24（Asia/Shanghai）。基线：M1 已合并 main（PR #1，`35ec04e`）；M2 已合并 main（PR #2，merge `39a5f0f`）。

## 0. 结论

**M2 的 backlog 出口标准（C4/C5/C6）全部通过**，并额外补齐鉴权（Bearer + scope）、写接口幂等（Idempotency-Key）、
运维接口（`/health/detailed`、`/ops/sync-status`、`/ops/reminders/backlog`）与进程内调度器（采集 ≥15 分钟 clamp、提醒物化 60s）。

## 1. 出口标准逐条

| # | 断言 | 结果 | 证据 |
|---|---|---|---|
| C4 | 续费后到期日正确、未发提醒作废、历史可追 | ✅ | 真库探针 `verify-subscriptions-db` **10/10**；E2E：`2026-12-05` → 续费 30 天 → `2027-01-04`，`subscription_renewals` 1 行，旧 `pending` occurrence 变 `skipped`（`last_error=superseded_by_renewal`） |
| C5 | 同步 3 轮个人状态不变 | ✅ | 事件 10 标记 `completed` 后连跑 3 轮真实同步：`events=34` 不变、`event_changes=34` 不增、`event_progress.status=completed` 保持；真库探针 `verify-progress-db` **22/22** |
| C6 | 提醒链路 7 项（含发送成功但回执丢失、超 limit 未领取） | ✅ | 真库 `verify-reminders-db` **8/8**（见 §3）；E2E `due → ack` 400/200/409 |

## 2. 鉴权与幂等

| 项 | 结果 |
|---|---|
| Bearer + scope | 无 token/错 token → 401；scope 不足 → 403；`admin` 视为全权；`/health`、`/api/v1/capabilities`、`/openapi.json` 公开 |
| token 存储 | 只存 sha256（`api_clients.token_hash`）；`node scripts/token.ts create --name ... --scopes ...` 明文只显示一次 |
| Idempotency-Key | 同 key 同 payload → 复放第一次结果 + `Idempotent-Replayed: true`；同 key 异 payload → 409 `idempotency_conflict`；迁移 `0001_idempotency` |
| E2E 证据 | `POST /events/10/progress` 复放头 `idempotent-replayed: true`；月卡创建/续费均带 key 成功 |

## 3. 提醒链路 7 项断言（真库）

| # | 场景 | 结果 |
|---|---|---|
| ① | 物化幂等（同输入重复物化不增行） | ✅ 首轮 6 行，重复 0 行 |
| ② | 已完成活动不物化 | ✅ 0 条 |
| ③ | `ack sent` 必须 `providerMsgId`；重复 ack → 冲突 | ✅ 400（缺参）/ 200（落库 provider_msg_id）/ 409（重放） |
| ④ | 投递失败 → `failed`，下一轮可重领、attempts 递增 | ✅ |
| ⑤ | **发送成功但回执丢失**：租约过期 → 可重领 + `notification_log(result=uncertain)` 留档 | ✅ uncertain=1 |
| ⑥ | 租约内不可被第二方重复领取 | ✅ |
| ⑦ | **超 limit 未领取**：`limit=1` 只领 1 条，其余保持 pending | ✅ |

补充：`/api/v1/ops/reminders/backlog` 暴露 `pending/claimed/oldestDueAt`（对账最值得看的指标）；调度器物化每 60s，采集间隔经 `Math.max(15, …)` 硬 clamp（单测覆盖）。

## 4. 端到端实测（真库 + 真服务）

```text
GET  /health                        200（无 token；不含库名/主机）
GET  /api/v1/todos                  401（无 token）→ 200（Bearer）
GET  /health/detailed               200（db=ok；sync/counts）
GET  /api/v1/events?limit=1         200（RFC3339 +08:00）
POST /events/10/progress            200 → 复放 Idempotent-Replayed: true
GET  /api/v1/todos                  200（事件 + progress）
POST /subscriptions                 201（id=15，expires 2026-12-05，daysRemaining=11）
POST /subscriptions/15/renewals     200（expires 2027-01-04，daysRemaining=41，历史 1 行）
GET  /reminder-rules                200（月卡 10080/4320/1440；活动 4320/1440/360）
GET  /reminders/due?limit=2         200（2 条，带 claimToken 与渲染文案）
POST /reminders/96/ack              400（缺 providerMsgId）→ 200 sent → 409 claim_conflict
GET  /ops/reminders/backlog         200（pending=85 / oldestDueAt）
GET  /ops/sync-status               200（逐区服逐侧）
GET  /openapi.json                  200（14 paths / 23 schemas，OpenAPI 3.1）
```

## 5. 复现命令

```bash
set -a; . $HOME/.config/gacha-center/dev-db.env; set +a
node packages/database/src/migrate.ts up            # 0000 + 0001（幂等）
node packages/database/scripts/verify-db.mjs        # 11/11
node packages/database/scripts/verify-progress-db.mjs     # 22/22
node packages/database/scripts/verify-subscriptions-db.mjs # 10/10
node packages/database/scripts/verify-reminders-db.mjs    # 8/8
node scripts/gate-local.mjs                          # 128 用例（M1 + M2）
pnpm typecheck
node apps/server/src/index.ts                        # API :8787
node scripts/token.ts create --name local --scopes read,write,reminders,admin
```

## 6. 未完成 / 边界（不属于 M2 出口，已记账）

| # | 事项 | 影响 | 计划 |
|---|---|---|---|
| TD-8 | 采集调度默认关闭（`ENABLE_SYNC_SCHEDULER=1` 才接进程内 sync；间隔 clamp ≥15min 已有单测） | 日常仍用 `pnpm sync`；部署主机部署时开 env | M3/M4 |
| — | 提醒规则只读（`GET /reminder-rules`），PATCH/按游戏覆盖未做 | 暂用默认 7/3/1 与 3d/1d/6h | M2 后补 |
| — | `snooze`、`/ops/errors`、digest（ADR-014）未实现 | Hermes 简报在 M5 | M4/M5 |
| TD-4 | `needs_review` 的确认/驳回操作未实现 | 1 条待核对行仍灰显、不提醒 | M3 前 |
| TD-10 | `listTodos` 未过滤 stale/needsReview（DTO 原样带标记） | 前端需自行处理第四态 | M3 |
| B2 | core 配置/缓存仍在文件（server 用 `CORE_STATE_PATH`） | 容器部署需要卷 | M4 |
| — | `DELETE /events/:id/progress` 未包 Idempotency-Key（重复删除天然幂等） | 低风险 | 按需 |

## 7. 回滚方式

| 场景 | 回滚 |
|---|---|
| 迁移 | `0001_idempotency.down.sql` 只 DROP 幂等表；生产回滚走迁移前 dump |
| 数据写坏 | 个人数据表（progress/subscriptions/renewals/occurrences）可单独按 dump 恢复；公开数据 `pnpm sync` 重建 |
| 服务 | 回退代码到 M1 merge commit `35ec04e`；库结构向后兼容（M2 只新增 1 张表） |