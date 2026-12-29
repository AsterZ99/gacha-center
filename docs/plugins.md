# 游戏插件契约与内部注册表（P1）


> **P10 更新（2026-12-26）**：核心内旧的第一方 / `game-plugins` / `compat` 插件实现已删除，
> 生产只由 `gacha-center-plugins` 的 50 个官方插件包驱动；主题素材从 `/api/v1/plugin-assets` 读取。
> 本页以下 P1–P7 内容为历史设计记录，具体实现入口以 [plugin-sdk.md](plugin-sdk.md) 为准。
>
> P8：插件 SDK 与核心边界见 [plugin-sdk.md](plugin-sdk.md)。
> 状态：P1 落地（声明层 + 解析层）｜相关：[自部署实施计划](self-hosting-plan.md)、[决策记录 ADR-020](decisions.md)、[数据来源](data-sources.md)、[系统架构 §3](architecture.md)
>
> 本页说明 `packages/plugin-registry` 提供的版本化插件契约、注册表校验与兼容插件。
> P1 只建立**内部注册表**：不接数据库、不改服务端启动、不发起网络请求；自动调度与手动同步的接线在后续任务完成。

## 1. 定位与边界

插件层分为两部分，P1 只做前两部分：

| 层 | 内容 | 归属 |
|---|---|---|
| 声明层 | 游戏、区服、时区、来源、周期任务/月卡预设、主题、采集器种类 | `packages/plugin-registry`（本页） |
| 解析层 | 把"本轮要采集的区服"解析成"区服 → 归属插件 → 来源"的计划 | `packages/plugin-registry`（本页） |
| 执行层 | 调度、限流、来源健康、匹配与入库、用户状态、REST/MCP 与提醒 | 核心（`packages/calendar-adapter` / `packages/database` / `apps/server`），P2/P3 接入 |

核心始终负责执行控制、来源健康、排期身份、入库与提醒；插件只声明"有哪些游戏/区服/来源"和"默认规则"。这与 [ADR-020](decisions.md) 的分工一致。插件不得直接访问数据库，也不得自行发提醒。

## 2. 契约版本与兼容策略

- `PLUGIN_CONTRACT_VERSION = 1`（`src/contract.ts`）。
- 注册表只接受 `contractVersion` **恰好等于**当前版本的插件；不满足即抛 `ContractVersionError`（`code = CONTRACT_VERSION_MISMATCH`），不做隐式升级或降级。
- **破坏性变更**（删除字段、改语义、改类型）→ 递增版本，旧插件需显式迁移；**新增可选字段**属于向后兼容的加法，可不升版本。
- 版本号由人工决定；不允许在插件里"猜"版本。

## 3. 契约字段

所有类型定义见 `packages/plugin-registry/src/contract.ts`，导出集中在 `src/index.ts`。

### 3.1 `GamePlugin`

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | `string` | 插件唯一 id |
| `contractVersion` | `number` | 必须等于 `PLUGIN_CONTRACT_VERSION` |
| `games` | `GameDescriptor[]` | 游戏本体，`id` 在插件内唯一 |
| `servers` | `ServerDescriptor[]` | 区服，`id` 全局唯一 |
| `sources` | `SourceDescriptor[]` | 来源，`id` 全局唯一，`serverId` 必须存在 |
| `recurringTasks?` | `RecurringTaskPreset[]` | 周期任务预设 |
| `monthlyCards?` | `MonthlyCardPreset[]` | 月卡预设 |
| `config?` | `PluginConfigField[]` | 配置字段定义，平台据此生成设置控件（P3） |
| `theme?` | `ThemeDescriptor` | 默认外观，用户可覆盖（P3） |
| `collector?` | `{ kind: 'core' \| 'custom', ref?: string }` | 采集实现种类与引用 |

### 3.2 `GameDescriptor` / `ServerDescriptor`

- `GameDescriptor { id, title, aliases? }`：游戏本体（对应 `games` 表），不含区服。
- `ServerDescriptor { id, gameId, regionLabel, timezone }`：`id` 即 `game_server_id`（core 条目 id，如 `hsr` / `hl` / `ba-cn`）；`timezone` 必须是 IANA 名称。关注、排期、提醒全部按区服维度（ADR-003），不同区服数据不得混用。

### 3.3 `SourceDescriptor`

| 字段 | 说明 |
|---|---|
| `id` | 来源唯一 id，建议沿用 `${gameServerId}:${side}`（如 `hl:gacha`） |
| `serverId` | 所属区服 id，必须已注册 |
| `kind` | `official` / `community` / `gacha` / `wiki` |
| `trust` | `official` / `community` / `third_party` / `manual`，写入 `sources.trust` |
| `label` | 展示名（如"官方公告""BWiki 限时建造存档"） |
| `url?` | 来源页 URL |
| `dateOnly?` | **仅日期精度**标记，见 §4 |

`trust` 在规定的 `official` / `community` 之外保留 `third_party` / `manual`，目的是让兼容插件**逐字保留**现有 `CatalogEntry` 的 `trust`，不产生可信度漂移；业务上仍只有 `official` 与非官方之分。

### 3.4 预设与主题

- `RecurringTaskPreset { id, label, cadence, schedule?, reminderOffsetsMinutes?, description?, rule?, gameServerId?, subtitle?, trust?, note?, sourceUrl? }`：周期任务（周本、日常等），只声明默认值（P5 的 `rule` 见「P5 周期任务与月卡规则插件化」）。
  - 提醒生命周期：`reminderOffsetsMinutes` 变更时核心会按**当前周期的完整有效 stage 清单**对账（即使某档位本轮零候选），失效旧 stage、恢复改回原值的 stage，因此 60→30→60 这类来回修改最终只保留当前档位的待提醒记录。
- `MonthlyCardPreset { id, label, durationDays, renewBeforeDays?, description?, defaultStackRule?, defaultRemindDaysBefore? }`：月卡默认时长与续费提醒，个人订阅与完成数据仍由平台保存。
- `ThemeDescriptor { backgroundUrl?, iconUrl?, brandColor?, crop? }`：`crop` 为归一化裁切区 `{ x, y, width, height }`。
- `PluginConfigField { id, label, type: 'boolean' | 'select' | 'text', options?, defaultValue?, description? }`：声明层字段，平台只按声明生成控件（P3，见下文「P3 插件配置与主题」）。

## 4. 可信度与日期级精度约束

这是本项目最容易出事的约束，插件契约把它前置到声明层：

1. **社区 / Wiki / 第三方 / 手填不得标 `official`**（AGENTS §3.3）。`trust` 必须如实描述来源；`community` 数据不得在 API 以 `official` 返回。
2. **日期级记录必须标 `dateOnly: true`**（ADR-020）。此类来源只给日期范围、端点具体时刻未知（例如碧蓝航线国服 BWiki「限时建造存档区」）。平台据此：
   - 只展示日期，**不进入具体时刻提醒，也不做小时倒计时**；
   - 不能把日期当成精确钟点去触发提醒。
3. **开始 / 结束的时间可信度分别记录**（ADR-005）。插件只声明来源精度；具体的 `starts_confidence` / `ends_confidence`（`exact` / `inferred` / `unknown`）由核心在归一阶段按公告原文推导。`dateOnly` 的端点按 `unknown` 处理，不触发该端点的精确提醒。

## 5. 第一方 vs 第三方边界

- **第一方插件**随应用镜像发布，P1 只登记现有的 core 条目与已实现的自定义来源（碧蓝航线、鸣潮、蓝色星原）。
- **第三方独立安装、受限执行与更新回滚**不在 P1 范围（见 [实施计划](self-hosting-plan.md) 文末），另行设计。当前契约不包含任何可执行代码下发或沙箱机制。
- 插件停用后，历史排期、用户关注与完成记录应保留（ADR-020）；P1 只提供声明/注册能力，持久化由平台负责。
  停用插件（注册表不再包含其区服）→ 下一次 `ensureCatalog` 会把已入库目录中不在本次 entries 的区服置
  `enabled=false`、对应 `sources.is_active=0`（不删历史；重新启用后恢复 `enabled=true` / `is_active=1`）。
  **来源级对账**：区服仍在本次 entries、但其中某个来源被移除时，按 `(game_server_id, source_key)` 业务键
  与本次 `entry.sources` 比对，把该来源置 `sources.is_active=0`（区服仍 `enabled=true`、目录不再返回该来源）；
  重新登记该来源即恢复 `is_active=1`。同样只改启用标记、不删行，历史排期保留。

## 6. 注册表与采集范围解析

`PluginRegistry`（`src/registry.ts`）在内存中保存声明，不落库。

### 6.1 `register(plugin)` 的校验

按以下顺序校验，**任一失败即抛类型化错误，且不写入任何状态**（不落半成品）：

1. 结构合法（`games` / `servers` / `sources` 为数组，`id` 非空，插件内 `game.id` 唯一）；
2. `contractVersion` 与注册表一致（`ContractVersionError`）；
3. `plugin.id` 不重复（`DuplicatePluginError`）；
4. `server.id` 插件内唯一且跨插件唯一（`DuplicateServerError`）；
5. 每个 server 的 `timezone` 是合法 IANA 名称（`InvalidTimezoneError`，用 `Intl.DateTimeFormat` 探测）；
6. `source.id` 插件内唯一且跨插件唯一（`DuplicateSourceError`）；
7. `source.serverId` 指向已存在（本插件或已注册）的 server（`UnknownServerReferenceError`）。

错误均继承 `PluginRegistryError` 并带稳定 `code`，调用方可按 code 分支。

### 6.2 查询与范围解析

| 方法 | 说明 |
|---|---|
| `listPlugins()` | 全部插件 |
| `getPlugin(id)` | 按插件 id 取 |
| `getServer(id)` | 按区服 id 取（含 `pluginId`） |
| `listServers()` | 全部区服（含 `pluginId`） |
| `listSources(serverId?)` | 已注册来源；传 `serverId` 时只看该区服 |
| `resolveCollectionPlan({ serverIds })` | 把本轮采集的区服解析成 `[{ serverId, pluginId, sources }]`；未知 `serverId` 抛 `UnknownServerError`，**不返回部分计划** |
| `gaps({ requiredServerIds })` | 返回 `Set<string>`：仍未注册的区服 id |

**"登记完整目录"与"选择本轮采集范围"分开**：注册表保存全部已声明目录；`resolveCollectionPlan` 只解析本轮实际要采集的区服，供自动调度与手动同步共用同一入口。

示例：

```ts
const plan = registry.resolveCollectionPlan({ serverIds: ['genshin', 'wuwa', 'hl', 'bstar-cn'] });
// → [
//   { serverId: 'genshin',  pluginId: 'genshin',    sources: [...] },
//   { serverId: 'wuwa',     pluginId: 'wuwa',       sources: [...] },
//   { serverId: 'hl',       pluginId: 'azur-lane',  sources: [...] },
//   { serverId: 'bstar-cn', pluginId: 'bstar',      sources: [...] },
// ]

const missing = registry.gaps({ requiredServerIds: ['genshin', 'ghost'] }); // Set { 'ghost' }
```

## 7. 兼容插件

`src/compat.ts` 把现有 `CatalogEntry` 原样搬进契约，真实 id / 时区 / trust **不得漂移**：

| 工厂 | 采集器 | 说明 |
|---|---|---|
| `createCoreCompatPlugin(engine, opts?)` | `core` | 用 `engine.listGames()` + `buildCatalog` 生成全部 core 条目 |
| `createBstarCompatPlugin()` | `custom` | 直接包装 `BSTAR_ENTRY`（`bstar-cn`） |
| `createWuwaCompatPlugin()` | `custom` | 包装鸣潮活动侧覆盖，区服沿用 core 条目 `wuwa` |
| `createHlGachaCompatPlugin()` | `custom` | 包装碧蓝航线国服 BWiki 卡池，`hl:gacha` 标 `dateOnly: true` |
| `createDefaultRegistry({ engine })` | — | 注册 `core` + 上述三个兼容插件 |

说明：

- core 兼容插件的时间/信任映射直接来自 `buildCatalog`，因此与 `CatalogEntry` 一致（`trust` 逐字保留）。
- `createDefaultRegistry` 让 core 兼容插件排除 `hl`、`wuwa`（`CUSTOM_OWNED_SERVER_IDS`），由各自的专用插件完整声明，避免同一 `server.id` 被两个插件重复注册；其余 core 区服（含 `hl-jp`、`ba-global` 等）仍由 core 插件登记。
- `hl` 的日期级端点位于 `hl:gacha`（BWiki 存档只给日期），已在来源上标 `dateOnly: true`；`hl:event`（官网公告）保持正常精度。

## 8. 一个最小插件示例

```ts
import { PLUGIN_CONTRACT_VERSION, PluginRegistry } from '@gacha-center/plugin-registry';

const plugin = {
  id: 'demo',
  contractVersion: PLUGIN_CONTRACT_VERSION,
  games: [{ id: 'demo', title: '示例游戏', aliases: ['Demo'] }],
  servers: [{ id: 'demo-cn', gameId: 'demo', regionLabel: '国服', timezone: 'Asia/Shanghai' }],
  sources: [
    { id: 'demo-cn:event', serverId: 'demo-cn', kind: 'official', trust: 'official', label: '官方公告', url: 'https://example.test/news' },
    { id: 'demo-cn:gacha', serverId: 'demo-cn', kind: 'gacha', trust: 'community', label: '社区卡池', dateOnly: true },
  ],
  collector: { kind: 'custom', ref: 'demo' },
};

const registry = new PluginRegistry();
registry.register(plugin);
```

## 9. 与后续任务的关系

- **P2**：碧蓝航线、蓝色星原迁移到同一注册入口；按来源启停、单侧失败与日期级显示复用本契约的 `sources` 与 `dateOnly`。
- **P3**：平台据 `theme` 与配置定义生成设置控件；来源开关与区服开关共同决定实际采集范围，再交给 `resolveCollectionPlan`。
- P1 未做：数据库读写、服务端启动接线、真实调度、插件热加载。这些都不在本包内。

## 10. 第一方样板（P2）

P2 在既有兼容声明之上补全**周期任务 / 月卡 / 主题**，验证契约能表达真实游戏配置。实现位于
`packages/plugin-registry/src/first-party/`（汇总导出 `first-party/index.ts`），并已由 `src/index.ts` 导出。

| 工厂 | 插件 id | 区服 id（已发布，不可变） | 时区 | 采集器 |
|---|---|---|---|---|
| `createAzurLanePlugin()` | `azur-lane` | `hl` | `Asia/Shanghai` | `custom: hl-gacha-override` |
| `createBstarPlugin()` | `bstar` | `bstar-cn` | `Asia/Shanghai` | `custom: custom-bstar` |

- 插件 id（`azur-lane` / `bstar`）是 P1 引入的**内部标识**，不属于"已发布 id"；已发布的游戏 / 区服 / 来源 id 一律沿用 `calendar-adapter` 常量。
- 两个工厂都复用既有兼容声明（`createHlGachaCompatPlugin` / `createBstarCompatPlugin`），因此 server id、时区、来源 `trust`、`dateOnly` 与 `buildCatalog` / `BSTAR_ENTRY` 输出**逐项一致**，不产生漂移。

### 10.1 碧蓝航线（hl）

- 来源：`hl:event`（官网公告，`kind=official`，`trust=official`，精确时刻可用）；`hl:gacha`（BWiki「限时建造存档」，`kind=gacha`，`trust=community`，`dateOnly: true`）。
- 周期任务预设：每日任务、每周任务、演习（`cadence` 分别为 `daily` / `weekly` / `daily`）。
- 月卡预设：30 天，到期前 3 天提醒续费。
- 主题：品牌色 `#0E7FC0`、图标 `/game-icons/hl.png`、背景 `/game-themes/hl.jpg`（均为
  `apps/web/public/` 下真实存在的资源；旧 `/assets/games/*` 路径已废弃）、归一化裁切区。
- 来源开关：`source:hl:event` / `source:hl:gacha` 保存在服务端偏好并参与采集过滤；`hl:gacha` 是
  **独立单侧采集来源**（BWiki override，`RecordOverride.side = 'gacha'`），关闭后本轮不再请求 BWiki、
  该侧保持 `skipped`（旧卡池保留）；`hl:event` 仍由 core 整区服抓取（开关只影响入库）。

### 10.2 蓝色星原（bstar-cn）

- 来源：`bstar-cn:event` / `bstar-cn:gacha`，均来自官方公告，`trust=official`，**非日期级**。
- 周期任务预设：每日委托、每周任务。
- 月卡预设：30 天，到期前 3 天提醒续费。
- 主题：品牌色 `#3B82F6`、图标 `/game-icons/bstar.png`、背景 `/game-themes/bstar.jpg`、归一化裁切区。
- 来源开关：`source:bstar-cn:event` / `source:bstar-cn:gacha` 保存到服务端偏好并参与采集过滤。
  **整区服采集器边界**：`bstar` 由自定义 provider（`custom-bstar`）一次抓取整个区服（公告列表含卡池 + 活动），
  关闭其中一侧**只影响入库**（该侧不入库、旧排期保留），不会减少整区服请求。

### 10.3 日期级约束

`hl:gacha` 只给日期区间、端点具体时刻未知，声明层标 `dateOnly: true`（ADR-020）。平台据此只展示日期，
**排除出具体时刻提醒与小时倒计时**。`isPreciseSource(source)` 提供统一判断：`dateOnly !== true` 才可用于
精确时刻用途；测试断言 `hl:gacha` 不在精确来源集合内。

### 10.4 与既有 id 的兼容保证

- 区服 id、来源 id、时区、`trust`、`dateOnly` 与 `calendar-adapter` 的 `CatalogEntry` / `buildCatalog` / `BSTAR_ENTRY` 逐项一致；`first-party.test.mjs` 用固定样本逐项比对。
- 停用（不注册）后再启用，插件工厂每次返回相同声明，id / 时区 / 来源不漂移。
- 兼容桥 `collection-plan.ts`：
  - `toSyncTargets(registry, serverIds)` 把插件声明映射回现有采集目标 id（`game_server_id` / `SYNC_TARGET_IDS` 语义），去重、保序，未知区服抛 `UnknownServerError`；
  - `pluginCatalog(registry)` 输出游戏 / 区服 / 来源目录快照（`dateOnly` 归一为布尔），供设置页与排障使用。
- 故障回归：同一注册表重复注册抛 `DuplicatePluginError`；跨插件重复 server id 抛 `DuplicateServerError` 且保留先注册者。

## P3 插件配置与主题

P3 让**平台根据插件声明生成设置控件**，并展示「平台范围 + 关注列表 + 区服来源开关」共同决定的
**实际采集范围**。只读端点与契约：

- 契约：`packages/shared/src/plugins.ts`（`pluginConfigFieldSchema` / `pluginSourceDtoSchema` /
  `pluginServerDtoSchema` / `pluginThemeDtoSchema` / `pluginEntryDtoSchema` / `pluginsResponseSchema`）。
- 端点：`GET /api/v1/plugins`（scope `read`），返回每个插件的 games / servers / sources 与可选的
  config / theme / recurringTasks / monthlyCards；OpenAPI 由 zod 派生（`PluginsResponse`）。
- 注册表：服务端启动时用 core engine 构建 **第一方注册表**（`createFirstPartyRegistry`），P6 起注册
  一游戏一插件（其余 core 游戏由 `createCoreGamePlugins` 生成；碧蓝航线 / 蓝色星原 / 鸣潮的第一方富声明
  见 P2/P4），再由 `pluginCatalog(registry)` 产出目录快照；快照新增 `plugins` 条目并保留原有扁平
  `games/servers/sources`（向后兼容）。

### 1. 配置字段生成

- 插件用 `config: PluginConfigField[]` 声明字段；平台**不内置**具体字段，只按 `type` 生成控件：
  `boolean` → 复选框，`select` → 下拉（`options`），`text` → 文本输入；`defaultValue` 只作默认值。
- 第一方样板至少声明：每个来源一个布尔开关（字段 id 约定 `source:<sourceId>`）+ 一个规则/月卡
  `select` 预设。字段 id 稳定，便于本机偏好持久化与对账。
- 注意：**配置字段只是声明**。区服来源开关已改为**服务端偏好**：随
  `GET/PUT /api/v1/preferences` 的 `sourceToggles`（`Record<sourceKey, boolean>`，key 为
  `${gameServerId}:${side}`，`false` = 停用）持久化到 `user_preferences.source_toggles`，并参与采集过滤；
  主题覆盖与插件文本配置仍是本机 localStorage 外观偏好。
- **来源开关的生效边界（如实说明）**：
  - **独立单侧来源**（`hl:gacha` 的 BWiki override、`wuwa:event` 的官方公告 override，均带
    `RecordOverride.side`）：停用后在**发请求前**跳过该 override —— 不调用 `refresh`、不发起该来源请求、
    不修改该侧记录 / fail 状态 / health，结果里该侧为 `skipped`、旧数据保留；
  - **整区服采集器**（core 引擎整区服抓取、`customEntries` 如 `bstar` 整区服一次抓取）：来源开关
    **只影响入库**，不减少整区服请求。关闭一侧时该侧 `skipped`（不入库、不写 stale/health），另一侧照常处理。
  - 全部来源都关闭的区服整条跳过（不发起 core / 自定义 provider 请求）。
  - 设置页的来源开关区域有一句对应提示，避免用户误以为关闭单侧就能省掉整区服请求。

### 2. 实际采集范围口径

展示口径由三部分共同决定（`apps/web/src/lib/plugin-theme.ts` 的 `effectiveScope`，纯函数）：

1. **平台范围**：`all`（全部已注册区服）或 `followed`（仅服务端已保存的关注区服）；
2. **关注列表**：`followedServerIds`，仅在 `followed` 范围下进一步收窄；
3. **区服来源开关**：只有显式 `false` 才关闭来源；缺省视为启用。

规则：先按平台范围选区服，再按来源开关过滤来源；**一个区服的所有来源都被关闭时，该区服不计入实际范围**。
摘要同时给出实际区服数、启用来源数与已关闭来源数；`followed` 但关注为空时明确提示「本轮不采集」，
不回退全量。**来源开关与关注范围都由服务端偏好持久化，并共同决定服务端实际采集范围**
（`syncAll.enabledSourceKeys` 按来源开关过滤，只影响采集执行，不删除历史数据）。

### 3. 主题覆盖与回退

`resolveTheme(base, overrides)`（`apps/web/src/lib/plugin-theme.ts`）做字段级合并：
每个第一方插件与生成插件的默认 `theme` 都带 `iconUrl` + `backgroundUrl`（生成插件另带稳定
`brandColor`）；**用户覆盖字段级优先**。

- 背景 / 图标 URL：`overrides` 未提供时用插件值；显式空串或 `null` 清空。**缺 iconUrl → `null`**，
  由 `GameIcon` 走内置图标 / 首字回退（设置页插件列表在主题缺 iconUrl 时回退目录官方 `iconUrl`，
  与日历 / 详情页视觉一致），缺图不影响既有布局。
- `brandColor`：必须匹配 `#RRGGBB`；非法覆盖回退插件默认色，再回退全局默认 `#7c6cff`。
- `crop`：归一化到 `0..1` 且保证 `x+width` / `y+height` 不越界；非法 / 零尺寸视为不裁切。详情页背景统一用 `cover + center + no-repeat` 保持插画原比例；`crop` 的 `width/height` 决定 `transform: scale()` 缩放、`x/y` 决定缩放原点（`transform-origin`），移动端使用纵向渐隐 mask、桌面端使用横向渐隐，保护文字可读性。
- 详情页把有效品牌色用于页头与氛围层，有背景图时按裁切换算 `background-size/position` 铺底；
  无主题时保持原布局。

### 4. 本机偏好存储

- `gc:theme-overrides`：按游戏 id 保存主题覆盖（`{ backgroundUrl?, iconUrl?, brandColor?, crop? }`）。
- `gc:plugin-config`：保存插件 `select` / `text` / 非来源布尔字段的本机取值。

以上均为 **JSON、容错读取**（损坏数据回退为空，不抛错）；设置页明确标注主题/插件文本为「仅本机外观偏好」。
区服来源开关**不在本机 localStorage 持久化**：由服务端偏好 `sourceToggles` 保存，本地仅作离线缓存/读取失败回退。
个人订阅与周期完成数据仍由平台保存，不受本机偏好影响。

## 采集执行入口（运行时，P4）

`packages/plugin-registry/src/collection-runtime.ts` 的
`createPluginCollectionRuntime({ registry, engine, now?, fetchImpl?, transport?, collectorFactories? })`
是「注册表声明 → syncAll 输入」的唯一装配点（不再另起目录口径）：

- 返回 `catalog: CatalogEntry[]`（主体由注册表声明派生：`gameServerId=server.id`、
  `timezone=server.timezone`、`sources=registry.listSources(...)`；**不再调用 `buildCatalog`**；
  `gameName` 沿用旧 `buildCatalog` 的 `summary.name` 去区服后缀公式，见「目录兼容与 gameName 迁移说明」）、
  `customEntries: CustomEntryProvider[]`（整区服自定义 provider，如 bstar）、
  `recordOverrides: RecordOverride[]`（单侧覆盖，如 `wuwa:event` / `hl:gacha`）、
  `serverIds`、`collectorRefs`（`Map<sourceKey, ref>`）、`sourceCollectors`（`Map<sourceKey, PluginCollector>`）
  与 `collectorForSource(sourceKey)`。
- **来源级 collector**：解析顺序为 `SourceDescriptor.collector` → `GamePlugin.collector`（兼容回退）→
  core（`gacha-calendar-core`）。默认工厂表 `DEFAULT_COLLECTOR_FACTORIES` 的键就是 `PluginCollector.ref`：

| collector ref | 绑定 | 说明 |
|---|---|---|
| `gacha-calendar-core` | `{ kind: 'none' }` | `syncAll` 走 `engine.refresh()` 默认路径（core 整区服抓取） |
| `custom-bstar` | `custom-entry` | `createBstarProvider(...)` 整区服 provider |
| `wuwa-event-override` | `record-override`（`side: 'event'`） | `createWuwaEventOverride(...)` |
| `hl-gacha-override` | `record-override`（`side: 'gacha'`） | `createHlGachaOverride(...)` |

  未知 ref 在装配时抛 `UnknownCollectorError`；`collectorFactories` 可覆盖 / 扩展。
- **定时与手动共用**：`apps/server/src/index.ts` 的 `buildSyncTask` 与 `scripts/sync-once.ts`
  都用 `createFirstPartyRegistry({ engine })` 构建同一份注册表，再
  `createPluginCollectionRuntime(...)` 取 `runtime.catalog` / `runtime.customEntries` /
  `runtime.recordOverrides`，并以 `entries: runtime.catalog` 传给同一个 `syncAll`
  （不再 import `buildCatalog` / `createBstarProvider`）。两条入口也共用服务端偏好解析出的
  `enabledSourceKeys`（`sourceKey = ${gameServerId}:${side}`）。
- **自定义采集器共用 transport**：两条入口都把同一个 `createNodeTransport` 实例以 `transport`
  传给 runtime，自定义采集器（bstar / wuwa / hl 及未来插件）的请求经 `transport.fetchRaw` 发出
  → 与 core 共用 `withEntry` 的条目预算（超时即该侧 down、旧数据保留），并计入
  `transport.stats.attempts`。**逐采集器计数**：单侧 override 按该侧前后 attempts 增量记
  `sides[].requestCount`；整区服采集器（core / custom provider）一次请求服务两侧时记为
  `EntrySyncResult.sharedRequestCount`（共享请求），各侧 `requestCount` 记 0，不重复计入逐源统计；
  该共享请求数持久化到 `sync_runs.shared_request_count`（运行级：同一 run 多个 entry 的整区服
  attempts 增量累加），逐侧 `sync_run_items.request_count` 仍只记该侧自己的请求数。
  不传 `transport` 时退回
  `fetchImpl` → `globalThis.fetch`（显式 `fetchImpl` 优先级最高，保持向后兼容）。
- **调用方 AbortSignal**：`fetchRaw` / `fetchViaProxy` 的 `signal` 与 transport 超时用
  `AbortSignal.any` 合并；请求前已取消不发请求（`TransportError('aborted')`、不重试），读取中取消会
  中断响应体读取。适配器自带的 `AbortSignal.timeout(20_000)` 经此路径生效。
- **来源开关（`enabledSourceKeys`）**：带 `RecordOverride.side` 的单侧来源（`wuwa:event` /
  `hl:gacha`）停用后在**发请求前**跳过 override（不调用 `refresh`、不发起该来源请求）；
  该侧 `skipped`、旧数据 / health 保持。core 整区服抓取与整区服 custom provider 的开关
  **只影响入库**，不减少整区服请求（详见上文「来源开关的生效边界」）。

## 鸣潮第一方样板（混合来源，P4）

`packages/plugin-registry/src/first-party/wuwa.ts` 导出 `createWuwaFirstPartyPlugin()`；它把
`createWuwaCompatPlugin()` 的声明作为 base（**不复制 id / 时区 / trust 逻辑**），只补
config / theme / 周期任务 / 月卡。`createFirstPartyRegistry` 已用它取代
`createWuwaCompatPlugin()` 注册（`createDefaultRegistry` 仍是兼容版），避免同一 `wuwa` server 重复注册；
P6 起插件数随 core gameId 变化，静态 `FIRST_PARTY_PLUGIN_IDS` 改为动态 helper `firstPartyPluginIds(registry)`。

| 项 | 值（已发布，不可变） |
|---|---|
| 插件 id | `wuwa` |
| 区服 id / 时区 | `wuwa` / `Asia/Shanghai` |
| 来源 | `wuwa:gacha`、`wuwa:event`，均 `trust=official`，非日期级 |
| 采集器归属（来源级 `collector`） | `wuwa:gacha` → `gacha-calendar-core`（core 整区服抓取）；`wuwa:event` → `wuwa-event-override`（自定义活动接口，`side: 'event'`） |

混合来源的 config 文案（P3 服务端偏好，`sourceToggles`，参与 `syncAll.enabledSourceKeys`）：

- `source:wuwa:event`：关闭后**不再调用自定义活动接口**（`wuwa-event-override` 发请求前跳过），
  该侧 `skipped`、旧活动保留；
- `source:wuwa:gacha`：`wuwa:gacha` 的 core 侧**仍整区服抓取**，开关只影响入库。
- 另有 `recurring-preset` / `monthly-card` 两个 `select` 预设（每日活跃、每周挑战；30 天月卡）。

主题：`brandColor: '#4B7F8F'`、`iconUrl: '/game-icons/wuwa.png'`、`backgroundUrl: '/game-themes/wuwa.jpg'`
（`apps/web/public/game-themes/wuwa.jpg` 为该游戏宣传插画）、归一化裁切区 `{ x: 0, y: 0.1, width: 1, height: 0.8 }`。

### 迁移验收要点（鸣潮）

`packages/plugin-registry/test/wuwa-migration.test.mjs` 用真实
`createFirstPartyRegistry` + `createPluginCollectionRuntime` + `syncAll` + `InMemorySyncStore` + 假 fetch 计数验收：

1. 混合来源归属：`collectorRefs` 为 `wuwa:gacha=gacha-calendar-core`、`wuwa:event=wuwa-event-override`；
   `customEntries` 不含 wuwa；`recordOverrides` 含 wuwa event override。
2. 关闭活动来源：`enabledSourceKeys=['wuwa:gacha']` → **活动接口请求计数 = 0**（开 event 时 > 0，为 2 次：
   entrypoint + zh-Hans）、gacha 照常更新且 health=ok、event 侧 `skipped`、event health 保持上一轮值、
   旧 event 行仍在且未被改动；再开回 → 请求恢复、event 正常更新。counts 只统计启用侧。
3. 去重：同一公告连跑两轮 `syncAll` → `store.events` 不增（不多建排期）、无新变更记录。
4. ID 稳定：`runtime.catalog` 的 wuwa 条目与 `buildCatalog` 旧口径逐项一致（serverId / sources / trust / 时区）。
5. 关联保持：`InMemorySyncStore.progress` 以 eventId 为键，连跑后 event 行 id 不变、progress 仍关联
   （该内存 store 没有订阅 / 提醒字段，以 `setProgress` 代表个人关联）。

`packages/plugin-registry/test/new-game-plugin.test.mjs` 另用只在测试里新增的 `demo-game` / `demo-cn`
假插件验证「只提交插件及其测试」即可被设置页（`pluginCatalog.plugins` 的 config/theme/来源）、
游戏详情（`games` / `servers` 的 serverIds 聚合）、采集健康（runtime + syncAll 写 health）与
Hermes 查询（`targetIds` / `store.events.gameServerId`）识别；并 grep 断言平台源码无 `demo-game` 硬编码分支。

## 目录兼容与 gameName 迁移说明

迁移前 `buildCatalog` 的 `gameName` 来自 core `listGames()` 的 `summary.name`，并用
`/[·・]\s*(国服|日服|国际服|台服|韩服|东南亚服)\s*$/` 去掉区服后缀（注意「繁中服」不在该正则里）。
本轮曾把 runtime 的 `gameName` 统一为插件 `games[].title`（游戏本体级单一标题），导致 4 个区服的
展示名变化（旧 → 曾出现的新值）：

| gameServerId | 旧 `buildCatalog` gameName | 曾出现的新值（已修复） |
|---|---|---|
| `uma-tw` | 赛马娘·繁中服 | 赛马娘 |
| `pcr-tw` | 公主连结Re:Dive·繁中服 | 公主连结Re:Dive |
| `uma-cn` | 闪耀！优俊少女 | 赛马娘 |
| `pjsk-tc` | 初音未来：缤纷舞台·繁中服 | 初音未来：缤纷舞台 |

**已在 `packages/plugin-registry/src/collection-runtime.ts` 恢复旧口径**：`engine.listGames()` 的
summary 存在且 `name` 非空时，`gameName` 用与旧 `buildCatalog` 相同的公式（`summary.name` 去区服
后缀，去空回退 `server.gameId`）；summary 缺失 / `name` 为空才回退插件 `games[].title`（bstar 无
summary → 仍「蓝色星原：旅谣」）。修复后真实目录 62/62 条 `gameName` 与旧口径逐字一致（差异 4 → 0）。

其余均未变：62 个区服 ID 全保留，来源 id（`sources[].sourceKey`）、`timezone`、`trust`、`dateOnly`
（注册表声明层）均与旧口径一致。回归见 `packages/plugin-registry/test/catalog-parity.test.mjs`
（真实 core `listGames()` 对比 `[...buildCatalog(games), BSTAR_ENTRY]`，分别断言 62 个
gameServerId 集合、`gameName`、`timezone`、`sources[].sourceKey/trust/side`）。

如果后续有意统一游戏名，必须把每条 old→new 逐条登记进该测试的 `ALLOWED_GAMENAME_DIFFS`
（当前为空），并在本节写明迁移说明；未登记的差异一律算回归。

## P6 批量迁移：按游戏本体组织插件（一游戏一插件）

P6 把其余 core 游戏从旧的单个 `core` 聚合兼容插件改为**按游戏本体一游戏一插件**：

- 实现：`packages/plugin-registry/src/game-plugins.ts` 的
  `createCoreGamePlugins(engine, { excludeServerIds? })`。`await engine.listGames()` →
  `buildCatalog(games)` → 过滤 `excludeServerIds` → 按 `entry.gameId` 分组，**每组生成一个
  `GamePlugin`（插件 id = `gameId`，按 gameId 升序输出）**；同一游戏的不同区服（`ba-cn` /
  `ba-global` / `ba-jp`、`uma-*`、`pcr-*`、`pjsk-*`、`fgo` / `fgo-jp`、`ournotes-*`）都在同一个插件下。
- 每款游戏的声明：
  - `games: [{ id: gameId, title: 该组游戏名 }]`；
  - `servers` = 该组所有区服的 `ServerDescriptor`（id / gameId / regionLabel / timezone 与旧
    `buildCatalog` 逐项一致）；`sources` = 该组全部 `SourceDescriptor`（id = sourceKey、label、
    trust、url、dateOnly 同旧）；
  - 每个 source 的 `collector` 都是 `{ kind: 'core', ref: 'gacha-calendar-core' }`（**复用 core 采集器**）；
  - `config`：每个 source 一条布尔开关 `source:<sourceId>`（`defaultValue: true`，描述
    「来源开关（服务端偏好）；关闭只影响入库」，P3 同款语义）；
  - `theme`：每个生成插件都带默认主题 —— `iconUrl: /game-icons/<gameId>.png`、
    `backgroundUrl: /game-themes/<gameId>.jpg`（该游戏宣传插画），以及稳定 `brandColor`
    （`GENERATED_GAME_THEME_PALETTE[generatedGameThemeIndex(gameId)]`）；
    用户本机覆盖仍按 `resolveTheme` 字段级优先；
  - `recurringTasks`：`CORE_RECURRING_TASK_PRESETS` 中 `gameServerId` 属于该组区服的条目
    （genshin 2、hsr 3、zzz 2、nte 1、arknights 1）。
- `createFirstPartyRegistry` 改为注册这些游戏插件（不再注册旧的 `core` 聚合插件）：
  `createCoreGamePlugins(engine, { excludeServerIds: ['hl', 'wuwa', 'bstar-cn'] })` + `wuwa` 第一方 +
  `bstar` 第一方 + `azur-lane` 第一方。**`hl-jp` 并入 `azur-lane`**：exclude 掉 `hl` 后 `hl` 组只剩
  `hl-jp`（server / source / source 级 config），把它并入 `createAzurLanePlugin()` 的富声明，
  `hl:gacha` 的 `dateOnly: true` 与 `hl-gacha-override` 来源级 collector 原样保留。真实注册表里
  `registry.getServer('hl').pluginId === registry.getServer('hl-jp').pluginId === 'azur-lane'`。
- `createCoreCompatPlugin` / `createDefaultRegistry` 保留不动（旧入口）；`FIRST_PARTY_PLUGIN_IDS`
  静态常量改为动态 helper `firstPartyPluginIds(registry)`（插件数随 core gameId 数量变化）。

### 批次划分（`CORE_GAME_BATCHES`）

基于真实 core `listGames()` 的 **49 个 gameId**，三批互斥且全覆盖（`game-plugin-layout.test.mjs` 断言）：

| 批次 | 名单 |
|---|---|
| 第一批（3） | `genshin`、`hsr`、`zzz` |
| 第二批（8） | `ba`、`arknights`、`uma`、`pcr`、`pjsk`、`fgo`、`ournotes`、`hl` |
| 第三批（38） | `bh3`、`bh2`、`wd`、`wuwa`、`zspms`、`gbf`、`bandori`、`yslz`、`wxnn`、`nikki4`、`p5x`、`nte`、`tof`、`hlr`、`yys`、`gakumas`、`shinycolors`、`millisita`、`deresute`、`shanison`、`endfield`、`crashfever`、`gwdz`、`kancolle`、`czn`、`wuhuamixin`、`kedr`、`bjhl`、`wqmt`、`pengpeng`、`cytq`、`browndust2`、`reso`、`stellasora`、`gf2`、`r1999`、`gachaparty`、`ddlezj` |

- 第一批均为单区服纯 core 游戏（原神 / 崩坏：星穹铁道 / 绝区零），每款独立插件、带 `theme`
  （`iconUrl` / `backgroundUrl` / `brandColor`）、source 级 config 与对应周期任务。
- 第二批按用户要求为「多区服游戏」：`ba`（3 区服）、`uma`（5）、`pcr`（2）、`pjsk`（3）、`fgo`（2）、
  `ournotes`（2）、`hl`（`hl` + `hl-jp`），外加 `arknights`（明日方舟）。
- 例外：`hl` 由第一方 `azur-lane` 插件声明（含 `hl-jp`）、`wuwa` 由第一方 `wuwa` 插件声明、
  `bstar` 不在 core 目录（第一方 `bstar` 插件）；批次表是 core 目录的迁移顺序，这些第一方游戏
  不走 `createCoreGamePlugins` 的通用路径。
- 为将来替换 core 中个别数据源留余地：每个 source 自带 `collector: { kind: 'core', ref:
  'gacha-calendar-core' }`。要替换某个来源时，只改该 source 的 `collector.ref`（并在
  `collectorFactories` 注册对应实现）即可，不必改整款游戏插件或其它来源。

## P5 周期任务与月卡规则插件化

`RecurringTaskPreset` 新增平台可计算的 `rule`（与 shared `RecurringCadence` 同构）：
`{ kind: 'daily' }` / `{ kind: 'weekly'; weekday: number }` /
`{ kind: 'semimonthly'; days: [number, number] }` / `{ kind: 'interval'; days: number; anchor: string }`。
另新增可选 `gameServerId?`、`subtitle?`、`trust?`（`'official' | 'community' | 'manual'`，缺省
`community`）、`note?`、`sourceUrl?`；既有 `cadence` / `schedule` / `reminderOffsetsMinutes` /
`description` 兼容字段保留（`cadence` 仍供 `GET /api/v1/plugins` DTO 展示）。

- `CORE_RECURRING_TASK_PRESETS`（`packages/plugin-registry/src/recurring-rules.ts`）：把 shared
  `RECURRING_TASKS` 的 10 条原样迁出（id、gameServerId、label→title、subtitle、cadence→rule、trust、
  note），其中含 `wuwa-tower`。`createCoreCompatPlugin` 按 `excludeServerIds` 过滤后剩余 server 挂上
  对应预设；`createWuwaCompatPlugin` 挂 `wuwa-tower`。第一方 `azur-lane` / `bstar` / `wuwa` 的预设也
  补 `rule` 与 `gameServerId` / `subtitle` / `trust`（wuwa 追加 `wuwa-tower`）。
- `recurringTasksFromRegistry(registry): RecurringTask[]`：遍历 `registry.listPlugins()` 的
  `recurringTasks`，**只导出有 `rule` 的条目**（无 `rule` 的旧声明跳过）；`gameServerId` 取
  `preset.gameServerId ?? 插件唯一 server`，仍无法确定或 server 不属于该插件 → 抛 `RecurringRuleError`；
  `title = label`、`subtitle = subtitle ?? ''`、`cadence = rule`、`trust = trust ?? 'community'`；
  `id` 全局唯一（重复抛错），返回按 id 排序。
- 平台负责计算周期（04:00 Asia/Shanghai 边界；daily 的 `current = next - 24h`、next 严格大于 now，
  `cadenceLabel` 返回「每日 04:00」）、保存个人完成状态并物化提醒。服务端
  `apps/server/src/index.ts` 在 `syncTask` 后 `const recurringTasks = recurringTasksFromRegistry(syncTask.registry)`，
  原 `occurrences(at)` 全部改为 `occurrences(at, recurringTasks)`，`recurringTitles` / `recurringGames`
  也由 `recurringTasks` 派生，**不再 import shared `RECURRING_TASKS`**。
- 迁移稳定：旧 10 个任务 id 与周期键 `rec:<id>:...@<current>@<next>` 逐项不变（
  `packages/plugin-registry/test/recurring-rules.test.mjs` 对多个 NOW / 边界对比 occurrences 与
  `materializeRecurringReminders` 的 stageKey）。
- 月卡默认：`MonthlyCardPreset` 新增可选 `defaultStackRule?: 'stack' | 'extend_from_expiry' |
  'extend_from_today' | 'reset'` 与 `defaultRemindDaysBefore?: number[]`；
  `monthlyCardDefaultsFromRegistry(registry, gameServerId)` 找拥有该 server 的插件并取
  `monthlyCards?.[0] ?? null`。服务端新建月卡（`subscriptions.createSubscription` 包装）在请求未给
  `stackRule` / `remindDaysBefore` 时注入 `defaultStackRule` / `defaultRemindDaysBefore`（显式给的
  不覆盖）；续费（`subscriptions.renewSubscription` 包装）在 `input.daysAdded === undefined` 时先读
  订阅的 `gameServerId`，用插件 `durationDays` 作为默认 `daysAdded`，无插件默认时保持原仓库默认。
  纯函数 helper 见 `apps/server/src/monthly-card-defaults.ts`（`applyMonthlyCardDefaults` /
  `applyRenewalDaysAdded`）。
- Web 表单默认（P2）：`apps/web/src/lib/subscription-defaults.ts` 的
  `resolveMonthlyCardDefaults(plugins, gameServerId)` 读 `GET /api/v1/plugins` 的 `monthlyCards`
  默认（`durationDays` / `defaultStackRule` / `defaultRemindDaysBefore`），无命中回退 30 天 /
  `extend_from_expiry` / `[7,3,1]`。新建月卡表单按所选区服套默认（切区服时未手改的字段跟随
  新区服默认）；用户未手改 `stackRule` / `remindDaysBefore` 时提交**省略**这两个字段（由服务端
  套插件默认），手改才显式提交。续费表单以 `durationDays` 作 `daysInput` 初始值，未手改时
  省略 `daysAdded`。`packages/shared/src/plugins.ts` 的 DTO 同时补齐 `defaultStackRule` /
  `defaultRemindDaysBefore` 与周期任务的 `rule` / `gameServerId` / `subtitle` / `trust` / `note` /
  `sourceUrl`，`pluginsResponseSchema.parse` 不再剥掉这些 P5 字段。

提醒提前量与停用插件（P2）：`recurringTasksFromRegistry` 会原样带出 `reminderOffsetsMinutes`，
服务端 `materializeTask` 把它传给 `materializeRecurringReminders`：任务声明了非空
`reminderOffsetsMinutes` 时按它生成候选（30 → stage_key `rec:<id>:30m@<current>@<next>`，
dueAt = nextResetAt − 30 分钟）；缺省或空数组仍回退全局 `event_end` 规则（3d/1d/6h，旧任务
stageKey 不变）。服务端还把当前注册表 `recurringTaskIds` 传给 `listUpcomingReminders` /
`countUpcomingReminders` / `claimDue`：不在名单的 `recurring_task` 提醒不出现、不计数、不可领取；
不传（undefined）完全保持旧行为，空数组表示没有任何已注册周期任务（全部排除）。

## P7 全量验收

插件化（P1–P6）之后的全量验收记录见 [p7-acceptance.md](p7-acceptance.md)：62 区服 / 来源 ID 稳定、
全量 62 区服两轮 syncAll 不产生重复排期、真实 SQLite 临时库上的关注 / 周期完成 / 月卡 / 提醒关联，
以及新增 / 停用游戏插件的自动适配；测试文件为
`packages/plugin-registry/test/p7-full-acceptance.test.mjs`。

## P8 插件 SDK 与核心边界

见 [plugin-sdk.md](plugin-sdk.md)：`@gacha-center/plugin-sdk` 是插件唯一 import 面（契约 + `CollectorContext`/`CollectorItem`/`SideCollectorDefinition`，编译产物 `lib/*.js + *.d.ts`）；两个可独立测试样板（鸣潮独立采集器 / 原神通用采集器复用）；边界适配见 `packages/plugin-registry/src/sdk-collectors.ts`，采集器绑定 `ref/gameServerId/side` 不一致会在装配时抛 `COLLECTOR_BINDING_MISMATCH`。
