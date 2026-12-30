# Gacha Center

个人游戏活动与月卡管理中心 —— 一个自托管的 Web 应用，把多款二次元手游的活动、卡池、版本维护与个人月卡到期日集中到一处，并通过版本化 REST API 交给自托管 Agent（如 Hermes）做每日简报与到期提醒。

- **面向单机个人自托管**：一个应用镜像、一个端口、一个 `/data` 数据卷，默认本地 **SQLite**（零数据库运维）。
- **开箱即用**：51 个官方游戏插件包（63 个区服、118 个来源）随镜像预装，首次打开即进入设置页。
- **数据不混用**：每个"游戏 × 区服"独立条目，来源带可信度与时间精度；源站失败只标 `stale`，**永不删除**已有排期。
- **MIT 许可**：本项目代码以 [MIT](LICENSE) 发布；公开版本使用**原创通用占位图**，详见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。

> 当前状态：Phase 1 · 单镜像 + SQLite 默认 + 插件化采集（官方插件随镜像预装）。验收证据见[文档](#文档)。

官方游戏插件独立维护于 [gacha-center-plugins](https://github.com/AsterZ99/gacha-center-plugins)。

## 它解决什么问题

- 某个活动快结束了却忘记领奖；
- 多款游戏同时更新，日程散落在不同客户端/官网/社区日历；
- 月卡不知何时到期，忘记续费；
- 已完成的活动还在反复提醒；
- 想一眼看到"未来一周哪些事值得优先做"。

## 设计要点

| 关注点 | 做法 |
|---|---|
| 游戏覆盖 | 复用 MIT 的 [`gacha-calendar-core`](https://github.com/EastMG/dsh-gacha-calendar)（61 款游戏引擎、零依赖），游戏支持由官方插件声明，不把游戏写死在核心 |
| 区服隔离 | 每个"游戏 × 区服"独立条目（`ba-cn` / `ba-jp` / `ba-global` …），数据**不混用** |
| 数据身份 | 稳定四元组 ID 优先；无稳定 ID 时严格匹配窗口，其余进待核对（位置型 key 不可作主键） |
| 失败处理 | 源站失败只标 `stale`，**永不删除**已有排期 |
| 个人数据 | 公开排期与个人进度/月卡**分表**，刷新不覆盖个人记录 |
| 提醒幂等 | `UNIQUE(target, stage, channel)` + claim 租约 + ack 回执 |
| 与 Agent 解耦 | 版本化 REST + OpenAPI + 只读运维接口；Agent 只投递，不做判断 |
| 数据库 | 默认 **SQLite**（单文件，`/data/gacha.sqlite`）；已有 MariaDB 可继续沿用同一镜像连接外部库 |

## 目录

```text
gacha-center/
├── apps/
│   ├── server/      # Fastify：健康/日历/个人数据/提醒/运维 + OpenAPI
│   └── web/         # Vue 3 + Vite + Tailwind 4 + FullCalendar 7：总览/日历三视图/待办/月卡/游戏详情/设置
├── packages/
│   ├── calendar-adapter/  # core 适配：transport / 身份与写入决策 / sync 编排
│   ├── database/          # 仓库层（SQLite + MariaDB）、迁移、preflight、备份恢复
│   ├── plugin-registry/   # 插件注册表 / 采集运行时 / 目录与来源开关
│   ├── plugin-sdk/        # 插件契约与采集器接口（可独立安装）
│   └── shared/            # zod schema 单一真源（API DTO / OpenAPI / 前端类型）
├── integrations/    # Hermes 集成（Skill / MCP / 无 LLM 脚本）
├── vendor/          # 官方插件包 tarball（随镜像预装）
├── poc/             # Phase 0 的可复现验证（core 运行器 / DDL / API 契约）
├── deploy/          # Docker Compose / Dockerfile / nginx / 备份恢复脚本
├── docs/            # 需求、架构、数据源、数据库、API、部署、运维、交接
├── AGENTS.md        # 编程 Agent 的工作规范
└── README.md
```

## 快速安装（SQLite，默认）

全新自托管推荐一条命令安装：一个应用容器 + 本地 SQLite（`/data/gacha.sqlite`），无需外部数据库。

```bash
git clone https://github.com/AsterZ99/gacha-center.git
cd gacha-center

# 使用公开预构建镜像（推荐，amd64 / arm64）
APP_IMAGE=ghcr.io/asterz99/gacha-center:0.1.0-phase1 \
  docker compose -f deploy/compose.quick.yaml up -d --no-build --pull always

# 或从源码构建：APP_IMAGE=gacha-center/app:local docker compose -f deploy/compose.quick.yaml up -d --build
```

浏览器打开 `http://<部署机 IP>:8080` → 自动进入首次设置页（`/setup`）。首次设置口令来自
`docker compose -f deploy/compose.quick.yaml logs app`（或 `exec app cat /data/setup-token`），
用它创建 Web 控制台与外部 Agent 的 token。

详见 [docs/quickstart.md](docs/quickstart.md)：首次设置、**自定义游戏主题素材（数据卷覆盖 `/data/plugin-assets/`）**、
备份恢复、升级回滚、常见问题。

### 自定义游戏主题图（不进 Git）

公开版本随插件包预装原创通用占位图。想换成自己有权使用的图片，**不要改代码或提交进仓库**，
放到数据卷 `/data/plugin-assets/<pluginId>/game-icons/<gameId>.png` 或 `game-themes/<gameId>.jpg`
即可按同名覆盖（使用相同 URL，无需改主题配置）；缺失/损坏自动回退占位图。详见 [docs/quickstart.md](docs/quickstart.md#自定义游戏主题素材可选数据卷覆盖)。

## 快速开始 · Docker（外部 MariaDB，已有部署）

同一应用镜像也可连接外部 MariaDB：

```bash
cp deploy/.env.example deploy/.env
cp deploy/.env.api.example deploy/.env.api
cp deploy/.env.migrate.example deploy/.env.migrate
chmod 600 deploy/.env deploy/.env.api deploy/.env.migrate   # 填外部 MariaDB 凭据（按角色隔离）
docker compose -f deploy/compose.yaml build
docker compose -f deploy/compose.yaml --profile tools run --rm migrate
docker compose -f deploy/compose.yaml up -d
docker compose -f deploy/compose.yaml exec -T api node apps/server/scripts/token.ts create \
  --name web --scopes read,write,reminders,admin
# 浏览器打开 http://<部署机 IP>:8080 → 设置页粘贴 token
```

详见 [docs/deployment.md](docs/deployment.md)（镜像发布、升级/回滚/备份恢复）。

## 本地开发（Node 26，无需数据库）

```bash
pnpm install                                    # Node 26 + pnpm（版本见 package.json 的 packageManager）
# 本地默认 SQLite：直接跑服务，数据落在 DATA_DIR（默认 ./_local）
DATA_DIR=./_local node apps/server/src/index.ts # API :8787（首次自动创建 SQLite 并迁移）
pnpm sync                                       # 手动跑一轮采集（等价的容器入口见 docs/deployment.md）
pnpm token create --name local --scopes read,write,reminders,admin
cd apps/web && pnpm dev                         # Web :5173（代理 /api → :8787）

pnpm test && pnpm lint && pnpm typecheck && pnpm build   # 全量门禁
node scripts/gate-local.mjs                     # 单进程依次跑全部测试（沙箱/无多进程环境用）
```

需要 MariaDB 时显式配置 `GC_DB_BACKEND=mariadb` + `GC_DEV_DB_*`（模板见 `.env.example`），连接失败会直接报错，不会静默回退到 SQLite。详见 [docs/deployment.md](docs/deployment.md)。

## 镜像发布与构建

- **应用镜像**：[`deploy/app.Dockerfile`](deploy/app.Dockerfile)（前端构建 + 运行时同镜像，多阶段；默认目标架构 amd64/arm64）。
- **本地构建**：`docker build -f deploy/app.Dockerfile -t gacha-center/app:local .`
- **多架构构建 + 本地冒烟**：`bash deploy/build-release.sh`
- **发布工作流**：仓库内 [.github/workflows/publish.yml](.github/workflows/publish.yml) 在打 tag 或手动 `workflow_dispatch` 时构建并推送 `ghcr.io/<owner>/gacha-center:<tag>`（不自动推送、不改版本号由人工触发）；详见 [docs/deployment.md](docs/deployment.md#镜像发布ghcr--可选手动)。

## 文档

| 文档 | 内容 |
|---|---|
| [docs/quickstart.md](docs/quickstart.md) | 快速安装（SQLite 默认）、首次设置、自定义素材、备份恢复、升级 |
| [docs/deployment.md](docs/deployment.md) | 部署总览、镜像发布（GHCR）、外部 MariaDB、备份恢复、升级回滚 |
| [docs/architecture.md](docs/architecture.md) | 系统架构、模块边界、数据流、技术选型理由 |
| [docs/api.md](docs/api.md) | API 契约（OpenAPI 生成、幂等语义、鉴权 scope） |
| [docs/data-sources.md](docs/data-sources.md) | 数据来源与兼容性矩阵、已知缺口、补源方案 |
| [docs/database.md](docs/database.md) | 表设计、SQLite/MariaDB 迁移、幂等算法、备份恢复 |
| [docs/plugins.md](docs/plugins.md) | 官方插件目录、来源开关、主题与配置 |
| [docs/plugin-sdk.md](docs/plugin-sdk.md) | 插件 SDK 契约、外部插件开发、资源约定 |
| [docs/operations.md](docs/operations.md) | 监控、故障处理、备份与恢复 |
| [docs/hermes-integration.md](docs/hermes-integration.md) | Hermes 接入方案（简报/提醒/自然语言/运维） |
| [docs/hermes-quickstart.md](docs/hermes-quickstart.md) | Hermes 快速接入 |
| [docs/decisions.md](docs/decisions.md) | 第一批决策（ADR-001~010） |
| [docs/decisions-round2.md](docs/decisions-round2.md) | 第二批决策（ADR-011~017） |
| [docs/upgrade-rehearsal.md](docs/upgrade-rehearsal.md) | 升级与回滚演练记录（隔离 MariaDB） |
| [docs/handover.md](docs/handover.md) | 当前状态、已知问题、下一步 |
| [docs/references.md](docs/references.md) | 参考开源项目与**许可证结论** |
| [docs/roadmap.md](docs/roadmap.md)、[docs/backlog.md](docs/backlog.md)、[docs/requirements.md](docs/requirements.md) | 里程碑、任务台账、需求总账 |
| [docs/m1-acceptance.md](docs/m1-acceptance.md) ~ [docs/m5-acceptance.md](docs/m5-acceptance.md)、[docs/p7-acceptance.md](docs/p7-acceptance.md) | 各里程碑验收记录 |
| [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) | 第三方声明与许可证结论 |
| [SECURITY.md](SECURITY.md)、[CONTRIBUTING.md](CONTRIBUTING.md) | 安全披露、参与贡献 |
| [AGENTS.md](AGENTS.md) | 编程 Agent 的工作规范（门禁、文档纪律、边界） |

## 许可证

本项目采用 **MIT**（见 [LICENSE](LICENSE)，版权主体为 Gacha Center contributors）。
第三方依赖与公开素材声明见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)：
`gacha-calendar-core` 为 MIT（Copyright (c) 2026 EastMG）；官方插件包为 MIT；
公开版本的游戏图标/背景为本项目原创通用占位图，可在本地数据卷按授权自行替换。

## 安全与隐私

- 不采集游戏账号密码，不绕过任何官方登录机制；
- 不保存 Cookie / 凭据；API 只存 token 的 sha256；
- 前端与 Agent **不直连数据库**，只走受控 API；
- 个人数据（月卡/进度）与公开数据分表，备份策略分开；
- 安全披露方式见 [SECURITY.md](SECURITY.md)。
