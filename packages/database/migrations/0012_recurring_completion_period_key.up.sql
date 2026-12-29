ALTER TABLE `recurring_task_completions`
  ADD COLUMN `period_key` varchar(24) NOT NULL DEFAULT '' AFTER `period_start`;

UPDATE `recurring_task_completions`
   SET `period_key` = CAST(UNIX_TIMESTAMP(`period_start`) * 1000 AS CHAR)
 WHERE `period_key` = '';
