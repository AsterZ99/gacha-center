# 需求总账（Requirements Ledger）

> 目的：把**用户原始需求**逐条落到「决策 → 实现模块 → 验收方式 → 当前状态」，保证不丢项、不改写、可追溯。
> 原始需求见对话（15 节）；本文是它的**可执行索引**。相关文档：
> [PRD](prd.md)｜[决策 ADR-001~010](decisions.md)｜[第二轮 ADR-011~017](decisions-round2.md)｜[路线图](roadmap.md)｜[任务台账](backlog.md)

## 状态图例

`✅ 已实现并验证` ｜ `🟡 部分实现` ｜ `📐 已设计未实现` ｜ `⛔ 阻塞（等环境/授权）`

## A. 项目形态与环境（原 §1/§3/§14）

| # | 需求 | 决策/设计 | 模块 | 状态 |
|---|---|---|---|---|
| A1 | 长期维护的完整 Web 应用，不是一次性脚本 | monorepo + CI + 文档即交接 | 全仓 | 🟡 骨架就绪 |
| A2 | 应用独立于 DSH Desktop；PC 关机部署主机仍工作 | 无 DSH 运行时依赖，只依赖 MIT 的 core 单文件 | calendar-adapter | 📐 |
| A3 |部署主机不装完整 DSH | 同上 | — | 📐 |
| A4 | 优先复用部署主机已有 MariaDB | 独立库 + 专用账号（ADR-015） | database | ✅ 真机跑通（13.0.2） |
| A5 | 不改现有 Hermes/Gitea/MariaDB 等生产服务 | 只新增独立 stack / 新库 / 新仓库 | — | ✅ 至今未改动 |
| A6 | 新项目独立数据目录与数据库权限 | `gacha_center_dev` + `gc_app`/`gc_migrate` | database | ✅ 已建库，权限仅本库 |
| A7 | 不在未经允许时推生产 | AGENTS §8 边界 | — | ✅ |

## B. 游戏覆盖与区服（原 §2）

| # | 需求 | 决策/设计 | 状态 |
|---|---|---|---|
| B1 | 首批七款：原神/星铁/绝区零/鸣潮/碧蓝航线/异环/蔚蓝档案 | core 61 条目，七款全在 | ✅ 实测采集 |
| B2 | 优先国服，保留国际服/日服 | `game_servers` 维度（ADR-003），实测 ba-cn/ba-global/ba-jp/hl/hl-jp | ✅ 10 个条目实测 |
| B3 | 区服数据不得混用 | 所有写入带 `game_server_id`；实测三套时区并存 | ✅ |
| B4 | 七款不是上限，支持动态添加 | sync 目录由 core `listGames()` 动态构建（不硬编码七款）；缺省同步全部 61 个已配置条目，可用 `SYNC_TARGET_IDS` 限流；自定义解析器扩展点仍待做 | ✅ 全量目录已验证 |

## C. 活动日历（原 §5-B）

| # | 需求 | 决策/设计 | 状态 |
|---|---|---|---|
| C1 | 聚合进行中/即将开始/即将结束/卡池/版本/维护/兑换码 | `events.kind` 多维 | 🟡 活动+卡池已采集 |
| C2 | 月历/周历/列表三视图 | FullCalendar | ✅ 月/周/列表 + 筛选 + 详情抽屉 |
| C3 | 按游戏/区服/类别/状态筛选 | API query + 前端筛选 | ✅ Web 筛选栏 + `/api/v1/games` 目录 |
| C4 | 显示起止与剩余时间 | 服务端算 `remainingMinutes` | ✅ 已实现 |
| C5 | 原始公告链接 | `sources.url` + `events.source_url` | 📐 |
| C6 | 标识来源/更新时间/可信度 | `sources.trust` + `sync_run_items` | 📐 |
| C7 | 延期/取消要正确更新 | `event_changes` + 稳定身份/严格回退（ADR-004） | ✅ 真库改期保 id/进度 + postponed 审计 |
| C8 | 源失败不得删除已存活动 | `is_stale` + 精确到来源/侧 + 恢复清 stale | ✅ 真库探针 14/14 |
| C9 | 自动刷新 + 手动刷新 | 调度器 + 手动 API | 📐 |

## D. 个人月卡（原 §5-C）

| # | 需求 | 决策/设计 | 状态 |
|---|---|---|---|
| D1 | 月卡名称/类型/区服/账号标识/有效期/剩余天数 | `subscriptions` 表 | ✅ API 实现 |
| D2 | 续费记录 | `subscription_renewals` + 单事务（ADR-009/017） | ✅ 真库验收 10/10 |
| D3 | 到期提醒开关 + 提前 N 天 | `reminder_rules` | 🟡 默认规则+订阅覆盖已实现；规则 PATCH 待做 |
| D4 | 每日领取状态（可选） | 字段预留 | 📐 |
| D5 | 不同游戏叠加规则不同 | `stack_rule` 四枚举 | 📐 |
| D6 | 初期手填，不要求账号密码 | 只存 `account_label`，无凭据字段 | ✅ 设计约束 |

## E. 个人进度（原 §5-D）

| # | 需求 | 决策/设计 | 状态 |
|---|---|---|---|
| E1 | 五态：未开始/进行中/已完成/已领奖/已忽略 | `event_progress.status` | ✅ API + 真库验收 |
| E2 | 完成/忽略后停止提醒 | 物化前按 `event_progress` 过滤 | ✅ 单测 + 真库 8/8 |
| E3 | 公开数据与个人状态分表，互不覆盖 | 表级分离 + 不同写路径 | ✅ 同步 3 轮进度不变 |
| E4 | 页面可直接改状态 | PATCH API | 🟡 PoC |

## F. 提醒（原 §5-E）

| # | 需求 | 决策/设计 | 状态 |
|---|---|---|---|
| F1 | 月卡默认 7/3/1 天 | `reminder_rules` 默认 + 订阅覆盖 | ✅ |
| F2 | 活动默认 3 天/1 天，高优先级加小时级 | 默认 3d/1d/6h；≤24h 标 important | ✅ |
| F3 | 同阶段不重复通知 | DB 唯一键 + INSERT IGNORE | ✅ 真库物化幂等 |
| F4 | 每用户×游戏×渠道独立投递状态 | `notification_log` + ack | ✅ 真库验收 |
| F5 | 失败重试 + 幂等 | claim 租约 120s + ack + uncertain 对账 | ✅ 8/8 |
| F6 | 已完成不反复提醒 | 物化时按进度过滤 | ✅ |
| F7 | 不确定截止时间不作已核实时间 | 分侧 confidence（ADR-005/013） | ✅ 单测 |
| F8 | 只收重要事项 | `only_important` 服务端过滤 | 📐（M5 digest） |

## G. 前端（原 §6）

| # | 需求 | 状态 |
|---|---|---|
| G1 | Vue3 + TS + Vite + shadcn-vue + Tailwind + FullCalendar + Pinia | ✅ apps/web 落地（FullCalendar 7 / Tailwind 4） |
| G2 | 6 个页面（Dashboard/日历/月卡/游戏详情/待办/设置） | ✅ 全部实现 |
| G3 | 响应式 + 深色模式 + 组件化 | ✅ 桌面/移动截图验收 + light/dark/system |
| G4 | 先可用准确，再视觉 | ✅ 数据准确优先（四态/stale/confidence 全展示） |

## H. 后端与数据库（原 §7）

| # | 需求 | 状态 |
|---|---|---|
| H1 | Node + TS + Fastify + MariaDB + Drizzle + REST + Compose | ✅ 选型定稿（ADR-001/002） |
| H2 | 唯一约束/事务/幂等/迁移 | ✅ 17 表落库；唯一键/FK/JSON/UTC/回滚真机验收 11/11 |
| H3 | 独立库 + 最小权限 | ✅ gc_app 仅 DML，gc_migrate 另含 DDL；root 已封存 |
| H4 | 前端/Hermes 不直连 DB | ✅ 架构约束 |
| H5 | PoC 阶段不改生产数据 | ✅ |

## I. 采集方案（原 §8）→ Phase 0 已交付

| # | 需求 | 状态 |
|---|---|---|
| I1 | 能否脱离 DSH 在 Node 运行 | ✅ 实测（61 条目 / 1.6s / 25 请求） |
| I2 | core API/适配器契约 | ✅ 文档化 |
| I3 | 七款实测覆盖 | ✅ 4 双侧 / 3 单侧 / 3 缺口 |
| I4 | 缺口根因 | ✅ 逐条定位（鸣潮 tag=5、BA「维护结束后」、hl 国服无源） |
| I5 | 跟随上游不背 Fork | ✅ 设计（npm 精确锁 0.14.1） |
| I6 | 反爬/时区/失效 | ✅ 盘点（data-sources §4） |
| I7 | 许可证合法复用 | ✅ MIT + 参考项目矩阵 |

## J. Hermes 集成（原 §9/§10）

| # | 需求 | 状态 |
|---|---|---|
| J1 | 每日 08:00 简报（飞书/QQ） | 📐 契约已设计（ADR-014） |
| J2 | 到期紧急提醒（尽量不调 LLM） | 📐 `no_agent` 脚本方案 |
| J3 | 自然语言操作 | 📐 MCP 薄壳设计 |
| J4 | 提醒 API（upcoming/subscriptions/due/ack/progress/renewals） | ✅ 全部实现（digest 除外） |
| J5 | 防并发领取、逐渠道投递状态 | ✅ 真库租约/409/uncertain |
| J6 | 运维接口（健康/同步状态/告警/统计） | 🟡 health/detailed + sync-status + backlog 已实现；/ops/errors 待做 |
| J7 | 不重复执行同一采集任务 | ✅ 分工表（architecture §7） |

## K. 研发规范（原 §11/§13）

| # | 需求 | 状态 |
|---|---|---|
| K1 | Git 版本控制 | ✅ 本地仓库 + Gitea 远程 |
| K2 | 自托管 Gitea 私有仓 | ✅ `<owner>/gacha-center` |
| K3 | 第一阶段就建自动化测试 | ✅ 29 个用例（transport 13 + upsert 16） |
| K4 | 环境变量管配置，不提交密钥 | ✅ 凭据在仓库外 |
| K5 | 迁移与备份恢复方案 | 🟡 迁移已真机验收；备份/恢复演练留 M4 |
| K6 | API 输入验证/权限/错误处理 | 🟡 输入校验+zod 已做；鉴权待 M2 |
| K7 | 采集器日志/超时/重试/隔离 | ✅ 传输层 13 测试 |
| K8 | 不因失败清空历史 | ✅ |
| K9 | 社区数据不冒充官方 | ✅ trust 字段 |
| K10 | 开发/生产库隔离 | ✅ 仅 `gacha_center_dev`；未触碰其它库 |
| K11 | 模块边界清晰 | ✅ 架构 §3 四条边界规则 |

## L. 交接文档（原 §12）

| 文档 | 状态 |
|---|---|
| README / AGENTS / architecture / data-sources / database / api / deployment / operations / hermes-integration / handover | ✅ 全部存在 |
| 新增：requirements（本文）/ backlog / decisions / decisions-round2 / dev-environment | ✅ |

## M. 未完成的**原始需求项**（明确清单，避免"以为做完了"）

1. ✅ 三视图日历 UI（C2）与 6 个页面（G2）已完成；
2. 月卡全套（D1–D5）与提醒物化器（F1/F2）；
3. 数据库**真机迁移已完成**（H2/H3/K10 ✅）；剩余：sync 编排（B4）与只读 API（C3）；
4. 简报接口与 Hermes 脚本（J1/J2/J3）；
5. 运维接口补全（J6）与 Docker 部署（A2、deployment.md）；
6. 缺口补源：鸣潮活动、蔚蓝档案活动、碧蓝航线国服卡池（I4 的后续）。