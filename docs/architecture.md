# 系统架构

> 状态：Phase 0 定稿草案（待决策确认）｜最后更新：2026-11-23
> 相关：[Phase 0 预研报告](phase0-report.md)、[数据库设计](database.md)、[API 契约](api.md)

## 1. 架构目标与约束

| # | 约束 | 架构含义 |
|---|---|---|
| C1 | 应用独立于 DSH Desktop 运行；PC 关机部署主机仍工作 | 无任何 DSH 运行时依赖；只依赖 MIT 的 `gacha-calendar-core` 单文件 |
| C2 |部署主机优先复用已有 MariaDB | 只建独立库 + 最小权限账号；不引入第二个数据库引擎 |
| C3 | 前端与 Agent **不得直连数据库** | 唯一的写入口是 Fastify API |
| C4 | Hermes 离线时 Web 仍可用 | API 不依赖 Hermes；提醒只是"队列"，不是"总线" |
| C5 | 采集与个人数据不互相覆盖 | 表级分离（`events` vs `event_progress`）+ 不同写入路径 |
| C6 | 单人自托管、长期可维护 | 单进程 API + 内置调度器；依赖大件不超过 3 个 |
| C7 | 数据准确性优先于覆盖率 | `time_confidence` / `trust` / `stale` 三个字段贯穿全链 |

## 2. 系统上下文

```mermaid
flowchart LR
  subgraph outside["外部世界"]
    SRC["游戏官方站 / 社区 Wiki<br/>（bwiki、米哈游、库街区、GameKee、官网…）"]
    HERMES["Hermes Agent (部署主机)<br/>飞书 / QQ / Cron / LLM"]
  end
  subgraph user["你"]
    BROWSER["浏览器 / 手机"]
  end
  subgraph gc["Gacha Center (Docker)"]
    API["API + 调度器"]
    DB[("MariaDB<br/>gacha_center")]
  end

  SRC -->|"匿名 HTTP（超时/重试/限速）"| API
  API --> DB
  BROWSER -->|"REST /api/v1"| API
  HERMES -->|"REST /api/v1（Bearer）<br/>+ MCP 薄壳 / 无 LLM cron 脚本"| API
  API -.->|"不主动推送<br/>（可选 webhook，Phase 4 评估）"| HERMES
```

**关键决定**：默认**只做拉（pull）不做推（push）**。Hermes 用 cron 拉 `/reminders/due`，我们不用公网回调、不持有飞书/QQ 凭据。这样两端可以各自重启、各自升级。

## 3. 组件与模块边界

```mermaid
flowchart TB
  subgraph web["apps/web (Vue 3)"]
    PAGES["pages: Dashboard / Calendar / Subscriptions / Game / Todos / Settings"]
    STORES["Pinia: catalog / calendar / prefs"]
    UI["components + shadcn-vue + Tailwind"]
    FC["FullCalendar 适配层"]
    PAGES --> STORES --> UI
    PAGES --> FC
  end

  subgraph server["apps/server (Fastify)"]
    ROUTES["routes: games / events / subscriptions / progress / reminders / ops"]
    JOBS["scheduler: sync（15–30min）/ reminders-materialize（1min）"]
    AUTH["auth: Bearer + scope"]
    ROUTES --> AUTH
  end

  subgraph pkgs["packages"]
    SHARED["shared<br/>zod schema + 类型 + 常量"]
    DB["database<br/>drizzle schema / 仓库层 / 迁移"]
    ADAPTER["calendar-adapter<br/>core 适配器"]
  end

  CORE["gacha-calendar-core (MIT, 单文件 1.9MB)"]

  ROUTES --> DB
  JOBS --> ADAPTER
  ADAPTER --> CORE
  ADAPTER --> DB
  ROUTES --> SHARED
  ADAPTER --> SHARED
  DB --> SHARED
  STORES -->|"REST"| ROUTES
```

**边界规则（可 lint 化）**
1. `apps/server` **不得** `import 'gacha-calendar-core'` —— 只能经 `packages/calendar-adapter`。
2. `apps/web` **不得** import `packages/database`（否则类型会把 SQL 泄漏到前端）。
3. 只有 `packages/calendar-adapter` 知道 core 的 Result JSON 形状；其它模块只认 `packages/shared` 的 DTO。
4. `packages/shared` 不允许 import 任何运行时依赖（纯 schema/类型/常量）。

## 4. 数据流

### 4.1 采集与入库

```mermaid
sequenceDiagram
  participant J as 调度器
  participant A as calendar-adapter
  participant C as gacha-calendar-core
  participant S as 源站
  participant R as 归一/变更检测
  participant D as MariaDB

  J->>A: syncAll(trigger=cron)
  A->>D: 读关注区服 + 缓存状态
  A->>C: refresh()（已注入 Node transport/storage）
  C->>S: 多个 GET（bwiki / 官方 API …）
  S-->>C: HTML / JSON
  C-->>A: Result JSON（games[]: gacha[], events[], fail, stale）
  A->>R: 每条 → 归一 DTO（external_key / time_confidence）
  R->>D: 单事务：upsert events + 写 event_changes
  A->>D: 写 sync_runs / sync_run_items / source_health
  A-->>J: 汇总（ok/nomatch/down 计数）
```

**失败路径**：任一侧 `down` → 该侧所有行 `is_stale=1` + `event_changes(source_failed)`；**结果集不变**、不 DELETE。请求级超时 25 s、整轮硬上限 120 s、条目并发上限（沿用 core 内部调度）。

### 4.2 提醒物化与投递

```mermaid
sequenceDiagram
  participant J as 提醒物化器（每分钟）
  participant D as MariaDB
  participant H as Hermes cron 脚本（no_agent）
  participant F as 飞书 / QQ

  J->>D: 扫描 events/subscriptions（未来窗口）
  J->>D: INSERT IGNORE reminder_occurrences（唯一键=防重）
  H->>D: （经 API）GET /reminders/due?channel=feishu
  D-->>H: items[]（含 claimToken，租约 120s）
  H->>F: 实际投递
  H->>D: POST /reminders/{id}/ack {claimToken, providerMsgId}
  D-->>H: sent / failed（failed 下轮可重试）
```

### 4.3 个人数据写入（与公开数据永不相交）

```mermaid
flowchart LR
  U["用户（Web/Agent）"] -->|"POST /events/:id/progress"| API["API"]
  API -->|"UPSERT event_progress<br/>(user_id,event_id)"| P[("event_progress")]
  SYNC["同步任务"] -->|"只写 events / event_changes"| E[("events")]
  P -.->|"读时 join，不写"| E
```

**物理约束**：同步任务的连接**只有** `events` / `event_changes` / `sync_*` 的写权限（可再拆 DB 账号），个人表只由 API 写。这比"代码里小心"更可靠。

## 5. 技术选型与理由（结论表）

| 层 | 选择 | 理由 | 被否方案 |
|---|---|---|---|
| 采集引擎 | `gacha-calendar-core`（MIT，单文件） | 61 款游戏、零依赖、已实测可在纯 Node 跑 | 自写解析器（工作量 ×10）、Python 重写（不可行） |
| 后端语言 | **Node 26 LTS + TypeScript** | 与 core 同运行时（进程内复用）；与前端共享类型 | Python（需 Node sidecar 或重写解析器） |
| Web 框架 | **Fastify 5** | schema 驱动校验 + OpenAPI 内置生态；比 Express 快 | Express（无原生 schema）、Nest（过重） |
| ORM | **Drizzle + mysql2** | 迁移离线生成（无影子库）、无 Rust 引擎、纯 JS | Prisma（要 shadow DB 权限 + 引擎二进制） |
| DB | **MariaDB（复用部署主机现有实例）** | 你已有；独立库即可 | SQLite（单文件好，但部署主机已有 MariaDB，且多客户端并发写更稳） |
| 前端 | **Vue 3 + Vite + TS + shadcn-vue + Tailwind + FullCalendar + Pinia** | 你的偏好 + 三视图日历一次到位 | React（无技术理由切换） |
| 调度 | 进程内定时器（`setInterval` + 保护锁） | 个人级负载；不引 Redis/BullMQ | 外部队列（过度设计） |
| 日志 | pino → JSON | `docker logs` 可读、可被 Hermes 抓 | 文件轮转（容器里不友好） |
| 鉴权 | Bearer token（sha256 存库）+ scope | 单人自托管不需要 OAuth/OIDC | JWT（无状态但撤销麻烦） |

## 6. 部署拓扑

```mermaid
flowchart TB
  subgraph host["自托管主机（Docker Compose，独立 stack）"]
    WEB["gacha-center-web<br/>nginx:alpine<br/>:8080"]
    API["gacha-center-api<br/>node:26-alpine<br/>:8787 (仅内网)"]
    subgraph existing["部署主机既有服务（不修改）"]
      MDB[("MariaDB<br/>新增库 gacha_center<br/>新增账号 gacha_center_app")]
      HERMES["Hermes Agent<br/>（未来接入）"]
      GITEA["Gitea"]
    end
  end
  BROWSER["浏览器"] -->|"http://<部署机>:8080"| WEB
  WEB -->|"/api 反代"| API
  API --> MDB
  HERMES -.->|"内网 HTTP"| API
  GITEA -.->|"CI 构建镜像"| API
```

- 网络：web/api 在同一 compose 网络；api **不映射到公网**，只在局域网。
- 数据：只有 MariaDB 持有状态；容器可随时重建。
- 备份：`mariadb-dump` 定时到部署主机共享目录（见 [operations.md](operations.md)）。

## 7. 非功能目标（Phase 1 就要守住）

| 指标 | 目标 | 测法 |
|---|---|---|
| 采集一轮（7 款） | < 10 s | `sync_runs.duration_ms` |
| API P95（本地） | < 100 ms | 简单压测（100 并发 × 30 s） |
| 首页首屏 | < 1.5 s（含缓存命中） | Lighthouse |
| 数据陈旧阈值 | 单源失败 3 轮 → 告警；6 小时未成功同步 → 告警 | `source_health` + `/ops/sync-status` |
| 提醒重复率 | **0**（同 stage × channel 最多一次） | 幂等测试 + `notification_log` 对账 |
| 备份恢复 | RPO ≤ 24h，RTO ≤ 30min | 每季度演练一次 |

## 8. 演进路线（架构层面）

| 阶段 | 变化 | 触发条件 |
|---|---|---|
| Phase 1–3 | 单进程 API + 内置调度 | 当前 |
| 若采集变多（>20 区服） | 调度拆为 `gacha-center-worker`（同镜像不同 cmd） | 单轮 > 30 s |
| 若需浏览器渲染源 | 加 `integrations/scraper-python/` 旁路服务（输出 core 兼容 Result 片段） | 出现 JS 渲染型源 |
| 若要多用户 | `user_id` 已预留；加 `users` 表 + 每用户 token | 真实需求出现前不做 |