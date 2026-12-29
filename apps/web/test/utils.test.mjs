// 前端纯工具函数单测（不依赖 DOM；随 gate 一起跑）
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { cn, remainingText, eventTimeText } from '../src/lib/utils.ts';

describe('cn', () => {
  it('合并 class 并去掉冲突的 tailwind 工具类', () => {
    assert.equal(cn('p-2', 'p-4'), 'p-4');
    assert.equal(cn('text-sm', undefined, 'font-medium'), 'text-sm font-medium');
    assert.equal(cn('p-2', null, ''), 'p-2');
  });
});

describe('remainingText', () => {
  it('分钟/小时/天/已结束/待定', () => {
    assert.equal(remainingText(45), '45 分钟');
    assert.equal(remainingText(3 * 60), '3 小时');
    assert.equal(remainingText(3 * 1440), '3 天');
    assert.equal(remainingText(-90), '已结束 2 小时');
    assert.equal(remainingText(-2 * 1440), '已结束 2 天');
    assert.equal(remainingText(null), '时间待定');
  });
});

describe('eventTimeText', () => {
  it('把 RFC3339 转成简短本地展示（保留服务端偏移）', () => {
    assert.equal(
      eventTimeText('2026-11-11T10:00:00+08:00', '2026-12-02T11:59:00+08:00'),
      '11-11 10:00 → 12-02 11:59',
    );
    assert.equal(eventTimeText(null, null), '? → ?');
  });
});
