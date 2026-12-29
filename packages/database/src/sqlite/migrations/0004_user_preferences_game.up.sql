-- 对应 MariaDB 0008_user_preferences_game：展示偏好 + 引导完成标记。
ALTER TABLE user_preferences ADD COLUMN show_foreign_servers INTEGER NOT NULL DEFAULT 0;
ALTER TABLE user_preferences ADD COLUMN onboarding_done INTEGER NOT NULL DEFAULT 0;
