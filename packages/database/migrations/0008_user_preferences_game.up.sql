-- 游戏关注偏好的服务端落点：展示偏好 + 引导完成标记。
ALTER TABLE `user_preferences`
	ADD COLUMN `show_foreign_servers` tinyint NOT NULL DEFAULT 0 AFTER `week_start`,
	ADD COLUMN `onboarding_done` tinyint NOT NULL DEFAULT 0 AFTER `show_foreign_servers`;
