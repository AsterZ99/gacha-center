import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { candidateSummary } from '../src/lib/candidate-summary.ts';

const base = {
  id: 1, gameServerId: 'hsr', kind: 'event', title: '新标题', subtitle: null,
  startsAt: '2026-12-02T02:00:00.000Z', endsAt: '2026-12-06T03:59:00.000Z',
  startsConfidence: 'exact', endsConfidence: 'exact', status: 'pending', targetEventId: null, targetEvent: null,
};
describe('候选一句摘要', () => {
  it('新建候选给出标题与起止', () => {
    const summary = candidateSummary(base);
    assert.equal(summary.tone, 'new');
    assert.match(summary.text, /新建「新标题」/);
  });
  it('改期候选只列变化的起止/可信度', () => {
    const summary = candidateSummary({
      ...base,
      targetEventId: 7,
      targetEvent: {
        ...base, id: 7, title: '旧标题', startsAt: '2026-12-01T02:00:00.000Z', endsAt: '2026-12-06T03:59:00.000Z',
        startsConfidence: 'exact', endsConfidence: 'inferred', status: 'scheduled',
      },
    });
    assert.equal(summary.tone, 'change');
    assert.match(summary.text, /开始/);
    assert.doesNotMatch(summary.text, /结束 12\/06/);
  });
  it('标题变化但排期不变时明确 noop', () => {
    // 用未来日期避免测试随真实时钟跨过活动开始时间后把 status 判成 active。
    const future = { ...base, startsAt: '2027-02-02T02:00:00.000Z', endsAt: '2027-02-06T03:59:00.000Z' };
    const summary = candidateSummary({
      ...future,
      targetEventId: 7,
      targetEvent: { ...future, id: 7, title: '旧标题', status: 'scheduled' },
    });
    assert.equal(summary.tone, 'noop');
    assert.match(summary.text, /正式排期不变/);
  });
  it('只改结束时间时，未提交的开始沿用正式值，不误报“开始 → 待定”', () => {
    const summary = candidateSummary({
      ...base,
      startsAt: null,
      endsAt: '2026-12-07T03:59:00.000Z',
      targetEventId: 7,
      targetEvent: {
        ...base, id: 7, title: '旧标题', startsAt: '2026-12-01T02:00:00.000Z', endsAt: '2026-12-06T03:59:00.000Z',
        status: 'scheduled',
      },
    });
    assert.equal(summary.tone, 'change');
    assert.doesNotMatch(summary.text, /开始 \d{2}\/\d{2}/);
    assert.match(summary.text, /结束/);
  });

  it('仅状态变化时也给出修改摘要，而不是“无字段变化”', () => {
    const summary = candidateSummary({
      ...base,
      startsAt: '2026-12-02T02:00:00.000Z',
      endsAt: '2026-12-06T03:59:00.000Z',
      targetEventId: 7,
      targetEvent: {
        ...base, id: 7, title: '旧标题', status: 'postponed',
        startsAt: '2026-12-02T02:00:00.000Z', endsAt: '2026-12-06T03:59:00.000Z',
        startsConfidence: 'exact', endsConfidence: 'exact',
      },
    });
    assert.equal(summary.tone, 'change');
    assert.match(summary.text, /状态/);
    assert.doesNotMatch(summary.text, /无字段变化/);
  });

  it('历史状态给出确认/驳回结论', () => {
    assert.equal(candidateSummary({ ...base, status: 'accepted' }).tone, 'history');
    assert.match(candidateSummary({ ...base, status: 'rejected' }).text, /未改动/);
  });
});
