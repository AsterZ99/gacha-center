// 采集范围解析：目录登记与采集目标解耦。
// all = 沿用部署的 SYNC_TARGET_IDS（未配置则全部目录）；followed = 服务端已保存关注区服。

export type SyncMode = 'all' | 'followed';

export interface ScopeCatalogEntry {
  gameServerId: string;
  sources: Array<{ sourceKey: string }>;
}

export interface ResolveSyncScopeInput {
  mode: SyncMode;
  followedServerIds: string[];
  /** 部署级 SYNC_TARGET_IDS；undefined = 全部目录 */
  targetIds?: string[];
  catalog: ScopeCatalogEntry[];
  /**
   * 区服来源开关：key 为 `sourceKey`（`${gameServerId}:${side}`），value=false 表示该来源停用。
   * 缺省（不出现）视为启用；只影响采集执行，不删除历史数据。
   */
  sourceToggles?: Record<string, boolean>;
}

export interface SyncScope {
  mode: SyncMode;
  /** undefined = 全部目录；[] = 本轮跳过（followed 为空） */
  targetIds?: string[];
  sourceKeys: string[];
  /** 本轮被来源开关关闭的来源（`sourceKey`）；不含在 `sourceKeys` 中。 */
  disabledSourceKeys: string[];
  followedCount: number;
  skipped: boolean;
}

export function resolveSyncScope(input: ResolveSyncScopeInput): SyncScope {
  const catalogIds = new Set(input.catalog.map((entry) => entry.gameServerId));
  const followedCount = new Set(input.followedServerIds).size;
  let targetIds: string[] | undefined;
  if (input.mode === 'followed') {
    targetIds = [...new Set(input.followedServerIds)].filter((id) => catalogIds.has(id));
  } else if (input.targetIds !== undefined) {
    targetIds = [...new Set(input.targetIds)].filter((id) => catalogIds.has(id));
  }
  const entries = targetIds === undefined
    ? input.catalog
    : input.catalog.filter((entry) => targetIds!.includes(entry.gameServerId));
  const toggles = input.sourceToggles ?? {};
  const scopedSourceKeys = [...new Set(entries.flatMap((entry) => entry.sources.map((source) => source.sourceKey)))];
  const disabledSourceKeys = scopedSourceKeys.filter((key) => toggles[key] === false);
  const sourceKeys = scopedSourceKeys.filter((key) => toggles[key] !== false);
  return {
    mode: input.mode,
    ...(targetIds === undefined ? {} : { targetIds }),
    sourceKeys,
    disabledSourceKeys,
    followedCount,
    skipped: input.mode === 'followed' && (targetIds?.length ?? 0) === 0,
  };
}
