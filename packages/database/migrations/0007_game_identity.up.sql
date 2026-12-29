-- 内置游戏视觉身份（本地图标 + 品牌色）。仅填空值，不覆盖人工/自定义配置。
UPDATE `games` SET `icon_url` = '/game-icons/genshin.png', `color` = '#4f7ea8' WHERE `id` = 'genshin' AND `icon_url` IS NULL;
UPDATE `games` SET `icon_url` = '/game-icons/hsr.png',      `color` = '#7b61d9' WHERE `id` = 'hsr'     AND `icon_url` IS NULL;
UPDATE `games` SET `icon_url` = '/game-icons/zzz.png',      `color` = '#e8a53a' WHERE `id` = 'zzz'     AND `icon_url` IS NULL;
UPDATE `games` SET `icon_url` = '/game-icons/ba.png',       `color` = '#48b9e8' WHERE `id` = 'ba'      AND `icon_url` IS NULL;
UPDATE `games` SET `icon_url` = '/game-icons/hl.png',       `color` = '#3f5fae' WHERE `id` = 'hl'      AND `icon_url` IS NULL;
UPDATE `games` SET `icon_url` = '/game-icons/wuwa.png',     `color` = '#4b7f8f' WHERE `id` = 'wuwa'    AND `icon_url` IS NULL;
UPDATE `games` SET `icon_url` = '/game-icons/nte.png',      `color` = '#b65bc9' WHERE `id` = 'nte'     AND `icon_url` IS NULL;
