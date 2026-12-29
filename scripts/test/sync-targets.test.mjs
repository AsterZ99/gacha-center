import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseIdsArg, readArg } from '../sync-targets.ts';

describe('CLI 限流参数解析', () => {
  it('未提供 --ids 才是全量', () => {
    assert.equal(parseIdsArg(['node', 'sync']), undefined);
  });
  it('支持空格与等号写法', () => {
    assert.deepEqual(parseIdsArg(['node', 'sync', '--ids', 'hsr,zzz']), ['hsr', 'zzz']);
    assert.deepEqual(parseIdsArg(['node', 'sync', '--ids=hsr,zzz']), ['hsr', 'zzz']);
  });
  it('显式空值一律报错，不回退全量', () => {
    for (const argv of [['--ids'], ['--ids', '--trigger', 'manual'], ['--ids='], ['--ids', ','], ['--ids=,']]) {
      assert.throws(() => parseIdsArg(['node', 'sync', ...argv]), /--ids 已提供但为空/);
    }
  });
  it('通用参数支持等号写法', () => {
    assert.equal(readArg(['--trigger=manual'], 'trigger', 'cron'), 'manual');
    assert.equal(readArg(['--trigger', 'manual'], 'trigger', 'cron'), 'manual');
    assert.equal(readArg([], 'trigger', 'cron'), 'cron');
  });
});
