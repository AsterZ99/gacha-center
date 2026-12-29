# M3 验收报告（Web）

> 验收对象：Phase 1 · M3 = Vue 3 Web 六页（Dashboard / 日历三视图 / 月卡 / 游戏详情 / 待办 / 设置）+ 响应式 + 深色模式。
> 环境：WSL2 / Node 24.21 / pnpm 11.5.2 / Vite 8 / Vue 3.5 / Tailwind 4 / FullCalendar 7；分支 `feat/m3-web`。
> 验收时间：2026-11-24（Asia/Shanghai）。基线：M2 已合并 main（PR #2，`39a5f0f`）；**M3 已合并 main（PR #3，merge `db62517`）**。

## 0. 结论

**六页全部实现并通过构建、类型与实机截图验收**；所有异步视图具备 loading / empty / error / **stale** 四态；
桌面（1440×900）与移动（390×844）两档截图 0 console error、0 失败请求；深色模式（light/dark/system）可用。

## 1. 六页交付

| 页面 | 内容 | 关键点 |
|---|---|---|
| 总览 `/` | 摘要卡（即将结束 ≤72h / 待办 / 月卡 7 天内到期 / 待核对·过期）+ 即将结束 Top6 + 同步健康条 + 快捷入口 | 区区块独立加载/错误，单点失败不拖垮整页 |
| 日历 `/calendar` | FullCalendar 7：月 / 周 / 列表三视图；区服、类型、includeStale、时间窗筛选；事件详情抽屉 | stale ⏳/待核对灰显；抽屉含原文时间、分侧 confidence、来源可信度与进度动作；手机默认列表视图 |
| 待办 `/todos` | 五态筛选、表格（桌面）/卡片（手机）、开始/完成/领奖/忽略/清除 | 完成/忽略后停止提醒的语义在 UI 明示；写失败提示 scope |
| 月卡 `/subscriptions` | 列表（剩余天数阈值配色）、新建/编辑、续费（默认 30 天）、续费历史 | 到期日按区服本地日；续费后旧提醒作废在历史面板说明 |
| 游戏详情 `/games/:gameServerId` | 区服选择、事件时间线（进行中/即将开始/已结束）、逐侧同步健康、来源列表 | 分侧 confidence（精确/推算/待定）、nomatch/failStreak 解释 |
| 设置 `/settings` | API token（保存/校验/复制/清除/scope 提示）、主题、服务状态、说明 | token 只存本机 localStorage；`/health/detailed` 不泄露库名/主机 |

## 2. 实机验收（Playwright + 真后端/真库）

截图脚本：Playwright 1.65.1 官方 Docker 镜像，网络直连 dev server；注入只读+写 token；
桌面 1440×900、移动 390×844（DPR 2）、并额外渲染 desktop/mobile 深色版本。

```text
pages = 12（6 页 × 桌面/移动）
console errors = 0
failed requests = 0
dark 模式额外 4 张（desktop/mobile × dashboard/calendar）
```

截图产物（本机，不入库）：`_local/screens/{desktop,mobile,desktop-dark,mobile-dark}/*.png`。

复现：

```bash
# 1) 后端（另终端）—— 注意本机 8787 可能被其它进程占用，这里用 8790
set -a; . $HOME/.config/gacha-center/dev-db.env; set +a
API_PORT=8790 node apps/server/src/index.ts
# 2) 前端（VITE_PROXY_TARGET 指向 8790；VITE_DEV_TOKEN 仅开发模式注入）
cd apps/web && VITE_PROXY_TARGET=http://127.0.0.1:8790 VITE_DEV_TOKEN="$(cat ../../_local/web-token.txt)" pnpm dev --port 5173
# 3) 截图（Docker；见 _local/screens）
docker run --rm --network host -u "$(id -u):$(id -g)" -e HOME=/tmp \
  -e BASE=http://127.0.0.1:5173 -e TOKEN_FILE=/token -e OUT_DIR=/out/screens \
  -v /tmp/pwshot:/work -v "$PWD/_local:/out" -v "$PWD/_local/web-token.txt:/token:ro" \
  -w /work mcr.microsoft.com/playwright:v1.65.1-noble node shot.mjs
```

## 3. 四态与响应式

| 要求 | 实现 |
|---|---|
| loading | 骨架屏/遮罩；首屏与刷新区分（已有数据刷新不清空） |
| empty | 区分「没有数据」与「筛选后为空」（后者给恢复默认筛选） |
| error | ErrorState + 重试；已有旧数据时改为 banner「刷新失败，下面是上次成功数据」 |
| **stale**（本项目特有） | 列表/行级 ⏳ 徽标 + 顶部「N 条数据可能过期」banner；同步健康 degraded 角标 |
| 响应式 | <768px：侧栏 → 底部 6 tab + 抽屉；表格 → 卡片；日历默认列表；点击区 ≥36px；安全区适配 |
| 深色模式 | CSS token + `class` 策略；light/dark/system 可切换并持久化；FullCalendar 经典主题 token 全量映射 |

## 4. 数据与契约

- 新增只读 `GET /api/v1/games`（游戏/区服/来源目录），OpenAPI **15 paths / 24 schemas**；前端类型由 `openapi-typescript` 从 `apps/server/openapi.json` 生成（CI 做 diff）。
- 前端只经 `apps/web/src/api/client.ts` 访问 REST；Bearer token、统一错误（ApiError status/code/message）、写接口自动带 `Idempotency-Key`。
- 修复一处数据展示问题：core 条目名带区服后缀（「蔚蓝档案·国服」）导致 UI 出现「蔚蓝档案·国服 · 国服」；目录构建时去掉后缀（含单测）。
- 日历页临时改写共享筛选（includeStale/时间窗），离开时恢复，避免总览继承日历筛选。

## 5. 门禁与 CI

| 项 | 结果 |
|---|---|
| `node scripts/gate-local.mjs` | **133/133**（后端 128 + 前端工具函数测试） |
| `pnpm typecheck` | 6 包（shared/adapter/database/server/web + root 脚本）0 error（web 用 vue-tsc） |
| `pnpm -r build` | apps/server 无 build、**apps/web Vite 生产构建成功** |
| OpenAPI diff | server 生成物与仓库一致；**前端 `src/api/schema.ts` 与 openapi.json 一致**（新增 CI 步骤） |
| 真库 | 34 条排期 / 1 待核对 / 1 月卡(41 天) / 85 待发提醒，页面全部能取到 |

## 6. 未完成 / 边界（不属于 M3 出口）

| # | 事项 | 影响 | 计划 |
|---|---|---|---|
| — | 日历只按筛选时间窗取数（未来 7/30 天），翻到窗口外不自动拉取 | 远区间需改筛选 | M3 后按 `datesSet` 拉取 |
| — | 提醒规则页未做（仅 API 只读）；待核对确认/驳回入口未做（TD-4） | 设置页仅展示说明 | M3 后 / M4 |
| — | 前端单测只覆盖纯工具函数（无组件/e2e 自动化） | 依赖实机截图验收 | 后续按需引入组件测试 |
| TD-8 | 采集调度默认关闭 | 页面数据需手动 `pnpm sync` | M4 部署时开 env |
| — | 本机端口 8787 被其它进程占用（非本项目），联调用 8790 + `VITE_PROXY_TARGET` | 不影响部署（容器内 8787 独立） | 部署时固定端口 |

## 7. 回滚方式

| 场景 | 回滚 |
|---|---|
| Web 部署问题 | 回退镜像/静态产物到 M2 版本；API 不受影响（M3 只新增 `/games` 只读端点） |
| `/games` 端点问题 | 前端 catalog 失败时降级为 ID 展示，其余页面可用 |
| 代码 | 回退分支/合并提交；无数据库结构变更（M3 无迁移） |
