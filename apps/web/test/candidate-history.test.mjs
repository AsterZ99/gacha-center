import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { candidateStatusLabel, filterCandidates, historyRows } from '../src/lib/candidate-history.ts';

const NOW = Date.parse('2026-11-25T00:00:00+08:00');
const iso = (daysAgo) => new Date(NOW - daysAgo * 86400000).toISOString();
const item = (over = {}) => ({
  id: 1, gameServerId: 'hsr', kind: 'event', title: '活动', subtitle: null,
  startsAt: null, endsAt: null, startsConfidence: 'unknown', endsConfidence: 'unknown',
  sourceUrl: 'https://example.com', sourceLabel: '官方公告', sourceTrust: 'official',
  evidence: null, sourceKey: 'community-wiki', sourceNamespace: 'ns', sourceNoticeId: 'n', sourceItemId: 'i',
  status: 'pending', targetEventId: null, targetEvent: null, reviewNote: null, reviewedBy: null,
  reviewedAt: null, createdAt: iso(1), updatedAt: iso(1), ...over,
});

describe('候选历史筛选', () => {
  it('按状态与最近 N 天（审核时间优先）过滤', () => {
    const items = [
      item({ id: 1, status: 'pending', createdAt: iso(20) }),
      item({ id: 2, status: 'accepted', reviewedAt: iso(2) }),
      item({ id: 3, status: 'accepted', reviewedAt: iso(40) }),
      item({ id: 4, status: 'rejected', reviewedAt: iso(1) }),
    ];
    assert.deepEqual(filterCandidates(items, { status: 'pending', now: NOW }).map((i) => i.id), [1]);
    assert.deepEqual(filterCandidates(items, { status: 'accepted', days: 7, now: NOW }).map((i) => i.id), [2]);
    assert.deepEqual(filterCandidates(items, { status: 'all', days: 7, now: NOW }).map((i) => i.id), [2, 4]);
    assert.equal(candidateStatusLabel('rejected'), '已驳回');
  });

  it('历史卡：原候选值 vs 当前正式排期，不生成确认后预览', () => {
    const c = item({
      id: 9, status: 'accepted', title: '候选标题', startsAt: iso(2), endsAt: iso(1),
      startsConfidence: 'inferred', endsConfidence: 'exact',
      targetEvent: {
        id: 12, title: '正式标题', startsAt: iso(5), endsAt: iso(3),
        startsConfidence: 'exact', endsConfidence: 'exact', status: 'ended', externalKey: 'k',
        updatedAt: iso(1), version: 2,
      },
    });
    const rows = historyRows(c, c.targetEvent);
    const byKey = Object.fromEntries(rows.map((r) => [r.key, r]));
    assert.equal(byKey.title.original, '候选标题');
    assert.equal(byKey.title.formal, '正式标题');
    assert.equal(byKey.end.original, c.endsAt);
    assert.equal(byKey.end.formal, c.targetEvent.endsAt);
    assert.equal(byKey.startConfidence.original, 'inferred');
    assert.equal(byKey.startConfidence.formal, 'exact');
    assert.equal(byKey.status.formal, 'ended');
    assert.equal(rows.some((r) => r.label.includes('确认后')), false);
  });

  it('搜索标题/来源/备注，大小写不敏感', () => {
    const items = [
      item({ id: 1, title: '银狼复刻', sourceLabel: '官方公告' }),
      item({ id: 2, title: '活动', sourceLabel: '社区 Wiki', reviewNote: '证据不足' }),
    ];
    assert.equal(filterCandidates(items, { status: 'all', query: '银狼', now: NOW }).length, 1);
    assert.equal(filterCandidates(items, { status: 'all', query: '社区 wiki', now: NOW })[0].id, 2);
    assert.equal(filterCandidates(items, { status: 'all', query: '证据', now: NOW })[0].id, 2);
    assert.equal(filterCandidates(items, { status: 'all', query: '不存在', now: NOW }).length, 0);
  });
});
