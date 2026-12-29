// 运维路由测试（inject + 假仓库）
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { healthDetailedSchema, reminderBacklogSchema, syncStatusResponseSchema } from '@gacha-center/shared';
import { createApp } from '../src/app.ts';
import { startScheduler, MIN_SYNC_INTERVAL_MINUTES } from '../src/scheduler.ts';

const NOW = Date.parse('2026-11-25T10:00:00+08:00');
const authVerify = async (t) => (t === 'read' ? { clientId: 'r', scopes: ['read'] } : null);

function makeApp() {
  return createApp({
    now: () => NOW,
    authVerify,
    healthDetailed: async () => ({
      status: 'ok', db: 'ok',
      sync: { lastRunAt: NOW - 3_600_000, lastStatus: 'ok', lastOkAt: NOW - 3_600_000 },
      counts: { events: 34, staleEvents: 0, needsReview: 1, pendingReminders: 2 },
    }),
    ops: {
      syncStatus: async () => [{
        sourceId: 's1', sourceKey: 'hsr:gacha', gameServerId: 'hsr', side: 'gacha', inSyncScope: true,
        lastStatus: 'ok', lastCheckedAt: NOW, failStreak: 0, nomatchStreak: 0, staleEvents: 0,
      }],
      reminderBacklog: async () => ({ pending: 2, claimed: 0, oldestDueAt: NOW - 60_000 }),
    },
  });
}

describe('健康与运维', () => {
  it('/health/detailed：DB/同步/计数，符合 schema，且不泄露库名主机', async () => {
    const app = makeApp();
    const res = await app.inject({ method: 'GET', url: '/health/detailed', headers: { authorization: 'Bearer read' } });
    assert.equal(res.statusCode, 200);
    const body = healthDetailedSchema.parse(res.json());
    assert.equal(body.db, 'ok');
    assert.equal(body.counts.events, 34);
    assert.equal(body.sync.scheduler.enabled, false);
    assert.equal(body.sync.scheduler.intervalMinutes, 0);
    assert.equal(body.sync.scheduler.startedAt, null);
    assert.ok(!res.body.includes('gacha_center_dev'));
    await app.close();
  });

  it('/api/v1/ops/sync-status：逐区服逐侧健康', async () => {
    const app = makeApp();
    const res = await app.inject({ method: 'GET', url: '/api/v1/ops/sync-status', headers: { authorization: 'Bearer read' } });
    assert.equal(res.statusCode, 200);
    const body = syncStatusResponseSchema.parse(res.json());
    assert.equal(body.items[0].side, 'gacha');
    await app.close();
  });

  it('/api/v1/ops/reminders/backlog：数量 + oldestDueAt（对账最值得看的指标）', async () => {
    const app = makeApp();
    const res = await app.inject({ method: 'GET', url: '/api/v1/ops/reminders/backlog', headers: { authorization: 'Bearer read' } });
    assert.equal(res.statusCode, 200);
    const body = reminderBacklogSchema.parse(res.json());
    assert.equal(body.pending, 2);
    assert.match(body.oldestDueAt, /\+08:00$/);
    await app.close();
  });
});

describe('调度器（AGENTS §3.7：采集间隔不得 <15 分钟）', () => {
  function fakeTimers() {
    const intervals = [];
    const timeouts = [];
    return {
      intervals, timeouts,
      setIntervalImpl: (fn, ms) => { const h = { fn, ms, cleared: false }; intervals.push(h); return h; },
      clearIntervalImpl: (h) => { h.cleared = true; },
      setTimeoutImpl: (fn, ms) => { const h = { fn, ms, cleared: false }; timeouts.push(h); return h; },
      clearTimeoutImpl: (h) => { h.cleared = true; },
    };
  }

  it('间隔被 clamp 到 ≥15 分钟；默认物化 60s', async () => {
    const t = fakeTimers();
    const handle = startScheduler({
      materializeReminders: async () => {}, syncNow: async () => {},
      syncIntervalMinutes: 5, setIntervalImpl: t.setIntervalImpl, clearIntervalImpl: t.clearIntervalImpl,
      setTimeoutImpl: t.setTimeoutImpl, clearTimeoutImpl: t.clearTimeoutImpl,
    });
    assert.equal(handle.syncIntervalMinutes, MIN_SYNC_INTERVAL_MINUTES);
    assert.equal(handle.materializeIntervalMs, 60_000);
    assert.deepEqual(t.intervals.map((i) => i.ms), [60_000]);
    assert.deepEqual(t.timeouts.map((i) => i.ms), [15 * 60_000]);
    handle.stop();
    assert.ok(t.intervals.every((i) => i.cleared));
    assert.ok(t.timeouts.every((i) => i.cleared));
  });

  it('上一轮未结束 → 跳过（不堆积）；错误被捕获不炸进程', async () => {
    const t = fakeTimers();
    let calls = 0;
    let release;
    const gate = new Promise((r) => { release = r; });
    const handle = startScheduler({
      materializeReminders: async () => { calls++; await gate; if (calls === 2) throw new Error('boom'); },
      setIntervalImpl: t.setIntervalImpl, clearIntervalImpl: t.clearIntervalImpl,
      log: () => {},
    });
    const timer = t.intervals.find((i) => i.ms === 60_000);
    timer.fn(); timer.fn();                 // 第一次未完成，第二次应被跳过
    assert.equal(calls, 1);
    release();
    await new Promise((r) => setTimeout(r, 10));
    timer.fn();                             // 第三次：内部抛错被捕获
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls, 2);
    handle.stop();
  });
});
