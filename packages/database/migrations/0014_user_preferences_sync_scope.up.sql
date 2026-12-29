-- 采集范围：all=沿用现有采集目标（默认）；followed=只采集服务端已保存的关注区服。
ALTER TABLE `user_preferences`
  ADD COLUMN `sync_scope` varchar(16) NOT NULL DEFAULT 'all';
