# M1 验收报告（骨架 + 采集管道）

> 验收对象：Phase 1 · M1 = 工程骨架 + 采集入库管道 + 只读 API。
> 环境：WSL2 Ubuntu 26.04（ext4）/ Node **24.21.0** / pnpm 11.5.2 / MariaDB **13.0.2**（192.0.2.10 `gacha_center_dev`，专用账号 `gc_migrate`、`gc_app`）/ Docker 29.7.2。
> 验收时间：2026-11-23 晚 – 2026-11-24 凌晨（Asia/Shanghai）。CI：run **#757/#758**（feat/m1-foundation）success；合并后 main 由 PR #1（merge `35ec04e`）承载。

## 0. 结论

**M1 九条验收全部通过**；唯一保留的外部缺口是 core 0.14.1 的 Result JSON 不含"逐条公告永久链接/公告 ID/子项 ID"（TD-7），
因此①的公告链接只能记录到**来源页**粒度，稳定四元组身份暂时无法启用（按 ADR-012 选 C：不伪造身份）。

## 1. 九条验收逐条证据

| # | 验收断言 | 结果 | 证据（可复现） |
|---|---|---|---|
| ① | 两条锚点公告入隔离库：标题/区服/原文时间/预期解析一致 | ✅ | 星铁官方卡池 `events.id=10`；碧蓝航线国服活动 `events.id=34`（见 §2 明细） |
| ② | 同批数据再跑一次 → 新增 0 行、变更 0 条 | ✅ | 两轮 `pnpm sync`：`events` 34→34、`event_changes` 34→34（只有 created）、id 不变 |
| ③ | 改期 → 沿用原 id 且个人进度不变 | ✅ | 受控探针：id=38 不变、`event_progress.status=completed` 保持、`postponed` 审计 1 条 |
| ④ | 同名新一期（相隔 14 天）→ 新 id，旧期进度不受影响 | ✅ | 探针：old=38 / new=39，旧期 progress 仍 completed，新行 `needs_review=0` |
| ⑤ | 断源 → 行数不变、is_stale=1、该侧 down 记账 | ✅ | 探针：2 行全部 `is_stale=1`，`sync_run_items.status=down`，`source_health.fail_streak=1` |
| ⑥ | 迁移二次 no-op | ✅ | `node packages/database/src/migrate.ts up` 第二次 → `无待应用迁移（二次运行 no-op）`；`db:verify` 11/11 |
| ⑦ | 固定时钟下待核对项反复同步不增行 | ✅ | 真库 `needs_review` 共 1 行（hsr「重返群星之旅」，start 缺失）；探针同输入 3 轮仍 1 行 |
| ⑧ | 断源只标受影响来源/侧，恢复后清 stale | ✅ | 探针断源时 `hsr` 8 行 `is_stale=0` 不受影响；恢复后探针 2 行 `is_stale=0`、`fail_streak=0`、写 `restored` 审计 |
| ⑨ | 故意失败的业务写入可回滚 | ✅ | `db:verify`：重复 token 1062 → ROLLBACK → 残留 0 行；FK 1452 同法验证 |

## 2. 锚点明细（M1 ①）

| 项 | 星铁 · 国服 · 卡池（锚点 A） | 碧蓝航线 · 国服 · 活动（锚点 B） |
|---|---|---|
| DB id | `10` | `34` |
| 游戏 / 区服 / 时区 | 崩坏：星穹铁道 / hsr / Asia/Shanghai | 碧蓝航线 / hl / Asia/Shanghai |
| 标题（归一后） | 「铭心之萃•银狼LV.999」角色活动跃迁 | 主线打捞支援 |
| 原文时间文本 | `2026/11/11 4.7版本更新后 ~ 2026/12/02 11:59` | `11月19日维护后 ~ 12月3日维护 活动期间，主线关卡中超稀有角色获取概率限时提升` |
| 解析 starts_at（UTC） | 2026-11-11T02:00:00Z | 2026-11-19T07:00:00Z |
| 解析 ends_at（UTC） | 2026-12-02T03:59:00Z | 2026-12-03T15:59:00Z |
| starts_confidence | **inferred**（`4.7版本更新后` → ADR-013 允许的推算） | **inferred**（`维护后`） |
| ends_confidence | **exact** | **exact** |
| 来源 / 可信度 | 米哈游官方公告 / `official` | 碧蓝航线官网公告 / `official` |
| 来源页 URL | `api-takumi-static.mihoyo.com/.../getContentList?iChanId=257` | `api.biligame.com/news/list?gameExtensionId=103&positionId=2&typeId=1` |
| 公告永久链接 | ⚠️ 只能到来源页（TD-7：core 不返回逐条公告 URL） | 同左 |

> 解读：两条锚点的"起点不是钟点"样本都被正确标成 `inferred`（不触发开始提醒），结束时间都是 `exact`（可触发结束提醒）；
> 星铁卡池还有一条起止均 `exact` 的子项（同批「主条+明细」已合并去重，见 AGENTS §10）。

## 3. 真库数据快照（2026-11-24 00:0x）

```text
events = 34        event_changes = 34（全部 created）
needs_review = 1   is_stale = 0
by_server: ba-cn 1 / genshin 9 / hl 2 / hsr 8 / nte 3 / wuwa 4 / zzz 7
by_kind:   event 21 / gacha 12 / version 1
sync_runs: run#1 ok(11/2/0, 3189ms) / run#2 ok(11/2/0, 2911ms)
```

## 4. 复现命令

```bash
# 0) 注入开发库凭据（仓库外；不要打印内容）
set -a; . $HOME/.config/gacha-center/dev-db.env; set +a

# 1) 迁移（二次运行 = no-op）
node packages/database/src/migrate.ts up
node packages/database/src/migrate.ts status

# 2) 迁移/约束/回滚验收（⑥⑨）→ 11/11
node packages/database/scripts/verify-db.mjs

# 3) 真库采集（换 DATABASE_URL 即可指向部署主机的同一套迁移）
node scripts/sync-once.ts                 # 七款
node scripts/sync-once.ts --ids hsr,hl    # 只跑两条锚点

# 4) 受控生命周期验收（③④⑤⑦⑧）→ 14/14（自动清理探针）
node packages/database/scripts/verify-sync-db.mjs

# 5) 只读 API（另开终端）
node apps/server/src/index.ts             # API_PORT=8787
curl -s localhost:8787/health
curl -s 'localhost:8787/api/v1/events?gameServerId=hsr&kind=gacha&limit=2'
curl -s localhost:8787/openapi.json

# 6) 门禁（CI 同构）
node scripts/gate-local.mjs               # 69 用例
pnpm typecheck                            # tsc --noEmit（5 个包）
pnpm test
node apps/server/scripts/gen-openapi.ts && git diff --exit-code -- apps/server/openapi.json
```

## 5. 未完成 / 明确的边界（不属于 M1 出口）

| # | 事项 | 影响 | 计划 |
|---|---|---|---|
| TD-7 | core 0.14.1 不返回逐条公告 URL / 公告 ID / 子项 ID | 锚点链接只到来源页；稳定四元组身份暂不可用（ADR-012 不伪造） | 升级 core 或为关键来源写自有解析器（需人工核对原文） |
| TD-8 | 调度器未接入（当前手动 `pnpm sync`） | 自动刷新未做；手动采集不影响验收 | M1 后加进程内调度（间隔 ≥15 分钟） |
| B2 | core 配置/缓存仍是 `_local/core-state.json` | 冷启动缓存不随库迁移 | 用 MariaDB 实现 core storage |
| — | 1 条 `needs_review`（hsr「重返群星之旅」start 缺失） | 按 ADR-011 不参与提醒，等人工核对 | 待核对确认/驳回操作在 M2 后做（TD-4） |
| — | 鉴权未启用（M1 只读、内网） | Hermes 接入前必须加 Bearer + scope | M2 |

## 6. 回滚方式

| 场景 | 回滚 |
|---|---|
| 迁移失败 / 结构要重来 | `node packages/database/src/migrate.ts down --yes`（仅开发库；生产必须走迁移前 dump） |
| 采集写坏数据 | 本轮为新增库，`migrate down + up` 即回到空结构；公开数据可由 `pnpm sync` 重建 |
| API 起不来 | 回退代码到上一个提交；不影响库 |
| 生产库 | **未触碰**：只操作 `gacha_center_dev`；root 只在 T1 一次性建库后封存 |