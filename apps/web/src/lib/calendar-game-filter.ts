// 日历“游戏第一层筛选”的纯逻辑：点击游戏 = 全选该游戏启用区服；再次点击 = 取消。
export function toggleGameServerSelection(selected: readonly string[], serverIds: readonly string[]): string[] {
  const set = new Set(selected);
  const all = serverIds.length > 0 && serverIds.every((id) => set.has(id));
  for (const id of serverIds) {
    if (all) set.delete(id);
    else set.add(id);
  }
  return [...set];
}
