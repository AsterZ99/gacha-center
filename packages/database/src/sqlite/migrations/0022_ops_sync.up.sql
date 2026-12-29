-- 运维依赖表（对应 MariaDB 0000_init 的 sync_runs / sync_run_items / source_health）。
-- 供 /health/detailed、/api/v1/ops/sync-status、断源告警读取。
-- 方言差异：json 列（error_summary）→ TEXT；时刻列存 UTC ISO8601 文本；布尔/计数用 INTEGER。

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

CREATE INDEX IF NOT EXISTS idx_sync_started ON sync_runs (started_at);
