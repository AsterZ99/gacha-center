-- 周期任务完成状态（对应 MariaDB 0010_recurring_completions + 0012 period_key + 0013 归一）。
--
-- 语义要点：
--   · 身份 = (user_id, task_id, period_start)：同一周期重复标记只更新、不新增（幂等）。
--   · period_start 是周期起点**时刻**，存 UTC ISO8601 文本（定长字典序 = 时间序）。
--   · period_key 是周期键 = 周期起点的 epoch 毫秒字符串（`String(periodStart)`）。
--     MariaDB 0012 曾回填出 `1794772800000.000` 这类带小数的 DECIMAL 文本，0013 再归一为
--     无小数毫秒键。这里用 CHECK 直接禁止任何非数字字符（含 '.'），从建表起就固化归一语义。
--   · completed_at/created_at/updated_at 存 UTC ISO8601 文本。

CREATE TABLE IF NOT EXISTS recurring_task_completions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL DEFAULT 'me',
  task_id TEXT NOT NULL,
  period_start TEXT NOT NULL,
  period_key TEXT NOT NULL DEFAULT '',
  completed_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CONSTRAINT uq_recurring_completion UNIQUE (user_id, task_id, period_start),
  CHECK (period_key NOT GLOB '*[^0-9]*')
);

CREATE INDEX IF NOT EXISTS idx_recurring_completion_user ON recurring_task_completions (user_id, task_id);
