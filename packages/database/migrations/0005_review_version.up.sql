-- 审核乐观并发版本：只在审核依赖的正式排期字段（开始/结束/分侧可信度/状态）变化时递增。
-- 不能用 updated_at：毫秒内两次修改相同、同步无变化刷新 updated_at 会误报 409。
ALTER TABLE `events`
  ADD COLUMN `review_version` BIGINT UNSIGNED NOT NULL DEFAULT 1 AFTER `manual_override_note`;
