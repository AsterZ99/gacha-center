# AGENTS.md — 编程 Agent 工作规范

本文件约束**所有**在本仓库工作的 Agent（含 DSH、Codex、Claude Code、Hermes 等）。优先级高于任何"顺手改一下"的直觉。

> 本项目的特殊前提：**DSH 不必长期在线**。因此"文档 + API + 测试"是交接载体，不是附加物。任何人（或 Agent）接手时，应只靠本仓库的文档与测试就能继续工作。

---

## 1. 硬门禁（改完必须全绿才算完成）

```bash
pnpm typecheck      # TS 类型
pnpm lint           # eslint / prettier
pnpm test           # 单测（node:test + vitest）
pnpm build          # 生产构建
```

- **`test` 里 fail 数必须为 0**（不看总数）。
- 改了 `packages/*` 的公共类型 → 必须同时跑 `pnpm build`，确认 `apps/web` 与 `apps/server` 都能编译。
- 只读文件（`docs/`）也要过 markdown lint（若启用）。

**沙箱注意事项**：本机 DSH 沙箱内 `node --test`（多进程）会 `spawn EPERM`，请用 `node scripts/gate-local.mjs`（单进程依次 import 全部测试）或 `node <file>.test.mjs`；`npm` 需带 `--cache ./.npm-cache`。这些限制**只存在于开发沙箱**，不影响 CI 与部署主机。

## 2. 分支与提交

- `main` 受保护；功能分支 `feat/<scope>-<short>`，修复 `fix/<scope>-<short>`。
- 提交信息：`<type>(<scope>): <一句话>`（type: feat/fix/docs/test/chore/refactor/perf）。
- **一个提交只做一件事**；重构与功能不混在一个提交里。
- 禁止提交：`.env*`（除 `.env.example`）、任何 token/cookie/账号、`node_modules`、数据库导出、`poc/**/out/` 里的临时产物（见 `.gitignore`）。

## 3. 数据与采集纪律（本项目最容易出事的地方）

1. **不得把 core 的 `key`（`genshin:gacha:0`）当主键** —— 它是位置型的。身份优先级见 `docs/decisions.md` ADR-004：
   **`区服 + 来源命名空间 + 稳定公告 ID + 活动子项 ID`** 四元组优先；无稳定 ID 时才允许「同源+同区服+同类型+同标题+窗口重叠+候选唯一」自动匹配；其余一律进 **待核对(`needs_review`)**，保留旧记录。
   **禁止**：按"起始日相差 N 天"合并、仅凭同名把旧行标 `superseded`。
2. **抓取失败不得删除任何已存排期**：只置 `is_stale`，由 API 层标记给前端。
3. **不得把社区/wiki 数据标为 `trust=official`**；来源可信度必须落到 `sources.trust`。
4. **不同区服不得混用数据**：任何写入都必须带 `game_server_id`；跨区服聚合只允许在"展示层按用户选择"发生。
5. **时间可信度按「开始 / 结束」分别记录**（`starts_confidence` / `ends_confidence`）：
   - `inferred` 的开始时间 → **不触发开始提醒**；
   - `unknown` 的结束时间 → **不触发结束提醒**；
   - `starts_at` 为 NULL 但 `ends_at` 为 `exact` → **允许「结束前」提醒**（UI 显示「维护后开始，具体时间待定」）；
   - 只有**确有推算依据**（维护/版本更新公告给出的时刻）才可标 `inferred`，且必须记录推算来源。
6. **不得为采集引入登录态 / Cookie / 浏览器自动化**，除非有明确书面授权并单独评审（当前不需要）。
7. **不得提高采集频率**到 15 分钟以内，除非有实测依据并记录在案。
8. 修改 `packages/calendar-adapter` 的归一逻辑时，必须同时新增/更新 `poc/db/upsert.test.mjs` 对应的用例。

## 4. 数据库

- 只允许通过 `packages/database` 里的仓库函数访问数据库；**禁止**在 `apps/server` 里直写 SQL。
- 迁移必须成对：`NNNN_xxx.up.sql` + `NNNN_xxx.down.sql`，并在 `docs/database.md` 的表里登记。
- 破坏性 DDL（DROP/TRUNCATE/改列类型）必须单独 PR + 人工确认，**不得**与功能改动混提。
- 本地/生产库隔离：`DATABASE_URL` 只来自环境变量；任何脚本都不得内置默认的生产连接串。
- 测试用内存 fake 或临时库，**不得**连生产库跑测试。

## 5. API 契约

- `packages/shared` 的 zod schema 是**唯一**真源：路由校验、OpenAPI、前端类型全部从它派生。
- 任何破坏性变更（删字段/改语义）→ 升 `/api/v2`，`/api/v1` 只做加法。
- 写接口必须支持 `Idempotency-Key`。
- 提醒相关接口不得在"生成文本"时就标记发送成功；只有带回 `provider_msg_id` 的 ack 才算。
- 时间字段一律 RFC 3339 带偏移；响应里必须同时给 `timezone`（IANA）。

## 6. 前端

- 组件目录与命名遵循 `apps/web/src/components/<domain>/`；页面级组件不进 `components/`。
- 不做"设计系统"自研：样式 token 放 `src/styles/theme.css`，组件优先用 shadcn-vue copy-in。
- 所有异步状态必须处理 **loading / empty / error / stale** 四态（`stale` 是本项目特有：数据源失败但旧数据仍在）。
- 移动端（<768px）必须在 PR 里手工验证一次。

## 7. 文档纪律

- 改动涉及**行为/契约/部署步骤**时，同一 PR 内更新对应文档；**不允许**留"文档稍后补"。
- `docs/phase0-report.md` 是**历史存档**，定稿后不再改写（除非标注勘误）。
- `docs/handover.md` 每个里程碑更新一次，记录：当前状态、已知问题、下一步、回滚方式。
- 对外文字（Issue/PR 评论/Release notes）**先给人看，确认后再发**；发出去的版本一字不改。

## 8. 边界（未经明确授权不得做）

- 修改部署主机上已有的 Hermes / Gitea / MariaDB / 其它生产服务；
- 在部署主机上部署正式服务；
- 创建提醒定时任务；
- 升级依赖大版本（fastify / drizzle / vue / node 运行时）；
- 打 tag / 发布 / 改版本号语义（版本号升级由人工决定）；
- 把实验数据写进生产库。

## 9. 交付物清单（每个里程碑）

1. 代码 + 测试（新增行为必须有测试）
2. 对应文档更新
3. `docs/handover.md` 一节更新
4. CI 全绿截图或日志要点（写进 PR 描述）

## 10. 已知坑（读一遍能省半天）

| 坑 | 现象 | 处理 |
|---|---|---|
| 位置型 key | 用 `genshin:gacha:0` 当主键 → 卡池张冠李戴 | 用稳定四元组 ID；无 ID 时按 ADR-004 严格匹配 |
| 同名新一期被合并 | 隔着 14 天的两期同名活动共用一个 id → 新一期继承"已完成"→ 漏提醒（**已复现**） | 只认稳定 ID 或"窗口重叠 + 候选唯一"；否则新建并进待核对 |
| `okAt` 语义 | 一侧 nomatch 时 `okAt=1970` | 健康度按"游戏 × 侧"统计，不看单个 `okAt` |
| 多时区 | 国服 08:00 / 日服 09:00 / 国际服 UTC | 存 UTC + 每源 IANA tz；月卡用本地 DATE |
| `hover` 明细行 | 一个卡池拆成 3 行同时间 | 入库时按"主条 + 明细"合并去重 |
| `维护结束后` | 碧蓝档案活动起点不是钟点，但**结束时间往往明确** | 开始标 `inferred`/`unknown` 且不触发开始提醒；结束 `exact` 照常发结束提醒 |
| 沙箱管道 | node 输出接 PowerShell 管道 → `EPERM` | 不用管道；重定向到文件再读 |