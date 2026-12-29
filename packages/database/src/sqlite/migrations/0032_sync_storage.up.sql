-- 0032_sync_storage（sync-store 实际读写的表；对应 MariaDB 0000_init 的
-- sync_runs / sync_run_items / source_health / event_changes 子集）。
--
-- SqliteSyncStore 依赖：
--   · sync_runs       —— beginRun / finishRun 的轮次记账；
--   · sync_run_items  —— 每轮逐侧结论（stale/health 之外的细粒度审计）；
--   · source_health   —— 跨轮来源健康（游戏 × 侧）；
--   · event_changes   —— commitEntry 的 upsert/stale/manual_override 审计（只增）。
--   · sources（幂等登记）已在 0001_init 建好（UNIQUE(game_server_id, side, source_key)），此处不重建。
--
-- 全部用 IF NOT EXISTS：并行代理的 0022_ops_sync 已创建 sync_runs / sync_run_items /
-- source_health（同 schema）；此处不重复建、不冲突，只为本切片自包含兜底。event_changes 由本迁移负责。
-- 方言差异：时刻列 DATETIME(3) → TEXT（UTC ISO8601）；JSON 列 → TEXT；布尔/无 ENUM 同既有切片。

CREATE TABLE IF NOT EXISTS sync_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  "trigger" TEXT NOT NULL DEFAULT 'cron',
  status TEXT NOT NULL DEFAULT 'running',
  core_version TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  duration_ms INTEGER,
  servers_total INTEGER NOT NULL DEFAULT 0,
  ok_count INTEGER NOT NULL DEFAULT 0,
  nomatch_count INTEGER NOT NULL DEFAULT 0,
  down_count INTEGER NOT NULL DEFAULT 0,
  error_summary TEXT
);

CREATE INDEX IF NOT EXISTS idx_sync_started ON sync_runs (started_at);

CREATE TABLE IF NOT EXISTS sync_run_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sync_run_id INTEGER NOT NULL REFERENCES sync_runs(id) ON DELETE NO ACTION ON UPDATE NO ACTION,
  game_server_id TEXT NOT NULL,
  side TEXT NOT NULL,
  status TEXT NOT NULL,
  items_count INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  request_count INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER
);

CREATE INDEX IF NOT EXISTS idx_sync_item_run ON sync_run_items (sync_run_id);
CREATE INDEX IF NOT EXISTS idx_sync_item_server ON sync_run_items (game_server_id, side);

CREATE TABLE IF NOT EXISTS source_health (
  source_id TEXT NOT NULL PRIMARY KEY REFERENCES sources(id) ON DELETE NO ACTION ON UPDATE NO ACTION,
  last_ok_at TEXT,
  last_checked_at TEXT,
  last_status TEXT NOT NULL DEFAULT 'unknown',
  last_error TEXT,
  fail_streak INTEGER NOT NULL DEFAULT 0,
  nomatch_streak INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS event_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE NO ACTION ON UPDATE NO ACTION,
  change_type TEXT NOT NULL,
  old_values TEXT,
  new_values TEXT,
  sync_run_id INTEGER,
  detected_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_change_event ON event_changes (event_id, detected_at);
