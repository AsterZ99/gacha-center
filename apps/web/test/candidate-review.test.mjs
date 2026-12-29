// 候选核对纯函数：确认后实际值 / 单侧时间日历深链
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { candidateCalendarLink, effectiveReviewValues, effectiveRows } from '../src/lib/candidate-review.ts';

const NOW = Date.parse('2026-11-24T00:00:00+08:00');
const T = (iso) => Date.parse(iso);
const ISO = (ms) => new Date(ms).toISOString();

function target(over = {}) {
  return {
    id: 12, title: '正式活动', startsAt: ISO(NOW - 2 * 86400000), endsAt: ISO(NOW + 5 * 86400000),
    startsConfidence: 'exact', endsConfidence: 'exact', status: 'active', externalKey: 'k',
    updatedAt: ISO(NOW), version: 3, ...over,
  };
}
function candidate(over = {}) {
  return {
    id: 4, gameServerId: 'hsr', kind: 'event', title: '候选说明标题', subtitle: null,
    startsAt: null, endsAt: ISO(NOW + 2 * 86400000), startsConfidence: 'unknown', endsConfidence: 'exact',
    sourceUrl: 'https://example.com/c', sourceLabel: '官方公告', sourceTrust: 'official',
    evidence: null, sourceKey: 'k', sourceNamespace: 'ns', sourceNoticeId: 'n', sourceItemId: 'i',
    status: 'pending', targetEventId: 12, reviewNote: null, reviewedBy: null, reviewedAt: null,
    targetEvent: target(), createdAt: ISO(NOW), updatedAt: ISO(NOW), ...over,
  };
}

describe('effectiveReviewValues', () => {
  it('只提交结束时间：开始/开始可信度沿用正式值，标题保留正式标题', () => {
    const t = target();
    const c = candidate({ targetEvent: t });
    const e = effectiveReviewValues(c, t, NOW);
    assert.equal(e.title, t.title);
    assert.equal(e.startsAt, t.startsAt);
    assert.equal(e.startsConfidence, 'exact');
    assert.equal(e.startInherited, true);
    assert.equal(e.endInherited, false);
    assert.equal(e.endsAt, c.endsAt);

    const rows = effectiveRows(c, t, NOW);
    const byKey = Object.fromEntries(rows.map((r) => [r.key, r]));
    assert.equal(byKey.title.changed, false, '标题不会被确认写入');
    assert.equal(byKey.start.changed, false, '未提交的开始不会变化');
    assert.equal(byKey.start.inherited, true);
    assert.equal(byKey.startConfidence.changed, false);
    assert.equal(byKey.end.changed, true, '提交的结束时间才是变化');
  });

  it('新建候选：确认后值就是候选值（无正式行）', () => {
    const c = candidate({ id: 5, targetEventId: null, targetEvent: null, startsAt: ISO(NOW + 86400000), startsConfidence: 'exact' });
    const e = effectiveReviewValues(c, null, NOW);
    assert.equal(e.title, c.title);
    assert.equal(e.startsAt, c.startsAt);
    assert.equal(e.startsConfidence, 'exact');
    const rows = effectiveRows(c, null, NOW);
    assert.equal(rows.every((r) => r.changed === false), true);
  });
});

describe('candidateCalendarLink', () => {
  it('目标只有结束时间（且已结束 50 天）：仍补齐 from/to 并可定位', () => {
    const oldEnd = ISO(NOW - 50 * 86400000);
    const t = target({ startsAt: null, startsConfidence: 'unknown', endsAt: oldEnd, status: 'ended' });
    const link = candidateCalendarLink(candidate({ targetEvent: t }));
    const url = new URL(link, 'http://localhost');
    assert.equal(url.searchParams.get('eventId'), '12');
    const from = Date.parse(url.searchParams.get('from'));
    const to = Date.parse(url.searchParams.get('to'));
    assert.ok(Number.isFinite(from) && Number.isFinite(to));
    assert.ok(from < T(oldEnd) && to > T(oldEnd), '事件结束时间必须落在窗口内');
  });

  it('无任何时间：只带 eventId，交给日历页提示', () => {
    const t = target({ startsAt: null, endsAt: null, startsConfidence: 'unknown', endsConfidence: 'unknown' });
    const link = candidateCalendarLink(candidate({ targetEvent: t, startsAt: null, endsAt: null }));
    const url = new URL(link, 'http://localhost');
    assert.equal(url.searchParams.get('eventId'), '12');
    assert.equal(url.searchParams.has('from'), false);
    assert.equal(url.searchParams.has('to'), false);
  });
});
