-- 0031_idempotency（对应 MariaDB 0001_idempotency）。
--
-- 写接口幂等：同 key 同 payload 24h 内复放第一次结果；同 key 异 payload → 409。
-- status_code 状态机：0=占位执行中，>0=已完成（response_json 为第一次结果），<0=结果未知。
-- 方言差异：`key` 在 MariaDB 是关键字（反引号），SQLite 用双引号；response_json 由 JSON 列 → TEXT。
CREATE TABLE IF NOT EXISTS idempotency_keys (
  "key" TEXT NOT NULL PRIMARY KEY,
  request_hash TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_idem_expires ON idempotency_keys (expires_at);
