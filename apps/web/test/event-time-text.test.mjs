import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { eventTimeText } from '../src/lib/utils.ts';

describe('eventTimeText', () => {
  it('unknown 端点只显示日期，不显示占位时刻', () => {
    const text = eventTimeText('2026-11-24T00:00:00+08:00', '2026-12-10T23:59:59+08:00', 'unknown', 'unknown');
    assert.equal(text, '2026/11/24 → 2026/12/10');
  });
  it('exact 端点保留时间', () => {
    assert.equal(eventTimeText('2026-11-24T17:00:00+08:00', '2026-12-10T09:59:00+08:00'), '11-24 17:00 → 12-10 09:59');
  });
});
