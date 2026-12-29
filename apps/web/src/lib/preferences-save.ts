// 保存响应回填策略：旧响应不能覆盖用户最新选择。
export type SyncScope = 'all' | 'followed';

export function syncScopeAfterSaved(
  current: SyncScope,
  saved: SyncScope | undefined,
  isLatestResponse: boolean,
): SyncScope {
  if (!isLatestResponse) return current;
  return saved === 'followed' ? 'followed' : 'all';
}

export interface RemoteApplyGuard {
  readSaveSeq: number;
  currentSaveSeq: number;
  readSeq: number;
  currentReadSeq: number;
  pendingSync: boolean;
}

/** 读取期间发生过保存/更新的旧响应不能回填，避免覆盖刚保存的关注设置。 */
export function canApplyRemotePreferences(g: RemoteApplyGuard): boolean {
  return g.readSeq === g.currentReadSeq
    && g.readSaveSeq === g.currentSaveSeq
    && !g.pendingSync;
}
