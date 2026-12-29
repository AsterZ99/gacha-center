# 第三方声明（THIRD-PARTY NOTICES）

本项目的运行依赖、随包资源与参考项目许可证如下。**分发本项目（含 Docker 镜像）时须随附本文件与相应许可证全文**：
镜像内已包含 `/app/LICENSE`、`/app/THIRD-PARTY-NOTICES.md` 与 `/app/third-party/`（见文末「镜像内许可证文件」）。

本项目自身以 **MIT** 发布（见根目录 [`LICENSE`](LICENSE)，版权主体为 Gacha Center contributors）。
本文件列举不属于本项目 MIT 授权范围的第三方代码、资源与数据。

## 1. 运行时依赖（随镜像分发）

### gacha-calendar-core

- 版本：`0.14.1`
- 许可证：**MIT**
- 版权：`Copyright (c) 2026 EastMG`
- 来源：<https://github.com/EastMG/dsh-gacha-calendar>（包目录 `packages/core`）
- 用途：游戏活动/卡池抓取与解析引擎（单文件 `core.mjs`，零依赖、零宿主依赖）
- 全文：

```
MIT License

Copyright (c) 2026 EastMG

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

> 说明：本项目**不修改** core 源码；若将来需要本地补丁，补丁文件单独标注并保留上述声明。

### 官方插件包

- 来源：本仓库 `vendor/official-plugins/*.tgz`（与插件源码仓库同版本发布）；51 个官方插件包，均标注 `MIT`
- 许可证：**MIT**（版权主体为 Gacha Center contributors）
- 内容：每个包含插件声明 `lib/`、`README.md` 与主题资源 `assets/`（见第 3 节）

### 其余 npm 依赖

其余 npm 运行时依赖（如 `fastify`、`zod`、`vue`、`pinia`、`@fullcalendar/*` 等）均按其各自许可证分发，
以 `pnpm-lock.yaml` 锁定版本；安装后的 `node_modules/<pkg>/LICENSE*` 随包保留在镜像内。

## 2. 参考项目（**未引入代码**，仅作设计参考）

| 项目 | 许可证 | 我们是否使用其代码 |
|---|---|---|
| `jacket-sikaha/game-schedule` | MIT | 否（仅参考"adapter → 统一结构"的分层思路） |
| `MenshovAnton/GachaPoint` | Apache-2.0 | 否（仅参考表结构设计；表结构设计不受版权保护） |
| `StereotypicalCat/gacha-event-tracker` | MIT + NOTICE 附加条款；**其活动数据不在授权内** | 否（仅参考时间不确定性建模） |
| `rsparkle/gacha-manager` | **无许可证文件 = 保留所有权利** | **否，一行未使用** |

详细查证记录与复核方法见 [`docs/references.md`](docs/references.md)（含逐仓库许可证判定与可重跑命令）。

## 3. 随包游戏主题资源（`assets/game-icons`、`assets/game-themes`）

每个官方插件包自带：

- `assets/game-icons/<gameId>.png`：游戏图标
- `assets/game-themes/<gameId>.jpg`：游戏背景插画

**这些图片在公开版本中是本项目的原创通用占位图**，由 Gacha Center contributors 创作，随本项目 MIT 授权分发
（不来自任何游戏厂商的官方素材，不包含商标或受版权保护的宣传图）。它们通过 `/api/v1/plugin-assets/<pluginId>/...`
提供，可在设置页按游戏覆盖。

若您希望使用某个游戏的官方图标/宣传图（在您拥有相应授权的范围内），请**不要把图片提交进代码仓库或镜像**，
而是放到部署时挂载的私有数据目录（`/data/plugin-assets/`，详见 [docs/quickstart.md](docs/quickstart.md)）：

```text
/data/plugin-assets/<pluginId>/game-icons/<gameId>.png
/data/plugin-assets/<pluginId>/game-themes/<gameId>.jpg
```

同名文件优先于随包占位图；文件缺失、类型不符（仅接受 PNG/JPEG 且校验文件头）或不可读时自动回退到随包占位图。
覆盖使用**与随包占位图相同的 URL**（`/api/v1/plugin-assets/<pluginId>/...`），本机覆盖的响应头为
`Cache-Control: private, no-cache`（不进共享缓存，换图即生效）。
这些图片属于您自有的数据，**公开镜像不含任何私有图片**；升级/迁移都用同一公开镜像，只需把私有目录放进数据卷即可。
其版权与使用责任由部署者自行承担，不随本项目分发。

主题与品牌色相关的其他说明：设置页可为每个游戏设置品牌色、裁切区、图标/背景 URL
（`https://...` 等已有授权的图片 URL 可直接填，应用只做展示，不下载也不转存）。

## 4. 数据来源

本项目抓取的公开排期数据版权归各游戏厂商/社区站点所有；本项目仅做**个人使用的转录与展示**，
并在每条数据上标注来源与可信度（`sources.trust`）。
第三方数据源（bwiki / GameKee / GameTora 等）的使用遵循其站点条款；**不批量转载、不再分发**原始内容。

> 特别提示：服务器时钟类数据（如 `cicerakes/Game-Time-Master`，GPL-3.0）只允许"转录数值"，不得复制其数据文件。

## 5. 许可证合规检查清单

- [ ] 镜像/发布包含本文件与 `LICENSE`
- [ ] 镜像包含 `gacha-calendar-core` 的 MIT 全文（`/app/LICENSE`）
- [ ] 未把 `gacha-manager` 的任何代码复制进仓库（`git grep` 校验）
- [ ] 未把 `gacha-event-tracker` 的 fixtures/数据文件带入
- [ ] 未把受版权保护的官方游戏图片提交进仓库或镜像（只允许原创占位图或本地数据卷覆盖）
- [ ] 新增依赖前检查许可证（避免 AGPL/SSPL 进主链路）

## 6. 镜像内许可证文件

`deploy/api.Dockerfile`、`deploy/app.Dockerfile`、`deploy/web.Dockerfile` 会把许可证文件复制进镜像：

| 镜像路径 | 内容 |
|---|---|
| `/app/LICENSE`（web 镜像为 `/LICENSE`） | 本项目 MIT 全文 |
| `/app/THIRD-PARTY-NOTICES.md` | 本文件 |
| `/app/third-party/gacha-calendar-core.LICENSE` | `gacha-calendar-core` 的 MIT 全文 |

校验方法（构建后）：

```bash
docker run --rm --entrypoint sh gacha-center/app:local -c \
  'ls -l /app/LICENSE /app/THIRD-PARTY-NOTICES.md /app/third-party/'
```
