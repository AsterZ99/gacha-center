import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { agendaWeekStart, agendaWeekWindow } from '../src/lib/calendar-agenda.ts';

describe('日历周议程窗口', () => {
  it('上海时区周一开始，跨周边界正确', () => {
    const wed = Date.parse('2026-11-25T10:00:00+08:00');
    const monday = Date.parse('2026-11-23T00:00:00+08:00');
    assert.equal(agendaWeekStart(wed), monday);
    assert.equal(agendaWeekStart(monday), monday);
    assert.equal(agendaWeekStart(monday - 1), Date.parse('2026-11-16T00:00:00+08:00'));
    assert.equal(agendaWeekStart(Date.parse('2026-11-29T23:59:00+08:00')), monday);
    assert.equal(agendaWeekStart(Date.parse('2026-11-30T00:00:00+08:00')), Date.parse('2026-11-30T00:00:00+08:00'));
  });
  it('取数窗口前后各留 1 天', () => {
    const w = agendaWeekWindow(Date.parse('2026-11-25T10:00:00+08:00'));
    assert.equal(w.from, '2026-11-21T16:00:00.000Z');
    assert.equal(w.to, '2026-11-30T16:00:00.000Z');
  });
});
