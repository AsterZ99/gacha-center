// 版本化的游戏插件契约（P1；P8 起由 @gacha-center/plugin-sdk 作为唯一真源）。
//
// 本文件只做**声明层**：定义插件可以声明的游戏、区服、来源、周期任务、月卡预设与主题。
// 不触达数据库、不启动服务端、不发起网络请求，也不包含任何采集实现。
//
// 依据：docs/decisions.md ADR-020（游戏支持通过插件提供；日期级记录不得进入精确时刻提醒）、
//      docs/self-hosting-plan.md P1（插件声明游戏/区服/时区/来源/配置定义）。

/** 插件契约版本。破坏性字段变更时递增；注册表只接受恰好等于该值的插件。 */
export const PLUGIN_CONTRACT_VERSION = 1 as const;

export type PluginContractVersion = typeof PLUGIN_CONTRACT_VERSION;

/** 游戏本体（对应 games 表；不含区服）。 */
export interface GameDescriptor {
  id: string;
  title: string;
  /** 可检索别名（中英文、俗称等）。 */
  aliases?: string[];
}

/** 区服（对应 game_servers 表；关注 / 排期 / 提醒全部按此维度，ADR-003）。 */
export interface ServerDescriptor {
  /** = game_server_id（core 条目 id，如 hsr / hl / ba-cn）。 */
  id: string;
  gameId: string;
  /** 区服展示名（国服 / 日服 / 国际服 …）。 */
  regionLabel: string;
  /** 游戏本地时区，必须是 IANA 名称；DB 存 UTC，展示按它换算。 */
  timezone: string;
}

/**
 * 来源类型。
 * - official：游戏官方公告 / 官方 API
 * - community：社区站点（非 Wiki）
 * - gacha：卡池 / 限时建造类来源
 * - wiki：社区 Wiki（内容由玩家维护）
 */
export type SourceKind = 'official' | 'community' | 'gacha' | 'wiki';

/**
 * 来源可信度，写入 sources.trust。
 *
 * 契约层要求：社区 / Wiki / 第三方 / 手填**一律不得**标为 `official`（AGENTS §3.3）。
 * 这里在规定的 `official` / `community` 之外保留 `third_party` / `manual`，
 * 目的是让兼容插件能**逐字保留**现有 CatalogSource.trust，不产生可信度漂移。
 */
export type SourceTrust = 'official' | 'community' | 'third_party' | 'manual';

/** 采集来源。`id` 建议沿用 `${gameServerId}:${side}` 的 sourceKey 约定。 */
export interface SourceDescriptor {
  id: string;
  serverId: string;
  kind: SourceKind;
  trust: SourceTrust;
  label: string;
  url?: string;
  /**
   * 仅日期精度：来源只给日期范围，端点具体时刻未知。
   * 此类记录只展示日期，排除出具体时刻提醒与小时倒计时（ADR-020）。
   */
  dateOnly?: boolean;
  /**
   * 来源级采集器：该来源由哪个采集实现负责（P4 统一执行入口按它装配）。
   * 未声明时回退到 `GamePlugin.collector`，再回退为 core（`gacha-calendar-core`）。
   */
  collector?: PluginCollector;
}

/** 周期任务重置节奏。 */
export type RecurringCadence = 'daily' | 'weekly' | 'monthly' | 'custom';

/**
 * 平台可计算的周期规则（P5）。
 * 与 `@gacha-center/shared` 的 `RecurringCadence` 同构：平台据此按 04:00（Asia/Shanghai）
 * 边界计算 currentResetAt / nextResetAt。没有 `rule` 的旧 `cadence` / `schedule` 声明
 * 只做展示，不进入平台任务（`recurringTasksFromRegistry` 会跳过）。
 */
export type RecurringRule =
  | { kind: 'daily' }
  | { kind: 'weekly'; weekday: number } // 0=周日, 1=周一 … 6=周六
  | { kind: 'semimonthly'; days: [number, number] }
  | { kind: 'interval'; days: number; anchor: string };

/** 周期任务的可信度（与 shared RecurringTask.trust 对齐）。 */
export type RecurringTaskTrust = 'official' | 'community' | 'manual';

/** 周期任务预设（如周本、深渊、日常）。仅声明，实际进度由平台保存。 */
export interface RecurringTaskPreset {
  id: string;
  label: string;
  cadence: RecurringCadence;
  /** 可选 cron / 规则表达式，由平台解释；不约定执行实现。 */
  schedule?: string;
  /** 相对重置时刻的提醒偏移（分钟），可多个。 */
  reminderOffsetsMinutes?: number[];
  description?: string;
  /** 平台可计算的周期规则（P5）；缺失时该声明不会进入平台周期任务。 */
  rule?: RecurringRule;
  /** 该周期任务所属区服；缺省时仅当插件只有一个 server 才可推断。 */
  gameServerId?: string;
  /** 展示副标题（`RecurringTask.subtitle`）。 */
  subtitle?: string;
  /** 可信度；缺省 `community`。 */
  trust?: RecurringTaskTrust;
  /** 备注（`RecurringTask.note`）。 */
  note?: string;
  /** 来源链接（`RecurringTask.sourceUrl`）。 */
  sourceUrl?: string;
}

/** 月卡预设（如 30 天月卡）。订阅与完成记录由平台保存，插件只声明默认值。 */
export interface MonthlyCardPreset {
  id: string;
  label: string;
  /** 单个周期时长（天）。 */
  durationDays: number;
  /** 到期前多少天开始提醒续费。 */
  renewBeforeDays?: number;
  description?: string;
  /** 新建月卡未给 `stackRule` 时的默认值（P5）。 */
  defaultStackRule?: 'stack' | 'extend_from_expiry' | 'extend_from_today' | 'reset';
  /** 新建月卡未给 `remindDaysBefore` 时的默认值（P5）。 */
  defaultRemindDaysBefore?: number[];
}

/** 背景裁切区域；坐标为源图归一化坐标（0–1）。 */
export interface CropRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 页面主题：插件可给默认外观，用户可覆盖（P3）。 */
export interface ThemeDescriptor {
  backgroundUrl?: string;
  iconUrl?: string;
  brandColor?: string;
  crop?: CropRegion;
}

/** 配置字段类型。平台据此生成控件：布尔开关 / 下拉选择 / 文本输入。 */
export type PluginConfigFieldType = 'boolean' | 'select' | 'text';

/** 下拉选项（仅 `type: 'select'` 使用）。 */
export interface PluginConfigOption {
  value: string;
  label: string;
}

/**
 * 插件声明的一个配置字段（P3）。平台只根据声明生成设置控件，不内置任何具体字段；
 * 用户在本机的开关 / 覆盖偏好保存在 localStorage（服务端采集的按来源停用属于后续增强）。
 */
export interface PluginConfigField {
  /** 字段唯一 id（稳定；建议带命名空间，如 `source:hl:gacha`）。 */
  id: string;
  label: string;
  type: PluginConfigFieldType;
  /** 仅 `select` 使用；`boolean` / `text` 忽略。 */
  options?: PluginConfigOption[];
  /** 默认值；`boolean` 字段为布尔，`select` / `text` 字段为字符串。 */
  defaultValue?: string | boolean;
  description?: string;
}

/** 采集器种类：core 由兼容适配器驱动，custom 由包内自定义实现驱动。 */
export type CollectorKind = 'core' | 'custom';

export interface PluginCollector {
  kind: CollectorKind;
  /** 采集实现引用（core 版本或自定义适配器名），供平台排障与后续 P2/P3 接线。 */
  ref?: string;
}

/**
 * 一个游戏插件。`games` / `servers` / `sources` 为一个逻辑单元：
 * 注册时整体校验，任何一条不合法都不落库。
 */
export interface GamePlugin {
  id: string;
  contractVersion: number;
  games: GameDescriptor[];
  servers: ServerDescriptor[];
  sources: SourceDescriptor[];
  /** 平台据此生成设置控件（P3）；声明层只描述字段，不执行。 */
  config?: PluginConfigField[];
  recurringTasks?: RecurringTaskPreset[];
  monthlyCards?: MonthlyCardPreset[];
  theme?: ThemeDescriptor;
  /**
   * 插件级采集器（兼容字段）：来源未声明 `SourceDescriptor.collector` 时的默认回退。
   * 来源级声明优先；混合来源的插件（如 wuwa / hl）以来源级 `collector` 为准。
   */
  collector?: PluginCollector;
}

/**
 * 用 Intl 探测 IANA 时区是否可识别。
 * 只接受 IANA 名称（如 Asia/Shanghai、Asia/Tokyo、UTC），拒绝 `Asia/Shanghai+8` 这类偏移串。
 */
export function isIanaTimezone(timezone: string): boolean {
  if (typeof timezone !== 'string' || timezone.trim() === '') return false;
  try {
    // 无法识别的时区会让 DateTimeFormat 抛 RangeError。
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}
