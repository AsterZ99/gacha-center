// 版本化的游戏插件契约（P1；P8 起由 @gacha-center/plugin-sdk 作为唯一真源）。
//
// 本文件只做**声明层**：定义插件可以声明的游戏、区服、来源、周期任务、月卡预设与主题。
// 不触达数据库、不启动服务端、不发起网络请求，也不包含任何采集实现。
//
// 依据：docs/decisions.md ADR-020（游戏支持通过插件提供；日期级记录不得进入精确时刻提醒）、
//      docs/self-hosting-plan.md P1（插件声明游戏/区服/时区/来源/配置定义）。
/** 插件契约版本。破坏性字段变更时递增；注册表只接受恰好等于该值的插件。 */
export const PLUGIN_CONTRACT_VERSION = 1;
/**
 * 用 Intl 探测 IANA 时区是否可识别。
 * 只接受 IANA 名称（如 Asia/Shanghai、Asia/Tokyo、UTC），拒绝 `Asia/Shanghai+8` 这类偏移串。
 */
export function isIanaTimezone(timezone) {
    if (typeof timezone !== 'string' || timezone.trim() === '')
        return false;
    try {
        // 无法识别的时区会让 DateTimeFormat 抛 RangeError。
        new Intl.DateTimeFormat('en-US', { timeZone: timezone });
        return true;
    }
    catch {
        return false;
    }
}
