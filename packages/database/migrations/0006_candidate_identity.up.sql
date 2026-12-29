-- 新活动候选的来源身份：用于确认时重检是否已存在正式事件，并让后续采集可复用同一 ID。
ALTER TABLE `event_candidates`
  ADD COLUMN `source_key` varchar(96) NULL AFTER `evidence`,
  ADD COLUMN `source_namespace` varchar(64) NULL AFTER `source_key`,
  ADD COLUMN `source_notice_id` varchar(191) NULL AFTER `source_namespace`,
  ADD COLUMN `source_item_id` varchar(191) NULL AFTER `source_notice_id`;
