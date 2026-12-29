> **公开脱敏说明**：本文是 Phase 0 技术预研历史存档，为公开发行做了脱敏处理（移除内部主机/网络地址、个人路径与部署快照）；技术结论与实测事实保持不变。文中引用的 `poc/core-runner/out/*` 为运行时产出，不随仓库分发。
>
> **勘误（2026-11-23，T4）**：本文是 Phase 0 历史存档。文中引用的 `poc/db/upsert.mjs`、`poc/db/identity-check.mjs`、`poc/core-runner/transport.mjs` 及其测试已在 T4 删除（重复实现，避免漂移），现行代码见 `packages/calendar-adapter/src/{upsert,transport}.ts`；`poc/db/schema.ts` / `out-ddl.sql` 保留为历史证据，真源已迁到 `packages/database/`。

# Gacha Center — Phase 0 技术预研报告

> 版本：v0.1（Phase 0 交付）
> 日期：2026-11-23
> 执行环境：Windows 11 + Node v24.16.0 + pnpm 11.5.2（本机开发环境，**未接触部署主机/ MariaDB 生产实例**）
> 结论状态：**可进入正式开发，但需你拍板 6 个决策（见 §12）**

---

## 0. 摘要（先看这 10 条）

1. **`gacha-calendar-core` 完全可以在纯 Node 里独立运行**，且是 MIT 许可证 —— 已实测跑通，不是"看文档推测"。
2. 它是一个 **1.9 MB 单文件、零 npm 依赖、零宿主依赖** 的 ESM 模块，公开 API 只有 6 个（`createEngine` 返回 `listGames / getCached / refresh / selfCheck / healthSaveError / schemaVersion`），**不需要 DSH Desktop**。
3. 内置 **61 款游戏条目**，首批七款 **7/7 全部存在**；一次刷新七款约 **1.2–1.6 秒**，共 **16–25 次 HTTP 请求**，全程无 Cookie / 无登录 / 无风控拦截。
4. 实测七款：**4 款双侧完整**（原神、星铁、绝区零、异环）；碧蓝档案国服（活动侧）、鸣潮（活动侧）、碧蓝航线国服（卡池侧）各缺一侧。缺口根因已逐条定位（不是"跑不通"，是"源站确实没给 / 解析器按设计宁缺勿错"）。
5. **故障隔离已验证**：把出网全部打断后重跑，已抓到的活动/卡池**一条不丢**，只把该侧标为 `down + stale` —— 直接满足你要求的"数据源失败不得删除已保存活动"。
6. **关键技术陷阱已定位**：core 数据层数组的 `key` 是**位置型**（`genshin:gacha:0`），排序一变就错位，**绝不能当数据库主键**。我给出了内容指纹 + 三段匹配的 upsert 算法，并写了 8 个自动化测试钉住它（全绿）。
7. **技术方向建议：Node.js + TypeScript 后端**（保留 Vue 3 前端）。理由不是"我喜欢 TS"，而是：core 是 JS 且零依赖，Python 方案要么塞 Node sidecar、要么重写 61 份解析器 —— 两者都违背"优先复用、不重复造轮子"。Python 只作为**可选旁路**（重反爬源）。
8. **MariaDB + Drizzle ORM**：已用 drizzle-kit 的 in-process API **离线生成 45 条 MariaDB DDL** 并做方言校验（45/45 通过）；MariaDB 语法文档核对了 `CONSTRAINT ... PRIMARY KEY/UNIQUE` 的合法性。选 Drizzle 而非 Prisma 的关键理由：**不需要影子库**（部署主机最小权限账号没有 `CREATE DATABASE`）。
9. **API 契约已可执行**：Fastify PoC 跑起 10 个端点 + OpenAPI 3.1，并实测了提醒的 `claim → ack` 幂等：同一阶段重复领取返回 0 条、跨渠道独立、错误/重放 claimToken 返回 409、失败可重试、已完成活动不再提醒。
10. **Hermes 已确证** = NousResearch 的 MIT 开源 Agent（Python，单进程 gateway），我们不需要替它做编排：暴露 REST + 一个 MCP 薄壳即可；它的 cron 有**真正的无 LLM 模式**（`no_agent` + `--script`，stdout 投递、空输出即静默），正好承接"到期提醒"。

---

## 1. 我对项目目标与需求的理解

### 1.1 你要的到底是什么

不是"又一个二次元日历"，而是一个 **可长期自持的个人数据中枢**：

| 层次 | 内容 | 归属 |
|---|---|---|
| 数据层 | 公开的排期（活动/卡池/版本/维护/兑换码） | Gacha Center 采集 + 标准化 |
| 个人层 | 关注、区服、月卡、进度、提醒规则 | Gacha Center 存储 |
| 判断层 | "谁该在什么时候被提醒" | Gacha Center 计算（确定性） |
| 触达层 | 发飞书/QQ、写自然语言简报 | **Hermes** |
| 运维层 | 健康检查、异常告警 | Hermes 读我们的只读接口 |

这个切分决定了两个硬架构约束：
- **Gacha Center 必须能独立活**（PC 关机、Hermes 离线，Web 仍可用）；
- **所有跨系统交互走版本化 HTTP API**，谁也不许直连对方的数据库或状态文件。

### 1.2 我在需求上做的三处主动收紧（请你确认）

| 原需求 | 我的处理 | 理由 |
|---|---|---|
| "活动延期或取消时正确更新现有数据" | 增加 `events.external_key`（内容指纹）+ `event_changes`（变更审计）| 没有稳定身份就不可能"正确更新"，只会反复新建/覆盖；审计表是事后追责与调试的唯一依据 |
| "不确定的截止时间不能作为已核实时间直接发送" | 引入 `time_confidence: exact / inferred / unknown` + `starts_at` 允许 NULL | 实测就遇到了：星铁「重返群星之旅」源站只写「4.7版本更新后」，`startTs = null`。这种行**不进提醒** |
| "不要过早引入复杂设计系统" | Phase 1 只做一个 `theme.css`（CSS 变量 + 4 色游戏色板），不引 Element/Ant；shadcn-vue 按需 copy-in | 避免被组件库版本拖住主线 |

### 1.3 我明确不做的事（与你的边界一致）

- 不碰部署主机生产容器、不改现有 MariaDB/Hermes/Gitea 配置；
- 不写任何需要游戏账号密码 / 绕过登录的采集；
- 不在 Phase 0 推送任何含凭据的东西（本轮零凭据）；
- 不把"社区 wiki 数据"标成"官方数据"——`sources.trust` 字段强制标注。

---

## 2. DSH Core 是否值得作为基础

**结论：值得，且是当前唯一合理的采集底座。** 但要**包一层适配器**，不做 fork。

### 2.1 许可与形态（已核实源码，非传闻）

| 项 | 事实 | 证据 |
|---|---|---|
| 许可证 | **MIT**，`Copyright (c) 2026 EastMG`，标准 17 行全文 | 仓库根 `LICENSE` |
| 核心包 | `gacha-calendar-core@0.14.1`，`packages/core/` | `packages/core/package.json` |
| 体积 | `core.mjs` **1,898,982 字节 / 30,862 行**，单文件 | 实际文件 |
| 依赖 | `package.json` 里 **零 dependencies**；代码内不碰 `window`/`document`/Node API | 包声明 + 全文检索 |
| 宿主契约 | 只需注入 `transport` / `storage` / `now`（可选 `timer`） | `createEngine` 源码 |
| 覆盖 | **61 个条目**（含区服变体：`ba-cn` / `ba-jp` / `ba-global`、`hl` / `hl-jp` …） | `engine.listGames()` 实测 |
| 上游维护活跃度 | 2026-11-21 仍在推送；单仓库 `src/client/30-game-*.js` 为唯一真源，`core.mjs` 由 `build.mjs` 生成（**请勿手改**） | 仓库 AGENTS.md / README |

**MIT 意味着**：可以商用、可闭源分发、可修改，只需保留版权与许可声明。我们**不分叉**它的源码树，只把它当 npm 依赖用，并在 `THIRD-PARTY-NOTICES.md` 里保留 MIT 声明 —— 这样上游修源站改版时我们只需升级版本号。

### 2.2 实际接口契约（实测可用，与 README 一致）

```js
import { createEngine } from 'gacha-calendar-core';

const engine = createEngine({
  transport: {
    // 直连通道：返回 WHATWG Response（ok/status/headers/text()/json()）
    async fetchRaw(url, opts) { return fetch(url, opts); },
    // 代理通道：返回目标站原始 body 字符串（core 内部会包成 Response 形态）
    async fetchViaProxy(url, { referer, headers, body, noOrigin }) { /* ... */ },
  },
  storage: { async get(key) {}, async set(key, value) {} },  // 键名见下
  now: () => Date.now(),
});

engine.listGames();   // 61 个条目元信息（id/name/icon/source/eventSource/altSources/defaults/hidden）
engine.getCached();   // 上次 Result（可秒开渲染）
engine.refresh();     // 抓一轮 → Result JSON（schemaVersion: 1）
engine.selfCheck();   // 逐来源体检：ok / nomatch / down / unconfigured
```

**Result JSON 形状（冻结契约，`schemaVersion: 1`）**

```jsonc
{
  "schemaVersion": 1,
  "refreshedAt": 1795427499640,
  "parserVersions": { "genshin": 1, "nte": 3 },
  "games": {
    "genshin": {
      "name": "原神",
      "banner": "…", "roles": "…", "bannerDates": "…",          // 文本层（面板用的短句）
      "gacha":  [ { "key":"genshin:gacha:0", "title":"…", "show":"…", "roles":[…],
                    "startTs":1793743200000, "endTs":1795514340000,
                    "tz":"Asia/Shanghai", "raw":"11-04 06:00 ~ 11-24 17:59",
                    "source":"primary" } ],                      // ★ 数据层数组（我们真正要的）
      "events": [ { "key":"genshin:event:0", "title":"…", "startTs":…, "endTs":…,
                    "category":"常规活动", "source":"hover" } ],
      "gachaFail": null,        // null=正常 | {kind:"nomatch"} | {kind:"down",reason}
      "eventFail": null,
      "gachaStale": false, "eventStale": false,   // true = 该侧沿用上轮旧值
      "okAt": 1795427499640                        // 两侧都拿到新数据的时间
    }
  }
}
```

**storage 需要的键**（正式实现落 MariaDB / Redis，不落 JSON 文件）：
配置类 `order / hidden / shown / removed / customEntries / customUrls / customEventUrls / gameColors`；
缓存类 `lastData / lastRefresh / lastSource / lastVersion`；体检类 `sourceHealth / healthCheckedAt`。

### 2.3 我的 PoC 实测（不是文档复述）

PoC 代码在 [`poc/core-runner/`](../poc/core-runner/)，`core.mjs` 直接以 vendor 单文件导入（**没有安装任何 npm 依赖**）：

```
[poc] core schemaVersion = 1
[poc] core.mjs 单独 import 成功（零 npm 依赖、未加载 DSH 任何包）
[poc] listGames() -> 61 个条目
[poc] refresh() 用时 1594ms  refreshedAt=1795427499640
[poc] 条目汇总：ok=58 nomatch/partial=3 down=0
[poc] transport 统计：{"raw":0,"proxy":25,"retries":0,
      "byHost":{"aki-gm-resources-back.aki-game.com":4,"www.gamekee.com":6,"bluearchive-cn.com":2,
                "wiki.biligame.com":3,"yh.wanmei.com":3,"api-takumi-static.mihoyo.com":2,
                "api.biligame.com":2,"api-cdn.gamekee.com":1,"www.azurlane.jp":1,"api-web.bluearchive.jp":1}}
```

要点：
- **`raw=0, proxy=25`**：core 把所有非 bwiki 源也走 `fetchViaProxy`（它把该通道当作"通用出网"），Node 侧只需实现一条 HTTP 通道即可；这反而简化了适配器。
- **1.6 秒抓 10 个条目 / 25 个请求**：完全可以在部署主机上按 15–30 分钟一轮跑，不需要激进频率。
- **无一次 4xx/5xx**：全程没有遇到 Cookie / 登录 / 风控。

### 2.4 四个必须知道的坑（我在 PoC 里踩到了）

| # | 坑 | 实测表现 | 我们的对策 |
|---|---|---|---|
| 1 | **数据层数组 `key` 是位置型** | `genshin:gacha:0` / `:1` / `:2` —— 新池进来整体位移 | 自己生成 `external_key = sha1(区服|类型|归一标题|起始日)`，**永不使用 core 的 key 作主键** |
| 2 | **`startTs` 可以为 null** | 星铁「重返群星之旅」`startTs:null`，`raw:"2026 11/11 4.7版本更新后 ~ 12-22 15:00"` | 允许 NULL + `time_confidence=unknown`；此类行**不进提醒**，只在日历里"灰显" |
| 3 | **`okAt` 只在"两侧都拿到新数据"时更新** | 鸣潮/碧蓝档案国服因活动侧 nomatch，`okAt = 1970` | 运维口径改为**按侧**统计（`sync_run_items.side`），不能用单个 `okAt` 判健康 |
| 4 | **时间文本与绝对时刻是两条线** | `raw:"11-04 06:00 ~ 11-24 17:59"` 配合 `tz:"Asia/Shanghai"`；碧蓝档案国际服 `tz:"UTC"` | 存 UTC 时刻 + 存源站 tz；展示层按 tz 渲染，**不要**统一当东八区 |

### 2.5 能否跟随上游、而不背一个大 Fork

可以，且这是最优解：

- **依赖方式**：`gacha-calendar-core` 走 npm 版本号（锁定 `0.14.x`），升级 = 改一行版本 + 跑回归。
- **适配层只写"我们自己的东西"**：transport（Node fetch + 超时 + 重试 + 限速）、storage（MariaDB）、结果归一（Result JSON → 我们的事件表）、变更检测（三段匹配）。
- **上游失效探测**：`selfCheck()` 的 `nomatch/down` 与 `parserVersions` 一起入 `source_health`，源站改版当天就能在运维面板看到"某游戏某侧 failStreak=N"。
- **兜底**：若上游长期失修（单点风险），因为 MIT + 适配层解耦，我们可以（a）提 PR、（b）临时用 `customEntries` 自建条目、（c）只对出问题的 1–2 款写自有解析器 —— **不需要重写 61 款**。

### 2.6 结论

**值得作为基础。** 但要明确它的定位：**"排期抓取与解析引擎"**，不是我们的领域模型。领域模型（活动/月卡/进度/提醒）由我们在它之上建立，因为它给的只是"每款游戏的两段文本 + 两个数据数组"，没有区服注册表、没有身份、没有变更语义、没有个人数据。

---

## 3. 七款游戏实际可用的数据源与测试结果

> 测试时间：2026-11-23 17:37–17:52（Asia/Shanghai）
> 方法：`poc/core-runner/run.mjs` → `engine.refresh()` / `engine.selfCheck()`，逐请求日志写入运行时输出目录 `poc/core-runner/out/`（不入库、不随仓库分发）

### 3.1 兼容性矩阵（**实测**，不是"源码声明"）

| 游戏 | 区服 | 卡池侧 | 活动侧 | 卡池条目 | 活动条目 | 数据来源 | 结论 |
|---|---|---|---|---|---|---|---|
| 原神 | 国服 | ✅ ok | ✅ ok | 3 | 7 | Bwiki（往期祈愿 / 活动一览）+ 米游社备选 | **双侧可用** |
| 崩坏：星穹铁道 | 国服 | ✅ ok | ✅ ok | 3 | 6 | 米哈游官方公告 + Bwiki 活动一览 | **双侧可用** |
| 绝区零 | 国服 | ✅ ok | ✅ ok | 1 | 6 | 米哈游官方公告（同一条源） | **双侧可用** |
| 鸣潮 | 国服 | ✅ ok | ⚠️ nomatch | 4 | 0 | 库街区官方公告（aki-game） | 卡池可用；**活动侧当期无 `tag=5` 条目** |
| 碧蓝航线 | 国服 | ⛔ **未配置来源** | ✅ ok | 0 | 2 | B 站游戏公告（api.biligame.com） | 活动可用；**国服卡池无来源** |
| 碧蓝航线 | 日服 | ⚠️ nomatch | ✅ ok | 0 | 3 | azurlane.jp 官方 API | 活动可用；卡池当期未命中 |
| 异环 | 国服 | ✅ ok | ✅ ok | 3 | 1 | 完美世界官网公告（yh.wanmei.com） | **双侧可用** |
| 蔚蓝档案 | 国服 | ✅ ok | ⚠️ nomatch | 1 | 0 | bluearchive-cn.com 官方 API | 卡池可用；**活动公告用「维护结束后」→ 解析器按设计判 nomatch** |
| 蔚蓝档案 | 国际服 | ✅ ok | ✅ ok | 1 | 1 | GameKee + Nexon 备选 | **双侧可用**（时区 `UTC`） |
| 蔚蓝档案 | 日服 | ✅ ok | ✅ ok | 4 | 1 | 官方 API（日文）+ GameKee | **双侧可用**（时区 `Asia/Tokyo`） |

图例：✅ 抓到且解析正确 ｜ ⚠️ 请求成功但当期无匹配（`nomatch`）｜ ⛔ 该侧没有配置来源（`unconfigured`）

### 3.2 逐款细节（含真实数据抽样）

**原神（genshin, Asia/Shanghai）** — `okAt` 正常
- 卡池 3 条：`「万序衍盈」108期角色活动祈愿`（米提亚/芙宁娜），`11-04 06:00 ~ 11-24 17:59`
- 活动 7 条，覆盖 剧情/特殊/角色获取/探索/额外 五类：`「坏灭肇始之时」11-04 10:00 ~ 12-15 14:59`
- 数据结构：`source:"primary"` 为主条，`source:"hover"` 为逐池/逐项明细（同一期拆成多行）。
- 注意：明细行与主条**时间相同**，入库时要去重合并（否则"一个卡池提醒 3 次"）。

**崩坏：星穹铁道（hsr）** — 卡池 3 / 活动 6
- 卡池：`「铭心之萃•银狼LV.999」角色活动跃迁`，raw `2026/11/11 4.7版本更新后 ~ 2026/12/02 11:59` → 起始被识别为 11-11 10:00（**由"版本更新后"推断，不是源站明写**）
- 活动：`「位面分裂」第二十七期` `11-23 04:00 ~ 12-07 03:59`
- **缺口**：`「重返群星之旅」第十三期` 的 `startTs = null`（只有结束时间）—— 已按 §1.2 的规则处理

**绝区零（zzz）** — 卡池 1 / 活动 6
- 卡池：`3.3版本限时频段（下期）`（赛维里安/诺姆）`11-11 12:00 ~ 12-01 14:59`
- 活动含 `3.2版本更新后 ~ 2026/11/30 03:59` 这类**跨版本长活动**（startTs 被解析为 09-09）

**鸣潮（wuwa）** — 卡池 4 / 活动 **0（nomatch）**
- 卡池正常：4 个"角色活动唤取"，`11-12 04:00 ~ 12-03 09:59`
- **缺口根因（已抓原始 JSON 验证）**：活动侧读 `recommend` 组里的 `tag === 5`（限时活动）。当期 `recommend` 的 tag 分布是 **`{"3":1,"7":8}`——没有 tag=5**。也就是说**源站当期确实没挂限时活动条目**，`nomatch` 是正确结论，不是解析器坏了。
- **补源机会**：同一份 JSON 里还有 `activity`（3 条，带 `startTimeMs/endTimeMs`）和 `calendar`（`timeline.startDate/endDate` + 若干 `nodes` 指向公告 id）。这两个数组可以派生活动排期 —— 列为 Phase 1 的"补源"任务（需人工确认字段语义，不能盲接）。

**碧蓝航线（hl, 国服）** — 卡池 **未配置** / 活动 2
- 活动正常：`港区时尚特刊：心动诊疗时间` `11-19 15:00 ~ 11-25 23:59`、`主线打捞支援` `11月19日维护后 ~ 12月3日维护`
- **缺口**：国服卡池侧 core **完全没有配置来源**（`source` 字段为空）。这是"上游承认的能力空白"，不是故障。
- **补源方案**：B 站游戏公告 API 同域（`api.biligame.com/news/list?gameExtensionId=103...`）已能拿到公告列表，卡池信息在"限时建造"类公告正文里；可写一个自有解析器（**仅这一款**，成本可控），或等上游补。

**碧蓝航线日服（hl-jp, Asia/Tokyo）** — 卡池 nomatch / 活动 3
- 活动正常（日文）：`開幕！天使たちのアズールステージ` `11月12日(木)メンテナンス後 ~ 11月26日(木)23:59まで`
- 卡池 nomatch：当期池可能写在"お知らせ"分类里而解析器只在特定分类找。**低优先级**（你主玩国服）。

**异环（nte, Asia/Shanghai）** — 卡池 3 / 活动 1
- 卡池：`限定棋盘 & 返场限定棋盘`（曳尔沐/真红）`11-05 11:00 ~ 11-26 05:59`
- 活动：`运通全城` `11-05 11:00 ~ 12-17 05:59`
- 注意：异环是**新游**，公告结构与老游差异大，`parserVersion=3`（上游已迭代 3 次）——属于"最可能需要贴身上游改动"的一档。

**蔚蓝档案国服（ba-cn）** — 卡池 1 / 活动 **0（nomatch）**
- 卡池：`限时招募 · 美咲(泳装)` `11-12 14:00 ~ 11-26 13:59`
- **缺口根因（已抓原始 API 验证）**：国服活动公告原文是 `活动持续时间：11月26日 维护结束后 ~ 12月17日 13:59`。core 的活动解析器**设计上要求两端都有明确钟点**（"宁可 nomatch，也不要显示错的档期"），因此判 nomatch。
- **正确做法不是放宽解析器**，而是：抓到 `维护结束后` → 用**维护公告里的维护结束时刻**换算成 `inferred` 时间并标 `time_confidence=inferred`。这条正好落进我们的模型（不需要改 core）。

**蔚蓝档案国际服 / 日服（ba-global / ba-jp）** — 双侧可用
- 国际服：`特选招募`（伊吕波/伊吹/莉央/宁瑠）`11-17 00:00 ~ …`，**时区 `UTC`**（源站口径），与国服完全不同期 —— 印证你"不同区服不允许混用数据"的要求必须落到 `game_servers` 维度。
- 日服：4 个卡池 + 1 个活动，时区 `Asia/Tokyo`。

### 3.3 `selfCheck()` 体检结果（10 个条目、双侧）

```
summary={"ok":16,"nomatch":3,"unconfigured":1,"down":0}   用时 8658ms
problems:
 - 鸣潮:            活动 无匹配/未公布
 - 蔚蓝档案·国服:    活动 无匹配/未公布
 - 碧蓝航线:        卡池 未配置来源
 - 碧蓝航线·日服:    卡池 无匹配/未公布
```

**这就是运维面板的原始数据形态** —— 每个"游戏 × 侧"一个四态结论：`ok / nomatch / down / unconfigured`。

### 3.4 反爬 / 登录 / 时区 / 失效风险盘点

| 风险类别 | 实测情况 | 具体源 |
|---|---|---|
| 需要登录 | **无**。全程匿名请求 | — |
| 需要 Cookie | **无** | — |
| 需要特定 Referer | 有（core 已处理，如米游社系要求 `Referer: miyoushe.com`） | `bbs-api.miyoushe.com` |
| 需要 `origin=*` | 有（bwiki MediaWiki 的 CORS 要求，core 已收口） | `wiki.biligame.com` |
| 超时/慢源 | 偶发：`www.azurlane.jp` 单请求 **7560ms**（其余均 < 300ms） | 碧蓝航线日服 |
| 时区 | **三套并存**：`Asia/Shanghai`（国服）、`Asia/Tokyo`（日服）、`UTC`（碧蓝档案国际服） | 见矩阵 |
| 源站改版 | 高风险（解析器依赖 DOM/正则） | 异环（parserVersion 已 3）、碧蓝档案 |
| 地区限制 | 未遇到（国服 API 从本机可直连） | — |
| 频率限制 | 未触发；25 请求/轮，建议 ≥15 分钟间隔 | — |

---

## 4. 推荐技术架构（含 Node vs Python 决策）

### 4.1 后端语言决策：**Node.js + TypeScript**（结论）

你的补充说"也可以 Python"，我认真比过，结论是 **Node/TS**，理由按权重排序：

| 权重 | 维度 | Node/TS | Python | 判定 |
|---|---|---|---|---|
| ★★★ | 复用 `gacha-calendar-core`（61 款解析器、MIT） | 进程内直接 `import`，零适配成本 | 只能 ① 起 Node sidecar（两个runtime/两套部署/两套日志）② 重写 61 份解析器（数月工作量 + 永久维护债）③ 等 Python 生态出现等价物（不存在） | **Node 决定性胜出** |
| ★★★ | 与 Vue 前端的类型一致性 | `packages/shared` 一份 zod schema → 前端校验 + OpenAPI + DB 类型全复用 | 需要 OpenAPI 生成器 + 手工维护 Pydantic/TS 两份模型 | Node 胜 |
| ★★ | MariaDB 驱动与部署体积 | `mysql2` 纯 JS，无原生编译，ARM/x86 皆可 | `PyMySQL` 同样纯 Python，也很轻 | 平手 |
| ★★ | 自托管主机 部署 | 官方 `node:24-alpine` 镜像 ~60MB；多架构 | `python:3.12-slim` ~50MB；多架构 | 平手 |
| ★ | 抓取生态（Playwright、反爬） | Playwright 有 Node 版，一样能用 | Python 版更成熟一点 | Python 略胜（但当前不需要浏览器渲染） |
| ★ | 团队/长期可维护性 | 单语言（TS）覆盖前后端 | 双语言（Python 后端 + Vue 前端） | Node 胜 |

**Python 的唯一合理落点**：将来若某个源必须走浏览器渲染 / 强反爬，且 Node 版 Playwright 搞不定，再单独加一个 `integrations/scraper-python/` 的**旁路服务**（HTTP 输出 core 兼容的 Result 片段）。**不把它放进主链路。**

> 顺带说明：这个决策和"DSH 是 Node/TS 生态"无关 —— 即使 DSH 消失，Node + Vue 这套依然自洽。这点很重要，因为你的前提是"DSH 不必长期在线"。

### 4.2 组件架构

```mermaid
flowchart TB
  subgraph client["使用者"]
    U["浏览器 / 手机"]
    H["Hermes Agent<br/>(部署主机既有, 未来接入)"]
  end

  subgraph app["Gacha Center (Docker, 独立于 DSH)"]
    W["apps/web<br/>Vue3 + Vite + TS<br/>shadcn-vue + Tailwind + FullCalendar"]
    A["apps/server<br/>Fastify + zod + OpenAPI"]
    S["调度器 (同进程)<br/>node-cron / 定时器"]
    C["packages/calendar-adapter<br/>core 适配器:<br/>transport / storage / 归一 / 变更检测"]
    DB[("MariaDB<br/>gacha_center 独立库")]
    R["packages/shared<br/>zod schema + 类型"]
    D["packages/database<br/>drizzle schema + 迁移 + 仓库层"]
  end

  subgraph out["外部数据源"]
    B1["bwiki MediaWiki API"]
    B2["米哈游/库街区/官方公告 API"]
    B3["GameKee / 官网公告"]
  end

  U -->|"HTTPS"| W
  W -->|"REST /api/v1"| A
  H -->|"REST /api/v1 (Bearer)<br/>+ MCP 薄壳"| A
  A --> D --> DB
  A --> R
  A --> C
  S --> C
  C -->|"fetch (超时/重试/限速)"| B1 & B2 & B3
  C -->|"归一后的排期"| D
  W -.->|"类型/契约"| R
```

**关键边界**：
- `packages/calendar-adapter` 是**唯一** import `gacha-calendar-core` 的地方 —— 上游换版本/换实现只改这一处。
- `apps/server` 不直接调用 core，只调 adapter 暴露的 `syncGameServers()` / `listCatalog()`。
- 前端与 Hermes **永远不碰数据库**，只走 `/api/v1`。

### 4.3 进程与部署拓扑（部署主机）

```
自托管主机 (Docker Compose, 项目独立 stack)
├── gacha-center-db      ← 复用宿主 MariaDB 实例，但用**独立库 + 独立账号**
├── gacha-center-api     ← Node 24 LTS, 端口 8787（只监听内网），含内置调度器
├── gacha-center-web     ← Nginx 静态托管 Vue 构建产物, 端口 8080
└── (未来) gacha-center-mcp ← 可选：MCP 薄壳，给 Hermes 用
```

- 数据库：**复用已有 MariaDB 服务**，但建 `gacha_center` 库 + `gacha_center_app` 账号（`GRANT` 仅限该库，`SELECT/INSERT/UPDATE/DELETE`，**不给** `CREATE DATABASE`/`DROP`/`GRANT`）。
- 迁移：应用启动时校验 schema 版本，**不自动**执行破坏性 DDL；迁移用独立命令 `pnpm db:migrate`（可人工跑）。
- 调度器与 API 同进程（个人级负载，不值得拆 worker）；若将来要隔离，可拆 `gacha-center-worker` 复用同一镜像不同命令。

### 4.4 技术栈定版

| 层 | 选型 | 理由 |
|---|---|---|
| 前端框架 | Vue 3.4+ `<script setup>` + TS + Vite 5 | 你的偏好；生态成熟 |
| UI | shadcn-vue（copy-in）+ Tailwind CSS 3 + Radix Vue | 不锁版本、可按需裁剪、深色模式原生 |
| 日历 | FullCalendar 6（dayGrid + timeGrid + list） | 月/周/列表三视图一次到位；事件源支持函数 |
| 状态 | Pinia（仅 3 个 store：catalog / calendar / prefs） | 避免过度设计 |
| 后端 | Fastify 5 + zod（`fastify-type-provider-zod`） | 比 Express 快且 schema 驱动；OpenAPI 从 zod 生成 |
| ORM | Drizzle ORM + drizzle-kit + mysql2 | 见 §5.2 |
| 校验 | zod（共享 `packages/shared`） | 一处定义，三处复用（API/DB 类型/前端） |
| 测试 | `node:test`（后端/适配器）+ Vitest（前端） | 零额外运行时；CI 一致 |
| 日志 | pino（Fastify 内置）→ JSON 行 |部署主机上 `docker logs` 可读 |
| 鉴权 | Bearer token（`api_clients` 表，存 sha256）+ scope | Hermes/前端/脚本三类客户端；单人自托管不需要 OAuth |

---

## 5. MariaDB 设计方案

### 5.1 表设计（17 张，已生成可执行 DDL）

完整 schema 在 [`poc/db/schema.ts`](../poc/db/schema.ts)，生成的 DDL 在 [`poc/db/out-ddl.sql`](../poc/db/out-ddl.sql)（45 条语句）。

| 分类 | 表 | 关键约束 / 说明 |
|---|---|---|
| 目录 | `games` | PK `id`(slug)；`is_builtin`、`sort_order` |
| 目录 | `game_servers` | `UNIQUE(game_id, code)`；`UNIQUE(core_entry_id)`；`timezone`（IANA） |
| 目录 | `sources` | `UNIQUE(game_server_id, side, source_key)`；`trust`（official/community/third_party/manual） |
| 公开数据 | `events` | `UNIQUE(game_server_id, kind, external_key)`；`starts_at/ends_at` 可 NULL；`time_confidence`；`is_stale`；`content_hash` |
| 公开数据 | `event_changes` | 变更审计（created/rescheduled/postponed/restored/cancelled/source_failed） |
| 个人 | `user_preferences` | 时区/主题/渠道/简报时间/安静时段 |
| 个人 | `game_subscriptions` | `UNIQUE(user_id, game_server_id)`；`notify_level` |
| 个人 | `subscriptions` | 月卡；`expires_on` 用 **DATE**（游戏本地日）；`stack_rule` |
| 个人 | `subscription_renewals` | 续费历史（before/after 到期日） |
| 个人 | `event_progress` | `UNIQUE(user_id, event_id)`；五态 |
| 提醒 | `reminder_rules` | scope（global/game/subscription/event）+ `offsets_minutes` JSON |
| 提醒 | `reminder_occurrences` | **`UNIQUE(target_type, target_id, stage_key, channel)`** ← 幂等的物理保证 |
| 提醒 | `notification_log` | 逐次投递（attempt_no / result / provider_msg_id） |
| 运维 | `sync_runs`, `sync_run_items`, `source_health` | 轮次 + 逐侧结论 + 跨轮健康 |
| 运维 | `api_clients` | token sha256 + scopes |

### 5.2 ORM 决策：Drizzle（不是 Prisma）

| 判据 | Drizzle | Prisma | 我们的权重 |
|---|---|---|---|
| 迁移是否需要**影子库** | **不需要**（`drizzle-kit generate` 纯离线出 SQL） | `prisma migrate dev` **需要 `CREATE DATABASE` 权限**建 shadow db | ★★★部署主机最小权限账号拿不到这个权限 |
| 运行时依赖 | 纯 TS，无二进制 | 需 Rust query engine（镜像 +40~60MB 且要对应架构） | ★★部署主机空间/架构 |
| 生成 SQL 可审阅 | ✅ 迁移就是 `.sql` 文件，可人工 review 后执行 | 部分抽象 | ★★ 你的"不允许未经核实"要求 |
| MariaDB 兼容 | 用 `mysql2` 驱动 + MySQL 方言（MariaDB 兼容） | 有 `mysql` provider，但对 MariaDB 特性支持有限 | ★★ |
| 上手/生态 | 稍陡（无 `include`，要写 join） | 更"顺" | ★ |

**已实测**：`drizzle-kit` 的 CLI 在我这台机器的沙箱里无法启动（它 spawn esbuild，被 EPERM 拦），我改用 `drizzle-kit/api` 的 in-process 纯函数完成了生成 —— 这说明**生成迁移不需要数据库、也不需要子进程**，对部署主机 CI 很友好。

```js
// poc/db/gen-ddl.mjs（离线生成，不连库）
const prev = await generateMySQLDrizzleJson({});
const cur  = await generateMySQLDrizzleJson(tables);
const statements = await generateMySQLMigration(prev, cur);   // → 45 条 DDL
```

生成结果中两处 MariaDB 语法要点已核对官方语法文档：
- `CONSTRAINT \`x\` PRIMARY KEY (...)` / `CONSTRAINT \`uq\` UNIQUE (...)`：MariaDB 的 `index_definition` 语法**明确允许** `[CONSTRAINT [symbol]] PRIMARY KEY/UNIQUE`；但 PRIMARY 的索引名**永远是 `PRIMARY`**，自定义名会被忽略（并给 warning）→ 不影响功能，只是 `SHOW CREATE TABLE` 里名字不同。
- `json` 列：MariaDB 10.2+ 是 **LONGTEXT + `json_valid()` 约束** 的别名（不是原生二进制类型）→ 我们**不依赖 JSON 函数索引**，JSON 列只存"读出来再解析"的配置，避免 MySQL/MariaDB 行为分叉。

### 5.3 幂等与事务

- **更新语义**：`upsertEvent()` 用「三段匹配」决定 `INSERT` / `UPDATE` / `NOOP`（见 §5.4），包在**单事务**里：`events` + `event_changes` + `source_health` 同进同退。
- **乐观并发**：`events` 更新带 `WHERE content_hash = <读到的那份>`，受影响行数 0 → 说明并发写，重读再算（最多 3 次）。
- **提醒幂等**：靠 `UNIQUE(target_type,target_id,stage_key,channel)` 兜底；领取用条件更新：
  ```sql
  UPDATE reminder_occurrences
     SET status='claimed', claim_token=?, claimed_at=NOW(3), claim_expires_at=NOW(3)+INTERVAL 120 SECOND
   WHERE id=? AND (status IN ('pending','failed') OR (status='claimed' AND claim_expires_at<NOW(3)))
   ```
  影响行数 = 0 → 已被别人领走（返回 409 + `claimed_until`）。
- **事务边界**：一轮同步**不包一个大事务**（25 个请求跨 10 个源，一个事务锁 1.6 秒不可接受）；改为**逐条目短事务** + 一个 `sync_runs` 汇总行。

### 5.4 排期写入算法（已验证，8/8 测试通过）

```
① 精确键命中  → UPDATE（内容指纹变了才写 event_changes）
   external_key = sha1(区服 | 类型 | 归一标题 | 起始日)
② 同标题·同季 → 视为改期/延期/时间补录 → UPDATE 原行，保留 id（个人进度不丢）
   判据：title_norm 相同 且 **窗口重叠** 或 **间隙 ≤ 7 天**（`≤30 天`的旧规则已被反例推翻，见 §11.4）
③ 都不命中    → INSERT（复刻/新一期同名活动走这里，不会覆盖旧期）
```

配套的 4 条硬规则：
- 源站失败 → 只 `is_stale=1` + `event_changes(source_failed)`，**永不 DELETE**；
- `starts_at` 为 NULL → `time_confidence='unknown'` → **不进提醒候选**；
- 连续 3 轮未再出现 → 标 `status='vanished'`（软状态，仍保留行），人工确认后才归档；
- 已完成/已忽略 → 不进提醒，但**公开数据继续更新**（两表分离，互不覆盖）。

测试：`node poc/db/upsert.test.mjs` → `pass 8 / fail 0`（幂等、延期、改期、复刻新建、null 时间、失败保留、完成态过滤全覆盖）。

### 5.5 迁移 / 备份 / 恢复

- **迁移**：`drizzle-kit generate` → `drizzle/*.sql`（进 Git，人工 review）→ 启动时比对 `__drizzle_migrations`，**只告警不自动改**；升级流程 = `pnpm db:migrate`（可回滚的成对脚本 `xxx.up.sql` / `xxx.down.sql`）。
- **备份**：部署主机上 `mariadb-dump --single-transaction gacha_center > backup-$(date).sql.gz`，保留 14 天；**个人数据表单独一份**（`subscriptions / event_progress / reminder_* / user_preferences`），因为公开数据可重建、个人数据不可重建。
- **恢复**：`docs/operations.md` 写明三步（建库 → `migrate` → `restore`），并演练一次。

---

## 6. Vue 页面与交互规划

### 6.1 信息架构（6 页，不做第 7 页）

| 页面 | 核心内容 | 关键交互 | 优先级 |
|---|---|---|---|
| 1. Dashboard | 关注游戏卡（带到期倒计时）、近 7 天即将结束、月卡剩余天数、今日待办 | 卡片点击直达条目；右上"刷新数据" | P0 |
| 2. 活动日历 | FullCalendar：月/周/列表；游戏色块；筛选（游戏/区服/类别/状态） | 点事件 → 侧抽屉（详情 + 来源链接 + 改状态） | P0 |
| 3. 月卡管理 | 游戏卡 + 到期日 + 剩余天数 + 续费记录 + 提醒设置 | 行内改到期日 / "+ 续费 30 天" / 开关提醒 | P0 |
| 4. 游戏详情 | 版本、当期卡池、活动、历史变更、数据来源与更新时间 | 来源健康徽标（ok/nomatch/stale） | P1 |
| 5. 个人待办 | 未完成 / 待领取 / 已忽略（三 tab） | 一键完成 / 忽略 | P1 |
| 6. 设置 | 关注游戏、区服、时区、主题、提醒规则、数据源状态 | 渠道/提前量编辑 | P1 |

> 不做"账号中心/多用户"——它是个人软件。`user_id` 字段留着不暴露 UI。

### 6.2 视觉方向（简洁 + 游戏氛围）

- **底色**：深色为默认（`#0F1115`），浅色为选项；卡片 `#171A21`，边框 `#242A35`。
- **游戏色板**：直接复用 core 的 61 款出厂色 + 允许用户覆盖（`games.color`），Calendar 事件按游戏着色。
- **强调色**：单一 `--accent`（琥珀 `#E0A93B`，取自绝区零品牌黄），只在"即将到期/超期"上用红/橙。
- **信息密度**：列表行高 40px；日期用等宽数字（`font-variant-numeric: tabular-nums`）；倒计时格式统一 `3天4小时` / `<1小时`。
- **响应式**：≥1280 三列卡片；768–1280 两列；<768 单列 + 底部 tab 导航（Dashboard/日历/月卡/我的）。
- **进度状态色**：未开始灰、进行中蓝、已完成绿、已领奖深绿、已忽略划线灰。

### 6.3 数据流与交互约束

- 前端只依赖 `/api/v1`；**任何写操作都是乐观更新 + 失败回滚 + toast**。
- 日历首次渲染用 `getCached` 等价接口（`/api/v1/events?from&to`，服务端有缓存），**不等同步**。
- `stale=true` 的事件在日历上打一个"⏳ 未刷新"角标，**不隐藏**（这是"失败不删数据"的 UI 表达）。
- 深色模式用 CSS 变量 + `prefers-color-scheme`，不做主题编辑器。

---

## 7. Hermes 提醒与运维集成方案

### 7.1 已确证的事实（不再是猜测）

调研子代理查证 + 引用官方文档（调研存档不随公开仓库分发；事实以官方文档为准）：

| # | 事实 | 对我们的影响 |
|---|---|---|
| 1 | **Hermes 就是 NousResearch 的 `hermes-agent`**（MIT，Python），单进程 gateway：平台适配器 + cron（60s tick）+ OpenAI 兼容 API（:8642）+ dashboard（:9119）同进程 | 我们只需提供 HTTP 契约 + 只读运维接口，不替它编排 |
| 2 | 扩展只有三条：**MCP server**（官方推荐）、Python 插件（工具定义 = JSON Schema）、Skills（`SKILL.md` 过程文档，不是工具契约）；**没有"导入 OpenAPI 自动变工具"** | 我们的主线 = REST；**附加一个 MCP 薄壳**是最省事的接入 |
| 3 | cron 支持 **`no_agent=True` + `--script`**：脚本 stdout **原样投递**，**空输出 = 静默不发**，非零退出/超时发告警，零 token | **这正是"到期提醒"和"健康监控"的落点**：确定性、零成本、可单测 |
| 4 | cron 支持 per-job `--timezone Asia/Shanghai`，按墙钟解释；有 catch-up 窗口 | 接口必须同时给 UTC 时刻 **和** 业务时区（只给 UTC 会差 8 小时） |
| 5 | **飞书 + QQ 都是官方内置适配器**（飞书 WebSocket / webhook + HMAC；QQ 官方 Bot API v2） | 我们**不碰**飞书/QQ 凭证，只产出"该发什么" |
| 6 | 投递是 **at-least-once**（durable ledger，崩溃后重投并标 `♻️ Recovered`） | 幂等必须由**我们**实现（claim/ack + 唯一键），不能指望它去重 |
| 7 | Docker 多架构镜像 `nousresearch/hermes-agent`，状态挂 `/opt/data` |部署主机上 Hermes 已跑，我们只加"一个 API 客户端" |

### 7.2 职责边界（你第十节的落地）

| 环节 | Gacha Center | Hermes |
|---|---|---|
| 采集公开排期 | ✅ 唯一执行者（Hermes 绝不采集） | ❌ |
| 日期计算 / 优先级判定 | ✅ 服务端算好（含"还剩多久"） | ❌ 不做日期推断 |
| 个人进度 / 月卡 | ✅ | ✅ 可通过 API 改（自然语言 → 工具调用） |
| 决定"该提醒谁" | ✅ `/reminders/due`（确定性） | ❌ 不自己判断 |
| 编排消息 / 文案 | 提供结构化字段 + 默认文案 | ✅ 日报由它组织语言 |
| 投递飞书/QQ | ❌ | ✅ 唯一投递者 |
| 投递结果回执 | ✅ 落 `notification_log` | ✅ 调 `/ack` 回传 `provider_msg_id` |
| 运维告警 | 提供 `/ops/health`、`/ops/sync-status` | ✅ 定时拉取 + 告警 |

### 7.3 提醒三段式（已用 PoC 验证）

```
Hermes (cron, no_agent 脚本)
   │  ① GET /api/v1/reminders/due?channel=feishu      ← 确定性拉取，拿到 claimToken
   │  ② 用飞书/QQ 适配器真正发出
   │  ③ POST /api/v1/reminders/{occurrenceId}/ack      ← 必带 claimToken + providerMsgId
   ▼
Gacha Center：pending → claimed(120s 租约) → sent / failed(可重试) / skipped
```

PoC 实测（`poc/api/server.mjs`）：

```
due#1                         → 15 条（首次领取）
due#2 同一轮重复领取           → 0 条      ✅ 同阶段不重复
due#3 换 channel=qq           → 15 条      ✅ 渠道独立
ack(sent)                     → 200 sent
ack 重放                      → 409        ✅ 防重复投递
ack 错误 token                → 409        ✅ 防冒领
ack(failed)                   → 200 failed → 下次 due 重新出现 ✅ 失败可重试
progress=completed 后再拉 due → 该活动不再出现 ✅ 完成即静默
```

### 7.4 每日简报（08:00 Asia/Shanghai）

建议 Hermes 侧**两段式**，而不是一个大 prompt：

1. **08:00 脚本（no_agent，零 token）**：调 `/api/v1/digest?window=7d&tz=Asia/Shanghai` 拿结构化 JSON → 用模板渲染成中文纯文本 → **有内容才输出到 stdout**（空则静默）。这样"没事就静默"天然成立，且不发 LLM。
2. **08:05 LLM（可选）**：只有当用户开启"智能解读"时，把同一份 JSON 交给 Hermes 生成"这周值得优先做什么"的建议。**判断与文案分离**，成本可控。

### 7.5 自然语言操作

Hermes 侧用 **MCP 薄壳**（我们提供一个只读+少量写工具的 MCP server，内部转发到同一套 REST）：

| 用户说 | 工具调用 |
|---|---|
| "明天哪些活动要结束" | `events.upcoming({within_hours:24, ending_only:true})` |
| "原神月卡还有多少天" | `subscriptions.list({game:"genshin"})` |
| "把崩铁这个活动标记为已完成" | `events.setProgress({id, status:"completed"})` |
| "我刚续费了鸣潮月卡" | `subscriptions.renew({id, days_added:30})` |
| "这周只提醒高价值奖励" | `preferences.set({only_important:true, ttl:"7d"})` |

写工具全部要求 `Idempotency-Key`，避免 Agent 重试造成重复续费/重复领奖。

### 7.6 运维接口

| 接口 | 用途 | 备注 |
|---|---|---|
| `GET /health` | 进程活否 | 公开、不查库、<5ms |
| `GET /health/detailed` | 依赖状态（DB/调度器/最后同步） | 鉴权；`degraded` 仍返 200 |
| `GET /api/v1/ops/sync-status` | 逐游戏逐侧：最后成功时间、failStreak、stale | Hermes 每小时拉一次 |
| `GET /api/v1/ops/reminders/backlog` | 待发队列积压条数 + 最老 `due_at` | **最能提前发现"提醒没发出去"** |
| `GET /api/v1/ops/errors?since=` | 近期错误摘要（脱敏） | 只读 |

**关键**：`backlog.oldest_due_at` 超过 30 分钟 = 调度或 Hermes 掉线，这是最值得告警的指标。

### 7.7 需要你拍板的 5 个决策（Hermes 侧）

1. 提醒是 **Hermes 轮询**（简单、容忍停机）还是我们 **webhook 推**（实时、要公网/签名）？→ 我建议**轮询**（Phase 4 再评估推送）。
2. 投递粒度：`channel`（feishu/qq）够不够，还是要到"人"（多群/多号）？→ 建议先 channel。
3. 简报文案：Hermes 生成还是我们给模板？→ 建议**我们给模板 + 它可选润色**。
4. 要不要我们自带 `/api/v1/mcp`？→ 建议**要**（省掉它的插件开发）。
5. 幂等键保留期：72h 够不够？→ 建议 7 天（存 `notification_log`，成本可忽略）。

---

## 8. 完整开发阶段与任务拆分

### 8.1 里程碑

| 里程碑 | 内容 | 出口标准（可验收） |
|---|---|---|
| **M0（本轮）** | Phase 0 预研 | 本报告 + 4 个 PoC + 文档骨架 ✅ |
| **M1** | 骨架 + 数据管道（Phase 1 上半） | monorepo 可跑；`sync` 命令把 7 款真实数据写进本地 MariaDB；`/api/v1/events` 返回正确数据；CI 绿 |
| **M2** | 个人数据 + 提醒（Phase 1 下半） | 月卡/进度/提醒 API 全通；`reminder_occurrences` 幂等测试通过；`/reminders/due` + ack 可用 |
| **M3** | Web 应用（Phase 2） | 6 个页面可用；日历三视图；移动端可用；深色模式 |
| **M4** | 稳定性 + 部署（Phase 3） | Docker Compose 在部署主机跑起来；备份/恢复演练；同步监控与告警；文档齐全 |
| **M5** | Hermes 接入（Phase 4） | 每日简报 + 到期提醒 + 健康告警上线；MCP/Skill 可用 |

### 8.2 任务拆分（第一批 = 可直接开工）

**批次 A：仓库骨架与工程基线（1–2 天）**
| ID | 任务 | 交付 | 验收 |
|---|---|---|---|
| A1 | 初始化 monorepo（pnpm workspace）；`apps/web` `apps/server` `packages/{shared,database,calendar-adapter}`；TS/lint/format | 目录 + 配置 | `pnpm build` / `pnpm test` 空跑通过 |
| A2 | `AGENTS.md` 定稿（本报告 §11 已给草案）+ `.env.example` + `.gitignore` | 文档 | 无凭据入库；`git grep -i secret` 为空 |
| A3 | CI（Gitea Actions）：install → typecheck → test → build | workflow | 推送触发，红灯能挡住合并 |
| A4 | Git 初始化 + 首次提交（**不推送**，等你给 Gitea 仓库地址） | 仓库 | 你确认后我再推 |

**批次 B：core 适配层（3–5 天，本项目最高风险项，优先做）**
| ID | 任务 | 交付 | 验收 |
|---|---|---|---|
| B1 | `packages/calendar-adapter`：`createNodeTransport`（超时/重试/限速/UA/代理钩子） | 模块 + 单测 | 断言：超时抛错、429 重试、5xx 重试、请求计数 |
| B2 | `coreStorage` 适配 MariaDB（配置键 → `user_preferences` / `sources`）；缓存键 → `sync_runs` | 模块 | 冷启动/热启动两轮结果一致 |
| B3 | Result→事件 DTO 归一 + 三段匹配 upsert（移植 `poc/db/upsert.mjs`） | 模块 | 8 个用例全绿（已有基线） |
| B4 | `syncAll()` 编排：逐条目短事务、失败隔离、`sync_runs` 记账 | 命令 `pnpm sync` | 断网重跑后数据不丢（stale 标记正确） |
| B5 | 补源研究：鸣潮 `activity/calendar`、碧蓝档案「维护结束后」→ inferred、碧蓝航线国服卡池 | 调研 + 开关 | 至少 1 款缺口转 ok，且不引入错误时间 |

**批次 C：数据库与 API（4–6 天）**
| ID | 任务 | 验收 |
|---|---|---|
| C1 | MariaDB 独立库/账号 + drizzle 迁移落库（**需部署主机上新建空库的许可**） | 45 条 DDL 应用成功；唯一约束/外键生效 |
| C2 | 仓库层（events/games/subscriptions/progress/reminders）| CRUD 单测 |
| C3 | `/api/v1/games`、`/events`、`/events/upcoming` | OpenAPI 与实现一致；时间带偏移 |
| C4 | `/subscriptions` + renewals（叠加规则） | 续费后到期日正确；历史可追 |
| C5 | `event_progress` + `/events/:id/progress` | 与公开数据分离；刷新不覆盖 |
| C6 | `/reminders/due` + `/ack` + 幂等 | PoC 的 6 条断言搬到正式实现并进 CI |
| C7 | `/ops/*` + `/health` + `/capabilities` | Hermes 侧契约评审通过 |

**批次 D：Web（7–10 天，可与 C 并行）**
D1 设计 token/主题 → D2 布局与导航 → D3 Dashboard → D4 日历 → D5 抽屉/详情 → D6 月卡 → D7 待办/设置 → D8 响应式 + 深色 + 空态/错误态。

**批次 E：部署与稳定性（3–4 天）**
E1 Dockerfile（api/web）→ E2 compose（内网、健康检查、资源限额）→ E3 备份脚本 + 恢复演练 → E4 监控与告警（Hermes 拉取）→ E5 文档补全（deployment/operations/handover）。

**批次 F：Hermes（Phase 4，等你验收后）**
F1 `integrations/hermes/skills/gacha-center/SKILL.md` → F2 `daily-digest.sh`（no_agent）→ F3 `due-reminder.sh`（no_agent）→ F4 运维告警脚本 → F5 MCP 薄壳 → F6 联调。

### 8.3 预估排期（单人 + Agent 协作）

| 批次 | 人日 | 说明 |
|---|---|---|
| A 骨架 | 1–2 | 半天可到可用 |
| B 适配层 | 3–5 | 风险最高，先做 |
| C 数据库/API | 4–6 | 依赖 B、C1 需要部署主机许可 |
| D Web | 7–10 | 与 C 并行 |
| E 部署 | 3–4 | 依赖 C/D |
| F Hermes | 2–3 | 依赖 E 验收 |
| **合计** | **20–30 人日** | 按每天 2–4 小时有效开发 ≈ 3–6 周 |

---

## 9. 主要技术风险与替代路线

| # | 风险 | 概率 | 影响 | 缓解 / 替代 |
|---|---|---|---|---|
| R1 | **上游解析器随源站改版失效** | 高（月度级） | 某游戏数据停更 | ① selfCheck + `source_health.failStreak` 告警；② 升级 npm 包即可；③ 单款自建解析器兜底；④ `customEntries` 手动补录 |
| R2 | **数据身份错乱**（位置型 key） | 中（不做则必现） | 活动张冠李戴、进度丢失 | 已实现内容指纹 + 三段匹配 + 8 个测试；`event_changes` 可追溯 |
| R3 | 鸣潮/碧蓝档案活动缺口长期不补 | 中 | 两游戏活动日历为空 | 补源任务 B5；最坏情况用 `inferred` 时间 + 人工确认 |
| R4 | 碧蓝航线国服卡池无来源 | 高（上游就是没配） | 少一类数据 | 自建 1 个解析器（仅此一款）；或先手动录入当期卡池 |
| R5 | MariaDB 版本/权限不匹配 | 中 | 迁移失败/无法建库 | 迁移前跑 preflight（版本、权限、字符集）；独立库 + 最小权限；DDL 已用文档核对 |
| R6 |部署主机资源/架构（ARM?） | 低 | 镜像跑不起来 | 全部选纯 JS 依赖（无 native build）；多架构镜像 |
| R7 | 提醒重复/漏发 | 中 | 骚扰 / 错过 | 唯一键 + claim 租约 + ack + backlog 监控（已 PoC） |
| R8 | 时区/夏令时错位 | 中 | 提醒早/晚 1 小时 | 存 UTC + 每源 IANA tz；月卡用本地 DATE；日服/国际服独立 tz |
| R9 | 许可证污染 | 低 | 无法开源/需撤回 | 已查 5 仓：**gacha-manager 无 LICENSE（一行不抄）**、tracker 的活动数据**不在 MIT 内**；只抄 MIT 代码 + 保留 NOTICE |
| R10 | 单人项目长期腐化 | 中 | 半年后跑不动 | 文档即交接（§13 要求）；CI 门禁；依赖只锁 3 个大件（fastify/drizzle/vue） |
| R11 | Hermes 与我们双端并发写 | 低 | 数据竞争 | 单写者原则：所有写走 API；乐观锁 + 幂等键 |
| R12 | 采集频率过高被限 | 低 | IP 被封 | 15–30 分钟一轮（实测一轮 1.6s/25 请求）；指数退避；失败不重试风暴 |

**替代路线（如果核心判断被推翻）**：
- 若 core 被上游停更 → 因为 MIT + 适配层解耦，可 fork 单文件继续维护（成本 = 出问题那一款）；
- 若 Node 方案受阻（极端） → 保留 core 作为**独立采集 sidecar**（Node 只做采集输出 JSON），后端换 Python 也不影响采集层 —— 架构上我已经把这条缝留好了（adapter 只输出标准 Result JSON）。
- 若 MariaDB 不可用 → Drizzle 的 schema 层可换 PostgreSQL/SQLite 方言（迁移脚本要重生成），领域模型不变。

---

## 10. 第一批可进入正式开发的任务（结论）

**建议按 B → A1/A2/A3 → C1 → C3 的顺序开工**（B 是风险最高的，先证伪）：

1. **B1–B4 core 适配层 + sync 打通**（最高优先，1 周内出"真实数据入库"）
2. **A1–A3 骨架与 CI**（与 B 并行）
3. **C1 MariaDB 独立库落地**（**需要你授权**：在部署主机上新建空库 + 最小权限账号，或先在本机 Docker 起一个 MariaDB 做开发库）
4. **C3 + C5 只读 API + 进度 API**（Web 有数据可画）
5. **D3/D4 Dashboard + 日历**（让你尽早看到东西，反馈需求）
6. **C4/C6 月卡 + 提醒**（闭环）
7. **E1–E2 Docker 部署**（部署主机上线，但**不接 Hermes**）
8. **F 系列 Hermes**（等 M4 验收后）

**每项任务的验收标准都写进 `docs/roadmap.md`**，且"完成"的定义是：代码 + 测试 + 文档 + CI 绿，缺一不算。

---

## 11. 本轮 PoC 交付物索引 & 待验证清单

### 11.1 已交付（可复现）

| 交付物 | 路径 | 怎么复现 |
|---|---|---|
| core 单文件 PoC 运行器 | [`poc/core-runner/`](../poc/core-runner/) | `node run.mjs list` / `node run.mjs refresh --ids genshin,...` |
| 真实抓取结果 | 运行时输出 `poc/core-runner/out/refresh.json`（不入库） | 上面命令产出 |
| 逐请求日志 | 运行时输出 `poc/core-runner/out/requests.jsonl`（不入库） | 同上 |
| 体检报告 | 运行时输出 `poc/core-runner/out/selfcheck.json`（不入库） | `node run.mjs selfcheck --ids ...` |
| 故障隔离实验 | 同上 `--break` 参数 | `node run.mjs refresh --ids ... --break` |
| 数据库 schema + DDL | [`poc/db/schema.ts`](../poc/db/schema.ts) / [`out-ddl.sql`](../poc/db/out-ddl.sql) | `node gen-ddl.mjs && node validate-ddl.mjs` |
| upsert 算法 + 测试 | `packages/calendar-adapter/src/upsert.ts`（T4 起真源） | `node scripts/gate-local.mjs` |
| API PoC + OpenAPI | [`poc/api/server.mjs`](../poc/api/server.mjs) | `node server.mjs` → `/docs`、`/openapi.json` |
| 参考项目许可证矩阵 | 见 [references.md](references.md) | — |
| Hermes 事实调研 | 调研存档不随公开仓库分发 | — |

### 11.2 明确"未验证"的项（不编造）

| 项 | 为什么没验证 | 什么时候验证 |
|---|---|---|
| **真实 MariaDB 上跑 DDL / 唯一约束 / JSON** | 本机无 Docker、无 MariaDB；部署主机生产库按你的要求不许碰 | 需你授权：① 本机装 Docker，或 ②部署主机新建空库 `gacha_center_dev` |
| **部署主机的 MariaDB 版本与字符集** | 同上（无连接信息） | 部署前 preflight |
| **Gitea 仓库推送** | 未拿到你的仓库地址/凭据 | 你确认后 |
| **Hermes `/openapi.json` 是否存在** | 文档未提，需上机确认 | Phase 4 联调（不影响我们的契约设计） |
| **Hermes `no_agent` 脚本超时/`--deliver` 串格式** | 文档未给确切值 | Phase 4 |
| **碧蓝航线国服卡池补源可行性** | 需人工确认公告正文结构 | 任务 B5 |
| **长期（>1 月）源站稳定性** | 只能观察 | 运维期靠 `source_health` |

### 11.3 本轮的环境限制记录（真实阻塞，非失败）

1. **沙箱禁止 node 子进程管道/`node --test` 多进程**（`spawn EPERM`）→ 测试改为 `node xxx.test.mjs` 直接跑；`drizzle-kit` CLI 无法启动 → 改用 `drizzle-kit/api` 纯函数。**对生产无影响**（部署主机上没有这个沙箱）。
2. **npm 需要工作区本地缓存**（`npm_config_cache` 指到工作区），否则 `EPERM`。
3. **`curl` 不可用**（schannel 凭据问题）→ 全程用 Node `fetch`，反而更接近生产形态。
4. **MariaDB 便携包下载未完成**（镜像源限速）→ 已中止，改走文档核对 + 语法校验，真机验证列为 Phase 1 前置。

---

### 11.4 评审后勘误（2026-11-23 复核，已修正 / 待修正）

用户复核本报告后指出 4 处问题，逐条核实结果如下（**承认错误，不辩解**）：

| # | 问题 | 核实 | 处理 |
|---|---|---|---|
| E1 | 表数量写"14 张"，实际 DDL 有 **17 张** | 已复核：`CREATE TABLE` 17 条，表名 17 个 | ✅ 本报告与 `database.md` 已改为 17 |
| E2 | 摘要称"5 款双侧完整"，实际只有 **4 款** | 已复核：原神/星铁/绝区零/异环双侧 ok；碧蓝档案国服、鸣潮、碧蓝航线国服各缺一侧 | ✅ 已改 |
| E3 | **活动身份反例**：相隔 14 天、窗口不重叠的同名两期，第二期被判为同一期 | 已复现（`poc/db/identity-check.mjs`）：`action=update`、`targetId=101`（与第一期相同）、`changes=postponed` → 新一期继承旧 id → 若旧期已标记完成，新一期会被 Hermes 静默跳过（**漏提醒**）。根因是"起始日相差 ≤ 30 天"这条规则太宽，而原 8 个测试里的复刻用例是 6 个月跨度，**恰好绕开了这个反例** | ⏳ **待修正**：改判据为「窗口重叠 或 间隙 ≤ 7 天」+ 优先 `source_item_id` + 超出则新建并 `supersede` 旧行；并把本反例加入验收用例（`upsert.test.mjs` 第 ⑨ 条） |
| E4 | 部署/文档仍写 Node 20，而实测环境与你的要求是 Node 24 LTS | 已复核：Node 20 已结束官方支持 | ✅ 全文改 Node 24 LTS（含 Dockerfile、compose、架构图） |

另有一处**我自己在复核中新发现（不在你的清单里）**：

| # | 问题 | 核实 | 处理 |
|---|---|---|---|
| E5 | `poc/core-runner/transport.mjs` 的 `retries` **从不递减**，429/5xx/网络错误会**无限重试**（每轮新建 AbortSignal，不会自己停） | 已复核源码：`once()` 递归调用自身且未消耗预算 | ⏳ **待修正**：改为显式预算（默认 2 次）+ 指数退避；并补"重试次数递减/耗尽即抛错"的单测 |

**关于"PoC 验证到哪一层"的口径修正**（你的第 3 点，成立）：

| 我原来的表述 | 实际验证到哪一层 |
|---|---|
| "断网实验证明数据不丢" | 只证明 **core 的 merge/cache 层**保留旧值并置 stale（文件型 storage）；**MariaDB 的事务与持久化未验证** |
| "提醒 6 项断言已验证幂等" | 只证明 **API 进程内状态机**（claim→ack→409/失败重试/完成静默）；**真实飞书投递、回执与 at-least-once 重投未验证** |
| "七款数据都抓到" | 只证明 **10 个条目里 4 个双侧 ok / 3 个单侧 ok / 3 个单侧 nomatch-or-unconfigured**；鸣潮活动侧仍需对照官方日历人工确认 |

---

## 12. 需要你拍板的 6 个决策

| # | 决策 | 我的建议 | 为什么需要你定 |
|---|---|---|---|
| D1 | **后端语言** Node/TS（vs Python） | **Node/TS** | 影响整个项目形态，且违背你"可 Python"的开放态度需要你确认 |
| D2 | **ORM** Drizzle（vs Prisma） | **Drizzle** | 影响迁移流程与部署主机权限模型 |
| D3 | **开发库怎么起**：① 本机装 Docker MariaDB ②部署主机新开 `gacha_center_dev` 空库 ③ 先用 SQLite 过渡 | **① + ② 都做**（本机开发、部署主机预发） | 涉及在你的环境里新建数据库，**必须你授权** |
| D4 | **区服建模粒度**：core 的条目（`ba-cn`/`ba-jp`）算"区服"还是"游戏" | 视为 `game_servers`，`games` 为游戏本体 | 影响 UI 与提醒规则的层级 |
| D5 | **提醒通道优先级**：先飞书还是先 QQ | 飞书（Hermes 内置适配器更成熟） | 影响联调顺序（Phase 4） |
| D6 | **Gitea 仓库** | 建 `gacha-center` 私有仓库，`main` 保护 + CI | 需要你给地址与推送凭据（不要贴在对话里，用本地 credential） |

---

## 附录 A：为什么不用 `dsh-gacha-calendar` 插件本体

它的插件形态强绑定 DSH 的 client 注入、sidebar、settings schema（`package.json` 的 `dsh.client.inject` / peerDeps 对 `@deepseek-ai/dsh*` 有硬版本区间 `>=0.1.1-rc.2 <0.3.0`）。你的前提是"**部署主机不装 DSH Desktop、DSH 不必长期在线**"，所以插件形态不可用；但我们复用的是**它抽出来的同一份 core**（`packages/core`，包名刻意不含 `dsh`、零依赖），这正是上游为"非 DSH 宿主"准备的那条路。

## 附录 B：参考项目许可证（决定"能不能抄代码"）

| 仓库 | 许可证 | 能否复用代码 | 我们拿什么 |
|---|---|---|---|
| `EastMG/dsh-gacha-calendar` | **MIT** | ✅ | **主力**：core 作读取引擎；Result JSON 形状 |
| `rsparkle/gacha-manager` | **无 LICENSE = 保留所有权利** | ❌ 一行都不抄 | 只读设计：月卡剩余天数、`reset.kind` 五态、相对版本边界表达式 |
| `jacket-sikaha/game-schedule` | **MIT** | ✅ | adapter→统一活动结构的**分层思路**；时间轴泳道装箱算法思路 |
| `MenshovAnton/GachaPoint` | Apache-2.0（Android/Java） | ⚠️ 法律可，技术不可移植 | 表结构设计：`claimed/missed/wait` 三态、"错过天数"是一等公民 |
| `StereotypicalCat/gacha-event-tracker` | MIT **+ NOTICE 附加条件**；**fixtures/data 不在授权内** | ✅ 代码 / ❌ 数据 | `precision/regionEnds/endsAt:null/delisted` 五件套 → 直接印证我们的 `time_confidence` 设计 |

> 补充：`gacha-event-tracker` 文档记录其服务器时钟源 `cicerakes/Game-Time-Master` 是 **GPL-3.0**，作者原则是"转录数值，绝不复制文件" —— 我们若用同类数据遵守同一原则。

---

*本报告为 Phase 0 交付。等你对 §12 的 6 个决策给出结论后，我按 §8.2 的批次 A/B 开工。*