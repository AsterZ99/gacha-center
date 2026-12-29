-- 提醒系统（对应 MariaDB 0000_init 的 reminder_rules / reminder_occurrences / notification_log，
-- 以及 0002_reminder_cycle_key、0011_recurring_reminder_stage 后的最终形态）。
--
-- 方言差异（SQLite）：
--   · json 列（offsets_minutes / channels / payload）存 TEXT，读写两端做 JSON 转换。
--   · 时刻列（due_at / claimed_at / claim_expires_at / sent_at / acked_at / created_at /
--     updated_at / attempted_at）存 UTC ISO8601 文本（定长，字典序 = 时间序）。
--   · 布尔用 INTEGER(0/1)；状态/类型/优先级为 TEXT + DEFAULT，约束落在应用层（与 MariaDB 一致）。
--   · stage_key 原 varchar(32)，MariaDB 0011 已扩到 varchar(96)（月卡键含到期周期）；这里用 TEXT。
--   · 唯一键 (target_type,target_id,stage_key,channel) 保证物化幂等（ADR-007/009）：
--     月卡 stage_key 含到期周期 `sub:<offset>@<YYYY-MM-DD>`，续费后新周期不会被旧周期 INSERT IGNORE 吞掉。
--   · claim_token / claimed_at / claim_expires_at 为领取租约（ADR-007：发送前复核领取仍有效）。

CREATE TABLE IF NOT EXISTS reminder_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL DEFAULT 'me',
  scope TEXT NOT NULL DEFAULT 'global',
  game_server_id TEXT REFERENCES game_servers(id) ON DELETE NO ACTION ON UPDATE NO ACTION,
  subscription_id INTEGER REFERENCES subscriptions(id) ON DELETE NO ACTION ON UPDATE NO ACTION,
  kind TEXT NOT NULL,
  offsets_minutes TEXT NOT NULL,
  channels TEXT NOT NULL,
  min_priority TEXT NOT NULL DEFAULT 'normal',
  enabled INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS reminder_occurrences (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL DEFAULT 'me',
  target_type TEXT NOT NULL,
  target_id INTEGER NOT NULL,
  stage_key TEXT NOT NULL,
  channel TEXT NOT NULL,
  due_at TEXT NOT NULL,
  priority TEXT NOT NULL DEFAULT 'normal',
  status TEXT NOT NULL DEFAULT 'pending',
  claim_token TEXT,
  claimed_at TEXT,
  claim_expires_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  sent_at TEXT,
  acked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CONSTRAINT uq_occ_target_stage_channel UNIQUE (target_type, target_id, stage_key, channel)
);

CREATE TABLE IF NOT EXISTS notification_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  occurrence_id INTEGER NOT NULL REFERENCES reminder_occurrences(id) ON DELETE NO ACTION ON UPDATE NO ACTION,
  channel TEXT NOT NULL,
  attempt_no INTEGER NOT NULL DEFAULT 1,
  result TEXT NOT NULL,
  provider_msg_id TEXT,
  http_status INTEGER,
  error TEXT,
  payload TEXT,
  attempted_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rule_scope ON reminder_rules (scope, game_server_id);
CREATE INDEX IF NOT EXISTS idx_occ_due ON reminder_occurrences (status, due_at);
CREATE INDEX IF NOT EXISTS idx_notify_occ ON notification_log (occurrence_id, attempt_no);
