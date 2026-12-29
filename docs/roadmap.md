# 研发路线与任务拆分

> 基准：[Phase 0 预研报告](phase0-report.md) §8｜最后更新 2026-11-24（M5 方向：Agent 读写，不承担投递）
> 任务"完成"的定义：**代码 + 测试 + 文档 + CI 绿**，缺一不算。

后续自部署与插件化工作见[实施计划](self-hosting-plan.md)。下方保留原里程碑与任务记录。

## 1. 里程碑

| 里程碑 | 范围 | 出口标准（可验收） | 预估 |
|---|---|---|---|
| **M0** | Phase 0 预研 | 报告 + PoC + 文档骨架；6 个决策待拍板 | ✅ 已完成 |
| **M1** | 骨架 + 采集管道 | `pnpm sync` 把 7 款真实数据写入 MariaDB；`/api/v1/events` 返回正确数据；CI 绿 | 5–7 天 |
| **M2** | 个人数据 + 提醒 | 月卡/进度/提醒 API 全通；`reminder_occurrences` 幂等测试通过；`/reminders/due` + ack 可用 | 4–6 天 |
| **M3** | Web 应用 | 6 页可用；日历三视图；移动端；深色模式 | 7–10 天 |
| **M4** | 稳定性 +部署主机部署 | compose 跑起来；备份/恢复演练；同步监控；文档齐全 | 3–4 天 |
| **M5** | Hermes 接入（Agent 读写） | MCP 只读查询 + 候选排期提交；演示「读→发现→提交→人工核对→再读」；投递归 Hermes | 2–3 天 |

## 2. 任务清单

### 批次 A — 仓库骨架（M1 前置）

| ID | 任务 | 交付 | 验收标准 | 依赖 |
|---|---|---|---|---|
| A1 | pnpm workspace monorepo；`apps/web` `apps/server` `packages/{shared,database,calendar-adapter}`；tsconfig / eslint / prettier / 编辑器配置 | 目录 + 配置 | `pnpm build` 空跑通过；严格 TS（`strict: true`） | — |
| A2 | `AGENTS.md` / `.env.example` / `.gitignore` / `THIRD-PARTY-NOTICES.md`（MIT 声明） | 文档 | `git grep -iE '(token\|secret\|password)='` 无命中 | — |
| A3 | CI（Gitea Actions）：install → typecheck → lint → test → build | workflow | 故意提交一个类型错误能被拦下 | A1 |
| A4 | Git 初始化 + 首次提交（**不推送**，等 Gitea 地址） | 仓库 | 你确认后推 | A1 |

### 批次 B — core 适配层（**最高风险，先做**）

| ID | 任务 | 交付 | 验收标准 | 依赖 |
|---|---|---|---|---|
| B1 | `createNodeTransport`：全局超时、`Retry-After`/429/5xx 指数退避、UA、Referer 透传、单主机并发上限、请求计数埋点 | `packages/calendar-adapter/src/transport.ts` | 单测：超时抛错、429 重试 2 次、5xx 重试、并发不超限 | A1 |
| B2 | `coreStorage`：把 core 的配置键/缓存键映射到 MariaDB（`sources` / `user_preferences` / `sync_runs`） | `src/storage.ts` | 冷启动与热启动两轮，`refresh()` 结果一致 | A1, C1 |
| B3 | Result→DTO 归一 + 三段匹配 upsert（已从 PoC 移植并经 ADR-004/012 加固） | `src/normalize.ts` `src/upsert.ts` | ✅ 16 个用例全绿（含 14 天同名两期、缺来源、缺 ID 反例） | B2 |
| B4 | `syncAll()` 编排：逐条目短事务、失败隔离、`sync_runs`/`sync_run_items`/`source_health` 记账、`pnpm sync` 命令 | `src/sync.ts` + CLI | 断网重跑数据不丢；`--ids` 限流；单轮 < 30 s | B3 |
| B5 | 补源研究：① 鸣潮 `activity/calendar` ② 碧蓝档案「维护结束后」→ `inferred` ③ 碧蓝航线国服卡池 | 调研 + 开关 | 至少 1 款缺口转 ok，且**不得**把 inferred 标成 exact | B4 |

### 批次 C — 数据库与 API

| ID | 任务 | 验收标准 | 依赖 |
|---|---|---|---|
| C1 |部署主机建独立库 `gacha_center` + 账号 `gacha_center_app`（最小权限）；执行 45 条 DDL；写 `preflight` | DDL 全部成功；`SHOW GRANTS` 仅本库；唯一约束/外键实测生效 | 授权 |
| C2 | 仓库层（events/games/servers/subscriptions/progress/reminders/sync） | 每个仓库函数有单测（含事务回滚用例） | C1 |
| C3 | `/games` `/events` `/events/{id}` `/events/upcoming` | OpenAPI 与实现一致；时区正确；`stale` 透出 | C2 |
| C4 | `/subscriptions` CRUD + `renewals`（叠加规则） | 续费后到期日正确；历史可追；重复提交幂等 | C2 |
| C5 | `event_progress` + `/todos` | 同步任务刷新**不覆盖**个人状态 | C2 |
| C6 | `/reminders/due` `/ack` + 物化器 | PoC 的 6 条断言进 CI（不重复/渠道独立/409/失败重试/完成静默） | C2 |
| C7 | `/ops/*` `/health/detailed` `/capabilities` `/openapi.json` | Hermes 侧评审通过；CI 比对 openapi diff | C3–C6 |

### 批次 D — Web（与 C 并行）

| ID | 任务 | 验收标准 |
|---|---|---|
| D1 | 设计 token（`theme.css`）+ 游戏色板 + 字体/数字排版 | 深浅两套；对比度 AA |
| D2 | 布局与导航（桌面侧栏 / 移动底部 tab） | 3 个断点无溢出 |
| D3 | Dashboard（游戏卡 + 即将结束 + 月卡 + 待办） | 首屏 < 1.5 s；四态齐全 |
| D4 | 活动日历（FullCalendar 月/周/列表 + 筛选 + 游戏色 + stale 角标） | 1000 事件不卡；筛选即时 |
| D5 | 条目详情抽屉（来源链接、原始时间、改状态） | 可直接完成/忽略/领奖 |
| D6 | 月卡管理（卡片 + 行内改到期日 + 续费 + 提醒开关） | 写操作乐观更新 + 回滚 |
| D7 | 个人待办 + 设置 | 设置项全部可持久化 |
| D8 | 响应式 + 深色 + 空态/错误态/加载态 | 手机真机/模拟器过一遍 |

### 批次 E — 部署与稳定性

| ID | 任务 | 验收标准 |
|---|---|---|
| E1 | Dockerfile（api: node20-alpine 多阶段；web: nginx） | 镜像 < 250 MB（api）/< 60 MB（web） |
| E2 | compose：内网、健康检查、资源限额、日志上限、只读根 | `docker compose up` 一条命令起 |
| E3 | 备份脚本 + 恢复演练 | 从 dump 恢复到可用 ≤ 30 min，数据条数 ≥ 90% |
| E4 | 监控与告警（供 Hermes 拉取）：`backlog.oldestDueAt`、`sync failStreak` | 故意断网 3 轮能触发告警条件 |
| E5 | 文档补全：deployment / operations / handover | 一个没参与过的人能照文档部署 |

### 批次 F — Hermes（M4 验收后）

| ID | 任务 | 验收标准 |
|---|---|---|
| F1 | `integrations/hermes/skills/gacha-center/SKILL.md` | Hermes 能按文档调通 6 个典型操作 |
| F2 | `daily-digest.sh`（cron `no_agent`） | 有事项输出简报、无事项静默（stdout 为空） |
| F3 | `due-reminder.sh`（cron `no_agent`，10 分钟一次） | 60 分钟压测内 0 重复、0 漏发 |
| F4 | `ops-watch.sh`（每小时） | 同步失败/积压超阈值时告警 |
| F5 | MCP 薄壳 `mcp/server.ts` | 自然语言 6 个典型指令全部命中 |

## 3. 排期与依赖图

```mermaid
flowchart LR
  A1 --> B1 --> B2 --> B3 --> B4
  A1 --> A2 --> A3
  C1 --> B2
  B4 --> C2 --> C3 --> C7
  C2 --> C4 & C5 & C6
  A1 --> D1 --> D2 --> D3 --> D4 --> D6 --> D7 --> D8
  C3 --> D3
  C4 --> D6
  C6 --> D3
  C7 --> E2
  D8 --> E2
  E2 --> E3 --> E4 --> E5 --> F1 --> F2 & F3 & F4 & F5
```

单人 + Agent 协作，**20–30 人日**（≈3–6 周，按每天 2–4 小时有效开发）。

## 4. 每批次的完成检查表

- [ ] 新增/修改的行为都有测试（后端 `node:test`、前端 Vitest）
- [ ] `pnpm typecheck && pnpm lint && pnpm test && pnpm build` 全绿
- [ ] 相关文档已更新（`docs/*`）
- [ ] `docs/handover.md` 增加本次变更与"下一步"
- [ ] 无凭据/临时产物入库
- [ ] 若涉及采集逻辑：`upsert.test.mjs` 用例已同步
- [ ] 若涉及 API：`openapi.json` diff 已 review

## 5. 风险对应的"前置动作"

| 风险 | 前置动作（在哪个批次做掉） |
|---|---|
| 上游解析器失效 | B4 里就接入 `source_health` + `failStreak`；E4 接告警 |
| MariaDB 权限/版本不匹配 | C1 先跑 `preflight`，不通过就停 |
| 时区错位 | B3 归一阶段统一"绝对时刻 + IANA tz"，C3 用实测三点时刻（上海/东京/UTC）做断言 |
| 提醒重复 | C6 用唯一键 + claim + ack 三件套，压测 60 分钟 |
| 依赖腐化 | 只锁 fastify/drizzle/vue 三个大件；升级人工决定 |
