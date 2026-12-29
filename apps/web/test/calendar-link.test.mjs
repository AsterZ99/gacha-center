import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { calendarEventLink } from '../src/lib/calendar-link.ts';

describe('事件日历深链', () => {
  it('20 天前结束的事件窗口仍覆盖该事件', () => {
    const link = calendarEventLink({ id: 42, startsAt: '2026-11-01T02:00:00.000Z', endsAt: '2026-11-05T02:00:00.000Z' });
    const params = new URL(link, 'http://x').searchParams;
    assert.equal(params.get('eventId'), '42');
    assert.ok(Date.parse(params.get('from')) <= Date.parse('2026-11-01T02:00:00.000Z'));
    assert.ok(Date.parse(params.get('to')) >= Date.parse('2026-11-05T02:00:00.000Z'));
  });
  it('缺少时间锚点时只带 eventId', () => {
    assert.equal(calendarEventLink({ id: 7, startsAt: null, endsAt: null }), '/calendar?eventId=7');
  });
});
