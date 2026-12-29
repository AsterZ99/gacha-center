# P7 全量验收（插件化后的 62 区服 / 重复采集 / 关联 / 动态适配）

> 版本：`main@2116aeb` + P5/P6 之后的工作树｜日期：2026-12-18
> 依据：用户 P7 验收标准（4 条）｜核心证据：`packages/plugin-registry/test/p7-full-acceptance.test.mjs`（新增 4 个 suite / 8 个用例）
> 相关：[游戏插件契约与注册表](plugins.md) · [自部署实施计划](self-hosting-plan.md) · [交接](handover.md)

## 结论速览

| # | 验收标准 | 结论 | 关键数字 / 证据 |
|---|---|---|---|
| 1 | 全部 62 个区服仍可用，现有游戏、区服、来源 ID 保持稳定 | ✅ | `runtime.catalog` = 62；与旧口径 `[...buildCatalog(games), BSTAR_ENTRY]` 的 gameServerId 集合相等；116 个来源的 `sourceKey` / `trust` / `side` + 每区服 `timezone` 逐项一致 |
| 2 | 重复采集不会产生重复排期 | ✅ | 全量 62 区服两轮 `syncAll`：`counts={ok:116,nomatch:0,down:0}`×2；`store.events` **116 → 116**、event id 不变、`store.changes` **116 → 116** |
| 3 | 用户关注、完成记录、月卡、提醒仍正确关联 | ✅ | 真实 SQLite 临时库：`ensureCatalog` 落 116 来源 → 关注读写 → 周期完成读回 → 月卡读回 → 提醒候选 / upcoming 读回 |
| 4 | 新增或停用游戏插件时，设置页、日历、待办和 Hermes 查询自动适配 | ✅ | 新增插件：`pluginCatalog.plugins` 含 config/theme、`runtime.catalog` 含其 server；子集 registry：catalog / `toSyncTargets` / `resolveSyncScope` 只反映子集（不含被移除 server）；**真实 SQLite：子集 `ensureCatalog` 后 `listCatalogGames` 中 wuwa `enabled=false` 且仍在、历史数据保留，全量 `ensureCatalog` 恢复 `enabled=true`** |

## 1. 62 区服 & ID 稳定（`P7-1`，3 用例）

真实 core：`createCoreEngine(...).listGames()`（离线）→ `createFirstPartyRegistry({ engine })` →
`createPluginCollectionRuntime({ registry, engine })`。旧口径：`[...buildCatalog(games), BSTAR_ENTRY]`。

- `games.length = 61`（core）；`old.length = 62`（61 core + bstar）；`runtime.catalog.length = 62`。
- `gameServerId` 集合排序后完全相等，`new Set(...).size = 62`（无重复）。
- 逐条（62/62）断言 `timezone` 一致；`sources` 指纹 `side|sourceKey|trust` 排序后一致；并加验
  `gameId` / `serverLabel` / `serverCode` / `coreEntryId` 一致。
- 来源总数 = **116**，`sources[].sourceKey` 去重后仍 116。
- `createFirstPartyRegistry` 的 server→plugin 唯一：`listPlugins() = 50`，`listServers() = 62`；
  50 个插件声明的 server 共 62 条且无重复；每个 server 的 `pluginId` 与 `registry.getServer(id).pluginId`
  相等；**同一 gameId 的所有 server 同属 1 个插件**（50 个 gameId，每个 gameId 的 pluginId 集合 size=1）。
- `gameName` / `iconUrl` / `dateOnly` 的逐项 parity 已在 `catalog-parity.test.mjs` 覆盖（本文件不重复）。

## 2. 重复采集不重复排期（`P7-2`，1 用例）

用 `createPluginCollectionRuntime` 的 **全量 62 条 `runtime.catalog`** + `syncAll` + `InMemorySyncStore`：

- 用一份 synthetic `engine.refresh()`：按 catalog 给 62 个 server 每个来源造 1 条（`title` 形如
  `P7 <serverId> <side> 公告`；窗口 `2026-11-20 10:00 → 2026-12-10 10:00`；`tz` = 区服时区；
  `raw` 同窗口）。`syncAll({ entries: runtime.catalog, ... })`，**不传** `customEntries` /
  `recordOverrides` → 所有来源走 `engine.refresh()` 的整区服路径。
- 第 1 轮（T0=2026-11-30T08:00+08:00）：`counts = { ok: 116, nomatch: 0, down: 0 }`；
  `store.events.length = 116`；覆盖 62 个 `gameServerId`；`(gameServerId|sourceKey|title)` 去重 116；
  `needsReview = 0`。
- 第 2 轮（T1=2026-12-01T08:00+08:00，同一份数据再采）：`counts` 相同；`store.events` **116 → 116**；
  event id 列表完全相等；`store.changes.length` **116 → 116**（无新变更）；全部 `isStale=false`。

## 3. 用户关注 / 周期完成 / 月卡 / 提醒（`P7-3`，1 用例）

真实 SQLite：`openAppBackend({ DATA_DIR: mkdtemp(...) })`（真实 migration + SQLite 仓库，结束删除临时目录）。
`backend.createSyncStore().ensureCatalog(runtime.catalog)` → 返回 116 个 `${server}:${side}`→sourceId。

- **关注**：`putGamePreferences({ followedServerIds: ['genshin','hsr','wuwa','bstar-cn'], ... })`
  → 读回同一集合、`version=1`；`getGamePreferences` 读回一致；关注未知 server 被
  `UnknownGameServerError` 拒绝（目录已落库）。
- **周期完成**：`recurringTasksFromRegistry(registry)` 17 条；`occurrences(NOW, tasks)` 取
  `genshin-abyss` 的 `currentResetAt = 1794772800000`（2026-11-16 04:00 +08:00）、
  `nextResetAt = 1796068800000`（2026-12-01 04:00 +08:00），与迁移前 shared `RECURRING_TASKS`
  逐项相等 → `setRecurringCompletion({ userId:'me', taskId:'genshin-abyss', periodStart, completed:true })`
  → `listRecurringCompletions` 读回 1 条、periodStart/completedAt 一致。
- **月卡**：`createSubscription({ gameServerId:'genshin', planName:'空月祝福', expiresOn:'2026-12-31' })`
  → `gameServerId=genshin`、`timezone=Asia/Shanghai`（JOIN 区服）、`status=active`；
  `listSubscriptions({userId:'me'})` 1 条且 id 相同。
- **提醒**：`ensureDefaultRules('me')` → 3 条规则；`materializeRecurringReminders` 对 17 条 task 的
  occurrences + rules 产出 **44** 条候选；其中 `hsr-echo-of-war` 3 条
  （`rec:hsr-echo-of-war:{3d,1d,6h}@1795982400000@1796587200000`，格式
  `rec:<id>:<human>@<current>@<next>`）；本期已完成的 `genshin-abyss` 无候选。
  月卡到期提醒候选（`materializeReminders`，`sub:...@2026-12-31`）也关联到该订阅；
  `insertOccurrences('me', candidates)` 插入 44 条，重复插入 0 条（幂等）；
  `listUpcomingReminders({ userId:'me', now: NOW, windowHours: 720, recurringTitles, recurringGames })`
  读回 44 条，`taskId=hsr-echo-of-war` 3 条（`gameServerId=hsr`、标题含「历战余响」），
  已完成周期被 `NOT EXISTS recurring_task_completions` 排除。

## 4. 新增 / 停用游戏插件自动适配（`P7-4`，3 用例）

- **新增**：`new PluginRegistry()` 只注册一个测试内假插件 `p7-demo`（server `p7-demo-cn`、两侧来源、
  config、theme、1 条带 rule 的 recurringTask）→ `pluginCatalog(registry).plugins` 的条目含
  `config` / `theme` / `servers` / `sources`；`games` 快照的 `serverIds` 聚合含 `p7-demo-cn`；
  `createPluginCollectionRuntime({registry})` 的 `runtime.catalog` 含该 server（`serverIds=['p7-demo-cn']`）；
  `toSyncTargets` 与 `recurringTasksFromRegistry` 都能读到它。只提交插件声明，未改平台源码。
- **停用**：用 `createCoreGamePlugins(engine)` 里只挑 `genshin` / `hsr` / `zzz` 3 个插件组成子集
  registry → `pluginCatalog(registry).servers` 只有这 3 个（无 `wuwa` / `bstar-cn` / `ba-cn`）；
  `createPluginCollectionRuntime.catalog.length = 3`，无 `wuwa`；`toSyncTargets(registry, runtime.serverIds)`
  只含 3 个；`resolveSyncScope`（来自 `apps/server/src/sync-scope.ts`）对
  `targetIds:['genshin','wuwa']` 过滤成 `['genshin']`、`followed:['hsr','wuwa']` → `['hsr']`，
  默认 sourceKeys 仅 3 个区服的 6 条。
  **DB 目录启用状态也验证**（P2）：同一真实 SQLite 临时库先 `ensureCatalog(runtime.catalog)` 全量
  （62 区服 / 116 来源、`enabled` 全 true）→ `ensureCatalog(子集 runtime.catalog)` → `listCatalogGames`
  仍返回全部 62 区服，其中 `genshin`/`hsr`/`zzz` `enabled=true`、其余 59 个 `enabled=false`（`wuwa`
  仍存在且 `enabled=false`、`sources:[]` 即 `is_active=0`）；停用前种的 `wuwa` 历史事件 / 月卡订阅 /
  关注仍在；再全量 `ensureCatalog` → 62 区服恢复 `enabled=true`、`wuwa` 2 个来源回来。
- **来源级对账**（P2 补丁，仅 `packages/database`）：保留区服但移除其中一个来源（如 `wuwa` 仍登记、
  只去掉 `wuwa:event`）→ 按 `(game_server_id, source_key)` 比对把该来源置 `sources.is_active=0`
  （区服仍 `enabled=true`），`listCatalogGames` 中 `wuwa` 只剩 `wuwa:gacha`；数据库 `sources.is_active=1`
  由 116 → 115，`wuwa:event` 行仍在且 `is_active=0`，历史事件保留；重新登记全量后 115 → 116 恢复。
- **同一份数据源**：`apps/server/src/index.ts` 的 `plugins` 响应
  `toPluginsResponse(pluginCatalog(syncTask.registry))`、`recurringTasksFromRegistry(syncTask.registry)`
  与 `plugins: { plugins: () => pluginsResponse }` 经断言存在 → 设置页（`/api/v1/plugins`）、
  日历（`/api/v1/events`）、待办（`/api/v1/todos`）与 Hermes 查询都从同一注册表目录派生。
  新增插件走通设置页 / 采集健康 / Hermes 查询、且平台源码无 `demo-game` 硬编码，已由
  `new-game-plugin.test.mjs` 覆盖（本文件不重复其 228 行断言）。

## 运行命令与结果（2026-12-18，本机工作树）

| 命令 | 结果 |
|---|---|
| `node packages/plugin-registry/test/p7-full-acceptance.test.mjs` | tests 8 / suites 4 / pass 8 / fail 0 |
| `node scripts/gate-local.mjs` | P2 落地时 **tests 686 / suites 212 / pass 686 / fail 0**（较前 684 / 211，+2）；加入来源级对账后整工作树最新一次 **tests 708 / suites 218 / pass 708 / fail 0**（较前 706 / 218，+2）；清单外自动纳入 39 |
| `./node_modules/.bin/tsc --noEmit -p <pkg>/tsconfig.json` × 5（shared / calendar-adapter / database / plugin-registry / apps/server） | 5 个 exit 0 |
| `./node_modules/.bin/oxlint --deny-warnings .` | 0 warnings, 0 errors（315 files, 91 rules） |
| `cd apps/web && ./node_modules/.bin/vite build` | exit 0，`✓ built in 987ms` |
| `git diff --check` | exit 0（无空白错误） |

## 范围与未覆盖（如实）

- 验收为**离线夹具**：`createCoreEngine(...).listGames()` 是真实 core 包的目录（不触网）；
  `engine.refresh()` 是 synthetic 数据；**未连任何真实源站**，也未做全量真实抓取 run。
- 数据库为**真实 SQLite 临时库**：`mkdtemp` 下 `openAppBackend({ DATA_DIR })` 走真实 migration；
  结束 `rm(dir)`；没有连 MariaDB / 生产库。
- P7-2 的 62 区服两轮覆盖走 `engine.refresh()` 的**整区服路径**（按 lead 口径不传
  `customEntries` / `recordOverrides`）；`wuwa` / `hl` / `bstar` 的混合来源、来源级 override
  与 `enabledSourceKeys` 过滤仍由既有 `wuwa-migration.test.mjs` / `custom-collector-transport.test.mjs`
  / `collection-runtime.test.mjs` 覆盖。
- **不在本轮**：ARM64 构建、生产切换 /部署主机部署、浏览器手工验证（移动端 <768px）与真实 HTTP 端到端。
- P7 验收本身未改源码（仅新增 `packages/plugin-registry/test/p7-full-acceptance.test.mjs`、
  `docs/p7-acceptance.md`，并在 `docs/plugins.md` 加链接）；门禁基线 676 绿为 P5/P6 之后的工作树。
  P2 目录对账补丁另改了 `packages/database/src/sync-store.ts` / `packages/database/src/sqlite/sync-store.ts`，
  新增 `packages/database/test/sqlite-catalog-reconcile.test.mjs`（+ `catalog-reconcile-helpers.mjs`）。
  来源级对账补丁把两后端的 `reconcileCatalogEnabled` 从「只按 server 对账」扩为「server 级 + 来源级
  （按 `(game_server_id, source_key)` 业务键）」，并在该测试追加「保留区服但移除来源」用例
  （116 → 115 → 116；MariaDB 版同语义但未实跑，仅有 SQLite 真实库覆盖）。
