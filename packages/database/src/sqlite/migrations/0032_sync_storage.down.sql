-- 仅回收本迁移独有的 event_changes。sync_runs / sync_run_items / source_health 的
-- 生命周期由 0022_ops_sync 负责（全量回滚按版本倒序先走本迁移、再由 0022 回收），此处不重复 DROP。
DROP INDEX IF EXISTS idx_change_event;
DROP TABLE IF EXISTS event_changes;
