# 插件 SDK 与核心边界（P8）

> 状态：P8 落地（SDK 面 + 两个可独立测试的样板 + 绑定校验 + 独立包装交付）｜关联：[插件契约与注册表](plugins.md)、[自部署实施计划](self-hosting-plan.md)、[决策记录 ADR-020](decisions.md)

## 1. 结论：插件与核心怎么分工

P8 把「插件作者可以依赖什么」固化为 **`@gacha-center/plugin-sdk`** 一个包：

| 归属 | 内容 |
|---|---|
| **插件（SDK 作者）** | `GamePlugin` 声明（games / servers / sources / config / recurringTasks / monthlyCards / theme）；可选 `SideCollectorDefinition`（单侧采集）与 `GamePluginModule`。**只 import `@gacha-center/plugin-sdk`**。 |
| **核心** | 注册表校验、采集范围解析（含 source toggle）、`syncAll` 调度、限流/预算、身份匹配与 upsert、来源健康、数据库、提醒、REST/MCP。 |
| **边界适配** | `packages/plugin-registry/src/sdk-collectors.ts`：把 SDK 的 `SideCollectorDefinition` 转成核心的 `CollectorFactory`/`RecordOverride`。 |

插件**不得** import `@gacha-center/calendar-adapter`、`@gacha-center/database`、`@gacha-center/server`、
`@gacha-center/plugin-registry`；**不得**访问数据库/存储，也**不全局 `fetch`**——核心只向采集器
注入最小上下文 `{ fetch, now }`（该 `fetch` 来自统一 transport，受条目预算并计入 attempts）。
边界守卫见 `packages/plugin-sdk/test/sdk-boundary.test.mjs`。

## 2. SDK 导出（源码 `packages/plugin-sdk/src`；发布产物 `lib/`）

- `src/contract.ts`：P1 的版本化契约（`GamePlugin` / `ServerDescriptor` / `SourceDescriptor` /
  `RecurringTaskPreset` / `MonthlyCardPreset` / `ThemeDescriptor` / `PluginConfigField` /
  `PluginCollector` / `PLUGIN_CONTRACT_VERSION` / `isIanaTimezone`）。**P8 起 SDK 是唯一真源**；
  `packages/plugin-registry/src/contract.ts` 仅保留 `export * from '@gacha-center/plugin-sdk/contract'` 的
  兼容 re-export（既有相对 import 不改）。
- `src/collector.ts`：采集器 SDK 面：

```ts
export interface CollectorContext { fetch: typeof fetch; now: () => number }
export interface CollectorItem { title?; show?; roles?; startTs?; endTs?; tz?; raw?; category?;
  sourceNamespace?; noticeId?; itemId?; startsConfidence?; endsConfidence?; source?; key? }
export interface CollectorResult { items: CollectorItem[]; fail?: { kind: 'down'|'nomatch'; reason?: string } | null; stale?: boolean }
export type SideCollector = (context: CollectorContext) => Promise<CollectorResult>;
export interface SideCollectorDefinition { id: string; gameServerId: string; side: 'gacha'|'event'; collect: SideCollector }
export function defineSideCollector(def: SideCollectorDefinition): SideCollectorDefinition;
export interface GamePluginModule { plugin: GamePlugin; collectors?: readonly SideCollectorDefinition[] }
export function definePluginModule(module: GamePluginModule): GamePluginModule;
export const CORE_COLLECTOR_REF = 'gacha-calendar-core';
export const CORE_COLLECTOR = { kind: 'core', ref: 'gacha-calendar-core' };
```

- 一套插件只需 `definePluginModule({ plugin, collectors? })`；`collectors[].id` 必须等于其
  `SourceDescriptor.collector.ref`（`kind: 'custom'` 时）。
- `package.json` 的 `exports` 指向编译后的 `lib/*.js` + `lib/*.d.ts`（不再直接导出 `.ts`）：
  Node 26 在 `node_modules` 下不做 type stripping，外部安装必须使用 JS。
- **复用通用采集器**：source 写 `collector: CORE_COLLECTOR`（即 `{ kind:'core', ref:'gacha-calendar-core' }`），
  不需要写 `collectors` —— 核心走已有 core 引擎通用路径。
- **独立采集器**：在 `collectors` 里写 `defineSideCollector({ id, gameServerId, side, collect })`，
  只返回 `CollectorItem[]`；错误/空返回由适配层映射：抛错 → 该侧 `down`（另一侧原样保留），
  空 items → `nomatch`，显式 `fail` / `stale` 可覆盖。

## 3. 核心如何调用插件

`createSdkCollectorFactories(module.collectors)`（`packages/plugin-registry/src/sdk-collectors.ts`）
把每个 `SideCollectorDefinition` 转成 `CollectorFactory`（`{kind:'record-override', override}`），
交给既有 `createPluginCollectionRuntime({ registry, ..., collectorFactories })` 的装配表。
`RecordOverride.side` 与原 P4 语义相同：关闭对应 source toggle 时，`syncAll` 会在发请求前跳过。

`createPluginCollectionRuntime` 的其余流程不变：`catalog` 从注册表声明派生，`syncAll` 负责匹配与写库，
提醒/完成/月卡仍由核心拥有。适配层只做结构转换，**不把 `CoreGameRecord` / `RecordOverride` 暴露给插件**。

### 3.1 绑定一致性守卫（P8）

每个 `CollectorFactory` 可带 `binding` 元数据 `{ ref, gameServerId, side? }`（SDK 工厂由
`createSdkCollectorFactory` 自动带上；官方插件包的采集器工厂（wuwa / azur-lane / bstar）同样声明）。`createPluginCollectionRuntime` 在装配扫描 source 时逐项校验：

- `binding.ref === source.collector.ref`
- `binding.gameServerId === source.serverId`
- `binding.side === source.id 的 :event/:gacha 后缀`（单侧采集器必须精确匹配；`custom-entry` 整区服采集器不按 side）

任一不匹配即抛 `CollectorBindingMismatchError`（`code: COLLECTOR_BINDING_MISMATCH`，含
`sourceKey` / `expected` / `actual` / `mismatches`），拒绝加载且不进入采集。

此外，**工厂实际返回值也校验**：`custom-entry` 的 `provider.entry.gameServerId` 必须一致且
`provider.entry.sources` 必须覆盖本区服全部声明来源；`record-override.gameServerId` 必须一致。
来源侧规则：带 `side` 的单侧采集器必须**精确匹配**该 ref 覆盖的 source side；不带 `side` 的旧式
整区服采集器必须显式声明 `coverage: 'all'`，且只能绑定该区服全部来源侧（不能只绑 gacha 等单侧），
否则装配直接拒绝。这样没有 `binding` 元数据的旧式工厂既不能跨区服/跨侧，也不能绕过单侧开关。
测试见 `packages/plugin-registry/test/sdk-collector-adapter.test.mjs` 的「采集器绑定一致性校验」
与「旧式工厂无 binding 元数据」两组。

## 4. 两个样板

| 样板 | 文件 | 验证什么 |
|---|---|---|
| **鸣潮 · 独立采集器** | `packages/plugin-sdk/examples/wuwa-plugin.ts` | 只 import SDK；`wuwa:event` 用 `wuwa-event-override` 的 `SideCollectorDefinition`（entrypoint → zh-Hans，tag 3/5）完整解析；gacha 侧仍 core。测试用 fake fetch，不触网。 |
| **原神 · 通用采集器复用** | `packages/plugin-sdk/examples/genshin-plugin.ts` | 只 import SDK；manifest 的 source 全是 `CORE_COLLECTOR`；`collectors` 为空，零自定义采集代码。 |

测试：
- `packages/plugin-sdk/test/{sdk-boundary,wuwa-example,genshin-example,sdk-external-install}.test.mjs`
- `packages/plugin-registry/test/sdk-collector-adapter.test.mjs`（把两个样板注册进 registry → 同一
  `createPluginCollectionRuntime` 路径：wuwa 得 1 个 record-override、genshin 0 个且全部走 core）

## 5. 独立包交付（`npm pack`）

- `npm run build`（`tsc -p tsconfig.build.json`）把 `src/*.ts` 编译为 `lib/*.js` + `lib/*.d.ts`；
  `package.json` 的 `main` / `types` / `exports` 全部指向 `lib/`，`files` 仅打包 `lib` + `README.md`。
- `prepack` 自动执行 `npm run build`；仓库内保留一份 `lib/` 使 workspace、Docker 镜像无需在
  镜像构建阶段再编译 SDK。
- 已实测：在仓库外执行 `npm pack` → `npm install <tgz>` → `import '@gacha-center/plugin-sdk'`
  → 定义并执行 collector（fake fetch，不触网）全部成功。自动化：`sdk-external-install.test.mjs`。
- Docker：`deploy/api.Dockerfile` 与 `deploy/app.Dockerfile` 均复制 `packages/plugin-sdk`（清单 + 源码/lib），
  CI 新增「单镜像 SDK 解析」与「API 镜像启动验收」两步；实测两个镜像可构建并 `/health/ready` 200。

## 6. 约定与后续

- 新增插件只依赖 `@gacha-center/plugin-sdk`；在 `packages/plugin-*` 独立包（或独立仓库）开发，
  用 fake fetch 对 `collect()` 单测；核心接线只在装配处传 `collectorFactories`，并遵守绑定校验。
- P8 是**边界定型**：没有实现第三方插件市场、安装、受限执行/沙箱；这些另行设计（见
  `docs/self-hosting-plan.md` 文末）。P9 已把两个样板接入生产运行时/资源归属打包；P10 删除了核心内的
  first-party / game-plugins 旧实现（见 §7）。

## 7. P9 生产接入（渐进迁移）

- 独立仓库 `gacha-center-plugins`（Gitea `<owner>/gacha-center-plugins`）已迁入 **51 个官方插件包**（含 `plugin-silver-palace` 白银之城）；
  含首批 `@gacha-center/plugin-genshin`、`plugin-wuwa`，以及 46 个纯 core 包与 `azur-lane`/`bstar`。
  每个包带 `assets/game-icons` + `assets/game-themes`。
- 核心以 `apps/server/package.json` 中的**版本化 tarball** 依赖（`vendor/official-plugins/*.tgz`）加载；
  插件包依赖 `@gacha-center/plugin-sdk`（peer），SDK 以 vendor tarball 在新仓库开发/测试。
- `apps/server/src/plugin-modules.ts`：生产插件模块清单；`plugin-runtime.ts`：`buildPluginRuntime` 用
  `createOfficialRegistry({ externalPlugins })` + `createSdkCollectorFactories(module.collectors)` 装配，
  `apps/server/src/index.ts` 与 `scripts/sync-once.ts` 都走该入口。
- 主题资源归插件包：`/api/v1/plugin-assets/:pluginId/*`（public）由 `plugin-assets.ts` 从已安装包
  `gachaCenter.assetsDir`（默认 `assets/`）读取，路径穿越会拒绝；不再把插件主题资源复制进 web public。
- 前端 catalog store 读取 `/api/v1/plugins` 的 `theme.iconUrl`，`GameIcon` 的默认图标优先级为
  **插件主题图标 → API 图标 → 首字**（用户覆盖仍最高）；图标与背景均来自插件包 `/api/v1/plugin-assets`。
  P10 已删除核心 `apps/web/public/game-icons`、`game-themes` 重复素材。
- 全量迁移：50 个既有官方插件包已全部迁入 `gacha-center-plugins`；生产 `buildPluginRuntime` 改用
  `createOfficialRegistry` **只注册外部官方包**，不再执行 core 的旧生成路径。
  验收：`apps/server/test/{plugin-packages,plugin-assets}.test.mjs`（50 包目录 parity、100 项资源、同步入库、
  健康统计、真实 SQLite 提醒物化）。

## 8. P10 核心清理（去旧实现与重复素材）

- **删除**：`packages/plugin-registry/src/first-party/`（azur-lane/blue-star/wuwa）、`src/game-plugins.ts`
  及 `src/compat.ts` 的旧插件生成函数（`pluginFromEntries` / `createCoreCompatPlugin` / `createBstarCompatPlugin` /
  `createWuwaCompatPlugin` / `createHlGachaCompatPlugin` / `createDefaultRegistry` / `CORE_RECURRING_TASK_PRESETS` 等）。
  `compat.ts` 精简并重命名为 `src/collector-refs.ts`，只保留采集器 ref 常量（`CORE_COLLECTOR_REF` /
  `BSTAR_COLLECTOR_REF` / `WUWA_EVENT_COLLECTOR_REF` / `HL_GACHA_COLLECTOR_REF`）与 `CoreCompatEngine` 类型。
- `collection-runtime.ts` 的 `DEFAULT_COLLECTOR_FACTORIES` **只剩 core**（`gacha-calendar-core` → `{kind:'none'}`）；
  bstar / hl / wuwa 采集器改由官方插件包经 `collectorFactories`（SDK 采集器）提供。
- **素材**：删除 `apps/web/public/game-icons/**` 与 `game-themes/**`（50 icon + 50 jpg + READMEs + sources.json）；
  来源记录迁至独立仓库 `gacha-center-plugins/docs/asset-sources.json`。`game-identity.ts` 移除本地图标依赖，
  `GameIcon` 默认图标由插件 `theme.iconUrl`（`/api/v1/plugin-assets`）或 `game.iconUrl` 兜底。
- **测试**：删除仅覆盖旧实现的 `catalog-parity / first-party / game-plugin-layout / game-plugin-assets /
  wuwa-migration / p7-full-acceptance / config-catalog`；`collection-runtime` / `custom-collector-transport` /
  `recurring-rules` 改为 fixture 注册表；`plugin-packages` / `sqlite-catalog-reconcile` 的 legacy 目录改用
  `buildCatalog + BSTAR_ENTRY`。新增 `packages/plugin-registry/test/p10-core-cleanup.test.mjs`。
