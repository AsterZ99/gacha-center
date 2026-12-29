-- 月卡订阅 + 续费台账（对应 MariaDB 0000_init 的 subscriptions / subscription_renewals）。
--
-- 方言差异（SQLite）：
--   · 日期级列（starts_on/expires_on/renewed_on/expires_before/expires_after）是**游戏本地日**，
--     存储为定长 `YYYY-MM-DD` 文本，按纯日期比较，不做时区换算（与 MariaDB 的 DATE 语义一致）。
--   · 时刻列（created_at/updated_at）存 UTC ISO8601 文本（定长，字典序 = 时间序）。
--   · 布尔用 INTEGER(0/1)；无 ENUM，状态/类型为 TEXT + DEFAULT，约束落在应用层。
--   · amount 原为 decimal(10,2)；SQLite 用 TEXT 保存十进制字符串，避免二进制浮点误差，
--     读取时再转 Number（与 MariaDB 返回字符串再 Number 化的结果一致）。

CREATE TABLE IF NOT EXISTS subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL DEFAULT 'me',
  game_server_id TEXT NOT NULL REFERENCES game_servers(id) ON DELETE NO ACTION ON UPDATE NO ACTION,
  account_label TEXT,
  plan_name TEXT NOT NULL,
  plan_type TEXT NOT NULL DEFAULT 'monthly_card',
  starts_on TEXT,
  expires_on TEXT NOT NULL,
  stack_rule TEXT NOT NULL DEFAULT 'extend_from_expiry',
  daily_claim_enabled INTEGER NOT NULL DEFAULT 0,
  remind_enabled INTEGER NOT NULL DEFAULT 1,
  remind_days_before TEXT,
  channels TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS subscription_renewals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subscription_id INTEGER NOT NULL REFERENCES subscriptions(id) ON DELETE NO ACTION ON UPDATE NO ACTION,
  renewed_on TEXT NOT NULL,
  days_added INTEGER NOT NULL,
  expires_before TEXT,
  expires_after TEXT NOT NULL,
  amount TEXT,
  currency TEXT,
  source TEXT NOT NULL DEFAULT 'manual',
  note TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sub_user_expiry ON subscriptions (user_id, expires_on);
CREATE INDEX IF NOT EXISTS idx_sub_server ON subscriptions (game_server_id);
CREATE INDEX IF NOT EXISTS idx_renewal_sub ON subscription_renewals (subscription_id, renewed_on);
