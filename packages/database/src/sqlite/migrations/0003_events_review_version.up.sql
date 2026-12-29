-- 对应 MariaDB 0005_review_version：审核乐观并发版本。
ALTER TABLE events ADD COLUMN review_version INTEGER NOT NULL DEFAULT 1;
