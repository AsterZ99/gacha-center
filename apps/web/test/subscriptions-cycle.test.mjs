import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  cycleProgress, parseDateOnlyUtc,
} from '../src/components/subscriptions/subscription-cycle.ts';

const near = (a, b) => Math.abs(a - b) < 1e-9;

describe('parseDateOnlyUtc', () => {
  it('接受 YYYY-MM-DD，闰年日期有效', () => {
    assert.equal(parseDateOnlyUtc('2024-02-29'), Date.UTC(2024, 1, 29));
    assert.equal(parseDateOnlyUtc(' 2026-12-05 '), Date.UTC(2026, 11, 5));
  });

  it('空值、格式不对、不存在的日期返回 null', () => {
    assert.equal(parseDateOnlyUtc(null), null);
    assert.equal(parseDateOnlyUtc(undefined), null);
    assert.equal(parseDateOnlyUtc(''), null);
    assert.equal(parseDateOnlyUtc('2026/12/05'), null);
    assert.equal(parseDateOnlyUtc('2026-12-05T00:00:00Z'), null);
    assert.equal(parseDateOnlyUtc('2026-02-31'), null);
  });
});

describe('cycleProgress 不编造周期', () => {
  it('startsOn 为空、周期 ≤ 0、日期非法时返回 null（调用方不渲染进度条）', () => {
    assert.equal(cycleProgress(null, '2027-01-04', 25, [7, 3, 1], true), null);
    assert.equal(cycleProgress(undefined, '2027-01-04', 25, null, true), null);
    assert.equal(cycleProgress('2026-12-20', '2026-12-20', 10, [7, 3, 1], true), null);
    assert.equal(cycleProgress('2026-12-21', '2026-12-20', -1, null, true), null);
    assert.equal(cycleProgress('2026-02-31', '2026-03-31', 28, null, true), null);
    assert.equal(cycleProgress('2026/12/05', '2027-01-04', 25, null, true), null);
  });
});

describe('cycleProgress 已用比例', () => {
  it('30 天周期、剩 25 天 → 已用 5 天；提醒节点按到期前 N 天定位', () => {
    const c = cycleProgress('2026-12-05', '2027-01-04', 25, [7, 3, 1], true);
    assert.equal(c.totalDays, 30);
    assert.equal(c.usedDays, 5);
    assert.ok(near(c.ratio, 5 / 30));
    assert.deepEqual(c.reminderMarks.map((m) => [m.daysBefore, m.ratio]), [[7, 23 / 30], [3, 27 / 30], [1, 29 / 30]]);
  });

  it('今天到期 / 已过期钳到 100%，未开始钳到 0', () => {
    const dueToday = cycleProgress('2026-11-10', '2026-12-10', 0, null, true);
    assert.equal(dueToday.usedDays, 30);
    assert.equal(dueToday.ratio, 1);

    const expired = cycleProgress('2026-11-10', '2026-12-09', -1, [7, 3, 1], true);
    assert.equal(expired.usedDays, 29);
    assert.equal(expired.ratio, 1);

    const notStarted = cycleProgress('2027-01-01', '2027-01-31', 52, [7, 3, 1], true);
    assert.equal(notStarted.usedDays, 0);
    assert.equal(notStarted.ratio, 0);
  });
});

describe('cycleProgress 提醒节点', () => {
  it('提醒关闭或未配置时不画节点', () => {
    assert.deepEqual(cycleProgress('2026-11-15', '2026-12-15', 5, [7, 3, 1], false).reminderMarks, []);
    assert.deepEqual(cycleProgress('2026-11-15', '2026-12-15', 5, null, true).reminderMarks, []);
  });

  it('超出周期的节点丢弃；乱序 / 负数输入按位置排序且不报错', () => {
    const c = cycleProgress('2026-12-08', '2026-12-10', 0, [7, 1, 0, -2], true);
    assert.deepEqual(c.reminderMarks.map((m) => m.daysBefore), [1, 0]);
    assert.ok(near(c.reminderMarks[0].ratio, 0.5));
  });
});
