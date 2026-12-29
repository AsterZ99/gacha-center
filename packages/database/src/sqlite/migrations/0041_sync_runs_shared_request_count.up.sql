-- 对应 MariaDB 0016_sync_runs_shared_request_count：整区服共享请求数（运行级）。
-- 语义：sync_runs.shared_request_count = 该 run 所有 entry 的整区服采集器 attempts 增量之和。
ALTER TABLE sync_runs ADD COLUMN shared_request_count INTEGER NOT NULL DEFAULT 0;
