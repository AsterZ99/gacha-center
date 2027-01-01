# 数据来源与兼容性

> 数据来源主体是 MIT 的 [`gacha-calendar-core`](https://github.com/EastMG/dsh-gacha-calendar)（`packages/core/core.mjs`，v0.14.1，61 个条目）。
> 本文记录**实测**结果、已知缺口与补源方案。测试日期 2026-11-23（Asia/Shanghai）。
> 复现命令见 [README](../README.md) 或 [Phase 0 报告 §3](phase0-report.md)。

## 1. 来源注册表（首批实测 URL；core 全量 61 条目）

| 条目 id | 游戏 · 区服 | tz | 卡池侧来源 → URL | 活动侧来源 → URL | 备选 |
|---|---|---|---|---|---|
| `genshin` | 原神 · 国服 | Asia/Shanghai | Bwiki 往期祈愿 → `wiki.biligame.com/ys/api.php?action=parse&page=往期祈愿…` | Bwiki 活动一览 → `wiki.biligame.com/ys/api.php?action=ask&query=分类:活动…` | 米游社公告 |
| `hsr` | 星穹铁道 · 国服 | Asia/Shanghai | 米哈游官方公告 → `api-takumi-static.mihoyo.com/content_v2_user/app/…/getContentList?iChanId=257` | Bwiki 活动一览 → `wiki.biligame.com/sr/api.php?action=parse&page=活动一览…`（`plugin-hsr` 解析，并按官方版本更新公告锚定「版本更新后」） | Bwiki 历史跃迁、米游社 |
| `zzz` | 绝区零 · 国服 | Asia/Shanghai | 官方公告 → `api-takumi-static.mihoyo.com/…/getContentList?iChanId=279` | **同一条源**（复用一次请求） | Bwiki 往期调频、米游社 |
| `wuwa` | 鸣潮 · 国服 | Asia/Shanghai | 官方公告 → `aki-gm-resources-back.aki-game.com/gamenotice/G152/…/entrypoint.json` → `zh-Hans.json` | **同一条源**（活动侧适配器读取 `game[tag=3/5]`） | Bwiki 角色轮换池 / 活动日历 |
| `hl` | 碧蓝航线 · 国服 | Asia/Shanghai | **BWiki 限时建造存档** + 当期活动专题回退 → `wiki.biligame.com/blhx/api.php?action=parse&prop=wikitext&page=建造模拟器/限时建造/存档区`（社区源，补 gacha） | 官网公告 → `api.biligame.com/news/list?gameExtensionId=103&positionId=2&typeId=1`（`plugin-azur-lane` 聚合近期多篇维护公告） | — |
| `hl-jp` | 碧蓝航线 · 日服 | Asia/Tokyo | 官网公告 → `www.azurlane.jp/api/news/list?index=1&size=10` | 同一条源 | — |
| `nte` | 异环 · 国服 | Asia/Shanghai | 官网公告 → `yh.wanmei.com/news/gamebroad/` | 同一条源 | LDSHOP（第三方，未启用） |
| `ba-cn` | 蔚蓝档案 · 国服 | Asia/Shanghai | 官网公告 → `bluearchive-cn.com/api/news/list?pageIndex=1&pageNum=30` | 同一条源 | — |
| `ba-global` | 蔚蓝档案 · 国际服 | **UTC** | GameKee → `www.gamekee.com/ba/huodong/15` | 同一条源 | Nexon 更新日志（直连不稳） |
| `ba-jp` | 蔚蓝档案 · 日服 | Asia/Tokyo | 官方 API（日文）→ `api-web.bluearchive.jp/api/news/list` | GameKee | 互为备选 |

> 其余条目（明日方舟、FGO、赛马娘、偶像大师系、公主连结、碧蓝幻想、战双、无期迷途、重返未来 1999…）由 core `listGames()` 动态提供；`SYNC_TARGET_IDS` 未设置时同步全部 61 个已配置条目，仍可按 id 限流。
>
> 蓝色星原国服为自定义插件源：`@gacha-center/plugin-bstar` 解析官方公告 API，并以 GAGETHER 社区活动作为 event 侧补充；与其它官方插件一样纳入同一个 `syncAll`/DB 流程。

## 2. 实测兼容性矩阵

| 条目 | 卡池 | 活动 | 卡池条数 | 活动条数 | 判定 |
|---|---|---|---|---|---|
| `genshin` | ✅ ok | ✅ ok | 3 | 7 | 双侧可用 |
| `hsr` | ✅ ok | ✅ ok | 3 | 6 | 双侧可用（1 条活动 `startTs=null`） |
| `zzz` | ✅ ok | ✅ ok | 1 | 6 | 双侧可用 |
| `wuwa` | ✅ ok | ⚠️ nomatch | 4 | 0 | 活动侧当期无 `tag=5` |
| `hl` | ⛔ unconfigured | ✅ ok | 0 | 2 | 国服卡池无来源 |
| `hl-jp` | ⚠️ nomatch | ✅ ok | 0 | 3 | 日服卡池未命中（低优先） |
| `nte` | ✅ ok | ✅ ok | 3 | 1 | 双侧可用 |
| `ba-cn` | ✅ ok | ⚠️ nomatch | 1 | 0 | 活动起点为「维护结束后」 |
| `ba-global` | ✅ ok | ✅ ok | 1 | 1 | 双侧可用（UTC） |
| `ba-jp` | ✅ ok | ✅ ok | 4 | 1 | 双侧可用（Asia/Tokyo） |

一次 `refresh()` 耗时 **≈1.2–1.6 s**，共 **16–25 个 HTTP 请求**，无 4xx/5xx，无 Cookie，无登录。

## 3. 已知缺口与根因（已定位，不是"跑不通"）

### G1 鸣潮活动侧 nomatch
- **根因**：core 0.14.1 活动侧只解析 `recommend[]` 的 `tag === 5`；2026-11-30 实测当期 `recommend` tag 分布为 `{"3":1,"7":8}`，活动条目实际移到 `game[]` 的 tag 3/5（如「回音盈域」）。
- **适配修复**：`packages/calendar-adapter/src/wuwa-event.ts` 只在 `wuwa` 的 core 结果上覆盖 `events`，读取 `game[tag=3/5]`（并兼容旧 `recommend[tag=5]`），不新增区服/来源；`gacha` 仍由 core 提供。
- **回归**：`test/fixtures/wuwa-events-new.json` / `old.json` 覆盖新结构、旧结构、缺失时间原文保留，以及 gacha 不受影响。
- **来源开关**：该 override 标 `side: 'event'`。关闭 `wuwa:event` 后 `syncAll` 在发请求前跳过它（不再请求官方公告 entrypoint / `zh-Hans.json`），该侧 `skipped`、旧数据保留；`wuwa:gacha` 仍由 core 整区服抓取。
- **插件声明（P10）**：鸣潮由官方插件包 `@gacha-center/plugin-wuwa` 声明（`wuwaPluginModule`，独立 SDK event 采集器）；来源级 collector 为 `wuwa:gacha` → `gacha-calendar-core`、`wuwa:event` → `wuwa-event-override`。核心内旧的第一方 / compat 实现已删除。

### G2 蔚蓝档案国服活动 nomatch
- **根因**：公告原文 `活动持续时间：11月26日 维护结束后 ~ 12月17日 13:59` —— 起点不是钟点。core 的活动解析器**设计上要求两端都是明确钟点**（"宁可 nomatch 也不错档期"）。
- **方案**：从维护公告取维护结束时刻 → 换算为 `starts_at`，标 `time_confidence='inferred'`；UI 显示"预计 11-26 维护后开始"；**此类行参与"结束前提醒"，不参与"开始提醒"**。

### G3 碧蓝航线国服卡池 unconfigured
- **根因**：上游未配置国服卡池源（`source` 为空）。
- **方案**：B 站游戏公告 API 能拿到公告列表，卡池在"限时建造"类公告正文里 → 写**一个**自有解析器（仅此一款），挂在 `sources` 上作为 `custom` 源；无公告期间自然 nomatch。
- **现状**：`hl:gacha` 与 `hl:event` 均由官方插件 `@gacha-center/plugin-azur-lane` 提供单侧 SDK 采集器；关闭 `hl:gacha` 后在发请求前被跳过（旧卡池保留）。
- **卡池回退**：BWiki 存档区通常只收录已结束卡池；当期池来自「活动专题」页。最近变更窗口已放宽到 500 条并逐个候选页尝试，避免活动专题被存档区编辑挤出后长期 `nomatch`。
- **活动聚合**：core 只取最新一篇包含当期活动的维护公告；插件改为聚合近 120 天维护公告中的当前/未来活动并支持「活动时间 / 限时开放（开放时间）」；奖励领取、兑换商店、补给商店等开放窗口不采为普通活动。同名活动只要起止不完全相同（含同起点不同终点）就两份都保留并进入核心身份核对（`needsReview`）；长短窗口严格包含（含共享任一端点）在两个方向上都进入核对；同窗口重复存量行仅在人工覆盖唯一或唯一非待核对且不存在多个稳定 ID 时复用，多个独立正式身份继续核对。最新公告失败、5xx 或网络失败整侧 `down`；非最新历史公告 404/410 依据 transport 结构化错误码跳过。`hl:gacha` 声明 `dateOnly: true`，回退卡池也不标 `exact`。日期端点只从紧邻日期的文本读取时间/「维护」语义：`~M月D日维护` 按港区维护开始 `10:00` 结束（`ends_confidence=inferred`）；仅日期无时刻的结束标 `unknown`，仅开始日期保留 00:00 且 `starts_confidence=unknown`（仍保存排期与结束提醒）。

### G6 星铁 BWiki「版本更新后」与待核对
- **根因**：BWiki 活动一览的版本更新活动起点只写 `4.8版本更新后~`；旧实现 `startTs=null` → 每轮同步都被核心判为「时间缺失 → needsReview」，默认列表（MCP `includeNeedsReview=false`）会过滤掉。
- **修复**：`plugin-hsr` 读取 BWiki 活动行的「类型」列保留 `version`/`event` kind，并从星铁官方更新公告提取「维护开始时间 + 预计维护时长」，将 `X.Y版本更新后` 锚定到维护完成附近（4.8：06:00 + 5h≈11:00，`starts_confidence=inferred`，原文记录推算来源）；官方接口必须是 `retcode=0` 且 `data.list` 结构合法，HTTP 200 业务失败/结构异常显式 `down`；页面版本活动全部缺锚点也 `down`，单个版本缺锚点只跳过该版本，不回退固定 10:00。核心对旧库缺开始时间/类型迁移的存量事件做受控对账：结束时间必须完全一致，或两侧 `raw_time_text` 带同一 `X.Y版本更新后` 版本标签时才允许纠正旧年份；只有唯一候选才原位修复并保留事件 ID/个人进度；缺开始时间与类型迁移同时发生且有版本证据时补齐并转正，原身份歧义保持待核对。

### G4 碧蓝航线日服卡池 nomatch
- **低优先**（主玩国服）。若后续要做：检查日服 `news/list` 的分类参数，卡池公告应在 `お知らせ`/`イベント` 分类。

### G5 `okAt` 语义陷阱
- `okAt` 只在**两侧都拿到新数据**时更新；一侧 nomatch 就会停留在 0/旧值（实测 `okAt=1970`）。**不能**用它判"该游戏是否健康"。→ 运维口径改为按"游戏 × 侧"统计（`sync_run_items`）。

## 4. 反爬 / 时区 / 稳定性

| 类别 | 实测 | 我们的对策 |
|---|---|---|
| 登录 / Cookie | 无 | — |
| Referer 校验 | 米游社系需要（core 已带） | 适配器保留 headers 透传 |
| CORS 参数 | bwiki 需 `origin=*`（core 已收口） | 同上 |
| 慢源 | `azurlane.jp` 单请求 7.5 s | 单条 25 s 预算 + 整轮 120 s 上限；慢源单独降频 |
| 时区 | 三套（上海 / 东京 / UTC） | 存绝对时刻 + 每源 IANA tz；禁止"统一按 +08:00" |
| 频率 | 25 请求/轮 | ≥15 分钟间隔 + 指数退避；不做并发轰炸 |
| 源站改版 | 高风险 | `source_health.failStreak` 告警 + 升级 core 版本 + 单款兜底 |

## 5. 可信度分级（写入 `sources.trust`）

| 级别 | 含义 | 例子 |
|---|---|---|
| `official` | 游戏官方公告 / 官方 API | 米哈游、库街区、azurlane.jp、bluearchive-cn、yh.wanmei、api.biligame |
| `community` | 社区 Wiki（内容由玩家维护） | bwiki、GameKee、PRTS |
| `third_party` | 第三方聚合站 | gachatracker、LDSHOP |
| `manual` | 用户手填 | `customEntries` |

**规则**：UI 必须展示可信度；`community` 数据不得在 API 里以 `trust=official` 返回；两者同时存在时，以官方为准、wiki 作补充（core 的 `altSources` 已支持）。

## 6. 新增一款游戏要做什么（可扩展性验证）

1. 上游是否已有条目 → 有：在 `game_servers` 里登记 `core_entry_id`，`sources` 填两侧来源，完成。
2. 上游没有 → `sources` 里建 `custom` 源（URL + 解析器引用）；解析器写在 `packages/calendar-adapter/src/custom/<slug>.mjs`，接口就是"URL → 事件 DTO 数组"。
3. `games` 表加一行（图标/颜色/排序），或在设置页"添加自定义游戏"。
4. **不需要改任何业务逻辑**（这正是"不硬编码七款游戏"的验收标准）。
