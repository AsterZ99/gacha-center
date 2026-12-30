# 部署（Docker Compose · 局域网）

> 状态：M4 已在本机 Docker 验收（`http://192.0.2.20:8080`）；生产部署由使用者按本文执行。
> 范围：web（静态 + 同源 `/api`）+ api（Fastify，node:26 直跑 TS）+ **外部 MariaDB**；公网反代由使用者负责。
> 数据库版本基线：**MariaDB 13.0.2**（与部署主机实际运行版本一致；迁移/备份/恢复均在该版本复验）。

## 1. 文件与拓扑

```text
deploy/
├── compose.yaml          # api + web + migrate（tools profile）；read_only/资源限额/就绪探针
├── api.Dockerfile        # node:26-alpine；pnpm prod install；直接运行 TS
├── web.Dockerfile        # Vite 构建 → nginx:alpine（静态 + /api /health/ 同源代理）
├── nginx.conf
├── backup.sh / restore.sh / smoke.sh   # 备份/恢复/RTO 冒烟（失败非 0）
├── .env.example          # 公共（端口/调度/镜像标签）
├── .env.api.example      # API 角色：只有应用账号
└── .env.migrate.example  # 迁移角色：只有迁移账号
```

```text
浏览器 → web:80（宿主 8080）─┬─ 静态文件
                              └─ /api、/health、/health/ready、/openapi.json → api:8787
api → 外部 MariaDB：gc_app（DML）/ gc_migrate（迁移 DDL）
```

- **按角色隔离环境变量**：api 只加载 `.env.api`（应用账号），migrate 只加载 `.env.migrate`（迁移账号）；
  `GC_EXPECTED_DB_NAME` 由各自 env 文件独立提供，compose **不覆盖**（连接自检不会被目标库名绕过）。
- api 不发布宿主端口；web 发布 `${WEB_PORT:-8080}:80`。
- 本 stack **不启动 MariaDB**，复用现有实例（ADR-015 账号分离仍适用）。

### 1.1 数据库后端选择（`GC_DB_BACKEND`，显式优先、缺项 fail-fast）

服务端只有两种数据路径：**外部 MariaDB** 或 **本地 SQLite**（`DATA_DIR/gacha.sqlite`）。选择规则（`resolveDatabaseBackendConfig`）：

| 环境 | 结果 |
|---|---|
| `GC_DB_BACKEND=mariadb` | 必须提供完整 MariaDB 连接；缺项 → 启动失败（`database_config_incomplete`），**不创建/不打开 SQLite** |
| `GC_DB_BACKEND=sqlite` | 使用 SQLite；若同时存在任何 MariaDB 变量 → 启动失败（`database_backend_conflict`） |
| 未设置 `GC_DB_BACKEND`，但存在**任何** MariaDB 变量（`DATABASE_URL`、`MIGRATION_DATABASE_URL`、`GC_EXPECTED_DB_NAME`、任意 `GC_DEV_DB_*`） | 视为选择 MariaDB 并校验完整性；缺项 → 启动失败（不再回退 SQLite） |
| 未设置 `GC_DB_BACKEND`，且没有任何 MariaDB 变量 | SQLite（仅此情形自动选 SQLite） |
| `GC_DB_BACKEND` 取其它值 | 启动失败（`database_backend_invalid`） |

- 完整 MariaDB 连接 = `DATABASE_URL` 非空，或 `GC_DEV_DB_HOST` + `GC_DEV_DB_NAME` + `GC_DEV_DB_APP_USER` + `GC_DEV_DB_APP_PASSWORD` 全部非空。
- 启动失败时进程 `exit 1`，日志只打印错误码与**缺失的变量名**（绝不打印值/密码/连接串）。
  `deploy/compose.yaml`、`deploy/compose.single.yaml` 的 api/app 服务已注入 `GC_DB_BACKEND: "${GC_DB_BACKEND:-mariadb}"`；
  `deploy/.env.single.example`、`deploy/.env.api.example`、`deploy/rehearsal/mariadb.env.example` 也写明 `GC_DB_BACKEND=mariadb`。
- 快速安装（`deploy/compose.quick.yaml`）完全不配置 MariaDB 变量，因此无需设置 `GC_DB_BACKEND`（`compose.quick.env.example` 中该行可选且默认注释）。
- 迁移 CLI（`packages/database/src/migrate.ts`）只走 MariaDB，不受本选择影响；未来若要 MariaDB→SQLite 迁移，必须显式执行迁移
  命令，**不提供启动时自动切换数据路径**（ADR-019）。

## 2. 前置条件

| 项 | 要求 |
|---|---|
| Docker | 24+，Compose v2（本机 29.7 / compose 5.5 已验证） |
| 外部 MariaDB | **13.0.2**（与部署主机一致）；已建库 + 两个账号（app 仅 DML / migrate 含 DDL） |
| 网络 | api 容器可访问 MariaDB 3306；浏览器可访问宿主 8080 |
| 凭据 | 只放 `.env*`（chmod 600），绝不入库/入日志 |

## 3. 首次部署

```bash
cd gacha-center

# 1) 三个 env（互不包含对方角色凭据）
cp deploy/.env.example deploy/.env
cp deploy/.env.api.example deploy/.env.api
cp deploy/.env.migrate.example deploy/.env.migrate
chmod 600 deploy/.env deploy/.env.api deploy/.env.migrate
$EDITOR deploy/.env.api deploy/.env.migrate     # 填 DB host/库名/对应账号

# 2) 构建
docker compose -f deploy/compose.yaml build

# 3) 迁移（一次性；重复执行 no-op；preflight 校验库名/字符集）
docker compose -f deploy/compose.yaml --profile tools run --rm migrate

# 4) 启动（api 先通过 /health/ready 才会启动 web）
docker compose -f deploy/compose.yaml up -d
docker compose -f deploy/compose.yaml ps      # 两个服务均 healthy

# 5) 创建 Web token（明文仅显示一次）
docker compose -f deploy/compose.yaml exec -T api \
  node apps/server/scripts/token.ts create --name web --scopes read,write,reminders,admin
```

浏览器打开 `http://<部署机局域网 IP>:8080` → 设置页粘贴 token。设置页的「复制 token」也支持通过局域网 HTTP 访问。若浏览器阻止自动复制，页面会选中令牌供手动复制。

## 4. 日常运维

```bash
# 健康（进程 vs 就绪要分开看）
curl -fsS http://127.0.0.1:${WEB_PORT:-8080}/health         # 200 = 进程活着（不查库）
curl -fsS http://127.0.0.1:${WEB_PORT:-8080}/health/ready   # 200 ready/ok；503 = DB 不可用
# 最坏响应约 3s（取连接 1.5s + 查询 1.5s）；Compose 探针 timeout=5s

# 日志/状态
docker compose -f deploy/compose.yaml logs -f --tail=100 api web
docker compose -f deploy/compose.yaml ps
docker compose -f deploy/compose.yaml restart

# 手动采集（调度关闭时）
docker compose -f deploy/compose.yaml exec -T api node apps/server/scripts/sync-once.ts
```

采集范围：设置页可选「全部」（默认，沿用 `SYNC_TARGET_IDS`；未配置则全部目录）或「仅关注」（每轮读取服务端已保存的关注区服，为空则本轮跳过，不回退全量）。`SYNC_TARGET_IDS` 只约束「全部」模式；「仅关注」允许采集新增关注、但不在该名单内的目录区服。

调度（`deploy/.env`）：

```ini
ENABLE_SYNC_SCHEDULER=1
SYNC_INTERVAL_MINUTES=20     # 服务端校验：非法/Infinity 回退 20，<15 钳制 15，>1440 钳制 1440
ALERT_MAX_AGE_HOURS=2        # /ops/alerts 只告警最近 2h 内仍在检查的源；停止检查的旧行不刷屏
# 缺省 = core 全部 61 个已配置条目；要按区服限流，必须写在这里（Compose 会传入容器）
# SYNC_TARGET_IDS=genshin,hsr,zzz,wuwa,hl,nte,ba-cn
# 显式配置但解析为空（如 SYNC_TARGET_IDS=,）会启动失败，不会回退全量
```

> 全量验收：默认 61 条目、274 请求、约 75 s；`--ids hsr` 单区服验收 590ms；断源时旧排期保留并置 stale。
>
> CLI 也支持 `--ids hsr,zzz` 或 `--ids=hsr,zzz`；显式空值会报错。
>
> `SYNC_TARGET_IDS` 只认 `deploy/.env`（由 `deploy/compose.yaml` 注入 API 容器）；在启动命令前临时 `SYNC_TARGET_IDS=... docker compose ...` 不会传入容器。修改后需 `docker compose up -d --force-recreate api`。

## 5. 升级与回滚（镜像标签）

`deploy/.env` 中：

```ini
API_IMAGE=gacha-center/api:local
WEB_IMAGE=gacha-center/web:local
```

升级：

```bash
git pull
docker compose -f deploy/compose.yaml build
docker compose -f deploy/compose.yaml --profile tools run --rm migrate
docker compose -f deploy/compose.yaml up -d
```

回滚（**不要**用 `:local` 覆盖后回滚；先保留旧镜像 tag）：

```bash
# 发布前给当前镜像打版本标签（例如 commit sha）
docker tag gacha-center/api:local gacha-center/api:20261124-a2a7323
docker tag gacha-center/web:local gacha-center/web:20261124-a2a7323
# 回滚时改 .env 并重建容器
API_IMAGE=gacha-center/api:20261124-a2a7323 WEB_IMAGE=gacha-center/web:20261124-a2a7323 \
  docker compose -f deploy/compose.yaml up -d --no-build
```

迁移只向前；回滚数据库结构前先备份并人工评估。

## 6. 备份与恢复（脚本化，失败必报错）

### 6.1 备份

```bash
set -a; . deploy/.env.migrate; set +a
MYSQL_PWD="$GC_DEV_DB_MIGRATE_PASSWORD" MARIADB_CLIENT_IMAGE=mariadb:13.0.2 \
  ./deploy/backup.sh backups/gacha-$(date +%F-%H%M).sql.gz
```

- 失败（账号错误/网络/输出空/gzip 损坏）→ **非 0 退出并清理临时文件**，绝不留下可解压但无内容的假备份；
- dump **不带 `--databases`**（不含 `CREATE DATABASE`/`USE`），恢复只能写入显式目标库；
- 默认 `--skip-routines --skip-triggers`（本项目无存储过程；旧版升级库的 `mysql.proc` 元数据不一致会让 `--routines` 失败）。

### 6.2 恢复（默认拒绝覆盖非空库、拒绝旧格式备份）

```bash
# 停止写入；准备一个**空**目标库（脚本会创建/校验）
docker compose -f deploy/compose.yaml stop api
set -a; . deploy/.env.migrate; set +a
MYSQL_PWD="$GC_DEV_DB_MIGRATE_PASSWORD" MARIADB_CLIENT_IMAGE=mariadb:13.0.2 \
  ./deploy/restore.sh backups/gacha-XXXX.sql.gz gacha_center_restore
```

脚本在导入前强制校验：

1. 目标库名仅 `[A-Za-z0-9_]`；
2. 备份不得含 `USE`/`CREATE DATABASE`（旧格式一律 **exit 3**，避免写回原库）；
3. 目标库必须为空（已有表 → **exit 4**；仅隔离/废弃库可追加 `--allow-nonempty` 显式覆盖）。

**切换应用到恢复库并验证真的连上**（必须重建容器；`compose start` 不会重新读取 env）：

```bash
# .env.api 必须**同时**改两个库名（只改连接名会被 preflight 拒绝，exit 1）：
#   GC_DEV_DB_NAME=gacha_center_restore
#   GC_EXPECTED_DB_NAME=gacha_center_restore     ← 必须与上一行一致
# 并给应用账号授予恢复库 DML（否则 API 查询 500）：
#   GRANT SELECT,INSERT,UPDATE,DELETE ON gacha_center_restore.* TO 'gacha_center_app'@'%';
docker compose -f deploy/compose.yaml up -d --force-recreate api   # start 不会重读 env
TOKEN='粘贴 web token'
./deploy/smoke.sh http://127.0.0.1:8080 "$TOKEN"
# 证据：恢复库若加过标记（例如某条事件 title 前缀 [RESTORE]），用鉴权 API 能看到标记；
# 原库不会被恢复脚本写入（脚本只连目标库）。
```

> **只改 `GC_DEV_DB_NAME` 会启动失败**：preflight 比对 `GC_EXPECTED_DB_NAME`，退出码 1、
> 日志 `当前库名 "…"，期望 "…"`。两个名字必须成对修改；改完必须 `--force-recreate`。

**恢复账号权限**（目标库）：`SELECT/INSERT/UPDATE/DELETE/CREATE/DROP/ALTER/INDEX/REFERENCES/LOCK TABLES`
（导入 DDL 需要；若用旧格式备份还会需要更多权限，但旧格式已被脚本拒绝）。

- **RTO 定义**：`restore.sh` 开始 → `smoke.sh` 全部通过（`/health/ready` + 鉴权 `/health/detailed` + `/api/v1/events`）。
- 本机手册式演练（MariaDB **13.0.2**，含错误配置拒绝 + 双库名/授权 + API 重建 + 恢复库标记验证）：**≈3.5s**（小库）。
- RPO ≤ 24h、RTO ≤ 30min（目标）。

## 7. 生产部署（自托管主机，人工执行）

> 推荐先用「快速安装（SQLite）」跑通（见 [quickstart.md](quickstart.md)）；需要复用现有 MariaDB 时按本节。

1. 把仓库/`deploy` 放到部署机的 Compose 目录（任意路径，如 `~/gacha-center`）；
2. 按 §3 创建三个 env，`GC_DEV_DB_HOST` 填你的数据库地址；
3. 构建（`docker compose build`）或用预构建镜像（`docker compose pull`，镜像见 [镜像发布](#镜像发布ghcr--可选手动)）；
4. 迁移 → 启动 → 建 token；浏览器访问 `http://<部署机-IP>:8080`；
5. 公网只反代 web 端口，**不要**暴露内部 api 端口；建议放在 TLS 反向代理后。

## 8. 安全与边界

- 按角色隔离 env：api 无迁移凭据；migrate 无应用凭据；`GC_EXPECTED_DB_NAME` 独立校验；
- 容器 `read_only: true` + tmpfs（api `/tmp /run`、web nginx cache/run/tmp）；内存/CPU 限额见 compose；
- token 只存 sha256，明文仅创建时输出一次；
- 采集频率 ≥15 分钟（服务端强制校验）；日志不打印库名/主机/密码。

## 9. 已知限制（验收台账）

| 项 | 状态 |
|---|---|
| **连续三轮断源触发告警** | ❌ 未实现（阈值已在 `operations.md` 定义，缺告警通道/演练；M5 前补） |
| 备份定时任务 | 未安装（命令已脚本化，需宿主 cron/systemd timer） |
| 镜像瘦身 | api 528 MB（TS 直跑）；M5 前可产物化 |
| 公网反代 | 不在仓库范围；只反代 web |

## 单镜像部署（外部 MariaDB）

> D1 交付：一个应用镜像（`deploy/app.Dockerfile`）同时提供**构建后的 Vue 前端（同源 SPA）**与**现有 Fastify API**。
> 只有一个对外端口（容器 `8787`），持久数据挂到 `/data`；数据库仍为外部 MariaDB。
> 与 §1 的双镜像（web/nginx + api）并存，作为**过渡入口**，部署主机升级验收后双镜像退役（ADR-018）。

拓扑：

```text
浏览器 → app:8787（宿主 APP_PORT）─┬─ /api、/health、/openapi.json（Fastify 现有路由）
                                   └─ 其余路径 → 静态产物 + SPA 回退 index.html
app → 外部 MariaDB：gc_app（DML）；迁移用同镜像一次性命令（gc_migrate）
```

- Fastify 通过 `WEB_DIST_PATH` 指到构建产物目录，`/api`、`/health`、`/openapi.json`、`/docs` 前缀**不拦截**；
  `/assets/*` 带 `Cache-Control: public, max-age=31536000, immutable`，入口 `index.html` 为 `no-cache`。

### 1) 构建

```bash
cd gacha-center
docker compose -f deploy/compose.single.yaml build
# 或只构建镜像：
docker build -f deploy/app.Dockerfile -t gacha-center/app:local .
```

### 2) 初始化环境

```bash
cp deploy/.env.single.example deploy/.env
chmod 600 deploy/.env
$EDITOR deploy/.env      # 填外部 MariaDB 连接、GC_EXPECTED_DB_NAME、APP_PORT、调度开关
# 可选：把 DB 凭据拆到 deploy/.env.api（compose.single.yaml 也会读取）
```

迁移角色仍需 `deploy/.env.migrate`（只有迁移账号）：

```bash
cp deploy/.env.migrate.example deploy/.env.migrate
chmod 600 deploy/.env.migrate
$EDITOR deploy/.env.migrate
```

### 3) 跑迁移（一次性）

```bash
docker compose -f deploy/compose.single.yaml --profile tools run --rm migrate
# 等价：同镜像执行 node packages/database/src/migrate.ts up（preflight 校验目标库名/字符集）
```

### 4) 启动

```bash
docker compose -f deploy/compose.single.yaml up -d
# 就绪探针打 /health/ready（数据库断开 → unhealthy）；
# 采集状态与（后续）SQLite 落在命名卷 app-data 的 /data 下（CORE_STATE_PATH=/data/core-state.json）。
```

### 5) 访问

```bash
# 浏览器访问（默认 8080，可在 .env 里改 APP_PORT）：
#   http://<宿主-IP>:8080/          → 前端
#   http://<宿主-IP>:8080/api/v1/capabilities → API
# 建 token 后可用 smoke.sh 冒烟：
TOKEN='粘贴 token'
./deploy/smoke.sh "http://127.0.0.1:${APP_PORT:-8080}" "$TOKEN"
```

### 6) 回滚要点

- **镜像回退**：把 `deploy/.env` 的 `APP_IMAGE` 改成上一个可用标签，`docker compose -f deploy/compose.single.yaml up -d` 重建。
- **涉及数据库迁移的发行版**：先确认旧镜像与迁移后 schema 兼容；不兼容则用 §6 的 `backup.sh`/`restore.sh` 恢复到备份点。
- **切回双镜像过渡入口**：停掉单个 `app`（`docker compose -f deploy/compose.single.yaml down`），改回 `deploy/compose.yaml` 的 `api`+`web`，**避免两个调度器同时运行**（`ENABLE_SYNC_SCHEDULER`）。
- **持久卷**：`app-data` 卷保留 `/data`（采集状态/SQLite 预留）；回滚不删卷，删除前先备份。
- `read_only: true` 下仅 `/data`、`/tmp`、`/run` 可写；bind mount `/data` 时需先 `chown` 给容器内 `node` 用户。

### 镜像发布（GHCR · 可选手动）

> 发布工作流：[`.github/workflows/publish.yml`](../.github/workflows/publish.yml)。它**只在手动触发或打 tag 时**运行，
> 使用 `deploy/app.Dockerfile` 在原生 amd64 与 arm64 Runner 上分别构建，两个架构均成功后合并为**同一 tag** 推送到
> `ghcr.io/<owner>/gacha-center`。不自动推送、不改版本号——版本与发布时机由人工决定。

```text
触发方式：
  1) 手动：Actions → publish → Run workflow（输入 tag，如 v0.1.0）
  2) 打 tag 推送：推送形如 v* 的 tag
产出：
  ghcr.io/<owner>/gacha-center:<tag>   （多架构 manifest，amd64 + arm64）
  ghcr.io/<owner>/gacha-center:latest  （两种触发方式均更新）
```

> 权限：workflow 使用仓库自带的 `GITHUB_TOKEN` 推 GHCR（`packages: write`），无需额外 secret。
> 若推送到其它镜像仓库，按需在 `.github/workflows/publish.yml` 里改 `IMAGE` 与登录步骤。
> 快速安装默认用预构建镜像，`deploy/.env` 的 `APP_IMAGE` 指向 `ghcr.io/<owner>/gacha-center:<tag>` 即可
> （见 [quickstart.md](quickstart.md)）。

#### 本地多架构构建（无 CI 时）

> 脚本：[`deploy/build-release.sh`](../deploy/build-release.sh)。用 `deploy/app.Dockerfile` 产出 `linux/amd64` + `linux/arm64`
> 的**同一版本标签**镜像。默认**不推送**任何 registry、不打 git tag（发布落点由人工决定）。

```bash
# 默认：构建 amd64(+arm64 若本机可交叉构建/模拟)，--load 到本机，并做启动冒烟
bash deploy/build-release.sh

# 常用覆盖
IMAGE=gacha-center/app:v1.2.3 bash deploy/build-release.sh   # 指定标签（默认 gacha-center/app:<git短sha>）
PLATFORMS=linux/amd64 bash deploy/build-release.sh           # 仅 amd64
bash deploy/build-release.sh --push                          # 多架构并推送（需先 docker login）
bash deploy/build-release.sh --no-smoke                      # 只构建
```

脚本行为：

1. 先 `docker buildx ls` 打印构建器与可用平台；
2. **arm64 优雅降级**：若本机未注册 `qemu-aarch64`（`/proc/sys/fs/binfmt_misc` 无 aarch64 条目），无法构建/运行
   arm64，脚本自动降级为 `linux/amd64` 并打印说明与启用命令
   （`docker run --privileged --rm tonistiigi/binfmt --install arm64`）；
3. 输出：单架构用 `--load` 载入本机；多架构且不推送时 `--load` 不支持多平台，改为输出 OCI 归档到 `deploy/dist/`；
4. 末尾**启动冒烟**：起临时 MariaDB（`mariadb:11`，回退 `mariadb:10.11`）→ 用本镜像跑一次性迁移 → 起应用容器 →
   `GET /health` 必须 200（应用启动需连库过 preflight，故冒烟必须给临时库；`/health` 本身不查库），随后清理临时资源。

> amd64 构建 + `/health` 200 已通过；arm64 在无 arm64 模拟/builder 的机器上会跳过，需在 arm64 builder 或注册 qemu 后另行验证。
> 升级/回滚的**隔离演练记录**（迁移幂等、重启持久、回滚到旧双镜像）见[升级演练](upgrade-rehearsal.md)。


## 快速安装（SQLite 默认）

> 全新自托管推荐：一个应用容器 + 本地 SQLite（`/data/gacha.sqlite`），**无需外部数据库**，一条命令即可从零到可用。
> 完整步骤（首次设置口令、备份恢复、升级、常见问题）见 [快速安装文档](quickstart.md)。外部 MariaDB 部署仍按本文上文各节执行。

```bash
cp deploy/compose.quick.env.example deploy/.env      # 可选：改端口/时区/调度
docker compose -f deploy/compose.quick.yaml up -d --build
# 打开 http://<host>:8080 → 自动进入首次设置页
```

- 首次设置口令来自 `docker compose -f deploy/compose.quick.yaml logs app`（或 `exec app cat /data/setup-token`），
  用它创建 Web 控制台与外部 Agent（Hermes）的 token；设置完成后入口关闭。
- 数据全部落在命名卷 `app-data` 的 `/data`；`deploy/compose.quick.yaml` 不读取 `.env.api` / `.env.migrate`，无需迁移步骤。
- 与 MariaDB 部署的边界（ADR-019）：不会自动切换数据路径或迁移数据；显式配置外部库连接失败时报告未就绪，不回退 SQLite。
