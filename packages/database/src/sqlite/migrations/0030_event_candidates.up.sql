-- 0030_event_candidates（对应 MariaDB 0003_event_candidates + 0004_review_workflow
-- 的候选审核元数据 + 0006_candidate_identity 的来源身份列）。
--
-- Agent 提交的候选排期与 events 物理分离；人工核对后才进入正式排期。
-- 方言差异（SQLite）：
--   · 无 VARCHAR/CHAR 长度与 BIGINT UNSIGNED：一律 TEXT / INTEGER PRIMARY KEY AUTOINCREMENT。
--   · 时刻列 DATETIME(3) → TEXT（UTC ISO8601，定长字典序 = 时间序）。
--   · 无 ON UPDATE CURRENT_TIMESTAMP：created_at/updated_at 由仓库显式写入。
--   · content_hash 唯一键对齐 MariaDB `uq_candidate_hash`。
--   · 不对 game_servers 建 FK（MariaDB 同样有意不建）：区服存在性由仓库层校验，便于跨库恢复。

CREATE TABLE IF NOT EXISTS event_candidates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  game_server_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  subtitle TEXT,
  starts_at TEXT,
  ends_at TEXT,
  starts_confidence TEXT NOT NULL DEFAULT 'unknown',
  ends_confidence TEXT NOT NULL DEFAULT 'unknown',
  source_url TEXT NOT NULL,
  source_label TEXT NOT NULL,
  source_trust TEXT NOT NULL DEFAULT 'community',
  evidence TEXT,
  source_key TEXT,
  source_namespace TEXT,
  source_notice_id TEXT,
  source_item_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  target_event_id INTEGER REFERENCES events(id) ON DELETE SET NULL ON UPDATE NO ACTION,
  review_note TEXT,
  reviewed_by TEXT,
  reviewed_at TEXT,
  created_by_client TEXT,
  content_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_candidate_hash ON event_candidates (content_hash);
CREATE INDEX IF NOT EXISTS idx_candidate_status ON event_candidates (status, created_at);
CREATE INDEX IF NOT EXISTS idx_candidate_server ON event_candidates (game_server_id);
