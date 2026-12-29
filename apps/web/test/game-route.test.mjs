import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { resolveGameRoute } from '../src/lib/game-route.ts';

const game = {
  id: 'hsr', name: '崩坏：星穹铁道', servers: [
    { id: 'hsr-cn', gameId: 'hsr', label: '国服', enabled: true, isDefault: true },
    { id: 'hsr-intl', gameId: 'hsr', label: '国际服', enabled: true, isDefault: false },
  ],
};
const games = [game];
const servers = new Map(game.servers.map((s) => [s.id, s]));

describe('单游戏入口路由', () => {
  it('游戏 id 默认选默认启用区服', () => {
    const target = resolveGameRoute(games, servers, 'hsr', null);
    assert.equal(target?.mode, 'game');
    assert.equal(target?.server.id, 'hsr-cn');
  });
  it('游戏 id + server 查询切换区服', () => {
    assert.equal(resolveGameRoute(games, servers, 'hsr', 'hsr-intl')?.server.id, 'hsr-intl');
    assert.equal(resolveGameRoute(games, servers, 'hsr', 'missing')?.server.id, 'hsr-cn');
  });
  it('兼容旧 /games/<serverId> 链接', () => {
    const target = resolveGameRoute(games, servers, 'hsr-intl', null);
    assert.equal(target?.mode, 'server');
    assert.equal(target?.game.id, 'hsr');
  });

  it('同游戏 id 与旧区服 id 撞名：旧收藏保留原区服，显式 query 用新默认', () => {
    const hl = { id: 'hl', name: '碧蓝航线', servers: [
      { id: 'hl', gameId: 'hl', label: '国服', enabled: true, isDefault: false },
      { id: 'hl-jp', gameId: 'hl', label: '日服', enabled: true, isDefault: true },
    ] };
    const list = [hl];
    const map = new Map(hl.servers.map((s) => [s.id, s]));
    assert.equal(resolveGameRoute(list, map, 'hl', null)?.server.id, 'hl');
    assert.equal(resolveGameRoute(list, map, 'hl', 'hl-jp')?.server.id, 'hl-jp');
  });

  it('新游戏 id 与另一游戏旧区服 id 撞名：旧收藏按区服，显式 query 按游戏', () => {
    const alpha = { id: 'alpha', name: '新游戏', servers: [{ id: 'alpha-cn', gameId: 'alpha', label: '国服', enabled: true, isDefault: true }] };
    const beta = { id: 'beta', name: '旧游戏', servers: [{ id: 'alpha', gameId: 'beta', label: '国服', enabled: true, isDefault: true }] };
    const list = [alpha, beta];
    const map = new Map([...alpha.servers, ...beta.servers].map((s) => [s.id, s]));
    assert.equal(resolveGameRoute(list, map, 'alpha', null)?.game.id, 'beta');
    assert.equal(resolveGameRoute(list, map, 'alpha', 'alpha-cn')?.game.id, 'alpha');
  });

  it('未知参数返回 null', () => {
    assert.equal(resolveGameRoute(games, servers, 'nope', null), null);
    assert.equal(resolveGameRoute(games, servers, null, null), null);
  });
});
