-- 0012 在 MariaDB 上曾回填出带 .000 的 DECIMAL 字符串；统一为无小数毫秒键。
UPDATE `recurring_task_completions`
   SET `period_key` = CAST(CAST(`period_key` AS DECIMAL(20,0)) AS CHAR)
 WHERE `period_key` LIKE '%.%';
