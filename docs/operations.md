# 运维手册（监控 / 故障 / 备份恢复）

> 面向：未来的 Hermes（或任何接手的人）。目标 —— **只读文档 + 调 API，就能判断系统是否健康并处理常见故障**。
> 全部指标都可从 `GET /api/v1/ops/*` 与 `GET /health/detailed` 获得，**不需要连数据库**。

## 1. 健康判据（三分钟体检）

按顺序看这 6 个数，任一异常即定位到具体模块：

| # | 采集点 | 正常 | 异常含义 | 处置 |
|---|---|---|---|---|
| 0 | `GET /health/ready`（经 web 同源） | `200 {status:"ready",db:"ok"}`（最坏约 3s：取连接+查询各 1.5s 预算） | DB 断开/连接失败 → **503 not_ready** | 见 §3.1；Compose 探针 `timeout=5s` 也用此端点 |
| 1 | `GET /health` | `200 {status:"ok"}` | 进程挂了/端口不通（**不代表 DB 可用**） | `docker compose ps` → 重启 api |
| 2 | `GET /health/detailed`（read scope） | `database:"ok"` 且 `sync.lastStatus=ok` | DB 连不上 / 最近同步失败 | 见 §3.1 / §3.2 |
| 3 | `ops/sync-status.lastSyncAt` | ≤ 2×同步间隔（40 min） | 同步停了 | 见 §3.3 |
| 4 | `ops/sync-status.games[].failStreak` | 0–1 | ≥3 说明源站改版/被限 | 见 §3.4 |
| 5 | `ops/reminders/backlog.oldestDueAt` | < 30 min | 提醒队列积压（没人在发） | 见 §3.5 |
| 6 | `ops/sync-status.games[].stale` | 很少为 true | 大面积 stale = 网络类故障 | 见 §3.6 |
| 7 | `GET /api/v1/ops/alerts` | `items=[]` | 有源**连续失败 ≥3 轮** → 断源告警 | 见 §3.4；Hermes 用 `source-alert.sh` 轮询推送 |

> **`okAt` 不能单独用**：core 的 `okAt` 只在"两侧都拿到新数据"时更新，一侧 nomatch 会停摆（实测 `1970`）。健康度看 `sync_run_items` 的逐侧结论。

## 2. 指标与阈值

| 指标 | 来源 | 告警阈值 |
|---|---|---|
| 最后成功同步 | `sync_runs.finished_at`（status=ok） | > 6h |
| 单源连续失败 | `source_health.failStreak` | ≥ 3（`GET /api/v1/ops/alerts`；≥5 标 critical） |
| 单源持续 nomatch | `source_health.nomatchStreak` | ≥ 10（可能是源站真没内容，也可能是解析器坏了） |
| 提醒积压最老 | `reminder_occurrences` where status=pending | `due_at` 超 30 min |
| 提醒失败率 | `notification_log` 近 1h | > 10% |
| API 5xx | 日志 | 5 分钟内 > 5 次 |
| DB 连接池 | `/health/detailed` | 等待 > 0 持续 1 min |

**建议给 Hermes 的两个脚本**
- `ops-watch.sh`（每小时）：拉 §1 的 6 个数，任一越线就输出告警文本（空输出=静默）。
- `sync-fail-watch.sh`（每 30 分钟）：只查 `failStreak ≥ 3` 与 `stale` 面积。

## 3. 常见故障与处置

### 3.1 数据库连不上
1. `docker compose logs api --tail 100 | grep -i "mysql\|ECONN"`；
2.部署主机上 `mysqladmin ping -h <host> -u gacha_center_app -p`；
3. 检查 `.env` 的 `DATABASE_URL`（密码是否过期、host 是否变成容器网段不可达）；
4. **不要**为了恢复而去动 MariaDB 的全局配置；只碰 `gacha_center` 库与 `gacha_center_app` 账号。

### 3.2 调度器停摆

采集范围由设置页 `syncScope` 决定：`all` 沿用部署 `SYNC_TARGET_IDS`（未配置则全部目录），`followed` 只采集服务端已保存的关注区服；服务器启动时先登记完整来源目录。空关注轮次会写一条 `sync_runs.status=skipped`（reason=`followed_empty`），首页显示「暂无关注区服，本轮未采集」，上次实际采集结果仍保留在历史记录中。

服务启动时会读取最近一次完成采集的 `finished_at` 与最近一次调度尝试 `started_at`：没有历史记录或完成时间已超过 `SYNC_INTERVAL_MINUTES` 会立即补跑；最近尝试仍在运行且未超过两个间隔时不会重复抓取，超过两个间隔视为崩溃残留并恢复；若最近完成未到间隔，则按剩余时间安排首拍。健康摘要 `sourceSummary.inScope.overdue` 单独统计超过两个采集间隔未检查的范围内来源。
- 症状：`/health/detailed.sync.lastStatus` 长期不是 `ok`，或日志超过 2×`SYNC_INTERVAL_MINUTES` 没有 `[scheduler] 采集完成`。
- 说明：`/health/detailed.sync.scheduler` 返回 `enabled/intervalMinutes/startedAt/lastTickAt/syncing/syncStartedAt`；逐源状态见 `/api/v1/ops/sync-status`。
- 处置：`docker compose logs -f api | grep scheduler` 看启动与每轮结果；`docker compose restart api`；
  若反复失败，看 `source_health.lastError`（源站改版/超时）。
- 参数保护：`SYNC_INTERVAL_MINUTES` 非数字/Infinity/越界会被服务端钳制（<15 钳到 15，超 1440 钳到 1440，非法回退 20），启动日志会打印钳制告警。

### 3.3 同步停止（进程活着但没数据）
1. 手动触发（当前没有 `POST /ops/sync`，用容器内 CLI）：
   ```bash
   docker compose -f deploy/compose.yaml exec -T api node apps/server/scripts/sync-once.ts
   ```
2. 看 `sync_runs` 最近 5 条：`status=partial/failed` + `error_summary`（`GET /api/v1/ops/sync-status` 也可看逐侧状态）；
3. 若是全局网络问题（大面积 down）→ 检查部署主机出网/DNS；
4. **注意**：失败不会清空数据，页面仍显示上次内容（标 stale），**不需要**回滚。

### 3.4 单个源失效（failStreak 涨 → 告警）

- 连续 3 轮失败即进入 `GET /api/v1/ops/alerts`（只读 scope；`items=[]` 表示正常）。
- Hermes 侧用 `integrations/hermes/scripts/source-alert.sh`（no_agent cron，空输出=静默）。

这是**最常见的长期问题**（源站改版）。
1. 确认是"真失效"还是"真没内容"：`nomatch` 连续多轮且其他游戏正常 → 可能源站没活动，不必处理；`down` 持续 → 真失效；
2. 看 `source_health.lastError`（如 `HTTP 567` / `超时` / `解析异常`）；
3. 处置顺序：
   a. 升级 `gacha-calendar-core` 到最新版（最常见解法，改一行版本号）；
   b. 若仍不行 → 该游戏切到备选源（`sources.is_active` 切换；core 的 `altSources` 已提供）；
   c. 仍不行 → 临时 `customEntries` 手工补录（数据要标 `trust=manual`）；
   d. 记录到 `docs/handover.md` 的已知问题；
4. **禁止**为了"看起来有数据"而把 lastError 清掉或伪造条目。

### 3.5 提醒积压（oldestDueAt 老）
1. 先确认是谁该发：`GET /reminders/due?channel=feishu` 有没有返回？有 → **发送方（Hermes）没在跑**，不是我们的问题；
2. 我们侧检查：物化器是否在跑（每分钟插 `reminder_occurrences`）；表是否有异常膨胀（同一 stage 重复插入 = 唯一键失效？）；
3. 处置：修 Hermes cron；或临时手工 `ack`（`result=skipped`）清理积压，不要直接删表。

### 3.6 大面积 stale
- 通常是出网故障（DNS/代理/防火墙）。此时**不要**手动清 stale：恢复网络后下一轮自动转 ok。
- 若长时间不恢复，页面会一直显示旧数据 —— 这是**设计行为**（宁旧不空），需要告知用户"数据可能过期"。

## 4. 备份

| 项 | 频率 | 方式 |
|---|---|---|
| 全库 | 每日 03:00（建议 cron/systemd timer） | `deploy/backup.sh`（自动校验，失败非 0） |
| 迁移前 | 每次 | 手动运行同一脚本，文件名带版本/日期 |
| 保留 | 全库 14 天 | `find ... -mtime +14 -delete`（人工/定时任务） |

```bash
set -a; . deploy/.env.migrate; set +a
MYSQL_PWD="$GC_DEV_DB_MIGRATE_PASSWORD" MARIADB_CLIENT_IMAGE=mariadb:13.0.2 \
  ./deploy/backup.sh backups/gacha-$(date +%F-%H%M).sql.gz
```

脚本保证：dump 失败 → **非 0 退出并删除临时文件**；`gzip -t`、大小、解压后 `CREATE TABLE` 均通过才原子落盘；dump **不含** `CREATE DATABASE`/`USE`（恢复只能进指定库）。

**验证备份可用**（每月一次）：用 `restore.sh` 恢复到 `gacha_center_verify` 临时库，跑 §5 的冒烟。

## 5. 恢复（RTO 以应用可用为终点）

```bash
# 1) 停写入
docker compose -f deploy/compose.yaml stop api
# 2) 恢复到**空**的指定库（脚本拒绝旧格式/非空库；原库不会被写）
set -a; . deploy/.env.migrate; set +a
MYSQL_PWD="$GC_DEV_DB_MIGRATE_PASSWORD" MARIADB_CLIENT_IMAGE=mariadb:13.0.2 \
  ./deploy/restore.sh backups/gacha-XXXX.sql.gz gacha_center_restore
# 3) .env.api 的 GC_DEV_DB_NAME **和** GC_EXPECTED_DB_NAME 同时改成恢复库（只改一个 → preflight exit 1）
#    并给应用账号授予恢复库 DML：GRANT SELECT,INSERT,UPDATE,DELETE ON <恢复库>.* TO '<app用户>'@'%';
docker compose -f deploy/compose.yaml up -d --force-recreate api   # start 不会重读 env
# 4) 鉴权冒烟（先设置 TOKEN）
TOKEN='***'
./deploy/smoke.sh http://127.0.0.1:8080 "$TOKEN"
```

- 安全校验：备份含 `USE`/`CREATE DATABASE` → exit 3；目标库非空 → exit 4（`--allow-nonempty` 仅用于隔离/废弃库）。
- 验证真的连到恢复库：恢复库加标记（如事件标题前缀 `[RESTORE]`），鉴权 API 读得到；原库数据不变。
- **RTO 定义**：`restore.sh` 开始 → `smoke.sh` 通过。本机手册式演练（MariaDB 13.0.2 + 双库名/授权 + API 重建 + 标记验证）≈**3.5s**（小库）。
- 恢复账号权限：目标库 `SELECT/INSERT/UPDATE/DELETE/CREATE/DROP/ALTER/INDEX/REFERENCES/LOCK TABLES`。
- RPO ≤ 24h、RTO ≤ 30min（目标）。

## 6. 日志

| 来源 | 位置 | 关注 |
|---|---|---|
| api | `docker compose logs api`（JSON 行，含 `reqId`） | 5xx、`sync_failed`、`claim_conflict` 异常增多 |
| web | nginx access/error | 404 激增（前端路由配置错） |
| 同步明细 | DB `sync_runs` / `sync_run_items` | 逐侧耗时与失败原因 |

日志脱敏规则：不打印 `Authorization`、`DATABASE_URL`、`claimToken`、`providerMsgId` 全文（只留前后 4 位）。

## 7. 需要人工介入的事件（不要自动化）

- 数据库结构变更；
- 任何 DELETE（含清理 stale 数据、归档 vanished）；
- 轮换 token；
- 升级 MariaDB / Node 大版本；
- 修改 Hermes 的 cron 与通道配置；
- 回滚只换镜像标签（`API_IMAGE/WEB_IMAGE` 指到旧 sha 标签），不要用同标签覆盖后再"回滚"。

## 8. 例行维护（建议写进日历）

| 周期 | 事项 |
|---|---|
| 每周 | 看一次 `/ops/sync-status`（有没有新增长期 failStreak） |
| 每月 | 恢复演练一次；检查备份大小趋势 |
| 每季 | 升级 `gacha-calendar-core` 到最新 + 回归一次七款数据 |
| 每半年 | 依赖大版本评估（fastify/drizzle/vue/node） |