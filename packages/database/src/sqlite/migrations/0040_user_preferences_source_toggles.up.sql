-- 对应 MariaDB 0015_user_preferences_source_toggles：区服来源开关。
-- 方言差异：MariaDB JSON → SQLite TEXT（存 JSON 字符串，仓库读写时 stringify/parse，容错空）。
ALTER TABLE user_preferences ADD COLUMN source_toggles TEXT;
