// 鸣潮活动侧结构回归：旧 recommend/tag5、新 game/tag5+3、缺失时间保留。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseWuwaEventPayload, createWuwaEventOverride, createSyncRecordOverrides } from '../src/wuwa-event.ts';

const NOW = Date.parse('2026-11-30T00:00:00Z');
const load = async (name) => JSON.parse(await readFile(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

describe('wuwa event parser', () => {
  it('旧结构 recommend/tag5 仍可解析', async () => {
    const items = parseWuwaEventPayload(await load('wuwa-events-old.json'), NOW);
    assert.equal(items.length, 1);
    assert.equal(items[0].title, '旧结构活动');
    assert.equal(items[0].startTs, 1795575600000);
  });

  it('新结构 game/tag5+3 可解析，缺失时间保留标题/原文', async () => {
    const items = parseWuwaEventPayload(await load('wuwa-events-new.json'), NOW);
    const titles = items.map((i) => i.title);
    assert.ok(titles.includes('[回音盈域] 养成材料限时双倍活动'));
    assert.ok(titles.includes('[拉海洛方块・逆转]休闲活动'));
    assert.ok(titles.includes('无时间活动，保留原文'));
    assert.ok(titles.includes('第二索拉学院'));
    const missing = items.find((i) => i.title === '无时间活动，保留原文');
    assert.equal(missing.startTs, null);
    assert.equal(missing.endTs, null);
    assert.match(missing.raw, /活动时间待公布/);
  });

  it('null/空字符串不变成 1970，倒序丢弃，越界不抛错', async () => {
    const items = parseWuwaEventPayload(await load('wuwa-events-invalid.json'), NOW);
    const titles = items.map((i) => i.title);
    assert.ok(titles.includes('结束缺失'));
    assert.ok(titles.includes('开始缺失'));
    assert.ok(titles.includes('空字符串'));
    assert.ok(titles.includes('越界时间'));
    assert.ok(titles.includes('超出数据库范围'));
    assert.ok(titles.includes('零开始'));
    assert.ok(titles.includes('零结束'));
    assert.ok(titles.includes('空白时间'));
    assert.ok(titles.includes('布尔时间'));
    assert.equal(titles.includes('倒序窗口'), false);
    const nullEnd = items.find((i) => i.title === '结束缺失');
    assert.equal(nullEnd.endTs, null);
    const nullStart = items.find((i) => i.title === '开始缺失');
    assert.equal(nullStart.startTs, null);
    const huge = items.find((i) => i.title === '越界时间');
    assert.equal(huge.startTs, null);
    assert.equal(huge.endTs, null);
    const year10000 = items.find((i) => i.title === '超出数据库范围');
    assert.equal(year10000.startTs, null);
    assert.equal(year10000.endTs, null);
    const zeroStart = items.find((i) => i.title === '零开始');
    assert.equal(zeroStart.startTs, null);
    const zeroEnd = items.find((i) => i.title === '零结束');
    assert.equal(zeroEnd.endTs, null);
    for (const title of ['空白时间', '布尔时间']) {
      const item = items.find((i) => i.title === title);
      assert.equal(item.startTs, null, title);
      assert.equal(item.endTs, null, title);
    }
  });

  it('定时/手动入口共用同一组 record override', () => {
    const overrides = createSyncRecordOverrides();
    assert.deepEqual(overrides.map((o) => o.gameServerId), ['wuwa', 'hl']);
  });

  it('override 只替换 events，gacha 原样保留；抓取失败只降级活动侧', async () => {
    const newPayload = await load('wuwa-events-new.json');
    const base = { gacha: [{ title: '卡池保持' }], events: [], gachaFail: null, eventFail: { kind: 'nomatch' } };
    const fetcher = async (url) => ({
      ok: true,
      json: async () => String(url).endsWith('entrypoint.json')
        ? { contentUrl: ['https://example.test/notice/'] }
        : newPayload,
    });
    const override = createWuwaEventOverride(fetcher, () => NOW);
    const rec = await override.refresh(base, {});
    assert.deepEqual(rec.gacha, base.gacha);
    assert.ok(rec.events.length >= 3);
    assert.equal(rec.eventFail, null);

    const failed = await createWuwaEventOverride(async () => ({ ok: false, status: 500 }), () => NOW).refresh(base, {});
    assert.deepEqual(failed.gacha, base.gacha);
    assert.equal(failed.eventFail.kind, 'down');
  });
});
