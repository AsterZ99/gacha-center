-- 对应 MariaDB 0004_review_workflow：正式排期的人工覆盖标记。
ALTER TABLE events ADD COLUMN manual_override INTEGER NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN manual_override_at TEXT;
ALTER TABLE events ADD COLUMN manual_override_note TEXT;
