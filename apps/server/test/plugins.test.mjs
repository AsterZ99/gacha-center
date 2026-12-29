// GET /api/v1/plugins 路由测试（inject + 注入目录）
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { pluginsResponseSchema } from '@gacha-center/shared';
import { createApp } from '../src/app.ts';

const authVerify = async (token) => {
  if (token === 'read') return { clientId: 'r', scopes: ['read'] };
  if (token === 'write') return { clientId: 'w', scopes: ['write'] };
  return null;
};

const PLUGINS = {
  plugins: [{
    id: 'azur-lane',
    collector: { kind: 'custom', ref: 'hl-gacha-override' },
    games: [{ id: 'hl', title: '碧蓝航线·国服' }],
    servers: [{ id: 'hl', gameId: 'hl', regionLabel: '国服', timezone: 'Asia/Shanghai' }],
    sources: [
      { id: 'hl:event', label: '官网公告', kind: 'official', trust: 'official' },
      { id: 'hl:gacha', label: 'BWiki 限时建造存档', kind: 'gacha', trust: 'community', dateOnly: true },
    ],
    config: [{ id: 'source:hl:gacha', label: '采集 BWiki 卡池', type: 'boolean', defaultValue: true }],
    theme: { brandColor: '#0E7FC0', iconUrl: '/assets/games/hl/icon.png', crop: { x: 0, y: 0.1, width: 1, height: 0.8 } },
    recurringTasks: [{ id: 'hl-daily-mission', label: '每日任务', cadence: 'daily' }],
    monthlyCards: [{ id: 'hl-monthly-card', label: '月卡（30 天）', durationDays: 30 }],
  }],
};

function app() {
  return createApp({ authVerify, plugins: { plugins: () => PLUGINS } });
}

describe('GET /api/v1/plugins', () => {
  it('返回插件目录与配置，符合 zod 契约；需 read scope', async () => {
    const server = app();
    const res = await server.inject({ method: 'GET', url: '/api/v1/plugins', headers: { authorization: 'Bearer read' } });
    assert.equal(res.statusCode, 200);
    const body = pluginsResponseSchema.parse(res.json());
    assert.equal(body.plugins[0].id, 'azur-lane');
    assert.equal(body.plugins[0].servers[0].timezone, 'Asia/Shanghai');
    assert.equal(body.plugins[0].sources[1].trust, 'community');
    assert.equal(body.plugins[0].sources[1].dateOnly, true);
    assert.equal(body.plugins[0].config[0].type, 'boolean');
    assert.equal(body.plugins[0].theme.brandColor, '#0E7FC0');
    assert.equal(body.plugins[0].recurringTasks[0].cadence, 'daily');
    await server.close();
  });

  it('缺少 token → 401；无 read scope → 403', async () => {
    const server = app();
    assert.equal((await server.inject({ method: 'GET', url: '/api/v1/plugins' })).statusCode, 401);
    assert.equal((await server.inject({ method: 'GET', url: '/api/v1/plugins', headers: { authorization: 'Bearer write' } })).statusCode, 403);
    await server.close();
  });

  it('未注入 plugins 依赖时不注册该路由（404，旧测试不受影响）', async () => {
    const server = createApp({ authVerify });
    assert.equal((await server.inject({ method: 'GET', url: '/api/v1/plugins', headers: { authorization: 'Bearer read' } })).statusCode, 404);
    await server.close();
  });
});
