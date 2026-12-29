// 调度参数校验（复审反例）：非法/Infinity/超大分钟数不得退化成 1ms 定时器
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_SYNC_INTERVAL_MINUTES, MIN_SYNC_INTERVAL_MINUTES,
  normalizeMaterializeIntervalMs, normalizeSyncIntervalMinutes, startScheduler,
} from '../src/scheduler.ts';

describe('normalizeSyncIntervalMinutes', () => {
  it('合法值原样返回', () => {
    assert.equal(normalizeSyncIntervalMinutes(20).minutes, 20);
    assert.equal(normalizeSyncIntervalMinutes('20').minutes, 20);
    assert.equal(normalizeSyncIntervalMinutes(15).minutes, 15);
  });
  it('低于 15 分钟 → 钳制到 15（不得提高采集频率）', () => {
    assert.equal(normalizeSyncIntervalMinutes(1).minutes, MIN_SYNC_INTERVAL_MINUTES);
    assert.equal(normalizeSyncIntervalMinutes(14.9).minutes, MIN_SYNC_INTERVAL_MINUTES);
  });
  it('非数值 / Infinity / 0 / 负数 → 回退 20，不产生 1ms 定时器', () => {
    for (const bad of ['abc', '', null, undefined, Infinity, -Infinity, 0, -5]) {
      const r = normalizeSyncIntervalMinutes(bad);
      assert.equal(r.minutes, 20, `raw=${String(bad)}`);
      assert.equal(r.clamped, true);
    }
  });
  it('超上限（含 Node 定时器溢出区间）→ 钳制 1440', () => {
    assert.equal(normalizeSyncIntervalMinutes(1e9).minutes, MAX_SYNC_INTERVAL_MINUTES);
    assert.equal(normalizeSyncIntervalMinutes(40000).minutes, MAX_SYNC_INTERVAL_MINUTES);
  });
});

describe('normalizeMaterializeIntervalMs', () => {
  it('非法 → 60s；范围 [30s, 1h]', () => {
    assert.equal(normalizeMaterializeIntervalMs('abc'), 60_000);
    assert.equal(normalizeMaterializeIntervalMs(Infinity), 60_000);
    assert.equal(normalizeMaterializeIntervalMs(1), 30_000);
    assert.equal(normalizeMaterializeIntervalMs(1e12), 3_600_000);
  });
});

describe('startScheduler 定时器参数', () => {
  it('Infinity/NaN 不会生成 1ms 定时器', () => {
    const delays = [];
    const timeouts = [];
    const handle = startScheduler({
      materializeReminders: async () => {},
      syncNow: async () => {},
      syncIntervalMinutes: Infinity,
      materializeIntervalMs: NaN,
      setIntervalImpl: (_fn, ms) => { delays.push(ms); return { unref() {} }; },
      setTimeoutImpl: (_fn, ms) => { timeouts.push(ms); return { unref() {} }; },
      clearIntervalImpl: () => {}, clearTimeoutImpl: () => {},
      log: () => {},
    });
    assert.deepEqual(delays, [60_000]);
    assert.deepEqual(timeouts, [20 * 60_000]);
    assert.equal(handle.syncIntervalMinutes, 20);
    assert.equal(handle.materializeIntervalMs, 60_000);
  });

  it('启动时仅在上次完成采集超过间隔时补跑；近期完成按剩余时间首拍', async () => {
    const make = (last, clock) => {
      let calls = 0;
      const timeouts = [];
      const handle = startScheduler({
        materializeReminders: async () => {}, syncNow: async () => { calls++; },
        syncIntervalMinutes: 20, now: () => clock.now,
        setIntervalImpl: () => ({ unref() {} }), clearIntervalImpl: () => {},
        setTimeoutImpl: (fn, ms) => { const h = { fn, ms }; timeouts.push(h); return h; },
        clearTimeoutImpl: () => {}, lastCompletedSyncAt: async () => last,
        log: () => {},
      });
      return { handle, timeouts, calls: () => calls };
    };
    const clockOld = { now: Date.now() };
    const old = make(clockOld.now - 21 * 60_000, clockOld);
    await new Promise((r) => setImmediate(r));
    assert.equal(old.calls(), 1);
    assert.equal(old.timeouts[0].ms, 20 * 60_000);
    const clockRecent = { now: Date.now() };
    const recent = make(clockRecent.now - 5 * 60_000, clockRecent);
    await new Promise((r) => setImmediate(r));
    assert.equal(recent.calls(), 0);
    assert.equal(recent.timeouts[0].ms, 15 * 60_000);
    clockRecent.now += 15 * 60_000;
    recent.timeouts[0].fn();
    await new Promise((r) => setImmediate(r));
    assert.equal(recent.calls(), 1);
  });

  it('stop 后即使启动查询才返回，也不会启动采集', async () => {
    let resolveActivity;
    let calls = 0;
    const handle = startScheduler({
      materializeReminders: async () => {}, syncNow: async () => { calls++; },
      syncIntervalMinutes: 20,
      lastSyncActivityAt: () => new Promise((resolve) => { resolveActivity = resolve; }),
      setIntervalImpl: () => ({ unref() {} }), clearIntervalImpl: () => {}, log: () => {},
    });
    handle.stop();
    resolveActivity({ lastCompletedAt: Date.now() - 60 * 60_000, lastAttemptAt: null, lastAttemptFinished: true });
    await new Promise((r) => setImmediate(r));
    assert.equal(calls, 0);
  });

  it('最近尝试仍在运行时等到恢复边界再重查；超过两个间隔才恢复', async () => {
    let calls = 0;
    const timers = [];
    const clock = { now: Date.now() };
    const lastAttempt = clock.now - 60_000;
    const running = startScheduler({
      materializeReminders: async () => {}, syncNow: async () => { calls++; }, syncIntervalMinutes: 20,
      now: () => clock.now,
      lastSyncActivityAt: async () => ({ lastCompletedAt: clock.now - 3 * 60 * 60_000, lastAttemptAt: lastAttempt, lastAttemptFinished: false }),
      setIntervalImpl: () => ({ unref() {} }), clearIntervalImpl: () => {},
      setTimeoutImpl: (fn, ms) => { const h = { fn, ms }; timers.push(h); return h; },
      clearTimeoutImpl: () => {}, log: () => {},
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(calls, 0);
    assert.equal(timers[0].ms, 39 * 60_000);
    clock.now += 39 * 60_000;
    timers[0].fn();
    await new Promise((r) => setImmediate(r));
    assert.equal(calls, 1);
    running.stop();
    calls = 0;
    const stale = startScheduler({
      materializeReminders: async () => {}, syncNow: async () => { calls++; }, syncIntervalMinutes: 20,
      now: () => clock.now,
      lastSyncActivityAt: async () => ({ lastCompletedAt: clock.now - 3 * 60 * 60_000, lastAttemptAt: clock.now - 41 * 60_000, lastAttemptFinished: false }),
      setIntervalImpl: () => ({ unref() {} }), clearIntervalImpl: () => {}, setTimeoutImpl: () => ({ unref() {} }), clearTimeoutImpl: () => {}, log: () => {},
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(calls, 1);
    stale.stop();
  });

  it('恢复边界重查失败时不启动采集，延后重查', async () => {
    let calls = 0;
    let queries = 0;
    const clock = { now: Date.now() };
    const lastAttempt = clock.now - 60_000;
    const timers = [];
    const handle = startScheduler({
      materializeReminders: async () => {}, syncNow: async () => { calls++; }, syncIntervalMinutes: 20,
      now: () => clock.now,
      lastSyncActivityAt: async () => {
        queries++;
        if (queries === 2) throw new Error('db down');
        if (queries === 1) return { lastCompletedAt: clock.now - 3 * 60 * 60_000, lastAttemptAt: lastAttempt, lastAttemptFinished: false };
        return { lastCompletedAt: clock.now - 3 * 60 * 60_000, lastAttemptAt: lastAttempt, lastAttemptFinished: true };
      },
      setIntervalImpl: () => ({ unref() {} }), clearIntervalImpl: () => {},
      setTimeoutImpl: (fn, ms) => { const h = { fn, ms }; timers.push(h); return h; },
      clearTimeoutImpl: () => {}, log: () => {},
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(timers[0].ms, 39 * 60_000);
    clock.now += 39 * 60_000;
    timers[0].fn();
    await new Promise((r) => setImmediate(r));
    assert.equal(calls, 0);
    assert.equal(timers[1].ms, 60_000);
    timers[1].fn();
    await new Promise((r) => setImmediate(r));
    assert.equal(calls, 1);
    handle.stop();
  });

  it('启动日志按 syncNow 判定采集已启用', () => {
    const logs = [];
    const handle = startScheduler({
      materializeReminders: async () => {}, syncNow: async () => {}, syncIntervalMinutes: 20,
      setIntervalImpl: () => ({ unref() {} }), clearIntervalImpl: () => {},
      setTimeoutImpl: () => ({ unref() {} }), clearTimeoutImpl: () => {}, log: (m) => logs.push(m),
    });
    assert.match(logs[0], /采集 20min/);
    handle.stop();
  });

  it('上次完成 19 分钟前时首拍按剩余 1 分钟安排，下一拍从首拍后 20 分钟开始', async () => {
    let calls = 0;
    const clock = { now: Date.now() };
    const lastCompleted = clock.now - 19 * 60_000;
    const timers = [];
    const handle = startScheduler({
      materializeReminders: async () => {}, syncNow: async () => { calls++; }, syncIntervalMinutes: 20,
      now: () => clock.now,
      lastSyncActivityAt: async () => ({ lastCompletedAt: lastCompleted, lastAttemptAt: null, lastAttemptFinished: true }),
      setIntervalImpl: () => ({ unref() {} }), clearIntervalImpl: () => {},
      setTimeoutImpl: (fn, ms) => { const h = { fn, ms }; timers.push(h); return h; },
      clearTimeoutImpl: () => {}, log: () => {},
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(calls, 0);
    assert.equal(timers[0].ms, 60_000);
    clock.now += 60_000;
    timers[0].fn();
    await new Promise((r) => setImmediate(r));
    assert.equal(calls, 1);
    assert.equal(timers[1].ms, 20 * 60_000);
    handle.stop();
  });

  it('启动补跑判断失败不阻塞调度器', async () => {
    const handle = startScheduler({
      materializeReminders: async () => {}, syncNow: async () => { throw new Error('should not run'); },
      syncIntervalMinutes: 20, lastCompletedSyncAt: async () => { throw new Error('db down'); },
      setIntervalImpl: () => ({ unref() {} }), clearIntervalImpl: () => {}, log: () => {},
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(handle.status().syncing, false);
  });

  it('status 暴露定时触发和 running 状态，手动同步不会伪造 tick', async () => {
    const t = { timeouts: [] };
    t.setTimeoutImpl = (fn, ms) => { const h = { fn, ms, cleared: false }; t.timeouts.push(h); return h; };
    t.clearTimeoutImpl = (h) => { h.cleared = true; };
    let finish;
    const syncPromise = new Promise((resolve) => { finish = resolve; });
    const handle = startScheduler({
      materializeReminders: async () => {}, syncNow: () => syncPromise,
      syncIntervalMinutes: 20, setIntervalImpl: () => ({ unref() {} }), clearIntervalImpl: () => {},
      setTimeoutImpl: t.setTimeoutImpl, clearTimeoutImpl: t.clearTimeoutImpl,
    });
    assert.equal(handle.status().enabled, true);
    assert.ok(handle.status().startedAt);
    assert.equal(handle.status().lastTickAt, null);
    const syncTimer = t.timeouts.find((i) => i.ms === 20 * 60_000);
    syncTimer.fn();
    assert.ok(handle.status().lastTickAt);
    assert.equal(handle.status().syncing, true);
    finish();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(handle.status().syncing, false);
  });
});
