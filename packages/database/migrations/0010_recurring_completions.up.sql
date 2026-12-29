CREATE TABLE `recurring_task_completions` (
  `id` bigint unsigned AUTO_INCREMENT NOT NULL,
  `user_id` varchar(32) NOT NULL DEFAULT 'me',
  `task_id` varchar(64) NOT NULL,
  `period_start` datetime(3) NOT NULL,
  `completed_at` datetime(3) NOT NULL,
  `created_at` datetime(3) NOT NULL,
  `updated_at` datetime(3) NOT NULL,
  CONSTRAINT `recurring_task_completions_id` PRIMARY KEY(`id`),
  CONSTRAINT `uq_recurring_completion` UNIQUE(`user_id`,`task_id`,`period_start`),
  INDEX `idx_recurring_completion_user` (`user_id`,`task_id`)
);
