# 发布前审计修复报告（M3.1，含复审）

> 审计基线：`main@607f9d5`（M3 合并后）。本报告记录 4 项发布阻断问题、5 项 Web 交互问题与 3 项文档/门禁校准的修复方式与回归证据。
> 修复分支：`fix/m3-audit-hardening`。证据日期：2026-11-24（Asia/Shanghai）。
> **复审轮 1**（PR #4 暂缓合并后）：新增 §1.5–§1.8 四项合并阻塞修复与隔离库验证（MariaDB 10.11 容器 + 迁移 0002），并校准 CI/API 文档/探针安全边界。
> **复审轮 2**（`5ffcc54` 仍暂缓）：新增 §1.10–§1.13：同日窗口身份、已发送旧键、暂时失效与永久作废、提交状态不明；探针改为实际连接库名校验。

## 0. 结论

| 类别 | 状态 |
|---|---|
| P0 并发续费少记有效期 | ✅ 连接池 + 独占事务；真库并发两次各 30 天 → 累计到 2027-01-30 |
| P0 幂等并发重复执行 | ✅ 先占位后执行；HTTP 并发同键 → 一个 201 / 一个 409 in_progress，重试复放同一结果 |
| P0 提醒漏发/误发 | ✅ 周期键带到期日；月卡不受 30 天窗口；领取前复核目标（完成/取消/待核对/stale/暂停） |
| P0 待核对撞键回滚同步 | ✅ 同 startBucket 待核对原地更新 + 入库 duplicate 兜底 |
| P1 Web 五项 | ✅ progress 回显 / 续费历史缓存 / 请求竞态 / 状态筛选 / 窗口外取数 |
| 文档校准 | ✅ README/backlog 改「M3 已合并」；database.md 删除「间隙 ≤7 天」并按 ADR-004 重写 |
| 门禁补齐 | ✅ `pnpm lint`（oxlint，0 error/0 warning）+ CI lint 步骤（复审后确认已落盘） |
| 复审四项 | ✅ 身份键、旧周期键兼容、在途回执、幂等结果失败（见 §1.5–§1.8） |
| 第三轮四项 | ✅ 同日窗口身份、已发送旧键去重、暂时/永久失效分离、unknown 幂等（见 §1.10–§1.13） |
| 第四轮四项 | ✅ 连续改期备用键、去重档位+周期、补发窗口复核、unknown 永不自动恢复（见 §1.15–§1.18） |
| 第五轮三项 | ✅ 历史键解耦、过期租约按窗口结算、结果写失败 unknown + 原子接管（见 §1.20–§1.22） |
| 第六轮两项 | ✅ status=0 永不自动放行、completed 24h 失效（见 §1.24–§1.25） |
| 第七轮一项 | ✅ 占位空读竞态：只有成功插入/原子接管者 fresh（见 §1.26） |

## 1. 四项 P0：根因与修法

### 1.1 并发续费少记有效期

- **根因**：服务用单条 `mysql.Connection` 承载 API/提醒/采集所有请求；`renewSubscription` 的 `beginTransaction` 在共享连接上并发时相互串扰/覆盖，两次续费都读到同一个到期日。
- **修法**：
  - `openPool('app')`（`connectionLimit` 默认 10，可 `GC_DB_POOL_SIZE` 覆盖）；服务运行时全部替换为连接池。
  - `withTransaction(db, tx => …)`：从池取**独占连接**、begin/commit/rollback/release；事务内所有语句只用 `tx`。
  - 改造事务点：续费、提醒领取/回执、采集 `commitEntry`。
- **回归**：
  - 真库探针 `verify-hardening-db.mjs`：`Promise.all` 两次 `renewSubscription(+30)` → 到期 `2027-01-30`，历史 `12-01→12-31 / 12-31→01-30`。
  - HTTP 实测（池化服务）：两个并发 `POST /renewals` → 最终 `2027-01-30`，历史链两段。

### 1.2 幂等并发重复执行

- **根因**：先查幂等记录、业务执行后再保存结果；并发两个同键请求在保存前都查不到记录，于是都执行。
- **修法**：`INSERT IGNORE` **先占位**（`status_code=0` 表示执行中）→ 执行业务 → `UPDATE` 写结果；失败/非 2xx `DELETE` 释放占位；过期行可原子接管。
  - 新错误码：同键执行中 → `409 idempotency_in_progress`；同键异 payload → `409 idempotency_conflict`。
- **回归**：
  - 单测（auth.test）：并发同键只执行一次；`in_progress` → 完成后复放。
  - HTTP 实测：并发同键创建 → `409 in_progress` + `201`；同 key 重试 → `201` 复放同一 id；订阅总数只 +1。

### 1.3 提醒漏发/误发

- **漏发根因 A**：月卡 `stage_key` 只有 `sub:7d`，续费后新周期与旧周期唯一键相同 → `INSERT IGNORE` 吞掉新周期。
- **漏发根因 B**：月卡物化沿用事件的 30 天窗口；新到期日较远时「提前 7 天」档不在窗口内 → 0 条。
- **误发根因**：领取只按 due/状态筛选，不复核目标是否已完成/取消/待核对/stale/暂停。
- **修法**：
  - `stage_key = sub:<offset>@<expiresOn>`（ADR-009 实例键含周期）；渲染 offset 从键中段解析。
  - 月卡物化取消 30 天上限，仅保留 24h 补发窗口。
  - 领取事务内先 `UPDATE … skipped` 复核失效目标（`target_done_or_invalid` / `subscription_inactive` / `reminder_disabled`），候选查询再按目标有效性过滤。
- **回归**：
  - 单测：周期键、窗口外仍物化、旧周期 skipped。
  - 真库探针：旧周期 3 条 → 续费 → 新周期 3 条（键不同）；活动标记完成 → 不再领取且落 skipped。

### 1.4 待核对排期撞键回滚

- **根因**：时间缺失行的 `external_key = sha1(区服|类型|标题|startBucket='na')`；只改截止时间时计划新增待核对行，DB 唯一键冲突 → 整条 entry 回滚、旧数据标 stale。
- **修法**：
  - `planUpsert`：同一 startBucket 恰有一条待核对候选 → 原地 UPDATE（保留 needs_review），不新增。
  - 更新既有行时保留其 `needs_review`（人工确认前不得自动转正）。
  - `insertEvent` 捕获 `ER_DUP_ENTRY(1062)` → 回读该键行并 UPDATE（审计按改期记录，不伪造 created）。
  - `ensureCatalog` 的 source upsert 回读实际 id（修复手工种子行导致的 FK 1452）。
- **回归**：真库同步两轮（首轮新建待核对、次轮只改截止时间）→ 1 行原地更新、`run status=ok/ok`、旧行未 stale。

## 1.5 复审阻塞 A：新一期继承旧进度（身份键）

- **反例**：两期同源同名活动相隔 30 天、开始时间均未知 → `external_key = sha1(区服|类型|标题|startBucket='na')` 相同 → DB 撞键兜底更新旧行 → 新期继承旧期 id 与 `completed` 进度；不同公告子项也可能被覆盖。
- **修复**：
  - `fallbackKeyOf` 加入 **结束日期桶（UTC 日）+ 来源键 + 稳定身份（stableId）**：不同档期/不同来源/同一公告不同子项不再共用外部键；
  - 待核对「同桶原地更新」条件收紧为 **start/end 同桶 + 同来源**，其余身份不可确认的新记录**独立插入并 needs_review**；
  - DB duplicate 兜底仅在 **来源 + 稳定身份（namespace/notice/item）+ 标题** 全部一致时才更新，否则抛错拒绝覆盖。
- **回归**：单测 3 条（不同来源/相隔 30 天/同桶微调）；隔离库探针：两期同步 → 2 行、新期 needs_review、旧进度保留、新期 progress=null、`run=ok/ok`。

## 1.6 复审阻塞 B：旧版周期键提醒可重复领取

- **反例**：升级前预置 `sub:1d`，升级后物化产生 `sub:1d@2026-11-25`，同一卡/周期/渠道两条都能被领取。
- **修复**：
  - 新迁移 `0002_reminder_cycle_key`：未发送的旧版无 `@` 周期键行一律 `skipped / legacy_stage_key_no_cycle`（已 claimed 的在途行保留）；
  - 领取前复核：月卡 occurrence 的 `@<expires_on>` 必须等于订阅**当前** `expires_on`，旧键/旧周期落 `skipped`，候选查询同步排除。
- **回归**：隔离库探针（预置旧键+新键 → 仅新键可领取，旧键 `legacy_stage_key_no_cycle`）；dev 库（MariaDB 13.0.2）迁移 `0000,0001,0002` 应用成功。

## 1.7 复审阻塞 C：续费丢失在途提醒成功回执

- **反例**：先领取旧周期提醒 → 续费把 `claimed` 改为 `skipped` → 渠道真实成功后 ack 返回 `conflict`，`provider_msg_id` 永久丢失。
- **修复**：续费**只作废 pending/failed**，`claimed` 在途行保留（ADR-007）；领取侧按周期键排除旧周期，不会重复发送；ack 仍按 token + claimed 状态记账。
- **回归**：隔离库探针：claim → renew → ack(sent, providerMsgId=probe-msg-1) → `ok/sent`，`notification_log` 记录渠道消息 ID。

## 1.8 复审阻塞 D：幂等结果写入失败导致重复执行

- **反例**：业务已提交，`complete` 失败后代码 `abort` 占位 → 同 key 重试再次执行业务（500 → 201，执行两次）。
- **修复**：
  - `complete` 内置 **3 次重试**（0/50/200ms）；
  - 仍失败则 **保留占位**（status=0=in_progress）并返回业务结果，响应头 `Idempotency-Recorded: false`；
  - 同 key 重试得到 `409 idempotency_in_progress`，**不会再次执行**；业务异常/4xx 才释放占位。
- **回归**：单测「结果写入失败 → 201 + header=false；重试 409；calls 始终 1」。

## 1.9 验收与探针校准

- **CI 缺 lint**：已把 `pnpm lint`（oxlint `--deny-warnings`）写入 `.gitea/workflows/ci.yml`（此前编辑未落盘，复审指正）；
- **API 文档缺 `idempotency_in_progress`**：已补错误码表、幂等语义（先占位/执行中 409/`Idempotency-Recorded` header）；
- **探针污染共享用户**：`verify-hardening-db.mjs` 改为 **仅允许库名含 probe/test** 运行（否则退出码 2），个人数据全部使用专用 `probe-fix-user`，不再触碰 `me`；
- 验证环境：**隔离 MariaDB 10.11 容器**（`gacha_center_probe`，迁移 0002 后运行）**7/7**；真实开发库 MariaDB 13.0.2 上迁移 0002 + 既有探针 `11/22/10/8/14` 全绿。

## 1.10 第三轮阻塞 A：同日不同窗口/同日改截止仍覆盖旧活动

- **反例**：同源同名、同一 UTC 日内两个不重叠窗口最终只剩一行；缺开始时间的待核对活动同日改截止时间复用了旧 ID 与 `completed` 进度；DB 撞键兜底把「三个稳定身份字段全空」当作身份一致。
- **修复**：
  - 外部键的时间部分从**日期桶改为精确 ISO 时刻**（缺失写 `na`）：同日不同窗口、同日改截止、相隔新一期都会得到不同 `external_key`，无法确认身份的新记录**独立入库并 needs_review**；
  - 待核对「原地更新」要求 **start/end 精确相等 + 同来源**，时间有任何变化即新建；
  - DB duplicate 兜底：只有「来源 + 标题 + （稳定身份双方非空且相等，或双方皆空且 start/end 精确相等）」才允许更新，否则拒绝覆盖。
- **回归**：单测新增「同日两窗口」「同日改截止独立入库」「精确同时间才更新」；隔离库：同日双窗口 → 2 行且键不同、两期身份 → 旧进度保留/新期 null。

## 1.11 第三轮阻塞 B：升级后已发送的旧版提醒可再发；过期租约卡在 claimed

- **修复**：
  - 物化插入时，月卡候选若同 `target + channel + due_at` 已存在 `sent/claimed` 行则跳过 → 升级前已发送的旧版 `sub:7d` 不会生成同阶段新版提醒（不同到期周期 due 日期不同，不会被误吞）；
  - 领取事务内新增**过期租约独立结算**：`claimed` 且租约过期、但目标已不可领取（周期失效/过期/暂停或活动终止/stale）→ 记 `notification_log=uncertain`，永久失效落 `skipped`、暂时失效落 `failed`，不再长期占用 claimed 积压；仍有效者按原逻辑记 uncertain 后重领。
- **回归**：隔离库：旧版 `sub:7d` 已发送 → 新版 7d 不插入、1d/3d 正常；旧周期过期租约 → `skipped/claim_expired_stale_cycle` + uncertain。

## 1.12 第三轮阻塞 C：暂时关闭提醒/暂停/断源会永久作废未来提醒

- **根因**：领取前复核把 `remind_disabled`、订阅非 active、`needs_review`、`is_stale` 全部落成 `skipped`。
- **修复**：区分**永久失效**与**暂时不可领取**：
  - 永久（活动 completed/reward_claimed/ignored、已取消、旧版/旧周期键、订阅已过期）→ `skipped`；
  - 暂时（关闭提醒、订阅暂停、needs_review、stale）→ **只从候选排除**，保持 `pending`；恢复后仍在有效窗口即可领取。
- **回归**：隔离库：关闭提醒 → 候选 0 且状态仍 pending；重新打开 → 同一条可领取。

## 1.13 第三轮阻塞 D：业务提交后异常仍可重复执行

- **反例**：月卡 `INSERT` 成功后回读失败，处理器抛错 → 外层删除幂等占位 → 同 key 重试再次执行、两次 500。
- **修复**：处理器抛错时**不再 abort**；调用幂等 store `unknown(key)` 把占位标记为 `status_code=-1`（unknown）。同 key 重试返回 `409 idempotency_uncertain`，绝不自动重执行；保留占位供对账，确认实际写入后可人工删除该 key 再重试。
- **其他路径**：业务返回 4xx（校验失败）仍释放占位；`complete` 写入失败保留 status=0（in_progress）。
- **回归**：单测「提交后抛错 → 首次 500、重试 409 uncertain、执行次数 1」；隔离库 unknown 占位。

## 1.14 探针守卫：校验实际连接库名

- 此前只校验环境变量库名，而连接优先 `DATABASE_URL`，声明与实连不一致时仍可能写共享库。
- 现在 `openPool` 后立即 `SELECT DATABASE()`，实际库名必须含 `probe/test`，否则在**任何写入前**退出码 2；个人数据仍只用 `probe-fix-user`。

## 1.15 第四轮阻塞 A：连续改期后原窗口重现导致撞键回滚

- **反例**：同源同名按 `00–06 → 05–12 → 11–18 → 00–06` 同步，前三轮 update 保留初建外部键；第四轮原窗口与当前行不重叠 → plan 新建，但外部键与初建键相同 → 撞唯一键，整条 entry `partial`、旧行被标 stale。
- **修复**：撞键后发现身份不一致（窗口/稳定身份不同）→ 用**确定性备用键**
  `sha1(原键|alt|start|end|contentHash)` 独立插入；重复同步同一内容键稳定，不覆盖旧行、不让本轮失败。
- **回归**：隔离库四轮改期 → `statuses=ok,ok,ok,ok`、2 行、无 stale、外部键唯一。

## 1.16 第四轮阻塞 B：旧提醒误吞新周期不同档位

- **反例**：旧周期 1 天档已发送；续费 +2 天后新周期 3 天档恰好同一触发时刻 → 去重只比较 `due_at`，新提醒插入 0 条。
- **修复**：物化去重同时匹配 **同触发时刻 + 同阶段档位（1d/3d/…）+ 同到期周期**；旧版无周期键按「档位 + 时刻」兼容（升级场景）。
- **回归**：隔离库：旧 1d(sent) + 续费 +2 天 → 新 3d 正常插入；旧版 7d(sent) 仍抑制同阶段新版。

## 1.17 第四轮阻塞 C：断源恢复后已结束活动仍发「即将结束」

- **反例**：断源期间提醒不可领取；活动结束 1h 后清除 stale，原提醒立即被领出。
- **修复**：领取事务按**当前时间 + 补发窗口**复核：
  - 结束提醒 `ends_at` 已过宽限（30min）→ `skipped/event_already_ended`；开始提醒同理；
  - 事件 due 超 6h 补发窗口 / 月卡超 24h → `skipped/reminder_expired_catchup`；
  - 候选查询同步排除。暂时失效（stale/needs_review）恢复后，仅在有效窗口内可领取。
- **回归**：隔离库：stale 活动结束 1h → `skipped/event_already_ended`；仍有效活动（due 1h 前）→ `claimed`。

## 1.18 第四轮阻塞 D：unknown 幂等 24h 后仍可 fresh

- **反例**：占位标 unknown 后推进 24h，`begin` 走"过期接管"路径返回 fresh，允许再次执行。
- **修复**：`status_code < 0` 的 unknown 记录**永不自动接管**（无论是否过期），仅人工对账后删除 key；
  过期清理（`purgeExpiredIdempotency`）不清理 unknown。
- **回归**：隔离库：unknown 后 25h `begin=unknown`；purge 后键仍存在（status=-1）。

## 1.19 证据收紧与探针安全

- **同日双窗口用例**：单测与隔离库均改为**同一 UTC 日**（00–06Z / 12–18Z），并断言两窗口 UTC 日期相等，确保旧日期桶方案无法通过；
- **探针守卫**：实际 `SELECT DATABASE()` 必须**完全等于**声明目标库（`GC_EXPECTED_DB_NAME`/`GC_DEV_DB_NAME`）且含 `probe/test`，
  否则在任何写入前退出码 2（已用反例验证 `≠` 时 exit 2）；
- **清理范围**：notification_log 按「探针用户 + probe-fix 目标类型」限定，删除全局孤儿清理。

## 1.20 第五轮阻塞 A：同一窗口第二次重现仍使整轮同步 partial

- **反例**：7 轮同源同名改期；首次原窗口重现写了备用键，两条记录随后各自改期，原窗口第二次出现时原键与备用键都被占用 → 第 7 轮 `partial`、两条旧行 stale。
- **修复**：
  - **历史键与当前窗口解耦**：`updateEvent` 每次改期把 `external_key` 刷新到当前窗口（撞键时保留旧键重试）；
  - 新建撞键且身份不一致时用**唯一后缀键**插入（`sha1(原键|alt|randomUUID)`）——外部键只作唯一约束，身份匹配从不依赖它，后续同步按窗口/稳定身份更新该行；
  - 任何情况下不再因键占用让整条 entry 失败。
- **回归**：隔离库 7 轮序列 `ok×7`、无 stale、键唯一；另造「原键+备用键均被占」两行 → 新行插入成功、run ok。

## 1.21 第五轮阻塞 B：补发窗口关闭后过期租约仍卡 claimed

- **反例**：领取一条活动提醒不回执，推进到 due+7h；重领被时限阻止，但租约未结算 → claimed 积压 1、uncertain 0。
- **修复**：过期租约结算与领取使用**同一有效性判断**：活动结束/开始超 30min、due 超补发窗口（事件 6h / 月卡 24h）、目标永久失效 → `skipped/claim_expired_*` 并记 `notification_log=uncertain`；暂时失效 → `failed`。
- **回归**：隔离库 claim → 推进 7h → `skipped/claim_expired_event_ended`、uncertain=1、claimed=0。

## 1.22 第五轮阻塞 C：结果写不回时旧占位跨 TTL 可重新执行

- **反例**：业务成功但 3 次 `complete` 均失败 → 保留 status=0；25h 后过期接管返回 fresh，同 key 可再次执行；接管 SQL 仅检查过期，可能覆盖刚写入的 unknown。
- **修复**：
  - `complete` 失败后（业务已提交）**标记 unknown**（`status=-1`），而不是保留 0；unknown 永不自动接管；
  - 过期接管 SQL 增加 `AND status_code = 0` 原子校验，杜绝覆盖 unknown/fresh。
- **回归**：单测「complete 失败 → 201 + `Idempotency-Recorded:false`；重试 409 uncertain；占位 -1」；隔离库 unknown 后 25h 仍 unknown、purge 不清理。

## 1.23 探针序列与证据

- 新增完整序列：7 轮改期（含原窗口第二次回归）、原键+备用键双占用、领取后推进超补发窗口、结果写失败跨 TTL。
- 隔离 MariaDB 10.11（实连库=声明库，迁移 0000–0002）：**19/19**；真实开发库 13.0.2 既有探针 `11/22/10/8/14` 全绿。

## 1.24 第六轮阻塞 A：结果与 unknown 都写不回时跨 TTL 仍可重执行

- **反例**：业务成功 → 3 次 `complete` 与随后 `unknown` 均失败 → DB 保持 `status=0`；DB 恢复并推进 25h → 过期接管返回 fresh → 业务累计执行 2 次。
- **修复**：过期接管**只对已完成（status>0）记录生效**：
  - `status=0` 且过期 → 返回 **unknown**（`409 idempotency_uncertain`），绝不 fresh/重执行；仅人工对账删 key；
  - `purgeExpiredIdempotency` 只清理已完成过期记录（unknown 与 status=0 都保留）。
- **回归**：单测「complete+unknown 双失败 → 201 + header=false；重试 409；占位仍为 0」；隔离库「status=0 → 25h 后 unknown，purge 不删」。

## 1.25 第六轮阻塞 B：已完成记录超过 24h 仍被当作有效

- **反例**：为防止覆盖 unknown 加了 `status_code=0` 条件后，已完成记录的过期接管也被挡住 → 25h 后同键仍 replay、异 payload 仍 conflict，违背 `Idempotency-Key` 24h 语义。
- **修复**：过期分类三分：
  - completed（>0）且过期 → 原子重占（`WHERE expires_at<=? AND status_code>0`）为 fresh：同/异 payload 均允许新执行；
  - status=0 且过期 → unknown（永不自动）；
  - unknown（<0）→ unknown（永不自动）。
- **回归**：隔离库 completed：23h 同 payload=replay、异 payload=conflict；25h 同/异 payload 均 fresh。

## 1.26 第七轮阻塞：释放占位与重试交错时两个请求都可能 fresh

- **反例**：A 持有占位；B 的 `INSERT IGNORE` 因键存在失败；A 随后 abort 释放；B `readRecord` 读到空行 → 旧代码直接返回 `fresh`（而库中 0 条占位）；C 随即插入成功也 fresh → B、C 都进入业务。
- **修复**：`beginIdempotency` 改为**占位循环**（最多 4 次）：
  - 每次先尝试 `INSERT IGNORE`；成功者才 `fresh`；
  - 插入失败后读行：若为空（占位被并发释放）→ **continue 重试插入**，绝不空读放行；
  - completed 过期 → 原子接管（`status>0`）成功才 fresh；status=0/unknown → unknown；
  - 4 次仍未占位/分类 → 保守 `in_progress`（客户端同 key 重试），不放行重复执行。
- **回归**：
  - `packages/database/test/idempotency.test.mjs`（fake DbClient）5 例：空读后重试插入、持续空读 → in_progress、completed 重占、status0/unknown 永不放行；
  - 隔离库三请求交错：A 占位 → abort → B/C 并发 `begin` → **恰好一个 fresh、一个 in_progress**，库中 1 条占位，后续 D=in_progress。

## 2. 五项 Web 修复

| 问题 | 修法 |
|---|---|
| 抽屉写入进度后仍显示「未记录」 | `EventDto.progress` 改为真实 DTO（base schema），`/events` LEFT JOIN `event_progress`；抽屉初始回显，写入成功后 patch store |
| 续费后首次展开历史被缓存遮住 | `renewSubscription` 成功后删除 `renewalsBySub[id]`，下次展开重新拉全量 |
| 快速切筛选旧响应覆盖新结果 | calendar/personal 加载加请求序号，仅最新请求可写 state（含 error/finally） |
| 日历状态筛选无入口 | `filters.statuses` + FilterBar「状态」chips（进行中/即将开始/已结束/已取消） |
| 翻到查询窗口外不重新取数 | `datesSet` 比较可见区间（±1 天）→ 更新 from/to + 300ms 防抖 load，不 changeView、无循环 |

## 3. 文档与门禁校准

- `README.md` / `docs/backlog.md`：M3 状态改为「已验收并合并 main（PR #3）」。
- `docs/database.md`：**删除「窗口重叠或间隙 ≤ 7 天」**的过时规则，明确按 ADR-004「同源+同区服+同类型+同标题+窗口重叠+候选唯一」；补充连接池/事务、周期键、领取前复核、source id 回读。
- 新增 `pnpm lint`：oxlint（`--deny-warnings`），CI 增加 lint 步骤；补齐 AGENTS §1 的四道门禁。
- `docs/api.md`：补充 `idempotency_in_progress` 与「先占位后执行」语义。

## 4. 验证记录

```text
# 单元/集成门禁
node scripts/gate-local.mjs        → 149/149
pnpm lint                          → 0 warning / 0 error（91 rules）
pnpm typecheck                     → 6 workspace 0 error
pnpm -r build                      → apps/web Vite 构建成功
node apps/server/scripts/gen-openapi.ts + git diff → 无变化
cd apps/web && openapi-typescript → src/api/schema.ts 无变化

# 真库探针（gacha_center_dev，MariaDB 13）
node packages/database/scripts/verify-hardening-db.mjs → 23/23（隔离库 gacha_center_probe=声明库，MariaDB 10.11，迁移到 0002；含三请求占位交错、7 轮改期、双键占用、超补发窗口租约、双写失败跨 TTL、completed 23h·25h；反例声明库不符 → exit 2）
verify-db → 11/11；verify-progress-db → 22/22；
verify-subscriptions-db → 10/10；verify-reminders-db → 8/8；verify-sync-db → 14/14
（以上在真实开发库 MariaDB 13.0.2 执行，迁移 0002 已应用）

# HTTP 端到端（池化服务 :8791）
并发续费 → 2027-01-30（两段历史）
并发同键创建 → 409 in_progress + 201；重试复放同 id；总数 +1
GET /events → progress.status = in_progress（写入后）
DELETE /events/:id/progress → 200（清理）

# Web 实机（Playwright 1.65.1 官方镜像 + 真实 API/库；桌面 1440×900 + 移动 390×844）
12/12 行为断言通过；0 console error；0 失败请求
截图：_local/screens/{desktop,mobile}/（日历/抽屉/进度回显/总览/待办/月卡/游戏详情/设置）
```

## 5. 剩余风险 / 不在本轮范围

| 项 | 说明 | 计划 |
|---|---|---|
| Web 自动化测试薄 | 仅工具函数单测；交互回归依赖 Playwright 实机截图 + 人工 | 后续引入组件测试 |
| `pnpm build` 不编译 server | server 由 node 24 直接运行 TS；M4 容器构建时再决定编译/直跑 | M4 |
| 提醒规则 PATCH、待核对确认入口 | 仅 API 只读 | M3 后 / M4 |
| CI 无真库 | CI 只跑单测；真库探针在开发环境执行并记录 | M4 可加 service container |
| Fastify 客户端错误曾映射 500 | JSON content-type + 空 body 的 DELETE 返回 500；已改为保留 4xx（`validation_failed`）并补用例 | 已修复 |
| 续费历史面板已挂载时不自动刷新 | 缓存删除保证「首次展开」正确；已展开面板需点刷新 | 后端推送/轮询（非必须） |
