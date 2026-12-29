# 数据库设计

> 引擎：**MariaDB**（复用部署主机现有实例；独立库 `gacha_center_dev` + 专用账号 `gc_app` / `gc_migrate`，ADR-015）
> ORM：**Drizzle ORM + mysql2**｜迁移：drizzle-kit **离线**生成 SQL → 人工 review → `pnpm db:migrate` 执行
> 真源：[`packages/database/src/schema.ts`](../packages/database/src/schema.ts)｜迁移：[`0000_init.up.sql`](../packages/database/migrations/0000_init.up.sql) / `.down.sql`（45 + 17 条）；周期完成表见 `0010_recurring_completions`；提醒 stage_key 扩宽与完成周期键见 `0011` / `0012`；采集范围偏好见 `0014_user_preferences_sync_scope`；区服来源开关见 `0015_user_preferences_source_toggles`；整区服共享请求数见 `0016_sync_runs_shared_request_count`
> 真机状态（2026-11-23）：**已落库并验收** —— 192.0.2.10 `gacha_center_dev`（MariaDB 13.0.2）；另在 `mariadb:10.11.19` 容器复验 up/down/up 全部通过。

## 1. 设计原则

| # | 原则 | 落地方式 |
|---|---|---|
| P1 | 公开数据与个人数据**物理分离** | `events` / `event_changes` 只由同步任务写；`event_progress` / `subscriptions` / `user_preferences` 只由 API 写；两套 DB 账号可选 |
| P2 | 身份由**内容**决定，不由位置决定 | `events.external_key = sha1(区服\|类型\|归一标题\|起始日)` |
| P3 | 失败**只标状态、不删数据** | `events.is_stale`；`sync_run_items.status=down` |
| P4 | 幂等靠**数据库唯一键**，不靠代码自觉 | `reminder_occurrences` 四元唯一键；`event_progress` 二元唯一键 |
| P5 | 时间存**绝对时刻 + 源站时区** | `datetime(3)` 存 UTC；`game_servers.timezone` / `events` 派生展示时区 |
| P6 | 一切可审计 | `event_changes` / `notification_log` / `sync_runs` 只增不改 |

## 2. 表一览

| 表 | 行数量级 | 作用 | 关键约束 |
|---|---|---|---|
| `games` | ~60 | 游戏本体（原神/星铁…） | PK `id`(slug) |
| `game_servers` | ~80 | 游戏 × 区服 | `UNIQUE(game_id, code)`、`UNIQUE(core_entry_id)` |
| `sources` | ~160 | 每"游戏区服 × 侧"的来源 | `UNIQUE(game_server_id, side, source_key)` |
| `event_candidates`（来源身份列） | — | `source_key`/`source_namespace`/`source_notice_id`/`source_item_id`：新活动确认重检与采集复用 | 迁移 0006 |
| `event_candidates` | 数百 | Agent 提交的候选排期（status pending/accepted/rejected）；与 events 分离 | `UNIQUE(content_hash)`；`FK(target_event_id)→events` |
| `events`（人工覆盖列） | — | `manual_override`/`manual_override_at`/`manual_override_note` + `review_version`：防采集回写人工确认时间；版本仅相关字段变化时递增 | 与同步 `keep/clear` 决策配合 |
| `events` | 数千/年 | 活动 / 卡池 / 维护 / 版本 / 兑换码 | `UNIQUE(game_server_id, kind, external_key)` |
| `event_changes` | 数万/年 | 排期变更审计 | 只增 |
| `user_preferences` | 1 | 个人设置（时区/主题/渠道/简报；0008 增加游戏展示偏好/引导标记；0009 增加 pref_version；0014 增加 `sync_scope=all|followed`；0015 增加 `source_toggles` JSON 区服来源开关） | `UNIQUE(user_id)` |
| `game_subscriptions` | ~10 | 关注关系与展示偏好 | `UNIQUE(user_id, game_server_id)` |
| `subscriptions` | ~10 | 月卡 | 索引 `(user_id, expires_on)` |
| `subscription_renewals` | 数百 | 续费历史 | 索引 `(subscription_id, renewed_on)` |
| `event_progress` | 数千 | 个人事件完成状态（五态） | `UNIQUE(user_id, event_id)` |
| `recurring_task_completions` | 数千 | 周期任务本期完成（服务端多设备） | `UNIQUE(user_id, task_id, period_start)`；`period_key` 为 epoch ms 字符串，供提醒 stage 关联 |
| `reminder_rules` | ~10 | 提醒规则（提前量/渠道/优先级） | 索引 `(scope, game_server_id)` |
| `reminder_occurrences`（改期重算） | — | 正式时间变化时 pending/failed 的 due_at 按 stage 偏移重算；claimed/sent 不回写 | 与候选确认/同步更新配合 |
| `reminder_occurrences` | 数万/年 | 待提醒实例（幂等核心） | **`UNIQUE(target_type,target_id,stage_key,channel)`** |
| `notification_log` | 数万/年 | 逐次投递记录 | 索引 `(occurrence_id, attempt_no)` |
| `sync_runs` / `sync_run_items` | 数千/年 | 同步轮次与逐侧结论；`sync_runs.shared_request_count`（0016）为**运行级整区服共享请求数** = 本轮所有 entry 的整区服采集器 transport attempts 增量之和（同一 run 多次 commit 累加）；逐侧 `sync_run_items.request_count` 仍只记该侧自己的请求数（整区服服务的侧记 0） | 索引 `(started_at)` / `(sync_run_id)` |
| `source_health` | ~160 | 跨轮来源健康 | PK `source_id` |
| `api_clients` | ~5 | Hermes / web / cli 的 token | `UNIQUE(token_hash)` |
| `schema_migrations` | ~10/年 | **迁移记账（内部表，不是业务表）** | PK `version`；只由 `src/migrate.ts` 写 |

## 3. `events` 关键字段语义

| 字段 | 类型 | 语义与坑 |
|---|---|---|
| `external_key` | char(40) | 内容指纹。**绝不能**用 core 的 `genshin:gacha:0`（位置型） |
| `title_norm` | varchar(191) | NFKC + 去标点 + 小写；供"同标题·同季"匹配（191 长度是为了 utf8mb4 唯一索引不超 768 字节） |
| `kind` | varchar(16) | `event` / `gacha` / `maintenance` / `version` / `code` / `other` |
| `starts_at` / `ends_at` | datetime(3) NULL | **`starts_at` 可为 NULL**（源站只写「版本更新后」）；查询时区间条件要处理 NULL |
| `starts_confidence` / `ends_confidence` | varchar(16) | **分侧**记录：`exact`（源站明确钟点）/ `inferred`（有推算依据，需记录来源）/ `unknown`（缺失） |
| `source_namespace` / `source_notice_id` / `source_item_id` | varchar | **稳定身份四元组**（与 `game_server_id` 一起）。公告 ID 单独不够 —— 同一公告常含多个子项 |
| `needs_review` | tinyint(1) | 身份/时间未确认（ADR-004 兜底桶）：**不参与提醒**，UI 标注 |
| `status` | varchar(16) | `scheduled` / `active` / `ended` / `cancelled` / `postponed` / `vanished`(软) |
| `content_hash` | char(40) | title\|start\|end\|category 的 sha1；变了才写 `event_changes` |
| `is_stale` | tinyint(1) | 该行本轮未刷新（沿用旧值）。**API 必须回传**，前端显示"⏳" |
| `source_trust` | varchar(16) | 冗余自 `sources.trust`，便于查询时不必 join |

## 4. 排期写入算法（三段匹配）

```
输入：incoming = { game_server_id, kind, title, starts_at?, ends_at?, category?, source_id }
      existing = 该 (game_server, kind) 下已有行（含 ended/cancelled/vanished）

1) 精确键命中
   external_key = sha1(game_server|kind|title_norm|start ISO|end ISO|source_key|stable_id)
   （2026-11-24 复审加固：时间用**精确时刻**而非日期桶；来源/稳定身份也是身份的一部分。
     同日不同窗口、同日改截止、相隔新一期都会得到不同键；无法确认身份的新记录独立入库并 needs_review）
   ├─ content_hash 相同且 status 相同 → NOOP
   └─ 否则 → UPDATE（并按 diff 写 event_changes：rescheduled/postponed/restored）

2) 同标题·同季命中
   title_norm 相同 **且** 同源 **且** 同类型 **且** 窗口重叠 **且** 候选唯一
   → UPDATE 原行，保留 id（个人进度/提醒历史不丢），记 change=rescheduled/postponed

3) 都不命中 → INSERT（新一期/复刻同名活动走这里）

附加规则：
· 源站某侧 down → 该侧所有行 is_stale=1 + event_changes(source_failed)，**不删除**
· 分侧判断（ADR-005）：starts 为 inferred/unknown → 不发开始提醒；ends 为 unknown → 不发结束提醒
· 身份不确定（无稳定 ID 且不满足"窗口重叠+候选唯一"）→ needs_review=1，**不合并旧行、不参与提醒**
· 连续 3 轮未出现 → status='vanished'（软状态，保留行；90 天后由归档任务处理）
```

**为什么不再是 30 天**（2026-11-23 复核推翻）：现成的「起始日相差 ≤ 30 天」规则会把**相隔 14 天、窗口完全不重叠的两期同名活动**误判为同一期 → 新一期继承旧 id → 继承「已完成」→ Hermes 漏提醒（反例由 `packages/calendar-adapter/test/upsert.test.mjs` ⑨ 钉住）。

**与 ADR-004 对齐（2026-11-24 审计校准）**：自动匹配**只允许**「同源 + 同区服 + 同类型 + 同标题 + **时间窗口重叠** + **候选唯一**」全部成立；**不存在任何"间隙 ≤ N 天自动合并"规则**（ADR-004 明确取消 7 天间隙合并，本轮文档已按 ADR 修订）。时间缺失（start 或 end 为 NULL）、窗口不重叠、多候选 → 一律保留旧行并新建**待核对**行（`needs_review=1`，不参与提醒）；只有稳定四元组 ID 命中或上述唯一匹配才更新原行并保留 id / 个人进度。

**自动化测试**：身份与提醒资格在 `packages/calendar-adapter/test/upsert.test.mjs`（16 用例，含 14 天同名两期反例、缺来源/缺 ID 的身份安全）；迁移与 preflight 在 `packages/database/test/migrate.test.mjs`（21 用例）；真库约束见 `db:verify`（11 项）。

## 4.1 并发与事务（2026-11-24 审计后加固）

- **服务运行时使用连接池**（`openPool('app')`，默认 `connectionLimit=10`，可用 `GC_DB_POOL_SIZE` 调整）；API、提醒调度、采集并发时各自获取独占连接。此前共用单连接导致**并发续费两次都从同一到期日计算**（各加 30 天却只累计 30 天）。
- **事务必须显式 `withTransaction(db, tx => …)`**：从池里取独占连接、`begin/commit/rollback`、`release`。事务内的所有语句必须用回调参数 `tx`，禁止借用外层连接——否则并发会串到别的连接上。
- 已改造的事务点：月卡续费（`SELECT … FOR UPDATE` + 续费历史 + 到期日更新 + 旧周期提醒作废）、提醒领取/回执、采集 `commitEntry`（events upsert + 审计 + stale + run items + source health 一条目一事务）。
- **`sources` 的 upsert 必须回读实际 id**：唯一键 `(game_server, side, source_key)` 可能命中历史/种子行，直接返回计算 id 会让 `events.source_id` 指向不存在的行（FK 1452）。

## 5. 提醒幂等（数据库层保证）

```sql
-- 物化：唯一键冲突 = 已存在，直接忽略（天然幂等）
INSERT IGNORE INTO reminder_occurrences
  (user_id, target_type, target_id, stage_key, channel, due_at, priority, status, created_at, updated_at)
VALUES (?, 'event', ?, 'evt:72h', 'feishu', ?, 'normal', 'pending', NOW(3), NOW(3));

-- 月卡阶段键必须带**到期周期**（ADR-009）：续费后新周期不能被旧周期的唯一键吞掉
--   stage_key = 'sub:7d@2027-01-09'（旧周期 'sub:7d@2026-12-10'）
-- 升级兼容（0002 迁移）：旧版无 @ 的 'sub:7d' 未发送行作废（legacy_stage_key_no_cycle），
--   已 claimed 的在途行保留；领取候选还会校验 @ 周期 == 订阅当前 expires_on。
-- 月卡物化不套用事件 30 天窗口：否则"提前 7 天"档在新到期日较远时永不生成。

-- 领取：条件更新（并发安全，不依赖行锁）
UPDATE reminder_occurrences
   SET status = 'claimed', claim_token = ?, claimed_at = NOW(3),
       claim_expires_at = DATE_ADD(NOW(3), INTERVAL 120 SECOND)
 WHERE id = ?
   AND (status IN ('pending','failed') OR (status = 'claimed' AND claim_expires_at < NOW(3)));
-- affected rows = 0 → 409 Conflict（带 claimed_until）
-- 领取前先复核：
--   · 永久失效（活动完成/领奖/忽略/取消、旧版或旧周期键、订阅已过期）→ 落 skipped；
--   · 暂时失效（月卡暂停/关闭提醒、needs_review、is_stale）→ **只从候选排除，保持 pending**；
--     恢复后仍在有效窗口即可领取（不能把"暂时关闭"永久作废）。
--   · 过期租约的 claimed 行若目标已不可领取 → notification_log=uncertain + skipped/failed 独立结算；
--   · 物化插入去重：同 target+channel+due_at **且同档位+同到期周期**才跳过（旧版无周期键按档位+时刻兼容）；
--   · 领取还按当前时间复核：结束/开始提醒超过 30min 宽限、due 超补发窗口（事件 6h / 月卡 24h）→ skipped；
--   · 连续改期：更新时把 external_key 刷新到当前窗口（撞键保留旧键），新建撞键用唯一后缀键插入；
--     历史键与当前窗口解耦，任何键占用都不再导致整条 entry 失败；
--   · 过期租约结算与领取同一有效性判断（结束/开始超宽限、due 超补发窗口 → skipped+uncertain）；
--   · 幂等占位循环：INSERT IGNORE 失败且读到空行（占位刚被释放）→ 重试 INSERT，绝不空读返回 fresh；
--   · 幂等状态机：completed(>0) 过期 → 原子重占 fresh（24h 契约失效）；
--     status=0 过期 → unknown（可能已提交，永不自动重执行）；unknown(<0) 永不接管；
--     过期清理只删除 completed 过期记录；unknown/status=0 需人工对账删 key。

-- 回执：必须 token 匹配
UPDATE reminder_occurrences
   SET status = ?, sent_at = NOW(3), attempts = attempts + 1, last_error = ?
 WHERE id = ? AND claim_token = ? AND status = 'claimed';
```

## 6. 索引策略（按查询反推）

| 查询 | 索引 |
|---|---|
| 日历区间：`WHERE game_server_id IN (...) AND ends_at >= ? AND starts_at <= ? AND status <> 'cancelled'` | `idx_event_window(game_server_id, ends_at)` |
| 即将结束（跨游戏）：`WHERE ends_at BETWEEN ? AND ? ORDER BY ends_at` | `idx_event_ends(ends_at, status)` |
| 同标题匹配 | `idx_event_title_norm(game_server_id, kind, title_norm)` |
| 月卡到期：`WHERE user_id=? AND expires_on <= ?` | `idx_sub_user_expiry(user_id, expires_on)` |
| 待发提醒：`WHERE status='pending' AND due_at <= ?` | `idx_occ_due(status, due_at)` |
| 同步历史 | `idx_sync_started(started_at)` |

## 7. MariaDB 注意事项（已核对官方语法文档）

1. **`CONSTRAINT x PRIMARY KEY (...)`**：MariaDB `index_definition` 语法允许 `[CONSTRAINT [symbol]] PRIMARY KEY`，但 **PRIMARY 索引名永远是 `PRIMARY`**，自定义 symbol 被忽略（有 warning）。功能无影响。
2. **`json` 列**：MariaDB 10.2+ 是 `LONGTEXT` + `json_valid()` 的别名，**不是**原生二进制 JSON。因此：
   - 不依赖 JSON 函数索引 / 虚拟列；
   - JSON 列只放"读出来再解析"的配置（`remind_days_before` / `channels` / `scopes`），**不做 JSON 条件查询**；
   - 若将来需要在 JSON 内检索，改成关联表。
3. **`datetime(3)`**：MariaDB 支持小数秒；全程存 UTC，展示层转换。
4. **`utf8mb4`**：库/表/连接统一 `utf8mb4_unicode_ci`（中文 + emoji 书名号等）；连接串必须带 `charset=utf8mb4`。
5. **`ON DELETE NO ACTION`**：drizzle 默认生成；MariaDB 等同 RESTRICT，符合"不许级联删审计数据"的要求。
6. **唯一索引长度**：`utf8mb4` 下单列唯一索引 ≤ 768 字符 → `title_norm` 取 191，`url` 不建唯一索引。

## 8. 迁移流程

```text
packages/database/
├── src/schema.ts          # 真源：drizzle 表定义（含 ADR-004/005/012 的稳定身份与分侧可信度）
├── src/migrate.ts         # CLI：up / status / down --yes；写 schema_migrations
├── src/preflight.ts       # 连接前检查：库名（连错 abort）/ root/版本/字符集/授权范围
├── src/connection.ts      # 环境变量装配（DATABASE_URL 或 GC_DEV_DB_*；migrate 优先 MIGRATION_DATABASE_URL）
├── migrations/
│   ├── 0000_init.up.sql   # 由 scripts/gen-ddl.mjs 生成（45 条）
│   ├── 0000_init.down.sql # 回滚（倒序 + FOREIGN_KEY_CHECKS=0；仅开发库）
│   ├── 0001_idempotency.up/down.sql   # 幂等表
│   ├── 0002_reminder_cycle_key.up/down.sql  # 旧版无周期 stage_key 作废（升级兼容）
│   ├── 0003_event_candidates.up/down.sql    # Agent 候选排期（M5）
│   ├── 0004_review_workflow.up/down.sql      # 候选审核字段 + events 人工覆盖
│   ├── 0005_review_version.up/down.sql        # 审核乐观并发版本
│   ├── 0006_candidate_identity.up/down.sql     # 新活动候选来源身份
│   └── 0007_game_identity.up/down.sql          # 内置游戏图标/品牌色（仅填空值）
├── scripts/gen-ddl.mjs    # 离线生成（drizzle-kit/api 纯函数，不 spawn）
└── scripts/verify-db.mjs  # 真库验收（11 项：结构/唯一键/FK/JSON/UTC/回滚/迁移幂等）
```

规则：
- 迁移 SQL **进 Git 并人工 review**；破坏性变更（DROP/改类型）单独 PR。
- 应用**不自动**执行迁移；`pnpm db:migrate` 显式执行；启动时只校验"库版本 == 期望版本"，不一致就拒绝启动并打印指引（fail-fast 好过带病运行）。
- 每个迁移提供 `down`（drizzle-kit 不自动生成 down，人工补）。
- `preflight` 检查项：`SELECT VERSION()`（≥10.5）、`@@character_set_database`、`SHOW GRANTS`（是否只有本库权限）、`@@time_zone`。

## 9. 备份与恢复

| 对象 | 频率 | 命令 | 保留 |
|---|---|---|---|
| 全库 | 每日 03:00 | `mariadb-dump --single-transaction --routines --triggers gacha_center \| gzip > /backup/gc-$(date +%F).sql.gz` | 14 天 |
| **个人数据**（月卡/进度/提醒/设置） | 每日 | 同上 + 表过滤 | 90 天（公开数据可重建，个人数据不可） |
| 迁移前 | 每次 | 手动全库 dump | 永久（带版本号） |

恢复顺序（详见 [operations.md](operations.md)）：
1. 建库 + 建账号（独立库、最小权限）；
2. `mariadb < schema 迁移`（或直接导入 dump）；
3. 导入个人数据；
4. 触发一次 `sync` 重建公开数据（**校验**：条数不少于备份时的 90%）；
5. 冒烟：`/health/detailed`、`/api/v1/events?from=&to=`、`/reminders/due`。

## 10. 已在真机验证（2026-11-23）

| 项 | 结果 | 证据 |
|---|---|---|
| 真实 MariaDB 上执行 DDL | ✅ 45/45 成功（部署主机13.0.2） | `node scripts/verify-db.mjs` → 11/11 |
| 方言可移植性 | ✅ `mariadb:10.11.19` 容器上 up → no-op → down → up 全通过 | 一次性容器 + 同一迁移脚本 |
| 唯一约束（业务键 / 稳定四元组） | ✅ 重复插入被 1062 拒绝 | verify-db 两项 |
| 外键 `ON DELETE NO ACTION` | ✅ 未知区服 1452 | verify-db |
| `json` 列（LONGTEXT + 隐式 CHECK） | ✅ 非法 JSON 4025 | verify-db |
| `datetime(3)` UTC 往返 | ✅ 写入 `2026-11-24T10:00:00.000Z` 读出同值 | verify-db |
| 二次迁移 no-op / 失败写入回滚 | ✅ noop=true；重复主键事务回滚后 0 残留 | verify-db（M1 ⑥⑨） |
| 库名校验 / root 拒绝 | ✅ 单测覆盖（连错库 abort） | `packages/database/test/migrate.test.mjs` |
|部署主机 MariaDB 版本 / 字符集 | ✅ 13.0.2 / utf8mb4_unicode_ci | preflight 输出 |

**仍未做（不属于 M1）**：采集账号与 API 账号进一步拆表级权限（现为同一 `gc_app`，仅库级 DML）；生产库备份/恢复演练（M4）。

## 11. 迁移操作手册

```bash
# 迁移（幂等；二次运行为 no-op）
pnpm --filter @gacha-center/database db:migrate

# 查看状态（文件 vs 已应用）
pnpm --filter @gacha-center/database db:status

# 修改 schema 后重新生成迁移 SQL（人工 review 后再提交）
pnpm --filter @gacha-center/database db:gen

# 真库验收（需要 dev-db.env 注入的环境变量）
pnpm --filter @gacha-center/database db:verify

# 回滚（破坏性，仅开发库，必须 --yes）
pnpm --filter @gacha-center/database db:down -- --yes
```

**注意**：MariaDB 的 DDL 会隐式提交，单条迁移无法整体回滚；因此每个迁移必须成对提供 `down`，且破坏性变更单独 PR + 人工确认（AGENTS §4）。

## 12. SQLite 后端（D3 / ADR-019）

新装默认使用 SQLite（本地持久卷 `/data/gacha.sqlite`）；显式配置外部 MariaDB 时仍走 MariaDB。两者共享**同名同结构的仓库函数**（`packages/database/src/contract/types.ts` 用类型级断言约束两侧一致），服务端通过统一后端对象 `openAppBackend()` 调用，不再直接持有 SQL。

```text
packages/database/src/
├── app-backend.ts         # 后端选择：MariaDB(显式) / SQLite(默认)；绑定仓库方法 + createSyncStore
├── contract/types.ts      # 平台无关仓库契约（PreferencesRepository / ProgressRepository / EventsRepository）
└── sqlite/
    ├── connection.ts       # node:sqlite 封装：AsyncDatabase、BEGIN IMMEDIATE 事务、UTC ISO8601 时间
    ├── schema.ts           # 基础 7 表 DDL（幂等）
    ├── migrate.ts          # SQLite 迁移执行器：schema_migrations + checksum 漂移拒绝 + 上下成对
    ├── backup.ts           # 一致性备份（sqlite3_backup）/ 恢复（integrity_check）
    ├── sync-store.ts       # SqliteSyncStore（实现 calendar-adapter SyncStore）
    ├── migrations/         # 成对 .up/.down.sql（版本号分段登记如下）
    └── repositories/       # preferences/progress/events/subscriptions/recurring/
                            # reminders/ops/api-clients/candidates/idempotency/games
```

SQLite 迁移清单（全部成对，`migrateUpSqlite` 幂等、二次 no-op）：

| 版本 | 内容 |
|---|---|
| 0001 | 基础 7 表：games / game_servers / sources / events / user_preferences / game_subscriptions / event_progress |
| 0002–0006 | events 人工覆盖、审核版本、偏好关注/版本/采集范围（对应 MariaDB 0004/0005/0008/0009/0014） |
| 0010–0011 | 订阅与续费、周期完成（period_key） |
| 0020–0022 | 提醒规则/提醒实例/通知台账、API 客户端、同步运行与来源健康 |
| 0030–0032 | 事件候选与审核、幂等键、同步存储补充（event_changes） |
| 0040 | 区服来源开关 `source_toggles`（TEXT 存 JSON，对应 MariaDB 0015） |
| 0041 | 整区服共享请求数 `sync_runs.shared_request_count`（INTEGER NOT NULL DEFAULT 0，对应 MariaDB 0016） |

方言差异（迁移与仓库均按此实现）：
- 无 ENUM → `TEXT` + 应用层约束；布尔 → `INTEGER(0/1)`；`AUTO_INCREMENT` → `INTEGER PRIMARY KEY AUTOINCREMENT`。
- `DATETIME(3)` → 定长 UTC ISO8601 文本（字典序=时间序）；日期级列用 `YYYY-MM-DD` 且不做时区换算。
- `INSERT IGNORE`/`ON DUPLICATE KEY UPDATE` → `INSERT OR IGNORE`/`ON CONFLICT DO UPDATE`；`FOR UPDATE` 由 `BEGIN IMMEDIATE` 单写者串行化替代。
- `UNIQUE` 允许多 NULL，与 MariaDB 一致（`uq_event_stable` 对无稳定 ID 行不生效）。

备份与恢复（SQLite）：`scripts/sqlite-backup.ts <dest>`（`VACUUM INTO`/`backup()` 产出一致性快照）、`scripts/sqlite-restore.ts <backup>`（先 `integrity_check`，非空目标需 `--force` 并留 `.bak`）。运行中请勿裸拷 WAL 库；整卷归档作为兜底。SQLite↔MariaDB 数据转换单独验收，切换连接配置本身不搬迁数据。
