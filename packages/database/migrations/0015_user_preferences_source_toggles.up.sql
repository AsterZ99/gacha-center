-- 区服来源开关：JSON 对象，key = `${gameServerId}:${side}`，value=false 表示该来源停用。
-- NULL / 非法值 → 仓库读作 {}；PUT 未提供时保留已有值（新记录默认 {}）。
ALTER TABLE `user_preferences`
  ADD COLUMN `source_toggles` JSON NULL;
