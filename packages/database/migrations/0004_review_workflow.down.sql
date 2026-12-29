ALTER TABLE `events`
  DROP COLUMN `manual_override_note`,
  DROP COLUMN `manual_override_at`,
  DROP COLUMN `manual_override`;

ALTER TABLE `event_candidates`
  DROP COLUMN `reviewed_at`,
  DROP COLUMN `reviewed_by`;
