import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { pendingBadgeLabel } from '../src/lib/pending-badge.ts';

describe('待审徽标文案', () => {
  it('0 与非法值返回空串（不渲染徽标）', () => {
    assert.equal(pendingBadgeLabel(0), '');
    assert.equal(pendingBadgeLabel(-3), '');
    assert.equal(pendingBadgeLabel(Number.NaN), '');
    assert.equal(pendingBadgeLabel(Number.POSITIVE_INFINITY), '');
  });

  it('1–99 原样显示', () => {
    assert.equal(pendingBadgeLabel(1), '1');
    assert.equal(pendingBadgeLabel(50), '50');
    assert.equal(pendingBadgeLabel(99), '99');
  });

  it('回归：超过 99 折叠成 99+（接口 limit 会截断 items，必须用 total 而不是 items.length）', () => {
    assert.equal(pendingBadgeLabel(100), '99+');
    assert.equal(pendingBadgeLabel(120), '99+');
    assert.equal(pendingBadgeLabel(120.9), '99+');
  });
});
