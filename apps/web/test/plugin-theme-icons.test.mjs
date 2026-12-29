import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { pluginThemeIconsByGame } from '../src/lib/plugin-theme-icons.ts';

describe('P9 插件主题图标映射', () => {
  it('按 gameId 收集插件 theme.iconUrl/brandColor，忽略无 theme', () => {
    const map = pluginThemeIconsByGame([
      { id: 'genshin-plugin', games: [{ id: 'genshin', title: '原神' }], servers: [], sources: [],
        theme: { iconUrl: '/api/v1/plugin-assets/genshin/game-icons/genshin.png', brandColor: '#112233' } },
      { id: 'wuwa-plugin', games: [{ id: 'wuwa', title: '鸣潮' }], servers: [], sources: [],
        theme: { iconUrl: '/api/v1/plugin-assets/wuwa/game-icons/wuwa.png', brandColor: null } },
      { id: 'no-theme', games: [{ id: 'other', title: 'Other' }], servers: [], sources: [] },
    ]);
    assert.deepEqual(map.genshin, {
      iconUrl: '/api/v1/plugin-assets/genshin/game-icons/genshin.png',
      brandColor: '#112233',
    });
    assert.equal(map.wuwa.iconUrl, '/api/v1/plugin-assets/wuwa/game-icons/wuwa.png');
    assert.equal(map.other, undefined);
  });
});
