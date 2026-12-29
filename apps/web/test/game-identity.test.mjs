import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { gameIdentityFor, gameIdentityOfId, resolveGameIdentityByServer } from '../src/lib/game-identity.ts';

describe('gameIdentityFor', () => {
  it('内置游戏有品牌色与首字（核心不再提供本地图标）', () => {
    for (const id of ['genshin', 'hsr', 'zzz', 'ba', 'hl', 'wuwa', 'nte']) {
      const identity = gameIdentityOfId(id);
      assert.match(identity.color, /^#[0-9a-f]{6}$/);
      assert.equal(identity.iconUrl, '', '无插件图标 / 目录图标时图标 URL 为空（回退首字）');
      assert.ok(identity.initials.length > 0);
    }
  });

  it('区服 ID → 目录游戏：目录图标 / 品牌色 / 名称照常解析', () => {
    const games = [
      { id: 'hsr', name: '崩坏：星穹铁道', iconUrl: '/custom-hsr.png', color: '#123456', servers: [{ id: 'hsr', label: '国服' }] },
      { id: 'nte', name: '异环', iconUrl: '/api/v1/plugin-assets/nte/game-icons/nte.png', color: '#654321', servers: [{ id: 'nte-cn', label: '国服' }] },
    ];
    const custom = resolveGameIdentityByServer(games, 'hsr');
    assert.equal(custom.iconUrl, '/custom-hsr.png', '未声明插件图标时用目录 iconUrl');
    assert.equal(custom.color, '#123456');
    assert.equal(custom.name, '崩坏：星穹铁道');
    const alias = resolveGameIdentityByServer(games, 'nte-cn');
    assert.equal(alias.iconUrl, '/api/v1/plugin-assets/nte/game-icons/nte.png');
    assert.equal(alias.color, '#654321');
    assert.equal(alias.name, '异环');
    assert.equal(resolveGameIdentityByServer(games, 'missing').initials, 'm');
  });

  it('目录 iconUrl 作为 API fallback（无插件图标时）', () => {
    const identity = gameIdentityFor({ id: 'uma', name: '赛马娘', iconUrl: 'https://remote.example/icon.png', color: null });
    assert.equal(identity.iconUrl, 'https://remote.example/icon.png');
    assert.equal(gameIdentityFor({ id: 'kancolle', name: '舰队Collection', iconUrl: 'https://remote.example/k.png', color: null }).iconUrl, 'https://remote.example/k.png');
  });

  it('优先级：用户覆盖 → 插件图标 → API 目录图标 → 首字回退', () => {
    const base = { id: 'hsr', name: '崩坏：星穹铁道', iconUrl: 'https://remote.example/hsr.png', color: '#123456' };
    assert.equal(gameIdentityFor(base, { userIconUrl: '/custom-hsr.png' }).iconUrl, '/custom-hsr.png');
    assert.equal(gameIdentityFor(base, { userIconUrl: null }).iconUrl, '', '显式清空 → 首字回退（空 iconUrl）');
    assert.equal(gameIdentityFor(base, { pluginIconUrl: '/api/v1/plugin-assets/hsr/icon.png' }).iconUrl, '/api/v1/plugin-assets/hsr/icon.png', '插件声明优先于 API');
    assert.equal(gameIdentityFor(base).iconUrl, 'https://remote.example/hsr.png', '未覆盖 → API 目录图标');
    assert.equal(gameIdentityFor({ id: 'unknown-x', name: '未知', iconUrl: 'https://remote.example/x.png', color: null }).iconUrl, 'https://remote.example/x.png');
    assert.equal(gameIdentityFor({ id: 'unknown-x', name: '未知', iconUrl: null, color: null }).iconUrl, '');
  });

  it('未知游戏仍走 API iconUrl 并回退首字', () => {
    const custom = gameIdentityFor({ id: 'custom', name: '自建游戏', iconUrl: '/x.png', color: '#123456' });
    assert.equal(custom.iconUrl, '/x.png');
    assert.equal(custom.color, '#123456');
    assert.equal(custom.initials, '自');
    assert.equal(gameIdentityOfId('unknown').iconUrl, '');
  });
});
