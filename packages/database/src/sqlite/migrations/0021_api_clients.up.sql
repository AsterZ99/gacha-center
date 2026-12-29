-- API 客户端（对应 MariaDB 0000_init 的 api_clients）。
-- 只存 token 的 sha256（token_hash），明文只在创建时返回一次（docs/api.md §5 / ADR-007）。
-- 方言差异：scopes 原 json → TEXT（JSON 数组字符串）；enabled 原 tinyint → INTEGER(0/1)；
-- 时刻列（last_used_at / created_at）存 UTC ISO8601 文本。

CREATE TABLE IF NOT EXISTS api_clients (
  id TEXT NOT NULL PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  scopes TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_client_token ON api_clients (token_hash);
