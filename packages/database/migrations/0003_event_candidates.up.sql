-- Agent 提交的候选排期（M5）：不直接改 events；人工核对后才进入正式排期。
-- 与 events 分离，避免 Agent 写入污染公开数据；content_hash 防重复提交。
CREATE TABLE `event_candidates` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `game_server_id` VARCHAR(32) NOT NULL,
  `kind` VARCHAR(16) NOT NULL,
  `title` VARCHAR(255) NOT NULL,
  `subtitle` VARCHAR(255) NULL,
  `starts_at` DATETIME(3) NULL,
  `ends_at` DATETIME(3) NULL,
  `starts_confidence` VARCHAR(16) NOT NULL DEFAULT 'unknown',
  `ends_confidence` VARCHAR(16) NOT NULL DEFAULT 'unknown',
  `source_url` VARCHAR(1024) NOT NULL,
  `source_label` VARCHAR(64) NOT NULL,
  `source_trust` VARCHAR(16) NOT NULL DEFAULT 'community',
  `evidence` TEXT NULL,
  `status` VARCHAR(16) NOT NULL DEFAULT 'pending',
  `target_event_id` BIGINT UNSIGNED NULL,
  `review_note` VARCHAR(512) NULL,
  `created_by_client` VARCHAR(32) NULL,
  `content_hash` CHAR(40) NOT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_candidate_hash` (`content_hash`),
  KEY `idx_candidate_status` (`status`, `created_at`),
  KEY `idx_candidate_server` (`game_server_id`),
  -- 不对 game_servers 建 FK：候选表可能跨不同 collation 的库恢复；区服存在性由仓库层校验。
  CONSTRAINT `fk_candidate_event` FOREIGN KEY (`target_event_id`) REFERENCES `events` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
