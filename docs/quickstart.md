# 快速安装（SQLite，默认）

面向**全新自托管**的一条命令安装：一个应用容器、一个对外端口、一个 `/data` 持久卷，数据库为本地 **SQLite**（`/data/gacha.sqlite`），无需外部 MariaDB。

> 架构背景见 [ADR-018 / ADR-019](decisions.md#adr-018-自部署交付统一为一个应用镜像)；
> 外部 MariaDB 的部署方式见 [部署文档](deployment.md)。两者使用同一个应用镜像。

## 适用场景

- 个人自托管、单机、希望零数据库运维；
- 首次安装，想尽快看到 Web 界面并由 Web/Agent 使用 API。

不适用：需要多实例并发写、网络文件系统（NFS）上的 SQLite、或已有 MariaDB 库想原地迁移（见文末「从 MariaDB 迁移」）。

## 前置条件

| 项 | 要求 |
|---|---|
| Docker | 24+，Compose v2 |
| 端口 | 默认 `8080` 可访问（可在 `deploy/.env` 改 `APP_PORT`） |
| 磁盘 | 一个 Docker 命名卷（`app-data`）即可，无需预建数据库 |

## 一条命令安装

在仓库根目录：

```bash
cd gacha-center

# 可选：改端口 / 时区 / 调度开关
cp deploy/compose.quick.env.example deploy/.env

# 用预构建镜像（推荐）：不需要构建，直接拉取
APP_IMAGE=ghcr.io/asterz99/gacha-center:0.1.0-phase1 \
  docker compose -f deploy/compose.quick.yaml up -d --no-build --pull always

# 或从源码构建镜像（需要本机有 Docker + 网络拉取依赖）
docker compose -f deploy/compose.quick.yaml up -d --build

# 查看状态（app 变 healthy 即就绪）
docker compose -f deploy/compose.quick.yaml ps
```

公开预构建镜像为 `ghcr.io/asterz99/gacha-center:0.1.0-phase1`（amd64 / arm64 同一标签）。
可用 `deploy/.env` 的 `APP_IMAGE` 指向任意镜像仓库或本地构建的标签：

```ini
APP_IMAGE=ghcr.io/asterz99/gacha-center:0.1.0-phase1
```

> 镜像发布流程见 [发布与镜像配置](deployment.md#镜像发布ghcr--可选手动)。需要完全离线时，可在联网机器
> `docker build -f deploy/app.Dockerfile -t gacha-center/app:local .` 构建后 `docker save` 拷到部署机 `docker load`。

浏览器打开 **`http://<部署机地址>:8080`**，首次访问会自动进入设置页（`/setup`）。

> `deploy/compose.quick.yaml` **不读取** `.env.api` / `.env.migrate`，也不需要单独的迁移步骤；`deploy/.env` 是可选的公共配置。

## 完成首次设置

设置页需要**一次性设置口令**，口令来源（由后端实现，见 `packages/shared/src/setup.ts` 契约）：

```bash
# 方式一：从启动日志取（日志里会打印「设置口令」）
docker compose -f deploy/compose.quick.yaml logs app | grep -i 设置口令

# 方式二：读取数据卷内的口令文件
docker compose -f deploy/compose.quick.yaml exec app cat /data/setup-token
```

也可以在 `deploy/.env` 用 `GC_SETUP_TOKEN` 预先指定口令（≥8 位）。

进入设置页后：

1. 粘贴设置口令；
2. 默认创建两个客户端，可改名 / 取消勾选，但**必须保留 Web 控制台**：
   - **Web 控制台**（scopes：`read,write,reminders,review`）
   - **外部 Agent（Hermes）**（scopes：`read,reminders`）
3. 点击「完成设置」。

结果：

- **Web 控制台 token** 自动保存到当前浏览器（无需手动粘贴）；
- **Agent token 只显示这一次**，请立即复制到 Hermes/Agent 配置（明文服务端只存 sha256，之后无法找回）；
- 设置完成后入口关闭，再次调用设置接口返回 `409 setup_already_completed`。

错误提示：

| 状态 | 含义 | 处理 |
|---|---|---|
| `403 invalid_setup_token` | 口令不正确 | 重新核对日志/`/data/setup-token` |
| `409 setup_already_completed` | 已完成设置 | 直接进入控制台 |
| 网络失败 | 服务不可达 | 确认容器 `healthy`、端口可访问 |

## 数据位置

- 数据库：`/data/gacha.sqlite`（命名卷 `app-data`，实际名为 `<项目名>_app-data`，默认项目名 `gacha-center-quick` → `gacha-center-quick_app-data`，以 `docker volume ls` 为准）
- 采集状态：`/data/core-state.json`
- 可选的本机游戏素材：`/data/plugin-assets/`（见下节）
- 容器 `read_only: true`，仅 `/data`、`/tmp`、`/run` 可写。

## 自定义游戏主题素材（可选，数据卷覆盖）

公开版本随官方插件包预装**原创通用占位图**（每个游戏一套简单图标与背景，MIT 授权，见
[THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md) §3）。若您希望换成自己有权使用的图片，
**不要改动插件包或提交进代码仓库**，而是放到数据卷的私有目录，按同名路径覆盖：

```text
/data/plugin-assets/<pluginId>/game-icons/<gameId>.png     # 游戏图标（PNG）
/data/plugin-assets/<pluginId>/game-themes/<gameId>.jpg    # 游戏背景（JPEG）
```

- `<pluginId>` 与 `<gameId>` 与官方插件包一致（例：`genshin/game-icons/genshin.png`、`ba/game-themes/ba.jpg`）；
- 只接受 PNG / JPEG 且校验文件头，其他文件或损坏文件自动忽略；
- 同名文件优先于随包占位图；缺失、损坏或不可读时自动回退到占位图；
- 路径穿越、符号链接指向目录外、非白名单文件名一律拒绝；
- 覆盖使用**与随包占位图相同的 URL**（`/api/v1/plugin-assets/<pluginId>/...`），因此**无需修改业务主题 URL**，刷新页面即可生效；
  本机覆盖的响应头为 `Cache-Control: private, no-cache`（不进入共享缓存，换图后立刻生效），随包占位图为可缓存响应。

把文件放进运行中的容器（随后会随 `/data` 数据卷持久化，备份/恢复/升级都会保留）：

```bash
# 在宿主机准备目录，例：./my-assets/genshin/game-icons/genshin.png 与 ./my-assets/genshin/game-themes/genshin.jpg
docker compose -f deploy/compose.quick.yaml cp ./my-assets/. app:/data/plugin-assets/
# 保证应用用户（容器内 node，uid 1000）可读
docker compose -f deploy/compose.quick.yaml exec app chmod -R a+rX /data/plugin-assets
```

也可以直接用 `docker cp` 拷贝到容器 `/data/plugin-assets/`（同样保证 `node` 用户可读），或先 `docker run --rm -v`
挂载命名卷写入。**只放您有权使用的自有资源**：这些图片只存在于您的数据卷里，不上传、不进入 Git、不随镜像分发，版权责任由部署者承担。

> 也可以在 Web 设置页为单个游戏直接填一个您有权使用的图片 URL（应用只做展示，不下载、不转存）。
> 两种方式等价：数据卷覆盖适合本地文件与长期离线使用，URL 覆盖适合已有稳定外链。
>
> **公开镜像不含任何私有图片**：升级/迁移/多机部署都用**同一个公开镜像**，只需把私有目录放进新实例的
> `/data/plugin-assets/`（随数据卷一起带走）即可，无需专门打「含图镜像」。

## 验证

```bash
# 进程活着（不查库）
curl -fsS http://127.0.0.1:8080/health
# 就绪（SQLite 可读写）；非 0/503 = 未就绪
curl -fsS http://127.0.0.1:8080/health/ready
```

## 备份与恢复

> **已在本机隔离卷从头验证（2026-12-17，镜像 `gacha-center/app:review`）**：在线备份输出 `integrity=ok`；停应用 → 同一镜像一次性容器运行 `sqlite-restore.ts … --force` → 重启后偏好回退到备份值、备份后新增的客户端消失、原 Web/Agent token 仍可鉴权、`/health/ready` 返回 `200`。下文命令即为该次演练实际执行并通过的形式。

备份/恢复由后端脚本提供：仓库内为 `scripts/sqlite-backup.ts` / `scripts/sqlite-restore.ts`，镜像构建时 `scripts/` 被复制到镜像内的 `apps/server/scripts/`（**容器里请用后者**）。数据目录为 `/data`（`DATA_DIR=/data`），默认库 `/data/gacha.sqlite`。**不要**在应用运行时直接 `cp` 复制 `gacha.sqlite`（WAL 模式下可能不一致），一律用下面的脚本。

> **`sqlite-backup.ts` 只备份数据库文件（`gacha.sqlite`）**，不包含 `/data` 下的其它文件。
> 如使用了本机游戏素材覆盖，`/data/plugin-assets/` 需要**随数据卷一起备份**（见文末「整卷归档」），或单独 `docker cp` 复制出来；
> 恢复时相应地把目录放回新实例的 `/data/plugin-assets/`。备份文件、采集状态（`core-state.json`）、`setup-token` 同理位于 `/data`。

### 一致性备份（在线，推荐）

```bash
# 1) 在容器内生成一致性快照（源库运行中也安全），输出应包含 integrity=ok
docker compose -f deploy/compose.quick.yaml exec app \
  node apps/server/scripts/sqlite-backup.ts /data/backup-$(date +%F).sqlite
# 例：[sqlite-backup] 备份完成：/data/gacha.sqlite → /data/backup-2026-12-17.sqlite（315392 字节，integrity=ok）

# 2) 取出到宿主机（可选；备份文件默认就留在卷 /data 内）
docker compose -f deploy/compose.quick.yaml cp app:/data/backup-$(date +%F).sqlite ./backup.sqlite
```

备份文件放哪两种做法：

- **放卷内 `/data`（默认）**：与库同卷，恢复时直接引用 `/data/backup-*.sqlite`，无需 `docker cp`；
- **放宿主机**：先按上面第 2 步 `docker cp` 取出；恢复时用 bind mount 把宿主机文件交给一次性容器（见下文「恢复」的宿主机变体），或先 `docker compose cp ./backup.sqlite app:/data/backup.sqlite` 再按卷内方式恢复。

### 恢复（必须先停应用）

恢复会**覆盖** `/data/gacha.sqlite`。`sqlite-restore.ts` 的安全语义：先校验备份完整性；目标库已存在且非空时**拒绝覆盖**，加 `--force` 才覆盖，且覆盖前会把当前库另存为 `/data/gacha.sqlite.bak`（用于回滚，可再恢复或直接删除）。

```bash
# 1) 停应用，避免并发写
docker compose -f deploy/compose.quick.yaml stop app

# 2) 用「同一镜像」的一次性容器运行恢复 CLI（应用容器已停，这里另起一个只挂同一数据卷的临时容器）
docker compose -f deploy/compose.quick.yaml run --rm --no-deps --entrypoint node app \
  apps/server/scripts/sqlite-restore.ts /data/backup-2026-12-17.sqlite --force
# 输出应包含：
#   [sqlite-restore] 已保留现有目标副本：/data/gacha.sqlite.bak
#   [sqlite-restore] 恢复完成：/data/backup-2026-12-17.sqlite → /data/gacha.sqlite（integrity=ok）

# 3) 启动应用
docker compose -f deploy/compose.quick.yaml start app
```

> 若备份文件在**宿主机**（已用上面的 `docker cp` 取出），改用 `docker run` bind mount 一次性容器（镜像与 `APP_IMAGE` 一致；卷名以 `docker volume ls` 实际输出为准，compose 派生名一般为 `<项目名>_app-data`，本项目默认项目名为 `gacha-center-quick`）：
>
> ```bash
> docker run --rm \
>   -v gacha-center-quick_app-data:/data \
>   -v "$PWD":/host \
>   gacha-center/app:review \
>   node apps/server/scripts/sqlite-restore.ts /host/backup.sqlite --force
> ```

### 恢复后校验

```bash
# 1) 就绪（应返回 {"status":"ready","db":"ok"}）
curl -fsS http://127.0.0.1:8080/health/ready

# 2) 偏好回退到备份时的值（示例：备份时 showForeignServers=true，恢复后应仍为 true）
curl -fsS http://127.0.0.1:8080/api/v1/preferences -H "Authorization: Bearer <web-token>"

# 3) 客户端列表回退：备份之后新增的客户端应消失，只剩备份时的客户端
docker compose -f deploy/compose.quick.yaml exec app node apps/server/scripts/token.ts list
```

> 兜底做法：停容器后整卷归档（`docker run --rm -v gacha-center-quick_app-data:/data -v "$PWD":/backup alpine tar czf /backup/data.tgz -C /data .`），恢复时反向解包。卷名以 `docker volume ls` 实际输出为准。

## 升级镜像

```bash
# 若使用预构建镜像：先改 deploy/.env 的 APP_IMAGE 到新标签，再拉取
docker compose -f deploy/compose.quick.yaml pull app
# 若从源码构建：
docker compose -f deploy/compose.quick.yaml build app

# 重建容器使新镜像生效（/data 卷保留）
docker compose -f deploy/compose.quick.yaml up -d
```

- **升级前先备份 `/data`**（见上）。
- SQLite schema 迁移方式由后端实现，见 `packages/database/src/sqlite/migrate.ts` 与 [数据库文档](database.md)。

### 回滚本次升级（SQLite 迁移 0041，2026-12-17）

本次发布包含 SQLite 迁移 **0041**（`sync_runs.shared_request_count`）。**只把 `APP_IMAGE` 换回旧标签会启动失败**：旧镜像不认识库里的 0041，启动时会以 `unknown_applied_migration` 拒绝（启动日志：`数据库未就绪（unknown_applied_migration）；拒绝启动`；迁移检查消息为“库中记录了仓库里不存在的迁移版本：0041”）。正确顺序是**先恢复升级前备份，再启动旧镜像**：

1. 停应用（避免新旧容器同时写库）：
   ```bash
   docker compose -f deploy/compose.quick.yaml stop app
   ```
2. 用当前镜像的一次性容器，从**升级前备份**恢复 `/data/gacha.sqlite`：
   ```bash
   docker compose -f deploy/compose.quick.yaml run --rm --no-deps --entrypoint node app \
     apps/server/scripts/sqlite-restore.ts /data/backup-before-upgrade.sqlite --force
   ```
   （备份文件应为升级前用 `sqlite-backup.ts /data/backup-before-upgrade.sqlite` 生成；恢复会保留 `.bak` 副本。）
3. 把 `deploy/.env` 的 `APP_IMAGE` 改回上一版标签，再启动：
   ```bash
   docker compose -f deploy/compose.quick.yaml up -d
   ```
4. 校验：`/health/ready` 返回 200；`token.ts list` 原客户端仍在；偏好等数据回到备份时的状态。

> **会回退备份之后的所有新写入**（含升级后新增/修改的数据）。升级前请立即备份；升级后如已有重要新数据，先单独导出再回滚。

> 已实测：同一隔离卷 `0040 → 0041` 后旧镜像启动失败；照上述恢复升级前备份后旧镜像正常打开数据库，原客户端记录仍在。

## 常见问题

**找不到设置口令**
- 确认容器已启动：`docker compose -f deploy/compose.quick.yaml ps`；
- 看日志：`docker compose -f deploy/compose.quick.yaml logs app | grep -i 设置口令`；
- 直接读文件：`docker compose -f deploy/compose.quick.yaml exec app cat /data/setup-token`。

**忘记了 Web / Agent token**
- 首次设置完成后入口关闭，服务端只保存 sha256，**明文无法找回**；
- 查看现有客户端（SQLite 快速安装下有效）：

  ```bash
  docker compose -f deploy/compose.quick.yaml exec app node apps/server/scripts/token.ts list
  ```

- 重新签发一个 token（**明文只显示这一次**，请立即保存；服务端只存 sha256）：

  ```bash
  docker compose -f deploy/compose.quick.yaml exec app node apps/server/scripts/token.ts create \
    --name <名字> --scopes read,reminders
  ```

  例如 Agent 用 `--name hermes --scopes read,reminders`；Web 控制台可再签发 `--scopes read,write,reminders,review`。
- 或从备份恢复到独立实例后重新验证，再切换（见上文「备份与恢复」）。

**端口被占用**
- 改 `deploy/.env` 的 `APP_PORT`（例如 8090），`docker compose -f deploy/compose.quick.yaml up -d --force-recreate`。

**采集调度开关**
- 默认开启（`ENABLE_SYNC_SCHEDULER=1`），间隔 `SYNC_INTERVAL_MINUTES=20`；
- 只想只读浏览可设 `ENABLE_SYNC_SCHEDULER=0`；间隔不得低于 15 分钟（服务端会钳制非法值）。
- 修改 `deploy/.env` 后需 `up -d --force-recreate` 才会传入容器。

**从 MariaDB 部署迁移过来**
- 快速安装**不会自动切换数据路径或迁移数据**（ADR-019）：显式配置外部库时按该配置连接，连接失败则不就绪，**不会**悄悄回退到 SQLite；
- 显式使用外部库时建议同时设 `GC_DB_BACKEND=mariadb`；只有在新装且**完全未配置**外部库时才用 SQLite（配置缺项会直接报错，不会静默创建空 SQLite）；
- SQLite 与 MariaDB 之间的数据转换需要单独验收（见 [自部署计划](self-hosting-plan.md) D3），切换连接配置本身不搬迁数据；
- 已有 MariaDB 用户请继续使用 [部署文档](deployment.md) 的单镜像 / 双镜像方式。
