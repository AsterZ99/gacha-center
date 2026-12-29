// P5：周期任务与月卡规则插件化。
//
// 职责：把插件声明层（`RecurringTaskPreset.rule` / `MonthlyCardPreset.default*`）转成
// **平台可计算**的周期任务与默认配置。平台负责按规则计算 currentResetAt / nextResetAt、
// 保存个人完成状态并物化提醒；插件只提供规则和默认值。
//
// P10：旧的静态 `CORE_RECURRING_TASK_PRESETS`（原 `RECURRING_TASKS` 迁移副本）已删除；
// 周期任务现由各官方插件包在 `plugin.recurringTasks` 声明，本文件只负责把声明转成平台可计算任务。
import type { MonthlyCardPreset, RecurringRule, RecurringTaskTrust } from './contract.ts';
import type { PluginRegistry } from './registry.ts';

/** `recurringTasksFromRegistry` 的返回条目：与 `@gacha-center/shared` 的 `RecurringTask` 结构兼容。 */
export interface RecurringTaskFromRegistry {
  id: string;
  gameServerId: string;
  title: string;
  subtitle: string;
  cadence: RecurringRule;
  trust: RecurringTaskTrust;
  sourceUrl?: string;
  note?: string;
  /** 插件 `RecurringTaskPreset.reminderOffsetsMinutes` 原样带出（缺省 = 用全局 event_end 规则）。 */
  reminderOffsetsMinutes?: number[];
}

/** 周期任务规则解析失败（重复 id / 无法确定区服 / 区服不属于插件）。 */
export type RecurringRuleErrorCode =
  | 'DUPLICATE_RECURRING_TASK_ID'
  | 'MISSING_GAME_SERVER_ID'
  | 'UNKNOWN_GAME_SERVER_ID';

export class RecurringRuleError extends Error {
  readonly code: RecurringRuleErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: RecurringRuleErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'RecurringRuleError';
    this.code = code;
    this.details = details;
  }
}

/**
 * 从注册表导出平台可计算的周期任务（`RecurringTask[]` 结构兼容）。
 *
 * - 只导出带 `rule` 的声明；旧的无 `rule` 声明（只有 cadence / schedule）被跳过。
 * - `gameServerId` = preset.gameServerId ?? 插件仅有一个 server 时取它；否则抛错。
 * - 返回按 id 排序（稳定、确定）。
 */
export function recurringTasksFromRegistry(registry: PluginRegistry): RecurringTaskFromRegistry[] {
  const out: RecurringTaskFromRegistry[] = [];
  const seen = new Set<string>();

  for (const plugin of registry.listPlugins()) {
    const serverIds = new Set(plugin.servers.map((server) => server.id));
    for (const preset of plugin.recurringTasks ?? []) {
      if (!preset.rule) continue; // legacy 声明：无平台可计算规则，跳过。
      const label = `${plugin.id}/${preset.id}`;

      let gameServerId = preset.gameServerId;
      if (gameServerId === undefined || gameServerId === '') {
        if (plugin.servers.length !== 1) {
          throw new RecurringRuleError(
            'MISSING_GAME_SERVER_ID',
            `周期任务 ${label} 未声明 gameServerId，插件 ${plugin.id} 有 ${plugin.servers.length} 个 server 无法唯一推断`,
            { pluginId: plugin.id, taskId: preset.id },
          );
        }
        gameServerId = plugin.servers[0].id;
      }
      if (!serverIds.has(gameServerId)) {
        throw new RecurringRuleError(
          'UNKNOWN_GAME_SERVER_ID',
          `周期任务 ${label} 的 gameServerId "${gameServerId}" 不属于插件 ${plugin.id} 的 servers`,
          { pluginId: plugin.id, taskId: preset.id, gameServerId },
        );
      }
      if (seen.has(preset.id)) {
        throw new RecurringRuleError(
          'DUPLICATE_RECURRING_TASK_ID',
          `周期任务 id 重复：${preset.id}`,
          { taskId: preset.id, pluginId: plugin.id },
        );
      }
      seen.add(preset.id);

      const task: RecurringTaskFromRegistry = {
        id: preset.id,
        gameServerId,
        title: preset.label,
        subtitle: preset.subtitle ?? '',
        cadence: preset.rule,
        trust: preset.trust ?? 'community',
      };
      if (preset.sourceUrl !== undefined) task.sourceUrl = preset.sourceUrl;
      if (preset.note !== undefined) task.note = preset.note;
      if (preset.reminderOffsetsMinutes !== undefined) task.reminderOffsetsMinutes = preset.reminderOffsetsMinutes;
      out.push(task);
    }
  }

  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * 月卡默认预设：找到拥有该 server 的插件，取 `monthlyCards?.[0] ?? null`。
 * 没注册该 server / 插件没声明月卡 → null（平台完全走原默认）。
 */
export function monthlyCardDefaultsFromRegistry(
  registry: PluginRegistry,
  gameServerId: string,
): MonthlyCardPreset | null {
  const server = registry.getServer(gameServerId);
  if (!server) return null;
  const plugin = registry.getPlugin(server.pluginId);
  if (!plugin) return null;
  return plugin.monthlyCards?.[0] ?? null;
}
