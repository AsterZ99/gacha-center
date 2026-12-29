-- 整区服共享请求数（运行级）：一轮 sync_run 内所有 entry 的整区服采集器 transport attempts 增量之和。
-- 逐侧 request_count 仍只记该侧自己的（单侧 override）请求数；整区服服务的侧记 0。
ALTER TABLE `sync_runs`
  ADD COLUMN `shared_request_count` INT NOT NULL DEFAULT 0;
