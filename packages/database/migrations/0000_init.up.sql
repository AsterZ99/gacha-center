-- Gacha Center — 0000_init（自动生成，勿手改；改 schema 后重跑 node scripts/gen-ddl.mjs）
-- 生成自 packages/database/src/schema.ts（ADR-004/005/012 已并入）
-- 方言：MariaDB（真机 13.0.2 验证；见 docs/database.md）

CREATE TABLE `games` (
	`id` varchar(32) NOT NULL,
	`name` varchar(64) NOT NULL,
	`name_en` varchar(96),
	`icon_url` varchar(512),
	`color` varchar(7),
	`is_builtin` tinyint NOT NULL DEFAULT 1,
	`sort_order` int NOT NULL DEFAULT 100,
	`created_at` datetime(3) NOT NULL,
	`updated_at` datetime(3) NOT NULL,
	CONSTRAINT `games_id` PRIMARY KEY(`id`)
);


CREATE TABLE `game_servers` (
	`id` varchar(32) NOT NULL,
	`game_id` varchar(32) NOT NULL,
	`code` varchar(16) NOT NULL,
	`label` varchar(64) NOT NULL,
	`timezone` varchar(64) NOT NULL DEFAULT 'Asia/Shanghai',
	`core_entry_id` varchar(32),
	`parser_version` int,
	`is_default` tinyint NOT NULL DEFAULT 0,
	`enabled` tinyint NOT NULL DEFAULT 1,
	`created_at` datetime(3) NOT NULL,
	`updated_at` datetime(3) NOT NULL,
	CONSTRAINT `game_servers_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_server_game_code` UNIQUE(`game_id`,`code`),
	CONSTRAINT `uq_server_core_entry` UNIQUE(`core_entry_id`)
);


CREATE TABLE `sources` (
	`id` varchar(40) NOT NULL,
	`game_server_id` varchar(32) NOT NULL,
	`side` varchar(8) NOT NULL,
	`source_key` varchar(96) NOT NULL,
	`label` varchar(128) NOT NULL,
	`url` varchar(1024),
	`trust` varchar(16) NOT NULL DEFAULT 'official',
	`is_active` tinyint NOT NULL DEFAULT 1,
	`created_at` datetime(3) NOT NULL,
	`updated_at` datetime(3) NOT NULL,
	CONSTRAINT `sources_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_source_server_side_key` UNIQUE(`game_server_id`,`side`,`source_key`)
);


CREATE TABLE `events` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`game_server_id` varchar(32) NOT NULL,
	`kind` varchar(16) NOT NULL,
	`external_key` varchar(40) NOT NULL,
	`title` varchar(255) NOT NULL,
	`title_norm` varchar(191) NOT NULL,
	`subtitle` varchar(255),
	`category` varchar(32),
	`starts_at` datetime(3),
	`ends_at` datetime(3),
	`starts_confidence` varchar(16) NOT NULL DEFAULT 'exact',
	`ends_confidence` varchar(16) NOT NULL DEFAULT 'exact',
	`status` varchar(16) NOT NULL DEFAULT 'active',
	`raw_time_text` varchar(255),
	`source_namespace` varchar(64),
	`source_notice_id` varchar(191),
	`source_item_id` varchar(191),
	`needs_review` tinyint NOT NULL DEFAULT 0,
	`source_id` varchar(40),
	`source_url` varchar(1024),
	`source_trust` varchar(16) NOT NULL DEFAULT 'official',
	`content_hash` varchar(40) NOT NULL,
	`is_stale` tinyint NOT NULL DEFAULT 0,
	`first_seen_at` datetime(3) NOT NULL,
	`last_seen_at` datetime(3) NOT NULL,
	`updated_at` datetime(3) NOT NULL,
	CONSTRAINT `events_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_event_server_kind_key` UNIQUE(`game_server_id`,`kind`,`external_key`),
	CONSTRAINT `uq_event_stable` UNIQUE(`game_server_id`,`source_namespace`,`source_notice_id`,`source_item_id`)
);


CREATE TABLE `event_changes` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`event_id` bigint unsigned NOT NULL,
	`change_type` varchar(24) NOT NULL,
	`old_values` json,
	`new_values` json,
	`sync_run_id` bigint unsigned,
	`detected_at` datetime(3) NOT NULL,
	CONSTRAINT `event_changes_id` PRIMARY KEY(`id`)
);


CREATE TABLE `user_preferences` (
	`id` int AUTO_INCREMENT NOT NULL,
	`user_id` varchar(32) NOT NULL DEFAULT 'me',
	`display_name` varchar(64),
	`timezone` varchar(64) NOT NULL DEFAULT 'Asia/Shanghai',
	`locale` varchar(16) NOT NULL DEFAULT 'zh-CN',
	`theme` varchar(16) NOT NULL DEFAULT 'system',
	`week_start` tinyint NOT NULL DEFAULT 1,
	`active_channels` json,
	`digest_enabled` tinyint NOT NULL DEFAULT 1,
	`digest_time` varchar(5) NOT NULL DEFAULT '08:00',
	`quiet_hours` varchar(16),
	`only_important` tinyint NOT NULL DEFAULT 0,
	`updated_at` datetime(3) NOT NULL,
	CONSTRAINT `user_preferences_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_pref_user` UNIQUE(`user_id`)
);


CREATE TABLE `game_subscriptions` (
	`id` int AUTO_INCREMENT NOT NULL,
	`user_id` varchar(32) NOT NULL DEFAULT 'me',
	`game_server_id` varchar(32) NOT NULL,
	`is_followed` tinyint NOT NULL DEFAULT 1,
	`display_name` varchar(64),
	`sort_order` int NOT NULL DEFAULT 100,
	`notify_level` varchar(16) NOT NULL DEFAULT 'normal',
	`created_at` datetime(3) NOT NULL,
	`updated_at` datetime(3) NOT NULL,
	CONSTRAINT `game_subscriptions_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_follow_user_server` UNIQUE(`user_id`,`game_server_id`)
);


CREATE TABLE `subscriptions` (
	`id` int AUTO_INCREMENT NOT NULL,
	`user_id` varchar(32) NOT NULL DEFAULT 'me',
	`game_server_id` varchar(32) NOT NULL,
	`account_label` varchar(64),
	`plan_name` varchar(64) NOT NULL,
	`plan_type` varchar(16) NOT NULL DEFAULT 'monthly_card',
	`starts_on` date,
	`expires_on` date NOT NULL,
	`stack_rule` varchar(24) NOT NULL DEFAULT 'extend_from_expiry',
	`daily_claim_enabled` tinyint NOT NULL DEFAULT 0,
	`remind_enabled` tinyint NOT NULL DEFAULT 1,
	`remind_days_before` json,
	`channels` json,
	`status` varchar(16) NOT NULL DEFAULT 'active',
	`note` text,
	`created_at` datetime(3) NOT NULL,
	`updated_at` datetime(3) NOT NULL,
	CONSTRAINT `subscriptions_id` PRIMARY KEY(`id`)
);


CREATE TABLE `subscription_renewals` (
	`id` int AUTO_INCREMENT NOT NULL,
	`subscription_id` int NOT NULL,
	`renewed_on` date NOT NULL,
	`days_added` int NOT NULL,
	`expires_before` date,
	`expires_after` date NOT NULL,
	`amount` decimal(10,2),
	`currency` varchar(8),
	`source` varchar(16) NOT NULL DEFAULT 'manual',
	`note` varchar(255),
	`created_at` datetime(3) NOT NULL,
	CONSTRAINT `subscription_renewals_id` PRIMARY KEY(`id`)
);


CREATE TABLE `event_progress` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`user_id` varchar(32) NOT NULL DEFAULT 'me',
	`event_id` bigint unsigned NOT NULL,
	`status` varchar(16) NOT NULL DEFAULT 'not_started',
	`completed_at` datetime(3),
	`reward_claimed_at` datetime(3),
	`note` varchar(512),
	`updated_at` datetime(3) NOT NULL,
	CONSTRAINT `event_progress_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_progress_user_event` UNIQUE(`user_id`,`event_id`)
);


CREATE TABLE `reminder_rules` (
	`id` int AUTO_INCREMENT NOT NULL,
	`user_id` varchar(32) NOT NULL DEFAULT 'me',
	`scope` varchar(16) NOT NULL DEFAULT 'global',
	`game_server_id` varchar(32),
	`subscription_id` int,
	`kind` varchar(32) NOT NULL,
	`offsets_minutes` json NOT NULL,
	`channels` json NOT NULL,
	`min_priority` varchar(16) NOT NULL DEFAULT 'normal',
	`enabled` tinyint NOT NULL DEFAULT 1,
	`updated_at` datetime(3) NOT NULL,
	CONSTRAINT `reminder_rules_id` PRIMARY KEY(`id`)
);


CREATE TABLE `reminder_occurrences` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`user_id` varchar(32) NOT NULL DEFAULT 'me',
	`target_type` varchar(16) NOT NULL,
	`target_id` bigint unsigned NOT NULL,
	`stage_key` varchar(32) NOT NULL,
	`channel` varchar(24) NOT NULL,
	`due_at` datetime(3) NOT NULL,
	`priority` varchar(16) NOT NULL DEFAULT 'normal',
	`status` varchar(16) NOT NULL DEFAULT 'pending',
	`claim_token` varchar(48),
	`claimed_at` datetime(3),
	`claim_expires_at` datetime(3),
	`attempts` int NOT NULL DEFAULT 0,
	`last_error` varchar(512),
	`sent_at` datetime(3),
	`acked_at` datetime(3),
	`created_at` datetime(3) NOT NULL,
	`updated_at` datetime(3) NOT NULL,
	CONSTRAINT `reminder_occurrences_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_occ_target_stage_channel` UNIQUE(`target_type`,`target_id`,`stage_key`,`channel`)
);


CREATE TABLE `notification_log` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`occurrence_id` bigint unsigned NOT NULL,
	`channel` varchar(24) NOT NULL,
	`attempt_no` int NOT NULL DEFAULT 1,
	`result` varchar(16) NOT NULL,
	`provider_msg_id` varchar(128),
	`http_status` int,
	`error` varchar(512),
	`payload` json,
	`attempted_at` datetime(3) NOT NULL,
	CONSTRAINT `notification_log_id` PRIMARY KEY(`id`)
);


CREATE TABLE `sync_runs` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`trigger` varchar(16) NOT NULL DEFAULT 'cron',
	`status` varchar(16) NOT NULL DEFAULT 'running',
	`core_version` varchar(32),
	`started_at` datetime(3) NOT NULL,
	`finished_at` datetime(3),
	`duration_ms` int,
	`servers_total` int NOT NULL DEFAULT 0,
	`ok_count` int NOT NULL DEFAULT 0,
	`nomatch_count` int NOT NULL DEFAULT 0,
	`down_count` int NOT NULL DEFAULT 0,
	`error_summary` json,
	CONSTRAINT `sync_runs_id` PRIMARY KEY(`id`)
);


CREATE TABLE `sync_run_items` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`sync_run_id` bigint unsigned NOT NULL,
	`game_server_id` varchar(32) NOT NULL,
	`side` varchar(8) NOT NULL,
	`status` varchar(16) NOT NULL,
	`items_count` int NOT NULL DEFAULT 0,
	`error` varchar(512),
	`request_count` int NOT NULL DEFAULT 0,
	`duration_ms` int,
	CONSTRAINT `sync_run_items_id` PRIMARY KEY(`id`)
);


CREATE TABLE `source_health` (
	`source_id` varchar(40) NOT NULL,
	`last_ok_at` datetime(3),
	`last_checked_at` datetime(3),
	`last_status` varchar(16) NOT NULL DEFAULT 'unknown',
	`last_error` varchar(512),
	`fail_streak` int NOT NULL DEFAULT 0,
	`nomatch_streak` int NOT NULL DEFAULT 0,
	`updated_at` datetime(3) NOT NULL,
	CONSTRAINT `source_health_source_id` PRIMARY KEY(`source_id`)
);


CREATE TABLE `api_clients` (
	`id` varchar(32) NOT NULL,
	`name` varchar(64) NOT NULL,
	`token_hash` varchar(64) NOT NULL,
	`scopes` json NOT NULL,
	`enabled` tinyint NOT NULL DEFAULT 1,
	`last_used_at` datetime(3),
	`created_at` datetime(3) NOT NULL,
	CONSTRAINT `api_clients_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_client_token` UNIQUE(`token_hash`)
);


ALTER TABLE `game_servers` ADD CONSTRAINT `game_servers_game_id_games_id_fk` FOREIGN KEY (`game_id`) REFERENCES `games`(`id`) ON DELETE no action ON UPDATE no action;

ALTER TABLE `sources` ADD CONSTRAINT `sources_game_server_id_game_servers_id_fk` FOREIGN KEY (`game_server_id`) REFERENCES `game_servers`(`id`) ON DELETE no action ON UPDATE no action;

ALTER TABLE `events` ADD CONSTRAINT `events_game_server_id_game_servers_id_fk` FOREIGN KEY (`game_server_id`) REFERENCES `game_servers`(`id`) ON DELETE no action ON UPDATE no action;

ALTER TABLE `events` ADD CONSTRAINT `events_source_id_sources_id_fk` FOREIGN KEY (`source_id`) REFERENCES `sources`(`id`) ON DELETE no action ON UPDATE no action;

ALTER TABLE `event_changes` ADD CONSTRAINT `event_changes_event_id_events_id_fk` FOREIGN KEY (`event_id`) REFERENCES `events`(`id`) ON DELETE no action ON UPDATE no action;

ALTER TABLE `game_subscriptions` ADD CONSTRAINT `game_subscriptions_game_server_id_game_servers_id_fk` FOREIGN KEY (`game_server_id`) REFERENCES `game_servers`(`id`) ON DELETE no action ON UPDATE no action;

ALTER TABLE `subscriptions` ADD CONSTRAINT `subscriptions_game_server_id_game_servers_id_fk` FOREIGN KEY (`game_server_id`) REFERENCES `game_servers`(`id`) ON DELETE no action ON UPDATE no action;

ALTER TABLE `subscription_renewals` ADD CONSTRAINT `subscription_renewals_subscription_id_subscriptions_id_fk` FOREIGN KEY (`subscription_id`) REFERENCES `subscriptions`(`id`) ON DELETE no action ON UPDATE no action;

ALTER TABLE `event_progress` ADD CONSTRAINT `event_progress_event_id_events_id_fk` FOREIGN KEY (`event_id`) REFERENCES `events`(`id`) ON DELETE no action ON UPDATE no action;

ALTER TABLE `reminder_rules` ADD CONSTRAINT `reminder_rules_game_server_id_game_servers_id_fk` FOREIGN KEY (`game_server_id`) REFERENCES `game_servers`(`id`) ON DELETE no action ON UPDATE no action;

ALTER TABLE `reminder_rules` ADD CONSTRAINT `reminder_rules_subscription_id_subscriptions_id_fk` FOREIGN KEY (`subscription_id`) REFERENCES `subscriptions`(`id`) ON DELETE no action ON UPDATE no action;

ALTER TABLE `notification_log` ADD CONSTRAINT `notification_log_occurrence_id_reminder_occurrences_id_fk` FOREIGN KEY (`occurrence_id`) REFERENCES `reminder_occurrences`(`id`) ON DELETE no action ON UPDATE no action;

ALTER TABLE `sync_run_items` ADD CONSTRAINT `sync_run_items_sync_run_id_sync_runs_id_fk` FOREIGN KEY (`sync_run_id`) REFERENCES `sync_runs`(`id`) ON DELETE no action ON UPDATE no action;

ALTER TABLE `source_health` ADD CONSTRAINT `source_health_source_id_sources_id_fk` FOREIGN KEY (`source_id`) REFERENCES `sources`(`id`) ON DELETE no action ON UPDATE no action;

CREATE INDEX `idx_games_sort` ON `games` (`sort_order`);

CREATE INDEX `idx_event_window` ON `events` (`game_server_id`,`ends_at`);

CREATE INDEX `idx_event_ends` ON `events` (`ends_at`,`status`);

CREATE INDEX `idx_event_title_norm` ON `events` (`game_server_id`,`kind`,`title_norm`);

CREATE INDEX `idx_change_event` ON `event_changes` (`event_id`,`detected_at`);

CREATE INDEX `idx_sub_user_expiry` ON `subscriptions` (`user_id`,`expires_on`);

CREATE INDEX `idx_sub_server` ON `subscriptions` (`game_server_id`);

CREATE INDEX `idx_renewal_sub` ON `subscription_renewals` (`subscription_id`,`renewed_on`);

CREATE INDEX `idx_rule_scope` ON `reminder_rules` (`scope`,`game_server_id`);

CREATE INDEX `idx_occ_due` ON `reminder_occurrences` (`status`,`due_at`);

CREATE INDEX `idx_notify_occ` ON `notification_log` (`occurrence_id`,`attempt_no`);

CREATE INDEX `idx_sync_started` ON `sync_runs` (`started_at`);

CREATE INDEX `idx_sync_item_run` ON `sync_run_items` (`sync_run_id`);

CREATE INDEX `idx_sync_item_server` ON `sync_run_items` (`game_server_id`,`side`);
