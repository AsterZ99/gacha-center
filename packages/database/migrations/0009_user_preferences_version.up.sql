-- 偏好写入版本：用独立整数递增，避免毫秒时间戳同毫秒不推进。
ALTER TABLE `user_preferences`
	ADD COLUMN `pref_version` int NOT NULL DEFAULT 0 AFTER `onboarding_done`;
