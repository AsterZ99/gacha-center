-- 对应 MariaDB 0009_user_preferences_version：偏好写入版本（独立整数递增）。
ALTER TABLE user_preferences ADD COLUMN pref_version INTEGER NOT NULL DEFAULT 0;
