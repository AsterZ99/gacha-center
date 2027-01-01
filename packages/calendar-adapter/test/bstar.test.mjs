import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { fetchBstarRecord, htmlText, parseWindowFromText, BSTAR_ENTRY } from '../src/custom-bstar.ts';
import { inferConfidenceFromRaw, mergeMainAndDetail, normalizeSide } from '../src/normalize.ts';

describe('蓝色星原公告解析', () => {
  it('解析精确起止与开服后起点', () => {
    const exact = parseWindowFromText('2026年12月1日 10:00 - 2026年12月17日 03:59（UTC+8）');
    assert.equal(exact.startTs, Date.parse('2026-12-01T10:00:00+08:00'));
    assert.equal(exact.endTs, Date.parse('2026-12-17T03:59:00+08:00'));
    const afterOpen = parseWindowFromText('2026年11月26日开服后 - 2026年12月17日 03:59');
    assert.equal(afterOpen.startTs, null);
    assert.equal(afterOpen.endTs, Date.parse('2026-12-17T03:59:00+08:00'));
  });

  it('strong/span 行内标签不会拆散窗口文本，倒序窗口被拒绝', () => {
    const html = '<p>观测时间</p><p><strong>2026年12月1日 10:00</strong> - <strong>2026年12月17日 03:59</strong></p>';
    const parsed = parseWindowFromText(htmlText(html));
    assert.equal(parsed.startTs, Date.parse('2026-12-01T10:00:00+08:00'));
    assert.equal(parsed.endTs, Date.parse('2026-12-17T03:59:00+08:00'));
    assert.equal(parseWindowFromText('2026年12月17日 03:59 - 2026年12月1日 10:00'), null);
  });

  it('连字符区间的结束端点不会被起点“更新后”误标 inferred', () => {
    const raw = '2026年12月17日更新后 - 2027年1月5日 03:59（UTC+8）';
    assert.equal(inferConfidenceFromRaw(raw, 'start', Date.parse('2026-12-17T00:00:00+08:00')).confidence, 'inferred');
    assert.equal(inferConfidenceFromRaw(raw, 'end', Date.parse('2027-01-05T03:59:00+08:00')).confidence, 'exact');
    for (const sep of ['–', '—']) {
      const rawNoSpace = `2026年12月17日更新后${sep}2027年1月5日 03:59`;
      assert.equal(inferConfidenceFromRaw(rawNoSpace, 'start', Date.parse('2026-12-17T00:00:00+08:00')).confidence, 'inferred');
      assert.equal(inferConfidenceFromRaw(rawNoSpace, 'end', Date.parse('2027-01-05T03:59:00+08:00')).confidence, 'exact', `无空格 ${sep} 也必须切分`);
    }
    for (const rawOneSide of [
      '2026年12月17日更新后- 2027年1月5日 03:59',
      '2026年12月17日更新后 -2027年1月5日 03:59',
    ]) {
      assert.equal(inferConfidenceFromRaw(rawOneSide, 'start', Date.parse('2026-12-17T00:00:00+08:00')).confidence, 'inferred');
      assert.equal(inferConfidenceFromRaw(rawOneSide, 'end', Date.parse('2027-01-05T03:59:00+08:00')).confidence, 'exact', 'ASCII 连字符仅一侧空格也必须切分');
    }
  });

  it('去标签后保留日期文本，不把概率公示当活动', async () => {
    const html = '<style>x</style><p>亲爱的星临者，</p><p>观测时间</p><p>2026年11月26日开服后 - 2026年12月17日 03:59</p>';
    assert.match(htmlText(html), /2026年11月26日开服后/);
    const calls = [];
    const fakeFetch = async (url) => {
      calls.push(String(url));
      if (String(url).includes('pagelatestlist')) {
        const page = new URL(String(url)).searchParams.get('page');
        return {
          ok: true, status: 200,
          json: async () => ({ code: 0, data: { rows: page === '1' ? [
            { id: '1', title: '羁点观测「绯影入怀」', type: 'notice', startTime: 1 },
            { id: '2', title: '玩法概率公示', type: 'notice', startTime: 1 },
          ] : [] } }),
        };
      }
      if (String(url).includes('getdetail')) return { ok: true, status: 200, json: async () => ({ code: 0, data: { contentUrl: 'https://example.test/content.html' } }) };
      return { ok: true, status: 200, text: async () => html };
    };
    const rec = await fetchBstarRecord(fakeFetch, 1);
    assert.equal(rec.gacha.length, 1);
    assert.equal(rec.gacha[0].title, '羁点观测「绯影入怀」');
    assert.equal(rec.gacha[0].sourceNamespace, 'manjuu-bstar-announcement');
    assert.equal(rec.gacha[0].noticeId, '1');
    assert.equal(rec.gacha[0].itemId, 'window');
    assert.equal(rec.events.length, 0);
    assert.ok(calls.some((url) => url.includes('page=1')));
  });
});


describe('蓝色星原稳定身份归一', () => {
  it('自定义来源显式传递公告四元组，不丢 stable identity', () => {
    const rec = {
      name: '蓝色星原：旅谣·国服',
      gacha: [{ title: '观测', sourceNamespace: 'manjuu-bstar-announcement', noticeId: '42', itemId: 'window', startTs: null, endTs: 1796068800000, raw: '开服后 - 2026年12月1日 03:59' }],
      events: [],
    };
    const items = normalizeSide(BSTAR_ENTRY, rec, BSTAR_ENTRY.sources[0]);
    assert.equal(items[0].sourceNamespace, 'manjuu-bstar-announcement');
    assert.equal(items[0].noticeId, '42');
    assert.equal(items[0].itemId, 'window');
  });
});


describe('稳定身份去重', () => {
  const base = { gameServerId: 'bstar-cn', kind: 'gacha', title: '观测', startsAt: 1, endsAt: 2, sourceKey: 'bstar-cn:gacha', sourceTrust: 'official' };
  it('同标题同窗口但不同公告不合并', () => {
    const items = mergeMainAndDetail([
      { ...base, sourceNamespace: 'manjuu-bstar-announcement', noticeId: '1', itemId: 'window' },
      { ...base, sourceNamespace: 'manjuu-bstar-announcement', noticeId: '2', itemId: 'window' },
    ]);
    assert.equal(items.length, 2);
  });
  it('同一公告的主条/明细仍可合并', () => {
    const items = mergeMainAndDetail([
      { ...base, title: '观测', sourceNamespace: 'manjuu-bstar-announcement', noticeId: '1', itemId: 'window' },
      { ...base, title: '观测 说明', sourceNamespace: 'manjuu-bstar-announcement', noticeId: '1', itemId: 'window' },
    ]);
    assert.equal(items.length, 1);
  });
});
