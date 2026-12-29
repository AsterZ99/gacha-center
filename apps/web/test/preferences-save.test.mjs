import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { syncScopeAfterSaved } from '../src/lib/preferences-save.ts';

describe('preferences save response', () => {
  it('旧响应不覆盖用户最新选择', () => {
    assert.equal(syncScopeAfterSaved('all', 'followed', false), 'all');
  });
  it('最新响应回填实际保存值', () => {
    assert.equal(syncScopeAfterSaved('all', 'followed', true), 'followed');
    assert.equal(syncScopeAfterSaved('followed', 'all', true), 'all');
  });
});

describe('remote preferences race guard', () => {
  it('读取期间发生保存时拒绝迟到响应', async () => {
    const { canApplyRemotePreferences } = await import('../src/lib/preferences-save.ts');
    const base = { readSaveSeq: 1, currentSaveSeq: 2, readSeq: 1, currentReadSeq: 1, pendingSync: false };
    assert.equal(canApplyRemotePreferences(base), false);
    assert.equal(canApplyRemotePreferences({ ...base, currentSaveSeq: 1 }), true);
    assert.equal(canApplyRemotePreferences({ ...base, currentSaveSeq: 1, pendingSync: true }), false);
    assert.equal(canApplyRemotePreferences({ ...base, currentSaveSeq: 1, readSeq: 2 }), false);
  });
});
