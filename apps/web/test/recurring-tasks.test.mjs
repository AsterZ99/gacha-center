import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RECURRING_TASKS, cadenceLabel, currentResetAt, nextResetAt, occurrences } from '../src/lib/recurring-tasks.ts';

const sh = (text) => Date.parse(text);
const task = (id, cadence) => RECURRING_TASKS.find((t) => t.id === id) ?? { id, title: id, gameServerId: 'x', cadence };
const weekly = task('genshin-weekly-boss', { kind: 'weekly', weekday: 1 });
const semimonthly = task('genshin-abyss', { kind: 'semimonthly', days: [1, 16] });
const interval = task('nte-outer-realm', { kind: 'interval', days: 14, anchor: '2026-06-18T04:00:00+08:00' });

describe('周期任务重置计算（上海 04:00）', () => {
  it('周重置：周一 04:00 前算当天，04:00 后算下周', () => {
    assert.equal(nextResetAt(weekly, sh('2026-11-30T03:59:00+08:00')), sh('2026-11-30T04:00:00+08:00'));
    assert.equal(nextResetAt(weekly, sh('2026-11-30T04:00:00+08:00')), sh('2026-12-07T04:00:00+08:00'));
    assert.equal(currentResetAt(weekly, sh('2026-11-30T03:59:00+08:00')), sh('2026-11-23T04:00:00+08:00'));
  });

  it('半月重置：1/16 04:00，跨月/跨年正确', () => {
    assert.equal(nextResetAt(semimonthly, sh('2026-11-26T12:00:00+08:00')), sh('2026-12-01T04:00:00+08:00'));
    assert.equal(nextResetAt(semimonthly, sh('2026-12-16T03:59:00+08:00')), sh('2026-12-16T04:00:00+08:00'));
    assert.equal(nextResetAt(semimonthly, sh('2026-12-16T04:00:00+08:00')), sh('2027-01-01T04:00:00+08:00'));
    assert.equal(currentResetAt(semimonthly, sh('2026-12-16T04:00:00+08:00')), sh('2026-12-16T04:00:00+08:00'));
  });

  it('14 天轮换：锚点及非锚点日期', () => {
    assert.equal(nextResetAt(interval, sh('2026-06-18T03:59:00+08:00')), sh('2026-06-18T04:00:00+08:00'));
    assert.equal(nextResetAt(interval, sh('2026-06-18T04:00:00+08:00')), sh('2026-07-02T04:00:00+08:00'));
    assert.equal(nextResetAt(interval, sh('2026-11-26T12:00:00+08:00')), sh('2026-12-03T04:00:00+08:00'));
  });

  it('列表按下次重置排序，且都有游戏/规则标签', () => {
    const list = occurrences(sh('2026-11-26T12:00:00+08:00'));
    assert.equal(list.length, RECURRING_TASKS.length);
    assert.ok(list.every((item) => item.nextResetAt > sh('2026-11-26T12:00:00+08:00')));
    assert.deepEqual([...list].sort((a, b) => a.nextResetAt - b.nextResetAt), list);
    assert.match(cadenceLabel(semimonthly.cadence), /每月 1\/16/);
  });
});
