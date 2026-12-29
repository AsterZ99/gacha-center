// 健康路由必须在每次请求时读取实时 scheduler 状态，不能缓存启动快照。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { healthDetailedSchema } from '@gacha-center/shared';
import { createApp } from '../src/app.ts';
import { createHealthDetailed } from '../src/health-wiring.ts';

const NOW = Date.parse('2026-11-29T09:00:00+08:00');
const auth = async (token) => (token === 'read' ? { clientId: 'r', scopes: ['read'] } : null);

describe('health scheduler 实时状态', () => {
  it('空关注跳过轮次可被健康契约识别为 skipped', async () => {
    const health = {
      status: 'ok', db: 'ok',
      sync: { lastRunAt: NOW, lastStatus: 'skipped', lastOkAt: null },
      counts: { events: 0, staleEvents: 0, needsReview: 0, pendingReminders: 0 },
    };
    const app = createApp({
      now: () => NOW, authVerify: auth,
      healthDetailed: createHealthDetailed(async () => health, () => ({ enabled: true, intervalMinutes: 20, startedAt: NOW, lastTickAt: NOW, syncing: false, syncStartedAt: null })),
    });
    const res = await app.inject({ method: 'GET', url: '/health/detailed', headers: { authorization: 'Bearer read' } });
    assert.equal(res.statusCode, 200);
    assert.equal(healthDetailedSchema.parse(res.json()).sync.lastStatus, 'skipped');
    await app.close();
  });

  it('首拍前/中/后三次请求分别看到 null、syncing、完成态', async () => {
    const health = {
      status: 'ok', db: 'ok',
      sync: { lastRunAt: null, lastStatus: 'none', lastOkAt: null },
      counts: { events: 0, staleEvents: 0, needsReview: 0, pendingReminders: 0 },
    };
    let scheduler = { enabled: true, intervalMinutes: 20, startedAt: NOW, lastTickAt: null, syncing: false, syncStartedAt: null };
    const app = createApp({ now: () => NOW, authVerify: auth, healthDetailed: createHealthDetailed(async () => health, () => scheduler) });
    const get = async () => healthDetailedSchema.parse((await app.inject({ method: 'GET', url: '/health/detailed', headers: { authorization: 'Bearer read' } })).json());
    const before = await get();
    assert.equal(before.sync.scheduler.lastTickAt, null);
    scheduler = { ...scheduler, lastTickAt: NOW, syncing: true, syncStartedAt: NOW };
    const during = await get();
    assert.equal(during.sync.scheduler.lastTickAt, '2026-11-29T09:00:00+08:00');
    assert.equal(during.sync.scheduler.syncing, true);
    scheduler = { ...scheduler, syncing: false, syncStartedAt: null };
    const after = await get();
    assert.equal(after.sync.scheduler.lastTickAt, '2026-11-29T09:00:00+08:00');
    assert.equal(after.sync.scheduler.syncing, false);
    assert.equal(after.sync.scheduler.syncStartedAt, null);
    await app.close();
  });
});
