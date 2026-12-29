# 任务台账（Backlog）

> 与 [roadmap.md](roadmap.md) 的分工：roadmap 是**计划的批次**，本文是**当前可追踪的任务账**（谁在哪一步、证据是什么）。
> 状态：`DONE` / `DOING` / `TODO` / `BLOCKED`（阻塞原因写在依赖列）。
> 每次交付后更新；`DONE` 必须有证据（测试输出/提交/文档）。

## 1. 已完成（有证据）

| ID | 任务 | 证据 | 完成于 |
|---|---|---|---|
| P0-1 | core 独立运行验证（61 条目 / 真实数据） | `poc/core-runner/`（`node run.mjs refresh` 运行时产出，不入库） | Phase 0 |
| P0-2 | 故障隔离（断网不丢数据、只标 stale） | `run.mjs --break` 输出 | Phase 0 |
| P0-3 | 数据源兼容性矩阵 + 缺口根因 | `docs/data-sources.md` §2–§3 | Phase 0 |
| P0-4 | MariaDB 17 表 DDL（离线生成 + 方言校验 45/45） | `poc/db/out-ddl.sql`、`validate-ddl.mjs` | Phase 0 |
| P0-5 | 参考项目许可证矩阵 | `docs/references.md` | Phase 0 |
| P0-6 | Hermes 事实调研（MCP/无 LLM cron/飞书+QQ/at-least-once） | 调研存档不随公开仓库分发；事实以官方文档为准 | Phase 0 |
| P0-7 | Phase 0 报告 + 12 份文档 | `docs/phase0-report.md` 等 | Phase 0 |
| FIX-1 | 重试预算（无限重试 → 3 次 + 退避 + 429 Retry-After） | `transport.test.mjs` 9 用例 | 2026-11-23 |
| FIX-2 | 身份反例（14 天同名两期被合并） | `upsert.test.mjs` ⑨ | 2026-11-23 |
| FIX-3 | **条目级 25s 共享截止时间**（复核 F1） | `transport.test.mjs` ⑩⑪⑫⑬ | 2026-11-23 |
| FIX-4 | **缺来源不自动匹配 / 缺 ID 不清身份**（复核 F2） | `upsert.test.mjs` ⑭⑮⑯ | 2026-11-23 |
| DEC-1 | 第一轮 9 项决策落 ADR-001~010 | `docs/decisions.md` | 2026-11-23 |
| DEC-2 | 第二轮 7 项决策落 ADR-011~017 | `docs/decisions-round2.md` | 2026-11-23 |
| A1 | pnpm monorepo 骨架 + `.nvmrc` + CI workflow | `package.json`、`pnpm-workspace.yaml`、`.gitea/workflows/ci.yml` | 2026-11-23 |
| A2 | 本地门禁（沙箱友好，单进程 29 用例） | `node scripts/gate-local.mjs` → 29 pass | 2026-11-23 |
| B1 | transport（重试/预算/条目作用域） | `packages/calendar-adapter/src/transport.mjs` | 2026-11-23 |
| B3 | 身份与写入决策（三段匹配 → 稳定四元组 + 待核对） | `packages/calendar-adapter/src/upsert.mjs` | 2026-11-23 |
| A4 | Gitea 私有仓库 `<owner>/gacha-center` + 首推 + tag `v0.1.0-phase0` + Release | 远端仓库 / Release #82 | 2026-11-23 |
| A5 | CI 首次绿灯（Node 24.22.3 + pnpm 11.5.2 + 单测 29） | run #4 conclusion=success（31s） | 2026-11-23 |
| ENV-1 | WSL2 环境探明（Ubuntu 26.04 / Node 24.21 / Docker 29.7） | 本机 WSL 探测输出 | 2026-11-23 |
| T1/C1 | **建库 + 专用账号**（`gacha_center_dev` + gc_app/gc_migrate） | root 一次性 bootstrap；`SHOW GRANTS` 仅本库；gc_app 建表被 1142 拒绝 | 2026-11-23 |
| T2/C2 | **45 条 DDL 落库 + preflight + 回滚验收** | `db:verify` → 11/11（结构/唯一键/FK/JSON/UTC/no-op/回滚）；10.11 容器 up/down/up 复验 | 2026-11-23 |
| T-A M2 | **鉴权 + 幂等**：api_clients（sha256）、Bearer+scope 钩子、token CLI、Idempotency-Key 包裹器、迁移 0001 | 6 个框架用例；真库 E2E 401/403/复放/409 | 2026-11-24 |
| T-B M2 | **个人进度五态**：repo + `/todos` + `POST/DELETE /events/:id/progress` | 18 单测；真库探针 22/22；同步 3 轮进度不变 | 2026-11-24 |
| T-C M2 | **月卡 CRUD + 续费**（单事务、作废旧提醒、历史） | 14 单测；真库探针 10/10；E2E 到期日 12-05→01-04 | 2026-11-24 |
| T-D M2 | **提醒链路**：物化（INSERT IGNORE）、due 租约、ack（providerMsgId）、模拟发送器、ops 接口、调度器 | 11 物化单测 + 6 路由/调度单测；真库 8/8（含回执丢失/超 limit） | 2026-11-24 |
| T5/C3 | **apps/server 骨架**：`/health`（脱敏）+ `/api/v1/capabilities` + 只读 `/api/v1/events`；OpenAPI 从 zod 生成 + CI diff | 8 个 inject 单测；真库实测 3 端点；gate 69 | 2026-11-24 |
| T3/B4 | **syncAll 编排**（逐条目 25s 预算/短事务/失败隔离/`sync_*` 记账/stale 精确到来源+侧/待核对幂等/主条+明细去重） | gate 61 用例全绿；真库七款 34 条；重跑零变更；探针生命周期 `verify-sync-db` 14/14 | 2026-11-23 |

## 2. 正在进行 / 下一步（按依赖排序）

| ID | 任务 | 依赖 | 验收 |
|---|---|---|---|
| T5/C3 | `apps/server`：`/health`（脱敏）+ `/capabilities` + 只读 `/events`；OpenAPI 从 zod 生成并 CI diff | T2/T3 已就绪 | 3 端点契约一致、stale 透出 |
| B2 | core 的配置/缓存 storage 适配 MariaDB（现在仍是 `_local/core-state.json` 文件） | T2 已就绪 | 冷/热启动两轮结果一致 |
| C3 | `/games` `/events` `/events/upcoming` | B2 | OpenAPI 一致、时区正确、stale 透出 |
| C4 | 月卡 CRUD + renewals（单事务 + 作废旧提醒） | C2 | 续费后到期日正确、未发提醒作废、历史可追 |
| C5 | 进度 API + 公开数据不覆盖 | C3 | 同步 3 轮个人状态不变 |
| C6 | 提醒物化 + `/reminders/due` + ack + 模拟发送器 | C4 | 你要求的 7 项（含"发送成功但回执丢失"、"超 limit 未领取"） |
| D1–D8 | Web 六页 + 三视图 + 响应式 + 深色 | C3/C4 | 移动端可用；四态齐全 |
| E1–E4 | Dockerfile/compose/备份恢复/监控 | C 系列 |部署主机一键起；恢复演练 RTO≤30min |
| F1–F5 | Hermes：SKILL/简报/提醒/运维脚本/MCP | E 验收 | 无 LLM 脚本静默语义正确 |

## 3. 阻塞与待确认

| # | 事项 | 状态 | 说明 |
|---|---|---|---|
| BLK-1 | 建库与账号 | ✅ 已解除（2026-11-23） | 管理员授权 root 一次性执行 `_local/00-bootstrap-dev.sql`；之后 root 封存 |
| BLK-2 | 迁移真机验收 | ✅ 已解除（2026-11-23） | 45 DDL 落库；二次 no-op；回滚写入验收通过 |
| BLK-3 | CI runner | ✅ 已解除 | run #755 在 `c5de06f` 上 success |
| BLK-4 | 开发环境迁移 WSL | ✅ 已执行 | 仓库已在 ext4（`~/projects/gacha-center`）；Node 24.21 / Docker 29.7 |
| BLK-5 | M1 剩余 | ✅ 已解除 | T5 完成；九条验收证据见 [m1-acceptance.md](m1-acceptance.md) |

## 4. 已知技术债（不阻塞，但要记账）

| # | 债 | 影响 | 计划 |
|---|---|---|---|
| TD-1 | adapter 模块是 `.mjs` 而非 TS | 与 AGENTS "TypeScript" 不一致 | ✅ 已转 `.ts`；`pnpm typecheck`（tsc --noEmit）进 CI 硬门禁 |
| TD-2 | 无 `pnpm-lock.yaml` | — | ✅ 已有 lockfile；`pnpm install --frozen-lockfile` 验证通过 |
| TD-3 | PoC 与 adapter 代码重复（transport/upsert 两处） | 维护两处易漂移 | ✅ 已删 `poc/core-runner/transport.mjs`、`poc/db/upsert.mjs`、`identity-check.mjs` 及其测试；`poc/db/schema.ts`/`out-ddl.sql` 标注为历史证据 |
| TD-6 | `poc/db/schema.ts` 是 Phase 0 旧结构 | 与 ADR-004/005 不一致，易误导 | ✅ 真源已迁到 `packages/database/src/schema.ts`；PoC 草案已标注历史证据 |
| TD-7 | **core 0.14.1 不提供逐条公告 URL / 公告 ID / 子项 ID** | ① 的"公告永久链接"只能记录到来源页；稳定四元组身份暂不可用（ADR-012 选 C，不伪造） | 升级 core 或为关键来源写自有解析器（需人工核对原文） |
| TD-8 | 采集间隔/调度器未接入（当前手动 `pnpm sync`） | 自动刷新（C9）未做 | T5 之后在 server 内加调度器（≥15 分钟，AGENTS §3.7） |
| TD-9 | core 配置/缓存仍是文件 | 冷启动缓存不随库迁移 | backlog B2（MariaDB storage） |
| TD-4 | `needs_review` 的确认/驳回操作未实现 | 只是模型位 | C5 之后做，含"确认新一期/确认为改期/驳回+恢复" |
| TD-5 | 缺口补源（鸣潮活动 / BA 活动 / 碧蓝航线国服卡池） | 三款非双侧 | B4 之后排期（需要人工核对原文） |

## 5. 里程碑对照

| 里程碑 | 出口标准 | 当前 |
|---|---|---|
| M0 Phase 0 | 报告 + PoC + 文档 | ✅ |
| M1 骨架 + 采集管道 | 真实公告入隔离库；改期保进度；新一期独立；断源保数据 | ✅ 已验收并合并 main（PR #1） |
| M2 个人数据 + 提醒 | 月卡/进度/提醒 API + 幂等 | ✅ 已验收并合并 main（PR #2） |
| M3 Web | 6 页可用 | ✅ 已验收并合并 main（PR #3） |
| M4 部署稳定性 | Compose + 备份恢复 | ✅ 本机 Docker 验收；部署主机待手动执行 |
| M5 Hermes | 简报 + 提醒 + 告警 | ⬜ |