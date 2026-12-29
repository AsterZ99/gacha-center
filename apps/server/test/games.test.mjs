// GET /api/v1/games 路由测试（inject + 假仓库）
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { gamesResponseSchema } from '@gacha-center/shared';
import { createApp } from '../src/app.ts';

const NOW = Date.parse('2026-11-25T10:00:00+08:00');
const authVerify = async (t) => (t === 'read' ? { clientId: 'r', scopes: ['read'] } : null);

describe('GET /api/v1/games', () => {
  it('返回游戏/区服/来源目录，符合 zod 契约；需 read scope', async () => {
    const app = createApp({
      now: () => NOW,
      authVerify,
      games: {
        listGames: async () => [{
          id: 'hsr', name: '崩坏：星穹铁道', nameEn: null, iconUrl: null, color: '#6b7cff', sortOrder: 10,
          servers: [{
            id: 'hsr', gameId: 'hsr', code: 'cn', label: '国服', timezone: 'Asia/Shanghai',
            coreEntryId: 'hsr', isDefault: true, enabled: true,
            sources: [{ side: 'gacha', sourceKey: 'hsr:gacha', label: '官方公告', url: null, trust: 'official' }],
          }],
        }],
      },
    });
    const res = await app.inject({ method: 'GET', url: '/api/v1/games', headers: { authorization: 'Bearer read' } });
    assert.equal(res.statusCode, 200);
    const body = gamesResponseSchema.parse(res.json());
    assert.equal(body.items[0].servers[0].sources[0].trust, 'official');
    assert.equal((await app.inject({ method: 'GET', url: '/api/v1/games' })).statusCode, 401);
    await app.close();
  });
});
