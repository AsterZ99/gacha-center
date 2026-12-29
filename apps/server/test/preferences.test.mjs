// GET/PUT /api/v1/preferences 路由测试（inject + 假仓库）
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { gamePreferencesDtoSchema } from '@gacha-center/shared';
import { createApp } from '../src/app.ts';

const NOW = Date.parse('2026-11-26T10:00:00+08:00');
const AUTH = async (token) => {
  if (token === 'rw') return { clientId: 'rw', scopes: ['read', 'write', 'admin'] };
  if (token === 'r') return { clientId: 'r', scopes: ['read'] };
  return null;
};
const auth = (token) => ({ authorization: `Bearer ${token}` });

function makeApp(extra = {}) {
  let saved = null;
  const app = createApp({
    now: () => NOW,
    authVerify: AUTH,
    preferences: {
      getPreferences: async () => ({
        followedServerIds: ['hsr', 'genshin'],
        syncScope: 'all',
        showForeignServers: true,
        onboardingDone: true,
        sourceToggles: {},
        updatedAt: NOW,
      }),
      putPreferences: async (input) => {
        saved = input;
        return {
          followedServerIds: input.followedServerIds,
          syncScope: input.syncScope ?? 'all',
          showForeignServers: input.showForeignServers,
          onboardingDone: input.onboardingDone,
          sourceToggles: input.sourceToggles ?? {},
          updatedAt: NOW,
        };
      },
      ...extra,
    },
  });
  return { app, getSaved: () => saved };
}

describe('游戏关注偏好 API', () => {
  it('GET 返回偏好 DTO，要求 read scope', async () => {
    const { app } = makeApp();
    const res = await app.inject({ method: 'GET', url: '/api/v1/preferences', headers: auth('r') });
    assert.equal(res.statusCode, 200);
    const body = gamePreferencesDtoSchema.parse(res.json());
    assert.deepEqual(body.followedServerIds, ['hsr', 'genshin']);
    assert.equal(body.syncScope, 'all');
    assert.equal(body.showForeignServers, true);
    assert.deepEqual(body.sourceToggles, {});
    assert.equal((await app.inject({ method: 'GET', url: '/api/v1/preferences' })).statusCode, 401);
    await app.close();
  });

  it('PUT 保存偏好，要求 write scope', async () => {
    const { app, getSaved } = makeApp();
    const res = await app.inject({
      method: 'PUT', url: '/api/v1/preferences', headers: auth('rw'),
      payload: { followedServerIds: ['zzz'], syncScope: 'followed', showForeignServers: false },
    });
    assert.equal(res.statusCode, 200);
    const savedDto = gamePreferencesDtoSchema.parse(res.json());
    assert.equal(savedDto.syncScope, 'followed');
    assert.deepEqual(getSaved(), {
      userId: 'me', followedServerIds: ['zzz'], syncScope: 'followed', showForeignServers: false, onboardingDone: true,
    });
    const forbidden = await app.inject({
      method: 'PUT', url: '/api/v1/preferences', headers: auth('r'),
      payload: { followedServerIds: [], syncScope: 'all', showForeignServers: false },
    });
    assert.equal(forbidden.statusCode, 403);
    await app.close();
  });

  it('旧客户端省略 syncScope 时原样交给仓库，不补默认值', async () => {
    const { app, getSaved } = makeApp();
    const res = await app.inject({
      method: 'PUT', url: '/api/v1/preferences', headers: auth('rw'),
      payload: { followedServerIds: ['zzz'], showForeignServers: false },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(getSaved().syncScope, undefined);
    await app.close();
  });

  it('PUT 带 sourceToggles 时透传给仓库并回显', async () => {
    const { app, getSaved } = makeApp();
    const res = await app.inject({
      method: 'PUT', url: '/api/v1/preferences', headers: auth('rw'),
      payload: { followedServerIds: ['zzz'], showForeignServers: false, sourceToggles: { 'zzz:event': false } },
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(getSaved().sourceToggles, { 'zzz:event': false });
    const dto = gamePreferencesDtoSchema.parse(res.json());
    assert.deepEqual(dto.sourceToggles, { 'zzz:event': false });
    await app.close();
  });

  it('PUT 省略 sourceToggles 时不传给仓库（保留服务端旧值），但 DTO 仍返回 {}', async () => {
    const { app, getSaved } = makeApp();
    const res = await app.inject({
      method: 'PUT', url: '/api/v1/preferences', headers: auth('rw'),
      payload: { followedServerIds: ['zzz'], showForeignServers: false },
    });
    assert.equal(res.statusCode, 200);
    assert.equal('sourceToggles' in getSaved(), false);
    assert.deepEqual(gamePreferencesDtoSchema.parse(res.json()).sourceToggles, {});
    await app.close();
  });

  it('PUT 版本冲突返回 409 并带当前版本', async () => {
    const { app } = makeApp({
      putPreferences: async () => { throw Object.assign(new Error('preferences_conflict'), { name: 'PreferencesConflictError', currentVersion: NOW }); },
    });
    const res = await app.inject({
      method: 'PUT', url: '/api/v1/preferences', headers: auth('rw'),
      payload: { followedServerIds: [], showForeignServers: false, expectedVersion: 1 },
    });
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().error, 'preferences_conflict');
    assert.equal(res.json().details.currentVersion, NOW);
    await app.close();
  });

  it('PUT 拒绝非法 body 与未知区服', async () => {
    const { app } = makeApp({
      putPreferences: async () => { throw Object.assign(new Error('unknown'), { name: 'UnknownGameServerError', serverIds: ['missing'] }); },
    });
    const bad = await app.inject({
      method: 'PUT', url: '/api/v1/preferences', headers: auth('rw'),
      payload: { followedServerIds: [''], showForeignServers: false },
    });
    assert.equal(bad.statusCode, 400);
    const unknown = await app.inject({
      method: 'PUT', url: '/api/v1/preferences', headers: auth('rw'),
      payload: { followedServerIds: ['missing'], showForeignServers: false },
    });
    assert.equal(unknown.statusCode, 400);
    assert.equal(unknown.json().error, 'unknown_game_server');
    await app.close();
  });
});
