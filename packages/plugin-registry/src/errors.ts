// 插件注册表的类型化错误。
//
// 所有错误都带稳定的 `code`，调用方可以按 code 分支，而不必解析 message。
// 任何校验失败都会在写入注册表之前抛出，保证不落半成品。

export type PluginRegistryErrorCode =
  | 'CONTRACT_VERSION_MISMATCH'
  | 'DUPLICATE_PLUGIN'
  | 'DUPLICATE_SERVER'
  | 'DUPLICATE_SOURCE'
  | 'UNKNOWN_SERVER_REFERENCE'
  | 'INVALID_TIMEZONE'
  | 'UNKNOWN_SERVER'
  | 'INVALID_PLUGIN'
  | 'COLLECTOR_BINDING_MISMATCH';

export interface PluginRegistryErrorDetails {
  [key: string]: unknown;
}

export class PluginRegistryError extends Error {
  readonly code: PluginRegistryErrorCode;
  readonly details: PluginRegistryErrorDetails;

  constructor(code: PluginRegistryErrorCode, message: string, details: PluginRegistryErrorDetails = {}) {
    super(message);
    this.name = 'PluginRegistryError';
    this.code = code;
    this.details = details;
  }
}

/** 契约版本与注册表期望不一致。 */
export class ContractVersionError extends PluginRegistryError {
  constructor(pluginId: string, expected: number, actual: number) {
    super(
      'CONTRACT_VERSION_MISMATCH',
      `插件 "${pluginId}" 的契约版本 ${actual} 与注册表期望的 ${expected} 不一致`,
      { pluginId, expected, actual },
    );
    this.name = 'ContractVersionError';
  }
}

/** plugin id 已存在。 */
export class DuplicatePluginError extends PluginRegistryError {
  constructor(pluginId: string) {
    super('DUPLICATE_PLUGIN', `插件 id 重复：${pluginId}`, { pluginId });
    this.name = 'DuplicatePluginError';
  }
}

/** server id 在本插件内或跨插件重复。 */
export class DuplicateServerError extends PluginRegistryError {
  constructor(serverId: string, pluginId: string, ownerPluginId?: string) {
    const suffix = ownerPluginId ? `，已由插件 "${ownerPluginId}" 注册` : '';
    super('DUPLICATE_SERVER', `server id 重复：${serverId}（插件 ${pluginId}${suffix}）`, {
      serverId,
      pluginId,
      ownerPluginId,
    });
    this.name = 'DuplicateServerError';
  }
}

/** source id 在本插件内或跨插件重复。 */
export class DuplicateSourceError extends PluginRegistryError {
  constructor(pluginId: string, sourceId: string, ownerPluginId?: string) {
    const suffix = ownerPluginId ? `，已由插件 "${ownerPluginId}" 注册` : '';
    super('DUPLICATE_SOURCE', `source id 重复：${sourceId}（插件 ${pluginId}${suffix}）`, {
      pluginId,
      sourceId,
      ownerPluginId,
    });
    this.name = 'DuplicateSourceError';
  }
}

/** source 引用了不存在的 server。 */
export class UnknownServerReferenceError extends PluginRegistryError {
  constructor(pluginId: string, sourceId: string, serverId: string) {
    super(
      'UNKNOWN_SERVER_REFERENCE',
      `来源 "${sourceId}" 引用了不存在的 server "${serverId}"（插件 ${pluginId}）`,
      { pluginId, sourceId, serverId },
    );
    this.name = 'UnknownServerReferenceError';
  }
}

/** server 时区不是可识别的 IANA 名称。 */
export class InvalidTimezoneError extends PluginRegistryError {
  constructor(pluginId: string, serverId: string, timezone: string) {
    super(
      'INVALID_TIMEZONE',
      `server "${serverId}" 的时区 "${timezone}" 不是合法 IANA 时区（插件 ${pluginId}）`,
      { pluginId, serverId, timezone },
    );
    this.name = 'InvalidTimezoneError';
  }
}

/** 采集范围解析时遇到未注册的 server。 */
export class UnknownServerError extends PluginRegistryError {
  constructor(serverId: string) {
    super('UNKNOWN_SERVER', `未知的 server id：${serverId}`, { serverId });
    this.name = 'UnknownServerError';
  }
}

/** 插件结构不合法（缺字段、类型不对、内部 game id 重复等）。 */
export class InvalidPluginError extends PluginRegistryError {
  constructor(pluginId: string, reason: string) {
    super('INVALID_PLUGIN', `插件 ${pluginId || '(unknown)'} 不合法：${reason}`, { pluginId, reason });
    this.name = 'InvalidPluginError';
  }
}
/** 一个采集器声明允许绑定的来源（SDK 元数据；核心装配时校验）。 */
export interface CollectorBindingDescriptor {
  ref: string;
  gameServerId: string;
  side?: 'gacha' | 'event';
}

/**
 * 采集器 ref / 所属区服 / 侧与插件 source 声明不一致（P8 安全边界）。
 * 例如把原神的 gacha 来源绑到声明为「星穹铁道 · event」的 SDK 采集器。
 */
export class CollectorBindingMismatchError extends PluginRegistryError {
  readonly sourceKey: string;
  readonly ref: string;
  readonly expected: { gameServerId: string; side?: 'gacha' | 'event' };
  readonly actual: CollectorBindingDescriptor;
  readonly mismatches: string[];

  constructor(
    sourceKey: string,
    ref: string,
    expected: { gameServerId: string; side?: 'gacha' | 'event' },
    actual: CollectorBindingDescriptor,
    mismatches: string[],
  ) {
    super(
      'COLLECTOR_BINDING_MISMATCH',
      `来源 "${sourceKey}" 的采集器绑定不匹配（${mismatches.join('；')}）`,
      { sourceKey, ref, expected, actual, mismatches },
    );
    this.name = 'CollectorBindingMismatchError';
    this.sourceKey = sourceKey;
    this.ref = ref;
    this.expected = expected;
    this.actual = actual;
    this.mismatches = mismatches;
  }
}
