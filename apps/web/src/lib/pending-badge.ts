// 导航徽标文案（纯函数，node:test 可直接 import）。

/** 待审计数 → 徽标文案：0 或非法值返回空串（调用方据此不渲染徽标）；超过 99 折叠成 99+。 */
export function pendingBadgeLabel(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '';
  return count > 99 ? '99+' : String(Math.floor(count));
}
