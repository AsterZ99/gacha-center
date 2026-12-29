-- 先删子表（续费台账）再删父表，避免外键阻塞。
DROP TABLE IF EXISTS subscription_renewals;
DROP TABLE IF EXISTS subscriptions;
