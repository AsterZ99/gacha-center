import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { resolveSyncScope } from '../src/sync-scope.ts';

const catalog = [
  { gameServerId: 'hsr', sources: [{ sourceKey: 'hsr:gacha' }, { sourceKey: 'hsr:event' }] },
  { gameServerId: 'wuwa', sources: [{ sourceKey: 'wuwa:gacha' }, { sourceKey: 'wuwa:event' }] },
  { gameServerId: 'new', sources: [{ sourceKey: 'new:gacha' }, { sourceKey: 'new:event' }] },
];

describe('resolveSyncScope', () => {
  it('all 未配置 SYNC_TARGET_IDS → 全部目录', () => {
    const s = resolveSyncScope({ mode: 'all', followedServerIds: [], catalog });
    assert.equal(s.targetIds, undefined);
    assert.deepEqual(s.sourceKeys, catalog.flatMap((e) => e.sources.map((x) => x.sourceKey)));
    assert.deepEqual(s.disabledSourceKeys, []);
    assert.equal(s.skipped, false);
  });
  it('all 配置 SYNC_TARGET_IDS → 沿用部署目标', () => {
    const s = resolveSyncScope({ mode: 'all', followedServerIds: [], targetIds: ['hsr'], catalog });
    assert.deepEqual(s.targetIds, ['hsr']);
    assert.deepEqual(s.sourceKeys, ['hsr:gacha', 'hsr:event']);
    assert.deepEqual(s.disabledSourceKeys, []);
  });
  it('followed 使用服务端关注区服，新关注可进入采集范围', () => {
    const s = resolveSyncScope({ mode: 'followed', followedServerIds: ['new'], targetIds: ['hsr'], catalog });
    assert.deepEqual(s.targetIds, ['new']);
    assert.deepEqual(s.sourceKeys, ['new:gacha', 'new:event']);
    assert.deepEqual(s.disabledSourceKeys, []);
    assert.equal(s.skipped, false);
  });
  it('followed 为空 → 跳过，不回退全量', () => {
    const s = resolveSyncScope({ mode: 'followed', followedServerIds: [], targetIds: ['hsr'], catalog });
    assert.deepEqual(s.targetIds, []);
    assert.deepEqual(s.sourceKeys, []);
    assert.deepEqual(s.disabledSourceKeys, []);
    assert.equal(s.skipped, true);
  });

  it('来源开关为 false 的来源 → 不进 sourceKeys，进 disabledSourceKeys', () => {
    const s = resolveSyncScope({
      mode: 'all', followedServerIds: [], catalog,
      sourceToggles: { 'hsr:event': false, 'wuwa:gacha': false },
    });
    assert.deepEqual(s.sourceKeys, ['hsr:gacha', 'wuwa:event', 'new:gacha', 'new:event']);
    assert.deepEqual(s.disabledSourceKeys, ['hsr:event', 'wuwa:gacha']);
  });

  it('value=true 或未出现视为启用（只停用显式 false）', () => {
    const s = resolveSyncScope({
      mode: 'all', followedServerIds: [], catalog,
      sourceToggles: { 'hsr:gacha': true, 'hsr:event': false },
    });
    assert.deepEqual(s.sourceKeys, ['hsr:gacha', 'wuwa:gacha', 'wuwa:event', 'new:gacha', 'new:event']);
    assert.deepEqual(s.disabledSourceKeys, ['hsr:event']);
  });
});
