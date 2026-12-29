// P3 主题与采集范围纯逻辑单测（不依赖 DOM；随 gate 一起跑）。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_BRAND_COLOR,
  cropBackgroundStyle,
  effectiveScope,
  isValidBrandColor,
  normalizeCrop,
  resolveTheme,
} from '../src/lib/plugin-theme.ts';

describe('resolveTheme 覆盖与回退', () => {
  const base = {
    backgroundUrl: '/bg/hl.jpg',
    iconUrl: '/icons/hl.png',
    brandColor: '#0E7FC0',
    crop: { x: 0, y: 0.1, width: 1, height: 0.8 },
  };

  it('无覆盖时沿用插件默认', () => {
    const theme = resolveTheme(base, null);
    assert.equal(theme.backgroundUrl, '/bg/hl.jpg');
    assert.equal(theme.iconUrl, '/icons/hl.png');
    assert.equal(theme.brandColor, '#0E7FC0');
    assert.deepEqual(theme.crop, { x: 0, y: 0.1, width: 1, height: 0.8 });
  });

  it('字段级覆盖只影响指定字段', () => {
    const theme = resolveTheme(base, { brandColor: '#123456' });
    assert.equal(theme.brandColor, '#123456');
    assert.equal(theme.backgroundUrl, '/bg/hl.jpg');
    assert.equal(theme.iconUrl, '/icons/hl.png');
  });

  it('显式空串清空图标 / 背景，让图标走首字回退', () => {
    const theme = resolveTheme(base, { iconUrl: '', backgroundUrl: '' });
    assert.equal(theme.iconUrl, null);
    assert.equal(theme.backgroundUrl, null);
  });

  it('缺失 iconUrl 返回 null（首字回退）', () => {
    const theme = resolveTheme({ backgroundUrl: '/bg.png' }, null);
    assert.equal(theme.iconUrl, null);
    assert.equal(theme.backgroundUrl, '/bg.png');
  });

  it('非法品牌色回退：优先插件色，其次全局默认', () => {
    assert.equal(resolveTheme(base, { brandColor: 'blue' }).brandColor, '#0E7FC0');
    assert.equal(resolveTheme(base, { brandColor: '#12345' }).brandColor, '#0E7FC0');
    assert.equal(resolveTheme({}, { brandColor: 'not-a-color' }).brandColor, DEFAULT_BRAND_COLOR);
    assert.equal(resolveTheme(null, null).brandColor, DEFAULT_BRAND_COLOR);
  });

  it('合法品牌色大小写 / 前后空格被接受', () => {
    assert.equal(resolveTheme(base, { brandColor: '  #AABBCC ' }).brandColor, '#AABBCC');
    assert.equal(isValidBrandColor('#a1b2c3'), true);
    assert.equal(isValidBrandColor('#a1b2c3d'), false);
  });

  it('裁切区归一化 0..1 且不越界', () => {
    const theme = resolveTheme(base, { crop: { x: -0.5, y: 0.5, width: 2, height: 0.9 } });
    assert.deepEqual(theme.crop, { x: 0, y: 0.5, width: 1, height: 0.5 });
  });

  it('非法 / 零尺寸裁切回退为 null', () => {
    assert.equal(normalizeCrop({ x: 0, y: 0, width: 0, height: 0.5 }), null);
    assert.deepEqual(resolveTheme(base, { crop: { x: 0, y: 0, width: 0, height: 0 } }).crop, {
      x: 0, y: 0.1, width: 1, height: 0.8,
    });
    assert.equal(resolveTheme({}, { crop: null }).crop, null);
  });

  it('裁切换算成 CSS 背景样式：默认 cover/center/no-repeat，裁切用 scale 保留比例并体现宽高', () => {
    assert.deepEqual(cropBackgroundStyle(null), {
      backgroundSize: 'cover', backgroundPosition: 'center', backgroundRepeat: 'no-repeat',
    });
    const centered = cropBackgroundStyle({ x: 0, y: 0.1, width: 1, height: 0.8 });
    assert.equal(centered.backgroundSize, 'cover');
    assert.equal(centered.transform, 'scale(1.25)');
    assert.equal(centered.transformOrigin, '50% 50%');
    const center25 = cropBackgroundStyle({ x: 0.375, y: 0.375, width: 0.25, height: 0.25 });
    assert.equal(center25.transform, 'scale(4)');
    assert.equal(center25.transformOrigin, '50% 50%');
    const corner = cropBackgroundStyle({ x: 0.1, y: 0.2, width: 0.5, height: 0.4 });
    assert.equal(corner.transform, 'scale(2.5)');
    assert.equal(corner.transformOrigin, '35% 40%');
  });
});

describe('effectiveScope 实际采集范围', () => {
  const pluginServers = [
    { id: 'hl', sources: [{ id: 'hl:event' }, { id: 'hl:gacha' }] },
    { id: 'bstar-cn', sources: [{ id: 'bstar-cn:event' }, { id: 'bstar-cn:gacha' }] },
    { id: 'hsr', sources: [{ id: 'hsr:event' }] },
  ];

  it('平台范围=all + 无开关 → 全部区服与来源', () => {
    const scope = effectiveScope({ syncScope: 'all', followedServerIds: [], sourceToggles: {}, pluginServers });
    assert.deepEqual(scope.serverIds, ['hl', 'bstar-cn', 'hsr']);
    assert.deepEqual(scope.disabledSources, []);
    assert.match(scope.summary, /全部已注册/);
    assert.match(scope.summary, /3 个区服/);
    assert.match(scope.summary, /5 个来源/);
  });

  it('平台范围=followed 只保留关注区服', () => {
    const scope = effectiveScope({ syncScope: 'followed', followedServerIds: ['hl'], sourceToggles: {}, pluginServers });
    assert.deepEqual(scope.serverIds, ['hl']);
    assert.match(scope.summary, /仅关注/);
  });

  it('来源开关关闭后从实际范围剔除并计数', () => {
    const scope = effectiveScope({
      syncScope: 'all',
      followedServerIds: [],
      sourceToggles: { 'hl:gacha': false },
      pluginServers,
    });
    assert.deepEqual(scope.disabledSources, ['hl:gacha']);
    assert.equal(scope.serverIds.includes('hl'), true);
    assert.match(scope.summary, /已关闭 1 个来源/);
  });

  it('区服所有来源关闭 → 该区服不计入实际范围', () => {
    const scope = effectiveScope({
      syncScope: 'all',
      followedServerIds: [],
      sourceToggles: { 'hsr:event': false },
      pluginServers,
    });
    assert.deepEqual(scope.serverIds, ['hl', 'bstar-cn']);
    assert.deepEqual(scope.disabledSources, ['hsr:event']);
  });

  it('仅关注但没有关注区服 → 0 个区服，明确提示不采集', () => {
    const scope = effectiveScope({ syncScope: 'followed', followedServerIds: [], sourceToggles: {}, pluginServers });
    assert.deepEqual(scope.serverIds, []);
    assert.match(scope.summary, /暂无关注区服/);
  });

  it('只有显式 false 才关闭来源（缺省/true 均启用）', () => {
    const scope = effectiveScope({
      syncScope: 'all',
      followedServerIds: [],
      sourceToggles: { 'hl:gacha': true, 'hsr:event': false },
      pluginServers,
    });
    assert.deepEqual(scope.disabledSources, ['hsr:event']);
  });
});
