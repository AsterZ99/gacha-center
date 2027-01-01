# 交接说明（Handover）

> 目标：**没参与过的人（或外部 Agent）读完本文 + `README.md` + `docs/operations.md`，就能接管这个系统**。
> 本页是面向公开版本的简洁交接；逐里程碑的验收证据见 `docs/m*-acceptance.md`、`docs/p7-acceptance.md`。

## 当前状态

- 阶段：Phase 1。**单镜像**（Fastify 同源提供前端 + API）、**默认 SQLite**（`/data/gacha.sqlite`）、插件化采集；
  51 个官方游戏插件包（63 个区服、118 个来源）随镜像预装。
- 数据：公开排期与个人数据（进度/月卡/偏好）分表；采集失败只标 `stale`，不删已有排期。
- 提醒：物化（默认 7/3/1 天与 3d/1d/6h 偏移）→ `/reminders/due`（120s claim 租约）→ ack（必须 `providerMsgId`）；
  实际渠道投递由外部 Agent（如 Hermes）负责，本应用只维护队列。
- 鉴权：Bearer token（服务端只存 sha256）+ scope（`read`/`write`/`reminders`/`review`/`admin`）；
  首次设置由一次性口令保护，完成后入口关闭。
- 部署：本机隔离环境已完成单镜像构建、SQLite 就绪、真实 MariaDB 升级/回滚演练；
  正式部署由使用者按 [deployment.md](deployment.md) 与 [quickstart.md](quickstart.md) 执行。

## 公开发行准备

- 核心与官方插件各维护一个代码仓库。51 个插件的业务声明与采集逻辑统一维护，公开包携带程序生成的 102 项通用主题图片及 MIT 许可证。
- 自用主题使用持久数据目录 `plugin-assets/<pluginId>/game-icons/` 和 `game-themes/` 覆盖同名包内资源。应用、插件版本及构建流程完全共用。缺少覆盖时自动使用包内占位图；覆盖文件不进入源码、插件包或镜像。
- 已验证核心 758 项测试、MCP 8 项测试、插件 78 项测试，冻结安装、类型检查、lint、生产构建以及 102 项同名本机素材覆盖通过。公开发布应使用经过脱敏的独立初始提交；旧私有历史不随发行公开。
- 已在隔离 SQLite 卷上演练从旧镜像切换到公开镜像并挂载本机素材：原有 token、关注偏好、月卡及原插画均保留；同一镜像的默认资源为公开占位图。初次从旧开发工作区切换到这批同版本但内容变更的 tarball 时应干净安装依赖，避免包管理器复用旧的本地安装副本。
- 镜像发布工作流先执行完整核心质量门禁，再由维护者主动触发多架构发布。当前仅完成本地公开候选准备，实际发布及 arm64 构建验收待目标仓库执行。

## 已完成的可验证产物

| 产物 | 位置 | 复现 |
|---|---|---|
| core 独立运行（61 条目 / 真实数据） | `poc/core-runner/` | `node run.mjs refresh --ids ...` |
| 故障隔离（stale 不丢数据） | 同上，`--break` | `node run.mjs refresh --ids ... --break` |
| MariaDB DDL（45 条，真源） | `packages/database/migrations/` | `pnpm --filter @gacha-center/database db:gen` |
| 排期 upsert 算法 + 测试 | `packages/calendar-adapter/src/upsert.ts` | `node scripts/gate-local.mjs` |
| 迁移/preflight + 测试 | `packages/database/src/{migrate,preflight}.ts` | `node scripts/gate-local.mjs` |
| 真库约束验收 | `packages/database/scripts/verify-db.mjs` | `db:verify` |
| API + OpenAPI | `apps/server`（`apps/server/openapi.json`） | `pnpm --filter @gacha-center/server openapi` |
| 插件资源与主题 | `vendor/official-plugins/*.tgz`、`/api/v1/plugin-assets` | `node scripts/gate-local.mjs` |
| 升级/回滚演练 | `docs/upgrade-rehearsal.md` | 见该页「复现方式」 |

> 运行时会产出采集结果与请求日志到 `poc/core-runner/out/`（不入库、不随仓库分发）。
> 参考项目许可证判定与复核命令见 [references.md](references.md)；Hermes 事实以官方文档为准（调研存档不分发）。

## 关键决策与理由（新接手必读）

1. **复用 `gacha-calendar-core`（MIT）而不是自写解析器** —— 多款覆盖、零依赖、可在纯 Node 跑。
2. **Node/TS 而不是 Python** —— 进程内复用 core；Python 只作反爬旁路的备选。
3. **数据库默认 SQLite，MariaDB 可选** —— 单机自托管零运维；已有 MariaDB 复用同一镜像连接外部库。
4. **位置型 key 绝不能当主键** —— 用稳定身份/内容指纹 + 严格匹配（测试钉住，见 AGENTS §3 与 decisions ADR-004）。
5. **公开数据与个人数据分表** —— 刷新不覆盖进度，靠表边界而不是代码自觉。
6. **游戏支持插件化** —— 核心只依赖 SDK 契约；官方插件随镜像预装，来源开关/主题由插件声明。

## 已知问题 / 待办

| # | 问题 | 影响 | 下一步 |
|---|---|---|---|
| K1 | ARM64 镜像未验证 | 仅在 amd64 上实测过构建/启动 | 有 arm64 builder 或注册 qemu 后补验（`deploy/build-release.sh`） |
| K2 | 个别源站改版会临时失效 | 该游戏对应侧 `down`/`nomatch`，旧数据保留标 stale | 升级 core/插件、切备选源（operations §3.4） |
| K3 | 单镜像内无 `token.ts` 之外的运维 CLI | 部分令牌操作用脚本 | 用 `apps/server/scripts/*` 或环境注入 |
| K4 | 备份定时任务未内置 | 需宿主 cron/systemd | 按 operations §4 配置 |
| K5 | 上游解析器随源站改版失效 | 长期风险 | `source_health` + 升级依赖 |
| K6 | 「待核对」事件无独立确认/驳回 API（TD-4） | 已有 `needs_review=1` 行不会随采集自动转正 | 候选确认已改为清除目标的 `needs_review`；存量待核对行需人工修正或等待专门审核接口 |

## 2026-12-31 线上审核修复

- `plugin-hsr 0.1.0-phase1f`：BWiki 活动保留「类型」；「X.Y版本更新后」严格按官方更新公告的「维护开始 + 预计时长」推算（4.8：06:00 + 5h≈11:00，`inferred`），不再回退固定 10:00；官方接口整体失败仍整侧 down，单个版本缺锚点只跳过该版本。核心存量对账仅在结束时间完全一致，或两侧原始文本带同一版本标签时才纠正年份；缺开始时间与类型迁移同时发生且有版本证据时可补齐并转正，原身份歧义保持待核对。
- `plugin-azur-lane 0.1.0-phase1g`：`hl:gacha` 声明 `dateOnly: true`，回退卡池不再标 `exact`；`hl:event` 聚合近 120 天维护公告并支持「开放时间」关键词（如信标·META）；同名活动起止不同/同起点不同终点均保留并进入核对，已有长窗口不被较短窗口覆盖；最新公告失败/5xx/网络失败整侧 down，非最新历史公告 404/410 通过结构化错误码跳过（含生产 transport）；仅开始日期保留 `unknown` 排期。
- 后端：人工确认过的精确同窗口事件持续保持确认；已有长窗口不被单独出现的短窗口覆盖；候选创建/确认全链路兼容 `event↔version` 类型迁移（含无目标候选去重）。
- `plugin-bstar 0.1.0-phase1f`（已在公共分支 / PR #62）：GAGETHER 只解析 `document-dates` 活动窗口；线上仍为 `phase1e` 时会出现 `刃鸣`/`祖灵` 起始时间错位。
- 后端：候选确认（confirm）现在会同时清除目标的 `needs_review`；`inferConfidenceFromRaw` 支持 ` - ` / `–` / `—` / `至` 分隔的区间，避免把蓝色星原官方卡池的结束端点误标 `inferred`。

## 回滚方式

| 场景 | 回滚 |
|---|---|
| PoC 实验搞坏 | `poc/` 可整体删除，无外部影响（不连库） |
| 数据库迁移失败 | 用迁移前 dump/备份恢复（operations §5）；迁移须有 `down` |
| 镜像升级失败 | 回退 `APP_IMAGE`（或 `API_IMAGE`/`WEB_IMAGE`）到上一 tag；数据在 `/data` 卷或外部库未受影响 |
| 跨 schema 升级 | 先确认旧镜像与迁移后 schema 兼容；不兼容则用恢复前备份（quickstart「回滚」/upgrade-rehearsal §9） |

## 下一步

1. ARM64 构建与启动补验；镜像产物化瘦身。
2. Hermes 真实投递闭环（简报端点、ack 对账）在目标环境联调。
3. 缺口补源与来源健康告警通道完善。
4. 插件市场/第三方插件隔离执行另行设计（当前范围外）。

## 交给外部 Agent 的「最小必要信息」

- 能力发现：`GET /api/v1/capabilities` → 端点与 scope；配置见 [hermes-quickstart.md](hermes-quickstart.md)
- 健康：`GET /health/detailed`、`GET /api/v1/ops/sync-status`、`GET /api/v1/ops/reminders/backlog`
- 提醒：`GET /api/v1/reminders/due` + `POST /{id}/ack`（必须带 `claimToken` + `providerMsgId`）
- 简报：`node scripts/daily-digest.ts`（只读 `/events`、`/todos`、`/subscriptions`、`/ops/alerts`）
- 运维手册：[operations.md](operations.md)（健康判据 + 故障处置）
- 边界：**不要**直连数据库；**不要**自行采集/伪造游戏数据；**不要**代管外部 IM 渠道凭据。
