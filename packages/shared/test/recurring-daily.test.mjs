// P5 shared：RecurringCadence 新增 daily（沿用 04:00 Asia/Shanghai 语义）。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { cadenceLabel, currentResetAt, nextResetAt, occurrences } from '../src/recurring.ts';

const daily = {
  id: 'daily-test', gameServerId: 'x', title: '每日', subtitle: '',
  cadence: { kind: 'daily' }, trust: 'community',
};
const at = (text) => Date.parse(text);

describe('RecurringCadence daily', () => {
  it('next 是严格大于 now 的下一个 04:00；current = next - 24h', () => {
    assert.equal(nextResetAt(daily, at('2026-11-26T03:59:00+08:00')), at('2026-11-26T04:00:00+08:00'));
    assert.equal(currentResetAt(daily, at('2026-11-26T03:59:00+08:00')), at('2026-11-25T04:00:00+08:00'));

    // 恰好 04:00：严格大于 → 次日 04:00（current 为当天 04:00）。
    assert.equal(nextResetAt(daily, at('2026-11-26T04:00:00+08:00')), at('2026-11-27T04:00:00+08:00'));
    assert.equal(currentResetAt(daily, at('2026-11-26T04:00:00+08:00')), at('2026-11-26T04:00:00+08:00'));

    assert.equal(nextResetAt(daily, at('2026-11-26T04:01:00+08:00')), at('2026-11-27T04:00:00+08:00'));
    assert.equal(currentResetAt(daily, at('2026-11-26T04:01:00+08:00')), at('2026-11-26T04:00:00+08:00'));

    // 跨月 / 跨年。
    assert.equal(nextResetAt(daily, at('2027-01-31T04:00:00+08:00')), at('2027-02-01T04:00:00+08:00'));
    assert.equal(nextResetAt(daily, at('2026-12-31T03:00:00+08:00')), at('2026-12-31T04:00:00+08:00'));
  });

  it('cadenceLabel 返回「每日 04:00」', () => {
    assert.equal(cadenceLabel({ kind: 'daily' }), '每日 04:00');
  });

  it('occurrences 接受 daily 任务并给出 current < next', () => {
    const now = at('2026-11-26T10:00:00+08:00');
    const [item] = occurrences(now, [daily]);
    assert.equal(item.task.id, 'daily-test');
    assert.equal(item.currentResetAt, at('2026-11-26T04:00:00+08:00'));
    assert.equal(item.nextResetAt, at('2026-11-27T04:00:00+08:00'));
    assert.ok(item.currentResetAt <= now && now < item.nextResetAt);
  });
});
