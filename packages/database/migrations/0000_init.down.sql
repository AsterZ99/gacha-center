-- Gacha Center — 0000_init 回滚（仅开发库 gacha_center_dev 使用；生产回滚必须走备份）
-- 破坏性 DDL：必须单独评审 + 人工确认（AGENTS §4）
-- 顺序倒放 + 关闭外键检查（MariaDB 的 DROP TABLE 受 FK 约束限制）
SET FOREIGN_KEY_CHECKS = 0;

DROP TABLE `api_clients`;

DROP TABLE `source_health`;

DROP TABLE `sync_run_items`;

DROP TABLE `sync_runs`;

DROP TABLE `notification_log`;

DROP TABLE `reminder_occurrences`;

DROP TABLE `reminder_rules`;

DROP TABLE `event_progress`;

DROP TABLE `subscription_renewals`;

DROP TABLE `subscriptions`;

DROP TABLE `game_subscriptions`;

DROP TABLE `user_preferences`;

DROP TABLE `event_changes`;

DROP TABLE `events`;

DROP TABLE `sources`;

DROP TABLE `game_servers`;

DROP TABLE `games`;
SET FOREIGN_KEY_CHECKS = 1;
