# PoC 说明（Phase 0）

本目录是 Phase 0 的**可复现验证**，不是生产代码。三个子目录各自独立、互不依赖。

## 目录

```text
poc/
├── core-runner/   # 在纯 Node 里跑 gacha-calendar-core（零依赖）
│   ├── vendor/gacha-calendar-core/core.mjs   # 从上游签出后复制的单文件（MIT）
│   │   （transport 已于 T4 迁到 packages/calendar-adapter/src/transport.ts；run.mjs 直接 import 那里）
│   ├── storage.mjs     # 文件型 storage（core 的 get/set 契约）
│   ├── run.mjs         # CLI：list / refresh / selfcheck（--ids、--break）
│   ├── inspect.mjs     # 把 ts 转成 Asia/Shanghai 可读时间并校验
│   ├── sources.mjs     # 导出每个条目的来源注册表（URL/tz/parserVersion）
│   └── out/            # 运行产物（refresh.json / selfcheck.json / requests.jsonl）
├── db/            # MariaDB 设计验证
│   ├── schema.ts       # ⚠️ 历史证据（旧结构，真源已迁 packages/database/src/schema.ts）
│   ├── gen-ddl.mjs     # 离线生成 DDL（走 drizzle-kit/api，不需要数据库）
│   ├── validate-ddl.mjs# 用 MySQL 方言解析 45 条 DDL
│   └── out-ddl.sql     # Phase 0 生成的 DDL（45 条，历史证据）
│   （upsert 与 identity-check 已于 T4 删除：真实现/测试见 packages/calendar-adapter/src/upsert.ts）
├── api/           # 契约验证
│   ├── server.mjs      # Fastify + OpenAPI 3.1（10 端点，内存仓库）
│   └── dto.mjs         # core Result → API DTO（时区/null 时间/内容指纹）
└── installtest/   # 早期 npm 可用性探测（可删）
```

## 为什么 core 是 vendor 复制而不是 npm 安装

为了证明"**单文件即可运行、零 npm 依赖**"这一结论：直接 `import` 一份 `core.mjs` 就能跑，不需要 `node_modules`。
正式实现会用 npm 依赖 `gacha-calendar-core@0.14.x`（同样的文件）。

## 已知环境限制（仅影响受限沙箱，不影响常规 CI）

| 限制 | 表现 | 规避 |
|---|---|---|
| 禁止子进程管道 | `node run.mjs list \| head` → `EPERM` | 不用管道；或重定向到文件 |
| `node --test`（多进程） | `spawn EPERM` | 用 `node scripts/gate-local.mjs`（单进程） |
| `drizzle-kit` CLI | 内部 spawn esbuild → `EPERM` | 用 `drizzle-kit/api` 的纯函数（`gen-ddl.mjs`） |
| `npm` 默认缓存目录只读 | `EPERM ... npm-cache` | `npm install --cache ./.npm-cache` |
| `curl.exe` | schannel 凭据错误 | 用 Node `fetch` |

## 产物对照（报告里的数字从哪来）

| 报告结论 | 数据来源 |
|---|---|
| 61 个条目 / 七款全在 | `out/games.json`、`run.mjs list` 输出 |
| 刷新 1.2–1.6 s、16–25 请求 | `out/refresh.json` + `out/requests.jsonl` |
| 每条活动的真实时间 | `inspect.mjs` 输出（带 Asia/Shanghai 渲染） |
| 体检 ok/nomatch/unconfigured | `out/selfcheck.json` |
| 断网不丢数据 | `--break` 重跑后的 `out/refresh.json`（stale 标记） |
| 45 条 DDL 合法 | `node validate-ddl.mjs` → 45/45（历史证据） |
| upsert 身份场景 | 现行测试：`packages/calendar-adapter/test/upsert.test.mjs`（16 用例，含 14 天同名两期反例） |
| 提醒幂等 6 条 | `server.mjs` + 附录命令（报告 §7.3） |