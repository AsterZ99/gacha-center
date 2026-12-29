-- 候选核对与人工确认（M5）：审核元数据 + 正式排期的人工覆盖标记。
-- manual_override=1 时，同步任务不得用上游旧值静默覆盖人工确认的时间；上游追平后自动解除。
ALTER TABLE `event_candidates`
  ADD COLUMN `reviewed_by` VARCHAR(64) NULL AFTER `review_note`,
  ADD COLUMN `reviewed_at` DATETIME(3) NULL AFTER `reviewed_by`;

ALTER TABLE `events`
  ADD COLUMN `manual_override` TINYINT NOT NULL DEFAULT 0 AFTER `is_stale`,
  ADD COLUMN `manual_override_at` DATETIME(3) NULL AFTER `manual_override`,
  ADD COLUMN `manual_override_note` VARCHAR(512) NULL AFTER `manual_override_at`;
