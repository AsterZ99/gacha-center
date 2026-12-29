# 升级演练：旧双镜像 Compose → 单镜像（隔离 MariaDB）

> 对应自部署计划 **D2**（见[实施计划](self-hosting-plan.md)「D1–D2」段）与 [ADR-018](decisions.md)。
> 本页记录**本机隔离环境真实执行**的升级与回滚演练：目的、环境、实际命令与输出要点、结论、部署主机切换步骤、回滚步骤、未完成项。
> 边界：只在**本机隔离容器**里跑；不推镜像仓库、不打 git tag、不接触部署主机/ 生产库（AGENTS §8）。

## 1. 目的

1. 证明现有「双镜像 Compose（web/nginx + api）」能升级到「单镜像（一个 Fastify 同源进程）」而**不丢数据、不破端点**。
2. 证明同一单镜像在**独立 MariaDB** 上能通过就绪检查、迁移幂等、重启后数据/状态持久。
3. 证明**回滚路径可用**：升级后可退回旧双镜像，且明确「哪些情况只需镜像回退、哪些必须备份恢复」。

## 2. 被测对象与脚本

| 项 | 说明 |
|---|---|
| 单镜像 | `deploy/app.Dockerfile` 构建；本演练用标签 `gacha-center/app:7080652`（`git rev-parse --short HEAD`） |
| 旧双镜像 | `deploy/api.Dockerfile` + `deploy/web.Dockerfile`；本演练用 `gacha-center/api:7080652`、`gacha-center/web:7080652` |
| 构建脚本 | [`deploy/build-release.sh`](../deploy/build-release.sh)：多架构构建 + 本机 `/health` 冒烟 |
| 演练脚本 | [`deploy/rehearsal/run-upgrade-rehearsal.sh`](../deploy/rehearsal/run-upgrade-rehearsal.sh)：本页所有步骤的真实执行体 |
| 配置示例 | [`deploy/rehearsal/mariadb.env.example`](../deploy/rehearsal/mariadb.env.example) |
| 单镜像 Compose（D1 交付，本演练不改） | [`deploy/compose.single.yaml`](../deploy/compose.single.yaml) |

> **为什么演练用 `docker run` 而不是直接 `docker compose -f deploy/compose.single.yaml up`**：
> `compose.single.yaml` 会读取 `deploy/.env` / `.env.api` / `.env.migrate`（指向部署主机实库），本任务不得改动这些文件、
> 更不得连生产库。因此演练用 `docker run` **等价复刻**单镜像拓扑：同一镜像、同一迁移命令
> `node packages/database/src/migrate.ts up`、同一套 `GC_DEV_DB_*` 环境变量与 `/data` 命名卷、同样的 `read_only + tmpfs` 运行参数。
> `compose.single.yaml` 本身属 D1 交付物，不在本任务写入范围（见 AGENTS §8 与任务边界）。

## 3. 环境（实测）

| 项 | 实测值 |
|---|---|
| Docker Engine | **29.7.2** |
| docker buildx | **v0.36.1**（driver `docker`，BuildKit v0.32.2） |
| 宿主架构 | `x86_64` / `linux`（WSL） |
| 基础镜像 | `node:24-alpine`（多阶段构建前端 + 运行时） |
| 演练 MariaDB（主） | `mariadb:11` → 实际 **11.8.10-MariaDB-ubu2404** |
| 演练 MariaDB（补充） | `mariadb:13.0.2`（与部署主机基线一致，见 §7 补充复验） |
| 单镜像构建结果 | `gacha-center/app:7080652`，`docker inspect .Size = 114,958,551` 字节（≈110 MiB） |
| ARM64 模拟 | **不可用**（`/proc/sys/fs/binfmt_misc` 无 `qemu-aarch64`；`--platform linux/arm64` 容器 `exec format error`） |

## 4. 实际执行命令

```bash
# 1) 构建单镜像（默认 --load 到本机；arm64 因无 qemu 优雅降级为 amd64，见 §6）
cd gacha-center
bash deploy/build-release.sh
#   → 镜像 gacha-center/app:7080652；末尾冒烟：临时 MariaDB + 迁移 + GET /health = 200

# 2) 真实升级 + 回滚演练（隔离 MariaDB，自动建库/账号/清临时资源）
APP_IMAGE=gacha-center/app:7080652 bash deploy/rehearsal/run-upgrade-rehearsal.sh
```

脚本幂等：每次运行先清理同名临时容器/网络/卷；任一步失败即非 0 退出；`KEEP=1` 保留现场排查。
密码在脚本内随机生成、只经 `-e` 注入，不落日志。

## 5. 真实输出要点（逐阶段）

**阶段 1–2：起隔离 MariaDB + 建空库与应用/迁移账号**

```text
✅ MariaDB 就绪：版本 11.8.10-MariaDB-ubu2404（镜像 mariadb:11）
✅ 库 gacha_center_rehearsal 已建（charset=utf8mb4）；账号 gc_rehearsal_app(DML) / gc_rehearsal_migrate(DML+DDL) 已授权
```

**阶段 3：旧双镜像基线（迁移 + 旧 api + 旧 web/nginx 反代）**

```text
[migrate] 已应用：0000, 0001, ..., 0014
[migrate] preflight ok：库=gacha_center_rehearsal charset=utf8mb4 版本=11.8.10-MariaDB-ubu2404
✅ 旧镜像迁移完成，schema_migrations=15 条
✅ 旧 api /health → HTTP 200
✅ 旧 api /health/ready → HTTP 200
✅ 旧 web 首页(/) → HTTP 200
✅ 旧 web 代理 /api/v1/capabilities → HTTP 200
```

**阶段 4–5：停旧应用 → 单镜像一次性迁移**

```text
✅ 旧双镜像已停止并移除容器（镜像与 Compose 文件保留，供回滚）
[migrate] 无待应用迁移（二次运行 no-op）
✅ 单镜像迁移完成，schema_migrations=15 条
```

> 说明：旧镜像与单镜像共用同一套迁移文件，本次升级**没有新增迁移**，因此单镜像迁移为 no-op。
> 这正是「旧版本与迁移后 schema 直接兼容」的依据（见回滚结论）。

**阶段 6：启动单镜像并验证端点**

```text
✅ 单镜像 GET /health → HTTP 200
✅ 单镜像 GET /health/ready（探测 DB） → HTTP 200
✅ 单镜像 GET /api/v1/capabilities（public） → HTTP 200
✅ 单镜像 GET /（同源 SPA 首页） → HTTP 200
✅ 单镜像缺失静态资源按原语义 404 → HTTP 404
✅ 单镜像 GET /api/v1/events（无 token 应 401） → HTTP 401
```

**阶段 7：迁移幂等（再跑一次）**

```text
[migrate] 无待应用迁移（二次运行 no-op）
✅ 第二次迁移 no-op，schema_migrations 仍为 15 条
```

**阶段 8：持久化（命名卷 `/data` + MariaDB 数据卷 + 重启重连）**

```text
✅ /data 命名卷标记持久：rehearsal-marker-1797466802
✅ MariaDB 重启后数据持久：rehearsal_probe.note=baseline-before-upgrade
✅ MariaDB 重启后应用 GET /health/ready（自动重连） → HTTP 200
```

**附加 A：回滚演练（单镜像 → 旧双镜像）**

```text
✅ 已停单镜像（避免两个调度器同时运行）
✅ 回滚 旧 api /health → HTTP 200
✅ 回滚 旧 api /health/ready → HTTP 200
✅ 回滚 旧 web 首页(/) → HTTP 200
✅ 回滚 旧 web 代理 /api/v1/capabilities → HTTP 200
✅ 回滚后数据仍在（rehearsal_probe.note=baseline-before-upgrade）
✅ 回滚结论：本次升级未新增迁移（migrate no-op），旧镜像与升级后 schema 直接兼容 → 改回旧 compose/镜像 tag 即可，无需恢复备份
```

**汇总**

```text
/health=200  /health/ready=200  /api/v1/capabilities=200  /(SPA)=200
迁移幂等：第二次 no-op，schema_migrations=15 条不变
持久化：/data 命名卷标记保留；MariaDB 重启后探针行保留；应用自动重连 ready=200
回滚：旧双镜像重启后 health/ready/capabilities 全部 200，数据完整
✅ 升级 + 回滚演练全部通过
```

## 6. 多架构结论（amd64 / arm64）

| 架构 | 构建 | 启动 + `/health` | 结论 |
|---|---|---|---|
| `linux/amd64` | ✅ `docker buildx build --platform linux/amd64` 成功，`--load` 入本机 | ✅ 冒烟 `GET /health = 200` | **已验证** |
| `linux/arm64` | ❌ 本机无法构建/运行 | ❌ 未验证 | **未验证**：宿主为 x86_64，`/proc/sys/fs/binfmt_misc` 无 `qemu-aarch64`；即便拉取 arm64 镜像，`docker run --platform linux/arm64 node:24-alpine node -v` 也报 `exec format error`（无用户态模拟）。 |

`deploy/build-release.sh` 的行为：
- 先 `docker buildx ls` 打印构建器与可用平台；
- 检测到无 arm64 模拟时**优雅降级为仅 `linux/amd64`**，并打印明确说明（附启用命令）；
- 默认不推送：单架构用 `--load`；多架构不推送时改为输出 OCI 归档到 `deploy/dist/`（`--load` 不支持多平台）。

补齐 arm64 验证的两种方式（待人工在合适环境执行，本任务不做）：
1. 有权限的构建机上 `docker run --privileged --rm tonistiigi/binfmt --install arm64` 注册 qemu 后重跑 `PLATFORMS=linux/amd64,linux/arm64`；
2. 或使用原生 arm64 builder / 托管多节点 builder 交叉构建，再在 arm64 目标机验证 `docker run ... /health`。

> 镜像运行时是 `node:24-alpine` 直接跑 TS（纯 JS，无原生编译产物），架构无关性风险低；但在 arm64 上「能构建 + 能启动 + `/health` 200」仍需实测，**本次未取得 arm64 证据，不作为已支持结论**。

## 7. 演练结论

1. **升级可行**：旧双镜像（web/nginx + api）与单镜像共用同一数据库与迁移文件；停旧应用后用单镜像迁移（本次 no-op）并启动，`/health`、`/health/ready`、`/api/v1/capabilities`、SPA 首页均 200，缺失静态资源 404、无 token 的受保护 API 401，语义正确。
2. **迁移幂等**：同一迁移再次运行为 `no-op`，`schema_migrations` 条数不变（15）。
3. **持久化成立**：`/data` 命名卷标记跨容器重建保留；MariaDB 数据卷跨重启保留；应用在 MariaDB 重启后自动重连、`/health/ready` 恢复 200。
4. **回滚可行**：因本次升级未新增迁移，旧镜像与升级后 schema 直接兼容，退回旧双镜像后端点全部 200、数据完整，**无需恢复备份**。
5. **补充复验（部署主机版本）**：另用 `MARIADB_IMAGE=mariadb:13.0.2` 复跑同一演练，结果一致（见下）。生产部署主机基线为 MariaDB 13.0.2，切部署主机前应在同版本库再验一次。

### 补充：`mariadb:13.0.2` 复验结果

用 `MARIADB_IMAGE=mariadb:13.0.2`（与部署主机基线一致）复跑同一演练，关键输出：

```text
✅ MariaDB 就绪：版本 13.0.2-MariaDB-ubu2604（镜像 mariadb:13.0.2）
[migrate] preflight ok：库=gacha_center_rehearsal charset=utf8mb4 版本=13.0.2-MariaDB-ubu2604
✅ 旧镜像迁移完成，schema_migrations=15 条
✅ 旧 api /health → 200；旧 api /health/ready → 200；旧 web / → 200；旧 web /api/v1/capabilities → 200
[migrate] 无待应用迁移（二次运行 no-op）  ✅ 单镜像迁移后 schema_migrations=15 条
✅ 单镜像 /health=200、/health/ready=200、/api/v1/capabilities=200、/=200、缺失资源=404、无 token /api/v1/events=401
✅ 第二次迁移 no-op，schema_migrations 仍为 15 条
✅ /data 命名卷标记持久；MariaDB 重启后探针行保留；应用自动重连 ready=200
✅ 回滚：旧双镜像重启后 health/ready/capabilities 全部 200，数据完整
✅ 升级 + 回滚演练全部通过
```

结论：在部署主机同版本（13.0.2）库上，升级与回滚结果与 `mariadb:11` 一致。

## 8. 生产部署主机切换步骤（人工执行，本任务未操作部署主机）

> 依据 [deployment.md](deployment.md) §7 与单镜像段。切换前先完成备份与镜像可用性确认。

1. **备份（升级前必做）**：用 `deploy/backup.sh` dump 当前库；保留旧双镜像 tag 与 `deploy/compose.yaml`；若 `/data` 已有采集状态，一并快照。
   ```bash
   set -a; . deploy/.env.migrate; set +a
   MYSQL_PWD="$GC_DEV_DB_MIGRATE_PASSWORD" MARIADB_CLIENT_IMAGE=mariadb:13.0.2 \
     ./deploy/backup.sh backups/gacha-$(date +%F-%H%M).sql.gz
   ```
2. **准备镜像**：在构建机产出与部署主机架构匹配的单镜像（部署主机若为 x86_64 用 amd64；若为 ARM 必须先在 arm64 环境验通，见 §6），通过私有 registry 或 `docker save | ssh docker load` 送到部署主机。**本任务不推 registry**，落点由人工决定（O6）。
3. **停旧 stack**（先停 web 再停 api，确保调度器停止、避免双调度器）：
   ```bash
   docker compose -f deploy/compose.yaml down
   ```
4. **建单镜像 env**：`cp deploy/.env.single.example deploy/.env`，填部署主机实库地址与 `GC_EXPECTED_DB_NAME`；迁移账号放 `deploy/.env.migrate`；`chmod 600`。
5. **迁移（一次性）**：
   ```bash
   docker compose -f deploy/compose.single.yaml --profile tools run --rm migrate
   ```
6. **启动并验证**：
   ```bash
   docker compose -f deploy/compose.single.yaml up -d
   curl -fsS http://127.0.0.1:${APP_PORT:-8080}/health        # 200
   curl -fsS http://127.0.0.1:${APP_PORT:-8080}/health/ready  # 200（DB 连通）
   curl -fsS http://127.0.0.1:${APP_PORT:-8080}/api/v1/capabilities  # 200
   ```
7. **签发 token 并冒烟**：按现有方式签发 Web/Agent token 后 `./deploy/smoke.sh`；观察一个采集周期（`ENABLE_SYNC_SCHEDULER=1` 时），核对关注、排期、月卡、周期完成、提醒等行为。
8. **公网反代**：只反代单镜像端口（8787/宿主映射），**不要**暴露内部 api。

## 9. 回滚步骤

> 核心判断：**本次发行是否新增/改变了数据库迁移**（看 `migrate` 输出是 `no-op` 还是有新版本号）。

1. **立即停单镜像**（避免与旧调度器并发）：
   ```bash
   docker compose -f deploy/compose.single.yaml down     # 不删命名卷 app-data
   ```
2. **无新增迁移（如本次演练，migrate 为 no-op）→ 纯镜像回退即可**：
   ```bash
   # 用旧双镜像 tag 起回旧 stack（--no-build 用本地已有旧镜像）
   API_IMAGE=gacha-center/api:7080652 WEB_IMAGE=gacha-center/web:7080652 \
     docker compose -f deploy/compose.yaml up -d --no-build
   curl -fsS http://127.0.0.1:${WEB_PORT:-8080}/health/ready   # 200
   ```
   （演练已验证：退回旧双镜像后 api/web 端点全部 200、数据完整。）
3. **有新增迁移 → 先确认旧版本兼容，否则备份恢复**：
   - 先读该发行版的迁移 `down` 脚本与兼容说明，确认旧镜像能读迁移后 schema；
   - **不兼容**时用 `deploy/restore.sh` 恢复到升级前备份点（准备空目标库、成对改 `GC_DEV_DB_NAME`/`GC_EXPECTED_DB_NAME`、授予 DML、`--force-recreate`），再起旧 stack；
   - `app-data`（`/data`）卷保留不删，删除前先备份。
4. **记录回滚结果**：记录实际回退到哪个镜像 tag、`/health/ready` 是否 200、数据核对结论。部署主机切换由用户另行安排（ADR-018）。

## 10. 未完成 / 风险 / 卡点（如实记录）

| 项 | 状态 | 说明 |
|---|---|---|
| **ARM64 构建/启动** | ❌ 未验证 | 本机无 qemu/binfmt arm64，`exec format error`。需 arm64 builder 或注册 qemu 后补验（§6）。 |
| **用真实 `compose.single.yaml` 起服务** | 未直接执行 | 演练用 `docker run` 等价复刻（同镜像/同迁移命令/同 env/同卷），避免改动或读取指向部署主机实库的 `deploy/.env*`。Compose 文件本身未改、属 D1。 |
| **令牌 CRUD 核对** | ⚠️ 仅验证鉴权边界 | 单镜像内**没有** `apps/server/scripts/token.ts`（镜像 `scripts/` 仅含 `gen-openapi.ts`），无法用 CLI 现造 token 做读写核对；演练只验证了「无 token 的受保护 API 返回 401」。令牌签发方式与文档 §3 步骤 5 需另行对齐（见风险）。 |
| **与部署主机完全同版本库** | 已补充复验 | 主演练为 `mariadb:11`（11.8.10）；另用 `mariadb:13.0.2`（部署主机基线）复跑，结果一致。 |
| **推送 registry / 打 tag /部署主机部署** | 未做（明确禁止） | 本任务边界：不推镜像、不打 git tag、不碰部署主机与生产库。 |
| **镜像体积** | 观察项 | 单镜像 `inspect .Size ≈110 MiB`（`docker images` 计费口径显示 541 MB，含共享基础层统计）。可在后续产物化瘦身（沿用 deployment.md §9 台账）。 |

---

### 复现方式

```bash
# 主演练（mariadb:11 → 实际 11.8.10）
APP_IMAGE=gacha-center/app:7080652 bash deploy/rehearsal/run-upgrade-rehearsal.sh

#部署主机同版本库复验
MARIADB_IMAGE=mariadb:13.0.2 APP_IMAGE=gacha-center/app:7080652 \
  bash deploy/rehearsal/run-upgrade-rehearsal.sh

# 保留现场排查
KEEP=1 APP_IMAGE=gacha-center/app:7080652 bash deploy/rehearsal/run-upgrade-rehearsal.sh
```
