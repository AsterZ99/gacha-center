-- Gacha Center — 0001_idempotency（M2；手写迁移，破坏性变更单独评审）
-- 写接口幂等：同 key 同 payload 24h 内复放第一次结果；同 key 异 payload → 409。
CREATE TABLE `idempotency_keys` (
	`key` varchar(191) NOT NULL,
	`request_hash` varchar(64) NOT NULL,
	`status_code` int NOT NULL,
	`response_json` json NOT NULL,
	`created_at` datetime(3) NOT NULL,
	`expires_at` datetime(3) NOT NULL,
	CONSTRAINT `idempotency_keys_key` PRIMARY KEY (`key`)
);

CREATE INDEX `idx_idem_expires` ON `idempotency_keys` (`expires_at`);
