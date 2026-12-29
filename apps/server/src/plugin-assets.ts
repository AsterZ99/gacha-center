// P9：从官方插件包读取主题资源（图标/插画），避免把资源复制回核心仓库。
import { readFileSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, extname, join, normalize, sep } from 'node:path';
import type { OfficialPluginPackage } from './plugin-modules.ts';

const require = createRequire(import.meta.url);
const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
};

export interface ResolvedPluginAsset {
  body: Buffer;
  contentType: string;
  /** 本机素材不应被共享缓存。 */
  localOverride?: true;
}

export type PluginAssetResolver = (pluginId: string, assetPath: string) => Promise<ResolvedPluginAsset | null>;

/** 本机素材只覆盖已存在的包内 PNG/JPEG，避免额外开放数据目录中的任意文件。 */
async function localImage(overrideDir: string, pluginId: string, assetPath: string, contentType: string): Promise<Buffer | null> {
  if (!/^(?:game-icons|game-themes)\/[^/]+\.(?:png|jpe?g)$/i.test(assetPath)) return null;
  try {
    const root = await realpath(overrideDir);
    const target = await realpath(join(root, pluginId, assetPath));
    if (!target.startsWith(`${root}${sep}`)) return null;
    const body = await readFile(target);
    if (contentType === 'image/png' && body.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return body;
    if (contentType === 'image/jpeg' && body.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return body;
  } catch {
    // 用户没有本机覆盖或文件不可读时，继续使用随包分发的主题资源。
  }
  return null;
}

/** 解析已安装官方插件包里的 assets；可选本机覆盖目录保存在独立持久卷。 */
export function createPluginAssetResolver(packages: readonly OfficialPluginPackage[], overrideDir?: string): PluginAssetResolver {
  const roots = new Map<string, string>();
  for (const pkg of packages) {
    try {
      const pkgJsonPath = require.resolve(`${pkg.packageName}/package.json`);
      const meta = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as { gachaCenter?: { assetsDir?: string } };
      const assetsDir = meta.gachaCenter?.assetsDir ?? 'assets';
      roots.set(pkg.pluginId, join(dirname(pkgJsonPath), assetsDir));
    } catch {
      // 某个插件包未安装时仅该插件资源不可用；插件注册本身会由包导入失败在启动时暴露。
    }
  }
  return async (pluginId, assetPath) => {
    const root = roots.get(pluginId);
    if (!root) return null;
    const target = normalize(join(root, assetPath));
    if (target !== root && !target.startsWith(`${root}${sep}`)) return null;
    try {
      const body = await readFile(target);
      const contentType = MIME[extname(target).toLowerCase()] ?? 'application/octet-stream';
      const local = overrideDir ? await localImage(overrideDir, pluginId, assetPath, contentType) : null;
      return local ? { body: local, contentType, localOverride: true } : { body, contentType };
    } catch {
      return null;
    }
  };
}
