// P8 样板：鸣潮 —— 独立采集器完全在插件里，只用 SDK 上下文（fake fetch，不触网）。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseWuwaEventPayload, wuwaEventCollector, wuwaPluginModule } from '../examples/wuwa-plugin.ts';

const NOW = Date.parse('2026-11-30T00:00:00Z');

function payload() {
  const start = NOW + 3600_000;
  const end = NOW + 86400_000;
  return {
    game: [
      { id: '7001', tag: 5, tabTitle: '限时活动A', startTimeMs: start, endTimeMs: end },
      { id: '7002', tag: 7, tabTitle: '卡池排除' },
      { id: '7003', tag: 3, tabTitle: '活动B', startTimeMs: start, endTimeMs: end },
    ],
    recommend: [{ id: '7004', tag: 5, tabTitle: '旧结构活动', startTimeMs: start, endTimeMs: end }],
  };
}

function fakeFetch(url) {
  return Promise.resolve({
    ok: true,
    json: async () => String(url).endsWith('entrypoint.json')
      ? { contentUrl: ['https://example.test/notice/'] }
      : payload(),
  });
}

describe('P8 鸣潮独立采集器样板', () => {
  it('manifest 是 wuwa 插件，带一个独立 event 采集器 ref；source 匹配', () => {
    assert.equal(wuwaPluginModule.plugin.id, 'wuwa');
    assert.equal(wuwaPluginModule.plugin.servers[0].id, 'wuwa');
    assert.deepEqual(wuwaPluginModule.collectors.map((c) => c.id), ['wuwa-event-override']);
    const source = wuwaPluginModule.plugin.sources.find((s) => s.id === 'wuwa:event');
    assert.equal(source.collector.kind, 'custom');
    assert.equal(source.collector.ref, 'wuwa-event-override');
  });

  it('collect() 只接收 SDK context（fetch/now）并返回纯 CollectorItem[]', async () => {
    const result = await wuwaEventCollector.collect({ fetch: fakeFetch, now: () => NOW });
    const titles = result.items.map((i) => i.title);
    assert.equal(result.fail, undefined);
    assert.ok(titles.includes('限时活动A'));
    assert.ok(titles.includes('活动B'));
    assert.ok(titles.includes('旧结构活动'));
    assert.equal(titles.includes('卡池排除'), false, 'tag=7 卡池条目不应进入活动侧');
    assert.equal(result.items[0].tz, 'Asia/Shanghai');
    assert.equal(result.items[0].category, '限时活动');
  });

  it('无条目 → nomatch；解析函数可独立单测（不触网）', async () => {
    const empty = await wuwaEventCollector.collect({
      fetch: async () => ({ ok: true, json: async () => ({ contentUrl: ['https://example.test/n/'] }) }),
      now: () => NOW,
    });
    assert.deepEqual(empty.items, []);
    assert.equal(empty.fail.kind, 'nomatch');
    const parsed = parseWuwaEventPayload(payload(), NOW);
    assert.ok(parsed.length >= 3);
  });
});
