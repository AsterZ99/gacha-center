import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  endOfGameDay, endOfGameWeek, sevenDayDeadlines, todayDeadlines, upcomingStarts, weekDeadlines,
} from '../src/lib/overview-agenda.ts';

const iso = (s) => new Date(s).toISOString();
const ev = (id, startsAt, endsAt, over = {}) => ({
  id, gameServerId: 'hsr', kind: 'event', title: `活动 ${id}`, subtitle: null, category: null,
  startsAt, endsAt, timezone: 'Asia/Shanghai', startsConfidence: 'exact', endsConfidence: 'exact',
  needsReview: false, status: 'active', remainingMinutes: 60, rawTimeText: null, stale: false,
  progress: null, source: {}, ...over,
});

describe('总览游戏日口径', () => {
  it('04:00 是游戏日边界：03:59 归前一日，04:00 整也归前一日', () => {
    const at2am = Date.parse('2026-11-25T02:00:00+08:00');
    assert.equal(endOfGameDay(at2am), Date.parse('2026-11-25T04:00:00+08:00'));
    const at10am = Date.parse('2026-11-25T10:00:00+08:00');
    assert.equal(endOfGameDay(at10am), Date.parse('2026-11-26T04:00:00+08:00'));
    const items = [
      ev(1, iso('2026-11-25T10:00:00+08:00'), iso('2026-11-26T03:59:00+08:00')),
      ev(2, iso('2026-11-25T10:00:00+08:00'), iso('2026-11-26T04:00:00+08:00')),
      ev(3, iso('2026-11-25T10:00:00+08:00'), iso('2026-11-26T04:01:00+08:00')),
    ];
    assert.deepEqual(todayDeadlines(items, at10am).map((e) => e.id), [1, 2]);
  });

  it('今天/本周/七天内互斥分段，周一 04:00 边界正确', () => {
    const now = Date.parse('2026-11-25T10:00:00+08:00'); // 周三
    assert.equal(endOfGameWeek(now), Date.parse('2026-11-30T04:00:00+08:00'));
    const items = [
      ev(1, iso('2026-11-25T10:00:00+08:00'), iso('2026-11-26T03:00:00+08:00')), // 今天
      ev(2, iso('2026-11-25T10:00:00+08:00'), iso('2026-11-27T12:00:00+08:00')), // 本周剩余
      ev(3, iso('2026-11-25T10:00:00+08:00'), iso('2026-12-01T12:00:00+08:00')), // 七天内
      ev(4, iso('2026-11-25T10:00:00+08:00'), iso('2026-12-05T12:00:00+08:00')), // 窗外
    ];
    assert.deepEqual(todayDeadlines(items, now).map((e) => e.id), [1]);
    assert.deepEqual(weekDeadlines(items, now).map((e) => e.id), [2]);
    assert.deepEqual(sevenDayDeadlines(items, now).map((e) => e.id), [3]);
  });

  it('周一 02:00 仍属于上一游戏周，截止在 04:00 前归今天', () => {
    const mondayEarly = Date.parse('2026-11-30T02:00:00+08:00');
    assert.equal(endOfGameDay(mondayEarly), Date.parse('2026-11-30T04:00:00+08:00'));
    assert.equal(endOfGameWeek(mondayEarly), Date.parse('2026-11-30T04:00:00+08:00'));
    const items = [
      ev(1, iso('2026-11-28T10:00:00+08:00'), iso('2026-11-30T03:00:00+08:00')),
      ev(2, iso('2026-11-28T10:00:00+08:00'), iso('2026-11-30T04:00:00+08:00')),
    ];
    assert.deepEqual(todayDeadlines(items, mondayEarly).map((e) => e.id), [1, 2]);
    assert.deepEqual(weekDeadlines(items, mondayEarly), []);
  });

  it('接下来开启限定 7 天且排除已开始', () => {
    const now = Date.parse('2026-11-25T10:00:00+08:00');
    const items = [
      ev(1, iso('2026-11-26T10:00:00+08:00'), iso('2026-11-28T10:00:00+08:00')),
      ev(2, iso('2026-11-25T09:00:00+08:00'), iso('2026-11-30T10:00:00+08:00')),
      ev(3, iso('2026-12-10T10:00:00+08:00'), iso('2026-12-12T10:00:00+08:00')),
    ];
    assert.deepEqual(upcomingStarts(items, now).map((e) => e.id), [1]);
  });
});
