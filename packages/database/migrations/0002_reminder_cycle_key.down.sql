-- 回滚仅恢复被本迁移作废、且从未发送的行；已发送/已认领的行不受影响。
UPDATE `reminder_occurrences`
   SET `status` = 'pending',
       `last_error` = NULL,
       `updated_at` = UTC_TIMESTAMP(3)
 WHERE `target_type` = 'subscription'
   AND `last_error` = 'legacy_stage_key_no_cycle'
   AND `status` = 'skipped'
   AND `sent_at` IS NULL;
