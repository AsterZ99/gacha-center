-- SQLite 0001_init：本切片涉及的 7 张表（MariaDB 0000_init 的 SQLite 方言子集）。
-- 时刻列一律 TEXT（UTC ISO8601），布尔用 INTEGER，自增主键用 INTEGER PRIMARY KEY AUTOINCREMENT。

CREATE TABLE IF NOT EXISTS games (
  id TEXT NOT NULL PRIMARY KEY,
  name TEXT NOT NULL,
  name_en TEXT,
  icon_url TEXT,
  color TEXT,
  is_builtin INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 100,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_games_sort ON games (sort_order);

CREATE TABLE IF NOT EXISTS game_servers (
  id TEXT NOT NULL PRIMARY KEY,
  game_id TEXT NOT NULL REFERENCES games(id) ON DELETE NO ACTION ON UPDATE NO ACTION,
  code TEXT NOT NULL,
  label TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  core_entry_id TEXT,
  parser_version INTEGER,
  is_default INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_server_game_code ON game_servers (game_id, code);
CREATE UNIQUE INDEX IF NOT EXISTS uq_server_core_entry ON game_servers (core_entry_id);

CREATE TABLE IF NOT EXISTS sources (
  id TEXT NOT NULL PRIMARY KEY,
  game_server_id TEXT NOT NULL REFERENCES game_servers(id) ON DELETE NO ACTION ON UPDATE NO ACTION,
  side TEXT NOT NULL,
  source_key TEXT NOT NULL,
  label TEXT NOT NULL,
  url TEXT,
  trust TEXT NOT NULL DEFAULT 'official',
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_source_server_side_key ON sources (game_server_id, side, source_key);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  game_server_id TEXT NOT NULL REFERENCES game_servers(id) ON DELETE NO ACTION ON UPDATE NO ACTION,
  kind TEXT NOT NULL,
  external_key TEXT NOT NULL,
  title TEXT NOT NULL,
  title_norm TEXT NOT NULL,
  subtitle TEXT,
  category TEXT,
  starts_at TEXT,
  ends_at TEXT,
  starts_confidence TEXT NOT NULL DEFAULT 'exact',
  ends_confidence TEXT NOT NULL DEFAULT 'exact',
  status TEXT NOT NULL DEFAULT 'active',
  raw_time_text TEXT,
  source_namespace TEXT,
  source_notice_id TEXT,
  source_item_id TEXT,
  needs_review INTEGER NOT NULL DEFAULT 0,
  source_id TEXT REFERENCES sources(id) ON DELETE NO ACTION ON UPDATE NO ACTION,
  source_url TEXT,
  source_trust TEXT NOT NULL DEFAULT 'official',
  content_hash TEXT NOT NULL,
  is_stale INTEGER NOT NULL DEFAULT 0,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_event_server_kind_key ON events (game_server_id, kind, external_key);
CREATE UNIQUE INDEX IF NOT EXISTS uq_event_stable ON events (game_server_id, source_namespace, source_notice_id, source_item_id);
CREATE INDEX IF NOT EXISTS idx_event_window ON events (game_server_id, ends_at);
CREATE INDEX IF NOT EXISTS idx_event_ends ON events (ends_at, status);
CREATE INDEX IF NOT EXISTS idx_event_title_norm ON events (game_server_id, kind, title_norm);

CREATE TABLE IF NOT EXISTS user_preferences (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL DEFAULT 'me',
  display_name TEXT,
  timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  locale TEXT NOT NULL DEFAULT 'zh-CN',
  theme TEXT NOT NULL DEFAULT 'system',
  week_start INTEGER NOT NULL DEFAULT 1,
  active_channels TEXT,
  digest_enabled INTEGER NOT NULL DEFAULT 1,
  digest_time TEXT NOT NULL DEFAULT '08:00',
  quiet_hours TEXT,
  only_important INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_pref_user ON user_preferences (user_id);

CREATE TABLE IF NOT EXISTS game_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL DEFAULT 'me',
  game_server_id TEXT NOT NULL REFERENCES game_servers(id) ON DELETE NO ACTION ON UPDATE NO ACTION,
  is_followed INTEGER NOT NULL DEFAULT 1,
  display_name TEXT,
  sort_order INTEGER NOT NULL DEFAULT 100,
  notify_level TEXT NOT NULL DEFAULT 'normal',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_follow_user_server ON game_subscriptions (user_id, game_server_id);

CREATE TABLE IF NOT EXISTS event_progress (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL DEFAULT 'me',
  event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE NO ACTION ON UPDATE NO ACTION,
  status TEXT NOT NULL DEFAULT 'not_started',
  completed_at TEXT,
  reward_claimed_at TEXT,
  note TEXT,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_progress_user_event ON event_progress (user_id, event_id);
