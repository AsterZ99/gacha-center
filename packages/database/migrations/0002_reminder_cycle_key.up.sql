-- 月卡提醒实例键升级：旧版 stage_key 为 `sub:<offset>`（无到期周期），新版为 `sub:<offset>@<YYYY-MM-DD>`。
-- 升级后同一张卡/同一阶段可能出现旧键与新键两条，导致重复领取（复审反例）。
-- 未发送的旧键行一律作废（保留行与 last_error 以便审计）；已 claimed 的在途行保留，其成功回执仍有效（ADR-007）。
UPDATE `reminder_occurrences`
   SET `status` = 'skipped',
       `last_error` = 'legacy_stage_key_no_cycle',
       `updated_at` = UTC_TIMESTAMP(3)
 WHERE `target_type` = 'subscription'
   AND `stage_key` NOT LIKE '%@%'
   AND `status` IN ('pending', 'failed')
   AND `sent_at` IS NULL;
