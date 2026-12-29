import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { toggleGameServerSelection } from '../src/lib/calendar-game-filter.ts';

describe('日历游戏第一层筛选', () => {
  it('未选/部分选中时点击游戏 → 选中该游戏全部启用区服', () => {
    assert.deepEqual(toggleGameServerSelection([], ['zzz']), ['zzz']);
    assert.deepEqual(toggleGameServerSelection(['genshin'], ['zzz-cn', 'zzz-b']), ['genshin', 'zzz-cn', 'zzz-b']);
  });

  it('已全选时再次点击 → 只移除该游戏区服', () => {
    assert.deepEqual(toggleGameServerSelection(['genshin', 'zzz-cn', 'zzz-b'], ['zzz-cn', 'zzz-b']), ['genshin']);
  });

  it('空区服不改变选择', () => {
    assert.deepEqual(toggleGameServerSelection(['genshin'], []), ['genshin']);
  });
});
