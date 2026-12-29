# M4 验收报告（Docker Compose · 局域网 · 审计加固后）

> 基线：分支 `feat/m4-deploy`（PR #5；head `ad565ba`，合并 `c0fb07c`）。验收环境：WSL2 / Docker 29.7.2 / Compose 5.5.0；
> 外部 MariaDB **13.0.2（与部署主机一致）**；隔离恢复实例 **mariadb:13.0.2** 容器。部署主机未直接操作。

## 0. 结论

**M4 本机部署验收已关闭（PR #5 合并 `c0fb07c`）**。交付物在本机 Docker 通过验收：镜像可构建、Compose 可启动、迁移可执行/重复 no-op、局域网页面与鉴权 API 可用、调度可开启、
**备份失败可检测且不落假文件、恢复只写指定库、RTO 以鉴权冒烟为终点（≈4.9s）**。三项高危审计项已修复；剩余未完成项见 §7 台账。

## 1. 交付物（审计加固后）

| 文件 | 说明 |
|---|---|
| `deploy/compose.yaml` | api + web + migrate；**read_only rootfs**、tmpfs、内存/CPU 限额、`/health/ready` 探针、`API_IMAGE/WEB_IMAGE` 标签 |
| `deploy/api.Dockerfile` / `web.Dockerfile` / `nginx.conf` | api node:24 直跑 TS；web nginx 静态 + 同源 `/api` `/health/` 代理 |
| `deploy/backup.sh` | `set -euo pipefail`；失败非 0 并清临时文件；gzip/大小/解压 `CREATE TABLE` 校验；**dump 不含 `--databases`** |
| `deploy/restore.sh` | 只写入显式目标库；恢复后校验 `schema_migrations/events/subscriptions` |
| `deploy/smoke.sh` | 鉴权冒烟：`/health/ready` + `/health/detailed` + `/api/v1/capabilities` + `/api/v1/events` |
| `.env.api.example` / `.env.migrate.example` | **按角色隔离**：api 无迁移凭据、migrate 无应用凭据；各自独立 `GC_EXPECTED_DB_NAME` |
| `docs/deployment.md` / `docs/operations.md` | 部署/回滚（镜像 tag）/备份恢复（RTO 定义）/健康判据 |

## 2. 运行状态与健康

```text
gacha-center-api-1  Up (healthy)  8787/tcp
gacha-center-web-1  Up (healthy)  0.0.0.0:8080->80/tcp
```

| 检查 | 结果 |
|---|---|
| 迁移（重复执行） | `[migrate] 无待应用迁移（二次运行 no-op）`，preflight 库名/字符集通过 |
| `/health` | 200 `{"status":"ok"}`（仅进程存活） |
| `/health/ready` | 200 `{"status":"ready","db":"ok"}`（DB 探测；经 web 同源代理） |
| **DB 断开演练（停容器）** | ready=200 → 停 DB 后 **503 `not_ready/unavailable`**，`/health` 仍 200 |
| **DB 网络黑洞（断网）** | 断开 DB 所在容器网络后 `/health/ready` 在 **1.51s** 返回 **503**（pingDb 1.5s 有界超时并销毁池连接），不再挂死 |
| **探针取连接超时泄漏（复审反例）** | `connectionLimit=1` 占用唯一连接 → pingDb 120ms 超时返回 false → 归还后**迟到连接被 release**（单测断言）；随后普通查询 **4ms** 成功 |
| 容器加固 | `ReadonlyRootfs=true`；api mem 512M/cpu 1.0，web 128M/cpu 0.5 |
| 就绪探针预算 | 取连接 1.5s + 查询 1.5s，**最坏约 3s**（取连接接近超时后才获得连接、查询又卡住）；仍小于 Compose 探针 `timeout: 5s`，不阻塞合并 |
| 局域网（Windows 宿主） | `http://192.0.2.20:8080/` 与 `/health` 均 **200** |

## 3. 环境变量隔离（复审高危项）

- 渲染后的 **api 环境变量中 `GC_DEV_DB_MIGRATE_*` / `MIGRATION_DATABASE_URL` 计数 = 0**；
- **migrate 服务只含迁移账号**，`GC_EXPECTED_DB_NAME` 来自 `.env.migrate`，compose 不再用目标库名覆盖；
- `compose config` 使用三份 `.env*.example` 通过（CI 亦校验）。

## 4. 调度参数校验（复审高危项）

新增 `normalizeSyncIntervalMinutes` / `normalizeMaterializeIntervalMs`：

| 输入 | 结果 |
|---|---|
| `20` / `"20"` | 20 |
| `14.9` / `1` | 钳制 **15** |
| `"abc"` / `""` / `null` / `Infinity` / `0` / `-5` | 回退 **20**（绝不生成 1ms 定时器） |
| `1e9` / `40000` | 钳制 **1440** |
| materialize `NaN/Infinity` | 回退 60s，范围 [30s, 1h] |

单测 `apps/server/test/scheduler.test.mjs` 6 例通过；启动日志会打印钳制原因。

## 5. 备份 / 恢复 / RTO（复审高危项）

环境：源库 **MariaDB 13.0.2**（真实开发库）；客户端 `mariadb:13.0.2`；目标为隔离 MariaDB **13.0.2** 容器。

| 场景 | 结果 |
|---|---|
| 正常备份 | `[backup] ok`；17 KB；`gzip -t`、解压 `CREATE TABLE` 均通过；sha256 打印 |
| **错误密码备份** | exit **1**，输出明确失败，**未留下目标文件**（`FILE_LEFT=no`） |
| dump 内容 | `CREATE DATABASE`/`USE` 计数 **0**（恢复无法写回原库） |
| **旧格式备份（含 USE）** | restore **exit 3** 拒绝；原测试库 1 行未被写入 |
| **非空目标库** | 默认 **exit 4** 拒绝且原数据不变；`--allow-nonempty` 仅隔离库显式覆盖 |
| 恢复到空库 | ok；`schema_migrations/events/subscriptions = 3/34/1` |
| **只改连接库名（错误用法）** | API preflight **exit 1**：`当前库名 "audit_restore"，期望 "gacha_center_dev"` |
| **双库名 + 应用账号授权后切换** | 恢复库标记 `[RESTORE]` 经鉴权 `/api/v1/events` 可读；`/health/ready` 200；原库 counts 保持 `34/1/79` |
| 应用可用（鉴权冒烟） | `/health/ready`、`/health/detailed`、`/api/v1/capabilities`、`/api/v1/events` 全 PASS |
| **RTO（restore 开始 → 双库名切换/授权/API 重建 → 冒烟通过）** | **3,491 ms（≈3.5s）**（小库；目标 ≤30min） |
| 计数一致性 | 源/恢复 `events 34 / subscriptions 1 / reminder_occurrences 93 / schema_migrations 3` |
| 恢复账号权限 | 补齐目标库 DDL + `LOCK TABLES` 后导入成功；手册已写明 |

> 注：MariaDB 13 服务端若由旧版本升级且未 `mariadb-upgrade`，`--routines` 会因 `mysql.proc` 元数据版本失败；
> 备份脚本默认 `--skip-routines --skip-triggers`（本项目无存储过程），避免"失败但文件看似有效"。

## 6. 页面与调度

- Playwright（容器 web 入口）桌面/移动 × 6 页 = **12 页截图**，**0 console error / 0 失败请求**；截图在 `_local/screens-m4/`；
- `ENABLE_SYNC_SCHEDULER=1`、`SYNC_INTERVAL_MINUTES=20`，日志 `[scheduler] 已启动：提醒物化 60s；采集 20min`；
- 容器内真源采集七款成功；历史轮次日志 `ok=11 / nomatch=2 / down=0`。

## 7. 未完成 / 台账（不阻塞 M4 关闭，但已登记）

| 项 | 状态 | 计划 |
|---|---|---|
| **连续三轮断源触发告警** | ✅ 已实现（M5-a）：`GET /api/v1/ops/alerts`（failStreak≥3，≥5 critical）+ Hermes `source-alert.sh`；隔离库演练见 M5 验收 | 已闭环 |
| 备份定时任务 | ❌ 未安装（脚本可用；需宿主 cron/systemd timer） |部署主机部署时加 |
| 镜像瘦身 | api 528 MB（node 直跑 TS） | M5 前优化 |
| 公网反代 | 不在范围（仅反代 web） | 使用者负责 |
|部署主机实机部署 | 未执行（按 deployment.md §7 手动） | 使用者执行 |

## 8. 回滚

1. `API_IMAGE/WEB_IMAGE` 指向旧 sha 标签（发布前 `docker tag` 保留），`up -d --no-build`；
2. 数据库迁移只向前；结构回滚前先 `backup.sh` 并人工评估；
3. 无新增迁移（M4 仅容器化/应用代码），回滚只需换镜像。
