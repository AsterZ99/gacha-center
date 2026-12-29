// CLI 限流目标解析：支持 `--ids hsr,zzz` 与 `--ids=hsr,zzz`；
// 显式提供但为空必须报错，只有完全未提供才返回 undefined（= 全量）。
export function parseIdsArg(argv: string[]): string[] | undefined {
  const eqArg = argv.find((arg) => arg.startsWith('--ids='));
  const flagIndex = argv.indexOf('--ids');
  if (eqArg === undefined && flagIndex < 0) return undefined;
  let raw = '';
  if (eqArg !== undefined) raw = eqArg.slice('--ids='.length);
  else {
    const next = argv[flagIndex + 1];
    raw = next === undefined || next.startsWith('--') ? '' : next;
  }
  const ids = raw.split(',').map((item) => item.trim()).filter(Boolean);
  if (ids.length === 0) throw new Error('--ids 已提供但为空；请填至少一个区服 id，或不传该参数同步全量');
  return ids;
}

/** 通用 `--name value` / `--name=value` 参数读取。 */
export function readArg(argv: string[], name: string, fallback = ''): string {
  const prefix = `--${name}=`;
  const equal = argv.find((arg) => arg.startsWith(prefix));
  if (equal !== undefined) return equal.slice(prefix.length);
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const next = argv[i + 1];
  return next === undefined || next.startsWith('--') ? fallback : next;
}
