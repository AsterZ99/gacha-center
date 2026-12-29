import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { availableServerIds, mergeCatalog, serverAvailable } from '../src/lib/game-catalog.ts';

const apiGame = {
  id: 'genshin', name: '原神', nameEn: null, iconUrl: '/api/v1/plugin-assets/genshin/game-icons/genshin.png', color: '#4f7ea8', sortOrder: 100,
  servers: [{ id: 'genshin', gameId: 'genshin', code: 'cn', label: '国服', timezone: 'Asia/Shanghai', coreEntryId: 'genshin', isDefault: true, enabled: true, sources: [{ side: 'gacha', sourceKey: 'k', label: '官方', url: null, trust: 'official' }] }],
};

describe('游戏目录（参考插件）', () => {
  it('合并外服/新游戏且保留 API 现有 sources', () => {
    const games = mergeCatalog([apiGame]);
    const genshin = games.find((g) => g.id === 'genshin');
    assert.ok(genshin.servers.length >= 1);
    assert.equal(genshin.servers.find((s) => s.id === 'genshin').sources.length, 1);
    assert.ok(games.length >= 50);
    assert.ok(games.some((g) => g.id === 'bstar'));
    assert.equal(games.find((g) => g.id === 'bstar').servers[0].staticallyAdded, true);
  });
  it('新目录默认不可见/不可用，Blue Star 不伪造数据', () => {
    const games = mergeCatalog([apiGame]);
    const bstar = games.find((g) => g.id === 'bstar');
    assert.equal(serverAvailable(bstar.servers[0]), false);
    assert.deepEqual(availableServerIds(games), ['genshin']);
  });
  it('外服元数据存在但无 source 时不进入可用集合', () => {
    const games = mergeCatalog([apiGame]);
    const hl = games.find((g) => g.id === 'hl');
    assert.ok(hl.servers.some((s) => s.code === 'jp'));
    assert.equal(availableServerIds(games).includes('hl-jp'), false);
  });
});
