// P9：插件包主题资源路由（public）与解析安全。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.ts';
import { createPluginAssetResolver } from '../src/plugin-assets.ts';
import { OFFICIAL_PLUGIN_MODULES, OFFICIAL_PLUGIN_PACKAGES } from '../src/plugin-modules.ts';

describe('P9 插件包主题资源', () => {
  const resolve = createPluginAssetResolver(OFFICIAL_PLUGIN_PACKAGES);

  it('从插件包 assets 读取 icon / illustration，内容类型正确', async () => {
    const icon = await resolve('genshin', 'game-icons/genshin.png');
    const bg = await resolve('wuwa', 'game-themes/wuwa.jpg');
    assert.ok(icon);
    assert.equal(icon.contentType, 'image/png');
    assert.deepEqual([...icon.body.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    assert.ok(bg);
    assert.equal(bg.contentType, 'image/jpeg');
    assert.deepEqual([...bg.body.subarray(0, 3)], [0xff, 0xd8, 0xff]);
  });

  it('路径穿越 / 未知插件返回 null', async () => {
    assert.equal(await resolve('genshin', '../package.json'), null);
    assert.equal(await resolve('genshin', '../../package.json'), null);
    assert.equal(await resolve('missing', 'game-icons/genshin.png'), null);
  });

  it('本机素材覆盖同名包内图片，缺失或非法文件回退，禁止读取额外文件和目录外链接', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'gc-local-assets-'));
    try {
      const localRoot = join(directory, 'plugin-assets');
      const icons = join(localRoot, 'genshin', 'game-icons');
      await mkdir(icons, { recursive: true });
      const assetPath = 'game-icons/genshin.png';
      const target = join(icons, 'genshin.png');
      const local = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWZkAAAAASUVORK5CYII=', 'base64');
      const packaged = await resolve('genshin', assetPath);
      const withLocal = createPluginAssetResolver(OFFICIAL_PLUGIN_PACKAGES, localRoot);
      assert.deepEqual(await withLocal('genshin', assetPath), packaged);
      await writeFile(target, local);
      assert.deepEqual(await withLocal('genshin', assetPath), { body: local, contentType: 'image/png', localOverride: true });
      const app = createApp({ pluginAssets: withLocal });
      try {
        const response = await app.inject({ method: 'GET', url: `/api/v1/plugin-assets/genshin/${assetPath}` });
        assert.equal(response.statusCode, 200);
        assert.equal(response.headers['cache-control'], 'private, no-cache');
        assert.deepEqual(response.rawPayload, local);
      } finally {
        await app.close();
      }
      await writeFile(join(icons, 'extra.png'), local);
      assert.equal(await withLocal('genshin', 'game-icons/extra.png'), null);
      await writeFile(target, 'not an image');
      assert.deepEqual(await withLocal('genshin', assetPath), packaged);
      await rm(target);
      const outside = join(directory, 'outside.png');
      await writeFile(outside, local);
      await symlink(outside, target);
      assert.deepEqual(await withLocal('genshin', assetPath), packaged);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('GET /api/v1/plugin-assets/... 是 public，无需 auth；缺失返回 404', async () => {
    const app = createApp({ pluginAssets: resolve });
    try {
      const ok = await app.inject({ method: 'GET', url: '/api/v1/plugin-assets/genshin/game-icons/genshin.png' });
      assert.equal(ok.statusCode, 200);
      assert.equal(ok.headers['content-type'], 'image/png');
      assert.deepEqual([...ok.rawPayload.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
      const missing = await app.inject({ method: 'GET', url: '/api/v1/plugin-assets/genshin/game-icons/nope.png' });
      assert.equal(missing.statusCode, 404);
    } finally {
      await app.close();
    }
  });

  it('全部 51 个插件包：102 项主题资源（icon/background）均可从包内解析', async () => {
    let count = 0;
    for (const module of OFFICIAL_PLUGIN_MODULES) {
      const plugin = module.plugin;
      for (const url of [plugin.theme?.iconUrl, plugin.theme?.backgroundUrl]) {
        assert.ok(url, `${plugin.id} 缺主题 URL`);
        const prefix = `/api/v1/plugin-assets/${plugin.id}/`;
        assert.ok(url.startsWith(prefix), `${plugin.id} 主题 URL 不是插件资源：${url}`);
        const rel = url.slice(prefix.length);
        const asset = await resolve(plugin.id, rel);
        assert.ok(asset, `${plugin.id} 资源不可读：${rel}`);
        count++;
      }
    }
    assert.equal(count, 102, '51 包 × icon/background');
  });
});
