// 人工确认后的采集保护：上游旧值不得覆盖；追平自动解除；无覆盖正常更新
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { manualOverrideDecision } from '../src/sync-store.ts';

const confirmed = { manualOverride: 1, startsAt: 1000, endsAt: 2000, startsConfidence: 'inferred', endsConfidence: 'exact' };

describe('manualOverrideDecision', () => {
  it('无人工覆盖 → none', () => {
    assert.equal(manualOverrideDecision({ ...confirmed, manualOverride: 0 }, { startsAt: 3000, endsAt: 4000, startsConfidence: 'exact', endsConfidence: 'exact' }), 'none');
  });
  it('上游仍返回旧值 → keep（不得覆盖人工确认）', () => {
    assert.equal(manualOverrideDecision(confirmed, { startsAt: 1000, endsAt: 3000, startsConfidence: 'inferred', endsConfidence: 'exact' }), 'keep');
    assert.equal(manualOverrideDecision(confirmed, { startsAt: 900, endsAt: 2000, startsConfidence: 'inferred', endsConfidence: 'exact' }), 'keep');
  });
  it('上游追平人工确认值 → clear（自动解除覆盖）', () => {
    assert.equal(manualOverrideDecision(confirmed, { startsAt: 1000, endsAt: 2000, startsConfidence: 'inferred', endsConfidence: 'exact' }), 'clear');
  });
  it('NULL 时间语义一致才 clear', () => {
    const nullStart = { ...confirmed, startsAt: null };
    assert.equal(manualOverrideDecision(nullStart, { startsAt: null, endsAt: 2000, startsConfidence: 'unknown', endsConfidence: 'exact' }), 'keep');
    assert.equal(manualOverrideDecision(nullStart, { startsAt: null, endsAt: 2000, startsConfidence: 'inferred', endsConfidence: 'exact' }), 'clear');
  });
});
