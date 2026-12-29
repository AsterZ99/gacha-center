// 游戏关注偏好（M3.4 后续）：跨设备持久化接口契约。
import { z } from 'zod';
import { rfc3339Schema } from './base.ts';

export const gamePreferencesDtoSchema = z.object({
  /** 关注的区服 ID（game_servers.id） */
  followedServerIds: z.array(z.string().min(1)).max(200),
  /** 采集范围：all=沿用部署采集目标；followed=仅服务端已保存的关注区服 */
  syncScope: z.enum(['all', 'followed']),
  /** 是否显示外服（仅影响展示；排期仍按区服过滤） */
  showForeignServers: z.boolean(),
  /** 是否已完成首次引导（false = 服务端尚无完成记录） */
  onboardingDone: z.boolean(),
  /** 服务端偏好最后更新时间；从未保存过 = null */
  updatedAt: rfc3339Schema.nullable(),
  /** 服务端版本（毫秒时间戳）；PUT 乐观并发校验用；从未保存过 = null */
  version: z.number().int().nullable(),
  /**
   * 区服来源开关：key 为 `sourceKey`（`${gameServerId}:${side}`），value=false 表示该来源停用。
   * 缺省（不出现）视为启用；只影响采集执行，不删除历史数据。
   */
  sourceToggles: z.record(z.string(), z.boolean()),
});
export type GamePreferencesDto = z.infer<typeof gamePreferencesDtoSchema>;

export const gamePreferencesPutSchema = z.object({
  followedServerIds: z.array(z.string().min(1)).max(200),
  syncScope: z.enum(['all', 'followed']).optional(),
  showForeignServers: z.boolean(),
  /** 省略视为已完成（任何主动保存都应结束引导） */
  onboardingDone: z.boolean().optional(),
  /** GET 返回的 version；null = 首次写入；服务端用它做乐观并发校验 */
  expectedVersion: z.number().int().nullable().optional(),
  /** 区服来源开关；省略 = 保持服务端已有值（新记录默认空对象） */
  sourceToggles: z.record(z.string(), z.boolean()).optional(),
});
export type GamePreferencesPut = z.infer<typeof gamePreferencesPutSchema>;
