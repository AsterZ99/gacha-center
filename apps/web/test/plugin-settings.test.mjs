// P3 本机外观偏好 localStorage 读写 + 来源开关纯逻辑单测（内存 Storage 替身，不依赖浏览器）。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  PLUGIN_CONFIG_KEY,
  THEME_OVERRIDES_KEY,
  clearThemeOverride,
  getThemeOverride,
  parsePluginConfigValues,
  parseThemeOverrides,
  readPluginConfigValues,
  readThemeOverrides,
  setThemeOverride,
  writePluginConfigValues,
  writeThemeOverrides,
} from '../src/lib/theme-overrides.ts';
import {
  isSourceEnabled,
  mergeSourceToggles,
  sanitizeSourceToggles,
  setSourceToggle,
} from '../src/lib/source-toggle.ts';

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => { data.set(key, value); },
    removeItem: (key) => { data.delete(key); },
  };
}

describe('主题覆盖 localStorage 读写', () => {
  it('默认空 map', () => {
    const storage = memoryStorage();
    assert.deepEqual(readThemeOverrides(storage), {});
  });

  it('写入后可读回；空 map 删除键', () => {
    const storage = memoryStorage();
    const map = { hl: { brandColor: '#0E7FC0', crop: { x: 0, y: 0.1, width: 1, height: 0.8 } } };
    assert.equal(writeThemeOverrides(map, storage), true);
    assert.deepEqual(readThemeOverrides(storage), map);
    assert.equal(writeThemeOverrides({}, storage), true);
    assert.equal(storage.getItem(THEME_OVERRIDES_KEY), null);
  });

  it('损坏 JSON / 非对象容错为空', () => {
    assert.deepEqual(parseThemeOverrides('{not json'), {});
    assert.deepEqual(parseThemeOverrides('null'), {});
    assert.deepEqual(parseThemeOverrides('[]'), {});
    assert.deepEqual(readThemeOverrides(memoryStorage({ [THEME_OVERRIDES_KEY]: 'oops' })), {});
  });

  it('丢弃非法字段，只保留已知字符串字段', () => {
    const parsed = parseThemeOverrides(JSON.stringify({
      hl: { brandColor: '#123456', iconUrl: 123, bogus: true, crop: { x: 0, y: 'bad', width: 1, height: 1 } },
      '': { brandColor: '#000000' },
    }));
    assert.deepEqual(parsed, { hl: { brandColor: '#123456' } });
  });

  it('get / set / clear 不修改入参', () => {
    const base = {};
    const next = setThemeOverride(base, 'hl', { brandColor: '#abcdef' });
    assert.equal(getThemeOverride(next, 'hl')?.brandColor, '#abcdef');
    assert.deepEqual(base, {});
    assert.equal(getThemeOverride(clearThemeOverride(next, 'hl'), 'hl'), null);
  });

  it('无存储可用时返回空 / 写入失败', () => {
    assert.deepEqual(readThemeOverrides(null), {});
    assert.equal(writeThemeOverrides({ hl: {} }, null), false);
  });
});

describe('来源开关纯逻辑（服务端偏好 model）', () => {
  it('缺省无开关 = 全部启用', () => {
    assert.deepEqual(sanitizeSourceToggles(undefined), {});
    assert.equal(isSourceEnabled({}, 'hl:event'), true);
    assert.equal(isSourceEnabled(undefined, 'hl:event'), true);
  });

  it('sanitize 只保留布尔值，丢弃字符串 / 数字 / 数组 / 空键', () => {
    assert.deepEqual(
      sanitizeSourceToggles({ 'hl:gacha': false, 'hl:event': true, bad: 'false', num: 0, arr: [], ' ': true }),
      { 'hl:gacha': false, 'hl:event': true },
    );
    assert.deepEqual(sanitizeSourceToggles(null), {});
    assert.deepEqual(sanitizeSourceToggles([]), {});
  });

  it('setSourceToggle 返回新 map 且不修改入参，只有 false 关闭', () => {
    const base = {};
    const next = setSourceToggle(base, 'hl:gacha', false);
    assert.deepEqual(base, {});
    assert.equal(isSourceEnabled(next, 'hl:gacha'), false);
    assert.equal(isSourceEnabled(next, 'hl:event'), true);
    assert.equal(setSourceToggle(next, 'hl:gacha', true)['hl:gacha'], true);
  });

  it('merge：primary（服务端）覆盖 fallback（本机缓存），fallback 独有键保留', () => {
    const merged = mergeSourceToggles(
      { 'hl:gacha': true },
      { 'hl:gacha': false, 'hsr:event': false },
    );
    assert.deepEqual(merged, { 'hl:gacha': true, 'hsr:event': false });
  });

  it('merge：primary 为空时完全回退到 fallback（离线缓存）', () => {
    assert.deepEqual(mergeSourceToggles(null, { 'hl:gacha': false }), { 'hl:gacha': false });
    assert.deepEqual(mergeSourceToggles(undefined, undefined), {});
  });
});

describe('插件配置字段值 localStorage', () => {
  it('默认空；字符串 / 布尔保留，数字丢弃', () => {
    const storage = memoryStorage();
    assert.deepEqual(readPluginConfigValues(storage), {});
    assert.deepEqual(parsePluginConfigValues(JSON.stringify({ a: 'x', b: true, c: 3 })), { a: 'x', b: true });
    assert.deepEqual(readPluginConfigValues(memoryStorage({ [PLUGIN_CONFIG_KEY]: 'x' })), {});
  });

  it('写入后可读回，空 map 删除键', () => {
    const storage = memoryStorage();
    assert.equal(writePluginConfigValues({ 'monthly-card': 'none' }, storage), true);
    assert.deepEqual(readPluginConfigValues(storage), { 'monthly-card': 'none' });
    assert.equal(writePluginConfigValues({}, storage), true);
    assert.equal(storage.getItem(PLUGIN_CONFIG_KEY), null);
  });
});
