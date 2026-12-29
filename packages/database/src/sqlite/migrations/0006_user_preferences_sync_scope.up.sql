-- 对应 MariaDB 0014_user_preferences_sync_scope：采集范围 all|followed。
ALTER TABLE user_preferences ADD COLUMN sync_scope TEXT NOT NULL DEFAULT 'all';
