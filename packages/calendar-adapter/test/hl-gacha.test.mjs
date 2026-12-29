import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { fetchHlGachaItems, parseHlGachaWikitext, createHlGachaOverride } from '../src/hl-gacha.ts';
import { buildCatalog, normalizeSide } from '../src/normalize.ts';
import { DEFAULT_RULES, materializeReminders } from '../src/reminders.ts';

const wiki = `
{{建造模拟器/限时建造/存档区|2026.11.24-2026.12.10}}
{{建造模拟器/限时建造/存档区|莫洛托夫|2}}
{{建造模拟器/限时建造/存档区|锡诺普|2}}
{{建造模拟器/限时建造/存档区|2026.10.22-2026.11.05}}
{{建造模拟器/限时建造/存档区|水星号|2}}
`;
const NOW = Date.parse('2026-12-01T00:00:00+08:00');

describe('hl gacha BWiki', () => {
  it('解析日期区间与角色，过滤已结束期', () => {
    const items = parseHlGachaWikitext(wiki, NOW);
    assert.equal(items.length, 1);
    assert.equal(items[0].title, '限时建造：莫洛托夫、锡诺普');
    assert.equal(items[0].startTs, Date.parse('2026-11-24T00:00:00+08:00'));
    assert.equal(items[0].endTs, Date.parse('2026-12-10T23:59:59+08:00'));
    assert.equal(items[0].startsConfidence, 'unknown');
    assert.equal(items[0].endsConfidence, 'unknown');
  });

  it('buildCatalog 为 hl 增加 gacha 社区源', () => {
    const catalog = buildCatalog([{ id: 'hl', name: '碧蓝航线', eventSource: '官网公告' }]);
    const hl = catalog.find((e) => e.gameServerId === 'hl');
    assert.ok(hl?.sources.some((s) => s.sourceKey === 'hl:gacha' && s.trust === 'community'));
    assert.ok(hl?.sources.some((s) => s.sourceKey === 'hl:event'));
  });

  it('归一后日期保留但端点可信度 unknown，不满足精确提醒', () => {
    const catalog = buildCatalog([{ id: 'hl', name: '碧蓝航线', eventSource: '官网公告' }]);
    const entry = catalog.find((e) => e.gameServerId === 'hl');
    const source = entry.sources.find((s) => s.side === 'gacha');
    const rec = { gacha: parseHlGachaWikitext(wiki, NOW), events: [], gachaFail: null, eventFail: null };
    const out = normalizeSide(entry, rec, source);
    assert.equal(out[0].startsConfidence, 'unknown');
    assert.equal(out[0].endsConfidence, 'unknown');
    const event = out[0];
    const reminders = materializeReminders({
      events: [{
        id: 1, gameServerId: 'hl', kind: 'gacha', title: event.title,
        startsAt: event.startsAt, endsAt: event.endsAt,
        startsConfidence: event.startsConfidence, endsConfidence: event.endsConfidence,
        needsReview: false, isStale: false, status: 'active', progressStatus: null, timezone: 'Asia/Shanghai',
      }],
      subscriptions: [], rules: DEFAULT_RULES, now: NOW,
    });
    assert.equal(reminders.length, 0, '日期级未知时刻不得生成具体时刻提醒');
  });

  it('正文可读但无合法窗口 → unparsed/down，而不是 nomatch', async () => {
    const bad = '{{建造模拟器/限时建造/存档区|2026.11.24 – 2026.12.10}}';
    const fetcher = async () => ({ ok: true, json: async () => ({ parse: { wikitext: bad } }) });
    await assert.rejects(fetchHlGachaItems(fetcher, NOW), /unparsed/);
    const out = await createHlGachaOverride(fetcher, () => NOW).refresh({ gacha: [{ title: '旧卡池' }], events: [], gachaFail: null, eventFail: null }, {});
    assert.equal(out.gachaFail.kind, 'down');
    assert.deepEqual(out.gacha, [{ title: '旧卡池' }]);
  });

  it('第二期日期行格式变化 → 整轮失败，角色不污染第一期', async () => {
    const mixed = `{{建造模拟器/限时建造/存档区|2026.11.24-2026.12.10}}
{{建造模拟器/限时建造/存档区|莫洛托夫|2}}
{{建造模拟器/限时建造/存档区|2026.10.22 – 2026.11.05}}
{{建造模拟器/限时建造/存档区|水星号|2}}`;
    const fetcher = async () => ({ ok: true, json: async () => ({ parse: { wikitext: mixed } }) });
    await assert.rejects(fetchHlGachaItems(fetcher, NOW), /unparsed/);
    const out = await createHlGachaOverride(fetcher, () => NOW).refresh({ gacha: [{ title: '旧卡池' }], events: [], gachaFail: null, eventFail: null }, {});
    assert.equal(out.gachaFail.kind, 'down');
  });

  it('override 只替换 gacha，events 原样保留', async () => {
    const base = { events: [{ title: '活动' }], gacha: [], gachaFail: null, eventFail: null };
    const fetcher = async () => ({ ok: true, json: async () => ({ parse: { wikitext: wiki } }) });
    const out = await createHlGachaOverride(fetcher, () => NOW).refresh(base, {});
    assert.deepEqual(out.events, base.events);
    assert.equal(out.gacha.length, 1);
    assert.equal(out.gachaFail, null);
  });
});
