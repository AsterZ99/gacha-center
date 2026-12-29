import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DAY_MINUTES, TODO_BUCKETS, TODO_GROUP_PAGE_SIZE, compareTodos, groupTodos, nextGroupLimit,
  sliceGroup, sortTodos, todoBucket, todoRemainingLabel,
} from '../src/lib/todo-groups.ts';

// 服务端真实形状（apps/server/src/dto.ts）：`remainingMinutes` 只在「有结束时间且未结束」时才有值，
// 已结束与结束时间未知都返回 null —— 回归用例必须按这个形状写，不能用负数代表已结束。
const todo = (id, over = {}) => ({
  id, remainingMinutes: null, endsAt: '2026-12-20T03:59:00+08:00', effectiveStatus: 'active', ...over,
});
const active = (id, remainingMinutes, endsAt = '2026-12-20T03:59:00+08:00') => todo(id, { remainingMinutes, endsAt });
const ended = (id, endsAt = '2026-12-10T13:59:00+08:00') => todo(id, { remainingMinutes: null, endsAt, effectiveStatus: 'ended' });
const unknown = (id) => todo(id, { remainingMinutes: null, endsAt: null });

describe('待办时间桶', () => {
  it('边界：0/1440 归临期，1441 起归 7 天内，10080 仍是 7 天内，10081 归更晚', () => {
    assert.equal(todoBucket(active(1, 0)), 'urgent');
    assert.equal(todoBucket(active(2, 1440)), 'urgent');
    assert.equal(todoBucket(active(3, 1441)), 'week');
    assert.equal(todoBucket(active(4, 7 * DAY_MINUTES)), 'week');
    assert.equal(todoBucket(active(5, 7 * DAY_MINUTES + 1)), 'later');
  });

  it('回归：已结束（remainingMinutes=null + effectiveStatus=ended）归「已结束」，不是「时间待定」', () => {
    assert.equal(todoBucket(ended(1)), 'ended');
    assert.equal(todoBucket(ended(2, '2026-12-01T03:59:00+08:00')), 'ended');
  });

  it('结束时间未知（endsAt 为空）归「时间待定」', () => {
    assert.equal(todoBucket(unknown(1)), 'unknown');
    assert.equal(todoBucket(todo(2, { endsAt: null, effectiveStatus: 'scheduled' })), 'unknown');
  });

  it('日期级 unknown 有 endsAt 也归「时间待定」，不进临期组', () => {
    const dateOnly = todo(1, { remainingMinutes: 6 * 60, endsConfidence: 'unknown' });
    assert.equal(todoBucket(dateOnly), 'unknown');
    assert.equal(todoRemainingLabel(dateOnly), '具体时刻待定');
  });

  it('兜底：结束时间已过但状态未归一到 ended（cancelled / postponed / vanished）仍归「已结束」', () => {
    for (const status of ['cancelled', 'postponed', 'vanished']) {
      assert.equal(todoBucket(todo(1, { effectiveStatus: status })), 'ended', status);
    }
  });

  it('防御：remainingMinutes 为负数归「已结束」', () => {
    assert.equal(todoBucket(active(1, -1)), 'ended');
  });
});

describe('临期优先排序', () => {
  it('24 小时内最前，其次剩余时间，已结束在更晚之后，时间未知最后', () => {
    const items = [
      unknown(1), active(2, 5000), active(3, 60), ended(4), active(5, 3000), active(6, 900),
    ];
    assert.deepEqual(sortTodos(items).map((i) => i.id), [3, 6, 5, 2, 4, 1]);
  });

  it('同桶按剩余分钟升序，再按 id 升序；不改动原数组', () => {
    const items = [active(9, 100), active(3, 100), active(5, 50)];
    const sorted = sortTodos(items);
    assert.deepEqual(sorted.map((i) => i.id), [5, 3, 9]);
    assert.deepEqual(items.map((i) => i.id), [9, 3, 5]);
  });

  it('「已结束」组内按结束时间降序（最近结束的在前）', () => {
    const items = [
      ended(1, '2026-12-01T03:59:00+08:00'),
      ended(2, '2026-12-10T13:59:00+08:00'),
      ended(3, '2026-12-05T03:59:00+08:00'),
    ];
    assert.deepEqual(sortTodos(items).map((i) => i.id), [2, 3, 1]);
  });

  it('compareTodos 直接可作 Array#sort 的比较器', () => {
    const items = [unknown(1), active(2, 10)];
    items.sort(compareTodos);
    assert.deepEqual(items.map((i) => i.id), [2, 1]);
  });
});

describe('分组', () => {
  it('组序固定为 TODO_BUCKETS，空组不出现，组内保持传入顺序', () => {
    const items = sortTodos([
      unknown(1), active(2, 20000), active(3, 30), ended(4), active(5, 2000), active(6, 120),
    ]);
    const groups = groupTodos(items);
    assert.deepEqual(groups.map((g) => g.key), ['urgent', 'week', 'later', 'ended', 'unknown']);
    assert.deepEqual(groups.map((g) => g.items.map((i) => i.id)), [[3, 6], [5], [2], [4], [1]]);
    assert.equal(groups[0].label, TODO_BUCKETS[0].label);
  });

  it('回归：已结束样本只会出现在「已结束」组，不会混进「时间待定」', () => {
    const groups = groupTodos(sortTodos([ended(1), unknown(2), active(3, 60)]));
    const byKey = Object.fromEntries(groups.map((g) => [g.key, g.items.map((i) => i.id)]));
    assert.deepEqual(byKey.ended, [1]);
    assert.deepEqual(byKey.unknown, [2]);
    assert.deepEqual(byKey.urgent, [3]);
  });

  it('只有一个桶时也只返回一个组', () => {
    const groups = groupTodos([active(1, 10), active(2, 20)]);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].key, 'urgent');
    assert.equal(groups[0].items.length, 2);
  });

  it('空输入返回空数组', () => {
    assert.deepEqual(groupTodos([]), []);
  });
});

describe('行内「剩余」文案（与分组同源）', () => {
  it('回归：已结束（remainingMinutes=null + effectiveStatus=ended）显示「已结束」，不是「时间待定」', () => {
    assert.equal(todoRemainingLabel(ended(1)), '已结束');
    assert.equal(todoRemainingLabel(ended(2, '2026-12-01T03:59:00+08:00')), '已结束');
    // 兜底：结束时间已过但状态未归一到 ended
    assert.equal(todoRemainingLabel(todo(3, { effectiveStatus: 'cancelled' })), '已结束');
  });

  it('结束时间确实缺失才显示「时间待定」', () => {
    assert.equal(todoRemainingLabel(unknown(1)), '时间待定');
  });

  it('未结束的按剩余分钟格式化', () => {
    assert.equal(todoRemainingLabel(active(1, 30)), '30 分钟');
    assert.equal(todoRemainingLabel(active(2, 60)), '1 小时');
    assert.equal(todoRemainingLabel(active(3, 2880)), '2 天');
  });
});

describe('渐进披露', () => {
  it('每组默认只显示前 N 条，并给出剩余条数', () => {
    const group = groupTodos(Array.from({ length: 20 }, (_, i) => active(i + 1, 60 + i)))[0];
    const slice = sliceGroup(group, TODO_GROUP_PAGE_SIZE);
    assert.equal(slice.visible.length, TODO_GROUP_PAGE_SIZE);
    assert.equal(slice.hiddenCount, 20 - TODO_GROUP_PAGE_SIZE);
    assert.deepEqual(slice.visible.map((i) => i.id), group.items.slice(0, 8).map((i) => i.id));
    assert.equal(slice.items.length, 20, '全量仍在 items 里，显示更多不重新请求');
  });

  it('limit 不超过组内条数时不再有隐藏项；limit ≤ 0 / 非有限值视为全部显示', () => {
    const group = groupTodos([active(1, 60), active(2, 90)])[0];
    assert.equal(sliceGroup(group, 2).hiddenCount, 0);
    assert.equal(sliceGroup(group, 99).hiddenCount, 0);
    assert.equal(sliceGroup(group, 0).visible.length, 2);
    assert.equal(sliceGroup(group, Number.NaN).visible.length, 2);
  });

  it('「显示更多」每次加一页，且不超过该组总数', () => {
    assert.equal(nextGroupLimit(undefined, 30), 16);
    assert.equal(nextGroupLimit(16, 30), 24);
    assert.equal(nextGroupLimit(24, 30), 30);
    assert.equal(nextGroupLimit(28, 30), 30);
    assert.equal(nextGroupLimit(undefined, 3), 3);
  });
});
