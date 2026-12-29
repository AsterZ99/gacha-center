import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getGamePreferences, putGamePreferences, PreferencesConflictError } from '../src/repositories/preferences.ts';

function fakeConn(initial = null) {
  let pref = initial;
  const subs = new Map();
  const calls = [];
  const conn = {
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    query: async (sql, params = []) => {
      calls.push({ sql, params });
      if (sql.startsWith('SELECT id FROM game_servers')) return [[{ id: 'hsr' }, { id: 'genshin' }], []];
      if (sql.startsWith('SELECT sync_scope, show_foreign_servers')) return [pref ? [{ ...pref, sync_scope: pref.sync_scope ?? 'all', source_toggles: pref.source_toggles ?? null, pref_version: pref.version, updated_at: new Date(pref.updatedAt) }] : [], []];
      if (sql.startsWith('SELECT pref_version')) return [pref ? [{ pref_version: pref.version }] : [], []];
      if (sql.startsWith('INSERT INTO user_preferences')) {
        if (pref) return [{ affectedRows: 1, insertId: 0 }, []];
        pref = { sync_scope: 'all', show_foreign_servers: 0, onboarding_done: 0, source_toggles: '{}', version: 0, updatedAt: Date.now() };
        return [{ affectedRows: 1, insertId: 1 }, []];
      }
      if (sql.startsWith('UPDATE user_preferences')) {
        // 参数顺序：sync_scope(IF 判空) / sync_scope(取值) / show_foreign / onboarding / source_toggles / user_id
        const suppliedToggles = params[4];
        pref = {
          sync_scope: params[0] == null ? (pref?.sync_scope ?? 'all') : params[0],
          show_foreign_servers: params[2], onboarding_done: params[3],
          source_toggles: suppliedToggles == null ? (pref?.source_toggles ?? '{}') : suppliedToggles,
          version: (pref?.version ?? 0) + 1, updatedAt: Date.now(),
        };
        return [{ affectedRows: 1 }, []];
      }

      if (sql.startsWith('UPDATE game_subscriptions')) {
        for (const key of subs.keys()) subs.set(key, 0);
        return [{ affectedRows: 1 }, []];
      }
      if (sql.startsWith('INSERT INTO game_subscriptions')) {
        subs.set(params[1], 1);
        return [{ affectedRows: 1 }, []];
      }
      if (sql.startsWith('SELECT game_server_id')) return [[...subs.entries()].filter(([, v]) => v).map(([id]) => ({ game_server_id: id })), []];
      throw new Error('unexpected SQL: ' + sql);
    },
  };
  return { conn, calls, getPref: () => pref };
}

describe('preferences repo 版本与快照', () => {
  it('首次创建返回 version=1，且偏好快照在事务内读取', async () => {
    const fake = fakeConn();
    const row = await putGamePreferences(fake.conn, {
      followedServerIds: ['hsr'], syncScope: 'followed', showForeignServers: true, onboardingDone: true, expectedVersion: null, userId: 'me',
    });
    assert.equal(row.version, 1);
    assert.deepEqual(row.followedServerIds, ['hsr']);
    assert.equal(row.syncScope, 'followed');
    assert.deepEqual(row.sourceToggles, {});
    assert.ok(fake.calls.some((c) => c.sql.includes('pref_version + 1')));
    assert.equal(fake.calls.some((c) => c.sql.startsWith('SELECT sync_scope FROM user_preferences')), false);
  });

  it('已有记录按 expectedVersion 递增；连续写入版本不重复', async () => {
    const fake = fakeConn({ sync_scope: 'all', show_foreign_servers: 0, onboarding_done: 1, version: 5, updatedAt: Date.now() });
    const a = await putGamePreferences(fake.conn, { followedServerIds: [], showForeignServers: true, onboardingDone: true, expectedVersion: 5, userId: 'me' });
    assert.equal(a.version, 6);
    const b = await putGamePreferences(fake.conn, { followedServerIds: [], showForeignServers: false, onboardingDone: true, expectedVersion: 6, userId: 'me' });
    assert.equal(b.version, 7);
  });

  it('省略 syncScope 的旧客户端保存保留现有 followed 设置', async () => {
    const fake = fakeConn({ sync_scope: 'followed', show_foreign_servers: 0, onboarding_done: 1, version: 2, updatedAt: Date.now() });
    const row = await putGamePreferences(fake.conn, {
      followedServerIds: ['hsr'], showForeignServers: false, onboardingDone: true, expectedVersion: 2, userId: 'me',
    });
    assert.equal(row.syncScope, 'followed');
  });

  it('提供 sourceToggles 时落库并按 JSON 回读', async () => {
    const fake = fakeConn();
    const row = await putGamePreferences(fake.conn, {
      followedServerIds: ['hsr'], showForeignServers: false, onboardingDone: true, expectedVersion: null,
      sourceToggles: { 'hsr:gacha': false, 'genshin:event': true }, userId: 'me',
    });
    assert.deepEqual(row.sourceToggles, { 'hsr:gacha': false, 'genshin:event': true });
    const written = fake.getPref();
    assert.deepEqual(JSON.parse(written.source_toggles), { 'hsr:gacha': false, 'genshin:event': true });
  });

  it('省略 sourceToggles 的保存保留已有开关', async () => {
    const fake = fakeConn({ sync_scope: 'all', show_foreign_servers: 0, onboarding_done: 1, source_toggles: '{"hsr:gacha":false}', version: 3, updatedAt: Date.now() });
    const row = await putGamePreferences(fake.conn, {
      followedServerIds: ['hsr'], showForeignServers: false, onboardingDone: true, expectedVersion: 3, userId: 'me',
    });
    assert.deepEqual(row.sourceToggles, { 'hsr:gacha': false });
  });

  it('旧版本冲突抛出当前版本，且不提交更新', async () => {
    const fake = fakeConn({ sync_scope: 'all', show_foreign_servers: 0, onboarding_done: 1, version: 8, updatedAt: Date.now() });
    await assert.rejects(
      () => putGamePreferences(fake.conn, { followedServerIds: [], showForeignServers: true, onboardingDone: true, expectedVersion: 7, userId: 'me' }),
      (e) => e instanceof PreferencesConflictError && e.currentVersion === 8,
    );
    const read = await getGamePreferences(fake.conn, { userId: 'me' });
    assert.equal(read.version, 8);
  });
});
