// 游戏插件设置页纯视图逻辑单测（节点内运行，不依赖 vue / 浏览器）。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  collapseVisibleKeys,
  expandVisibleKeys,
  filterPluginViews,
  hasPluginCustomization,
  isPluginFollowed,
  matchesPluginQuery,
  nonSourceConfigFields,
  pluginViewKey,
  visibleSourceCount,
} from '../src/lib/plugin-settings-view.ts';

function makeView(overrides = {}) {
  return {
    entry: { id: 'hl', servers: [{ id: 'hl:cn', regionLabel: '国服' }, { id: 'hl:jp', regionLabel: '日服' }] },
    gameId: 'hl',
    gameTitle: '碧蓝档案',
    config: [],
    sources: [
      { id: 'hl:event', label: '活动' },
      { id: 'hl:gacha', label: '卡池' },
    ],
    recurringTasks: [],
    monthlyCards: [],
    ...overrides,
  };
}

const views = [
  makeView(),
  makeView({
    entry: { id: 'wuwa', servers: [{ id: 'wuwa:cn', regionLabel: '国服' }] },
    gameId: 'wuwa',
    gameTitle: '鸣潮',
    sources: [{ id: 'wuwa:event', label: '活动' }],
    config: [
      { id: 'monthly-card-remind', label: '月卡提醒天数', type: 'text', defaultValue: '' },
      { id: 'source:wuwa:event', label: '来源开关', type: 'boolean' },
    ],
  }),
];

describe('pluginViewKey', () => {
  it('同一插件不同游戏生成不同 key', () => {
    assert.equal(pluginViewKey(makeView()), 'hl:hl');
    assert.equal(pluginViewKey(makeView({ gameId: 'hl-jp' })), 'hl:hl-jp');
  });
});

describe('visibleSourceCount', () => {
  it('缺省开关 = 全部启用', () => {
    assert.equal(visibleSourceCount(makeView()), 2);
    assert.equal(visibleSourceCount(makeView(), undefined), 2);
    assert.equal(visibleSourceCount(makeView(), {}), 2);
  });

  it('只有显式 false 才减少启用数', () => {
    assert.equal(visibleSourceCount(makeView(), { 'hl:gacha': false }), 1);
    assert.equal(visibleSourceCount(makeView(), { 'hl:gacha': true, 'hl:event': false }), 1);
    assert.equal(visibleSourceCount(makeView(), { unrelated: false }), 2);
  });

  it('无来源的视图计 0', () => {
    assert.equal(visibleSourceCount(makeView({ sources: [] })), 0);
  });
});

describe('hasPluginCustomization', () => {
  it('无任何覆盖 = 未自定义', () => {
    assert.equal(hasPluginCustomization(makeView()), false);
    assert.equal(hasPluginCustomization(makeView(), {
      themeOverrides: {}, sourceToggles: {}, configValues: {},
    }), false);
  });

  it('主题覆盖（非空）判为自定义，空对象不算', () => {
    assert.equal(hasPluginCustomization(makeView(), { themeOverrides: { hl: { brandColor: '#123456' } } }), true);
    assert.equal(hasPluginCustomization(makeView(), { themeOverrides: { hl: {} } }), false);
    assert.equal(hasPluginCustomization(makeView(), { themeOverrides: { wuwa: { brandColor: '#123456' } } }), false);
  });

  it('任一来源被显式关闭判为自定义', () => {
    assert.equal(hasPluginCustomization(makeView(), { sourceToggles: { 'hl:gacha': false } }), true);
    assert.equal(hasPluginCustomization(makeView(), { sourceToggles: { 'hl:gacha': true } }), false);
  });

  it('非来源配置偏离默认判为自定义；等于默认 / 未存储不算', () => {
    const v = makeView({
      config: [
        { id: 'remind', label: '提醒天数', type: 'text', defaultValue: '3' },
        { id: 'enabled', label: '启用', type: 'boolean', defaultValue: true },
        { id: 'source:hl:event', label: '来源开关', type: 'boolean' },
      ],
    });
    assert.equal(hasPluginCustomization(v, { configValues: { remind: '3' } }), false);
    assert.equal(hasPluginCustomization(v, { configValues: { remind: '7' } }), true);
    assert.equal(hasPluginCustomization(v, { configValues: { enabled: true } }), false);
    assert.equal(hasPluginCustomization(v, { configValues: { enabled: false } }), true);
    // 未存储 = 跟随默认，不算自定义
    assert.equal(hasPluginCustomization(v, { configValues: {} }), false);
  });

  it('来源布尔字段（source: 前缀）不参与配置自定义判定', () => {
    const v = makeView({
      config: [{ id: 'source:hl:event', label: '来源开关', type: 'boolean', defaultValue: true }],
    });
    assert.equal(hasPluginCustomization(v, { configValues: { 'source:hl:event': false } }), false);
    assert.equal(nonSourceConfigFields(v.config).length, 0);
  });
});

describe('matchesPluginQuery', () => {
  const v = makeView({
    config: [{ id: 'monthly-card-remind', label: '月卡提醒天数', type: 'text' }],
  });

  it('空 / 纯空白关键词不过滤', () => {
    assert.equal(matchesPluginQuery(v, ''), true);
    assert.equal(matchesPluginQuery(v, '   '), true);
    assert.equal(matchesPluginQuery(v, null), true);
    assert.equal(matchesPluginQuery(v, undefined), true);
  });

  it('匹配游戏名 / gameId / 插件 id', () => {
    assert.equal(matchesPluginQuery(v, '碧蓝'), true);
    assert.equal(matchesPluginQuery(v, 'HL'), true);
    assert.equal(matchesPluginQuery(v, 'hl'), true);
  });

  it('匹配区服 id / 来源 id · label / 配置字段 label', () => {
    assert.equal(matchesPluginQuery(v, 'hl:jp'), true);
    assert.equal(matchesPluginQuery(v, '日服'), true, '区服中文名应参与搜索');
    assert.equal(matchesPluginQuery(v, '国服'), true);
    assert.equal(matchesPluginQuery(v, 'hl:gacha'), true);
    assert.equal(matchesPluginQuery(v, '卡池'), true);
    assert.equal(matchesPluginQuery(v, '月卡提醒'), true);
  });

  it('大小写不敏感、前后空格被 trim', () => {
    assert.equal(matchesPluginQuery(v, '  碧蓝  '), true);
    assert.equal(matchesPluginQuery(makeView({ gameTitle: 'Blue Archive' }), 'blue archive'), true);
  });

  it('不相关关键词不命中', () => {
    assert.equal(matchesPluginQuery(v, '原神'), false);
  });
});

describe('isPluginFollowed', () => {
  it('插件任一区服在关注列表即已关注', () => {
    assert.equal(isPluginFollowed(makeView(), ['hl:jp']), true);
    assert.equal(isPluginFollowed(makeView(), ['other', 'hl:cn']), true);
    assert.equal(isPluginFollowed(makeView(), ['other']), false);
    assert.equal(isPluginFollowed(makeView(), []), false);
    assert.equal(isPluginFollowed(makeView(), null), false);
  });
});

describe('filterPluginViews', () => {
  it('缺省 / all 返回全部且保持顺序', () => {
    assert.deepEqual(filterPluginViews(views), views);
    assert.deepEqual(filterPluginViews(views, { filter: 'all' }), views);
  });

  it('搜索命中游戏名与来源，未命中被剔除', () => {
    assert.deepEqual(filterPluginViews(views, { query: '鸣潮' }).map(pluginViewKey), ['wuwa:wuwa']);
    assert.deepEqual(filterPluginViews(views, { query: '卡池' }).map(pluginViewKey), ['hl:hl']);
    assert.deepEqual(filterPluginViews(views, { query: '不存在' }), []);
  });

  it('有自定义过滤', () => {
    const result = filterPluginViews(views, {
      filter: 'customized',
      themeOverrides: { wuwa: { brandColor: '#123456' } },
    });
    assert.deepEqual(result.map(pluginViewKey), ['wuwa:wuwa']);
  });

  it('已关注过滤（任一区服在关注列表）', () => {
    const result = filterPluginViews(views, {
      filter: 'followed',
      followedServerIds: ['hl:jp'],
    });
    assert.deepEqual(result.map(pluginViewKey), ['hl:hl']);
  });

  it('搜索与过滤叠加', () => {
    const result = filterPluginViews(views, {
      query: 'hl',
      filter: 'followed',
      followedServerIds: ['hl:cn', 'wuwa:cn'],
    });
    // hl 命中关键词且被关注；wuwa 命中关键词但未被关注
    assert.deepEqual(result.map(pluginViewKey), ['hl:hl']);
  });

  it('空结果返回空数组；纯空白搜索 = 不过滤', () => {
    assert.deepEqual(filterPluginViews(views, { query: 'zzz' }), []);
    assert.equal(filterPluginViews(views, { query: '  ' }).length, views.length);
  });

  it('不修改入参数组和视图', () => {
    const input = [...views];
    const snapshot = JSON.stringify(input);
    filterPluginViews(input, { query: 'hl' });
    assert.equal(JSON.stringify(input), snapshot);
  });
});

describe('批量展开 / 收起只影响筛选结果', () => {
  it('展开可见行保留范围外已展开状态', () => {
    const next = expandVisibleKeys(['hl:hl'], ['wuwa:wuwa', 'ba:ba']);
    assert.deepEqual([...next].sort(), ['ba:ba', 'hl:hl', 'wuwa:wuwa']);
  });

  it('收起可见行只移除可见 key，不影响范围外已展开状态', () => {
    const next = collapseVisibleKeys(['hl:hl', 'wuwa:wuwa'], ['wuwa:wuwa']);
    assert.deepEqual([...next], ['hl:hl']);
  });

  it('空结果 / 空集合安全', () => {
    assert.deepEqual([...expandVisibleKeys([], [])], []);
    assert.deepEqual([...collapseVisibleKeys([], [])], []);
    assert.deepEqual([...collapseVisibleKeys(['hl:hl'], [])], ['hl:hl']);
  });
});
