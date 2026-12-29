# 参考开源项目与许可证结论

> 调研时间 2026-11-23。下表为各参考仓库许可证判定结论；逐仓库的原始查证记录（API 返回值、tarball 字节数）属调研过程存档，不随公开仓库分发。
> 可按下文 §5「复核方式」自行重跑核对。
> **判定标准**：没有 LICENSE 文件 = 保留所有权利 = 一行代码都不能复制。

## 1. 总表

| 仓库 | 存在 | 许可证（SPDX） | 能否复用**代码** | 我们借鉴什么 |
|---|---|---|---|---|
| [EastMG/dsh-gacha-calendar](https://github.com/EastMG/dsh-gacha-calendar) | ✅ | **MIT**（`Copyright (c) 2023 sikaha`，标准全文） | ✅ **主力依赖** | `gacha-calendar-core`：61 款来源注册表 + 解析器 + 刷新编排；Result JSON 形状 |
| [rsparkle/gacha-manager](https://github.com/rsparkle/gacha-manager) | ✅ | **无 LICENSE 文件**（仅 `package.json` 写了 `"license":"MIT"`，无许可正文/版权行；GitHub 识别为 `null`） | ❌ **不可复用** | 只读设计：月卡剩余天数、`reset.kind` 五态（daily/weekly/monthly/window/cycle）、`patchStart+7` 相对版本边界、用"下次重置时刻"代替"是否完成" |
| [jacket-sikaha/game-schedule](https://github.com/jacket-sikaha/game-schedule) | ✅ | **MIT**（`Copyright (c) 2023 sikaha`） | ✅ 可用 | 分层思路：每游戏一个 adapter → 统一 `CalendarActivity`；时间轴泳道装箱（`level/left/width`） |
| [MenshovAnton/GachaPoint](https://github.com/MenshovAnton/GachaPoint) | ✅ | **Apache-2.0**（169 行全文，无 NOTICE） | ⚠️ 法律可，技术不可移植（Android/Java/Room） | 表结构：`subscriptions(count/start/end/claimed/missed/wait)` —— **"错过天数"是一等公民**；官方字典表与个人状态表分离 |
| [StereotypicalCat/gacha-event-tracker](https://github.com/StereotypicalCat/gacha-event-tracker) | ✅ | **MIT + NOTICE 附加条款**（GitHub 判 `NOASSERTION`）；**`fixtures/` `snapshots/` `public/data/` 的活动数据明确不在授权内** | ✅ 代码 / ❌ 数据 | `precision` / `regionScoped` / `regionEnds` / `endsAt:null` / `delisted` 五件套 —— 直接印证我们的 `time_confidence` 设计；服务器重置时钟模块 |

## 2. 三档结论

- 🟢 **可抄代码**：`dsh-gacha-calendar`(MIT)、`game-schedule`(MIT)、`gacha-event-tracker`(MIT+NOTICE，仅代码)
- 🟡 **只抄设计**：`GachaPoint`（Apache-2.0，但栈不通；表结构设计不受版权保护）
- 🔴 **一行不抄**：`gacha-manager`（无许可证）

## 3. 必须遵守的三条

1. **`dsh-gacha-calendar` 的 MIT 声明必须随二进制/镜像分发**（`THIRD-PARTY-NOTICES.md` + 镜像内 LICENSE）。
2. **`gacha-event-tracker` 的活动数据不得拿**：即使看起来只是测试样本。若需要同类数据，自己抓。
3. **`Game-Time-Master` 是 GPL-3.0**（`gacha-event-tracker` 文档记录）：服务器时钟表只允许"**转录数值**，不复制文件"。我们若引入同类数据遵守同一原则，**不进 Git**。

## 4. 我们的设计如何受益（不是简单抄）

| 来源 | 借鉴点 | 落到本项目 |
|---|---|---|
| gacha-event-tracker | `precise`/`unknown`/`endsAt:null` 的诚实建模 | `events.time_confidence = exact / inferred / unknown` + `starts_at` 允许 NULL |
| gacha-event-tracker | `regionScoped` 让"只对某区服成立"显式化 | `events.game_server_id` 必填；`sources` 按区服登记 |
| gacha-manager | "存下次重置时刻，而不是存是否完成" | 我们反着用：**进度存状态**（用户显式），**提醒存阶段**（`stage_key`），两者不混 |
| GachaPoint | `missed` 天数 | `subscriptions` 加派生视图"过去 30 天漏领天数"（Phase 3 可选） |
| game-schedule | adapter → 统一结构 | `sources` + `customEntries` 的可插拔来源模型 |

## 5. 复核方式（可重跑）

```powershell
# 存在性与许可证字段
node -e "fetch('https://api.github.com/repos/rsparkle/gacha-manager').then(r=>r.json()).then(j=>console.log(j.license, j.default_branch, j.pushed_at))"
# 许可证全文
node -e "fetch('https://raw.githubusercontent.com/jacket-sikaha/game-schedule/main/LICENSE').then(r=>r.text()).then(t=>console.log(t.slice(0,400)))"
```