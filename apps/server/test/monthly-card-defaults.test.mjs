// P5 月卡默认规则接线：applyMonthlyCardDefaults / applyRenewalDaysAdded。
//
// 断言：新建月卡未给 stackRule / remindDaysBefore 时注入插件预设默认；
// 请求显式给出（含 null / []）不覆盖；无插件默认时完全走原默认；续费未给 daysAdded 时用 durationDays。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PLUGIN_CONTRACT_VERSION, PluginRegistry, monthlyCardDefaultsFromRegistry } from '@gacha-center/plugin-registry';
import { applyMonthlyCardDefaults, applyRenewalDaysAdded } from '../src/monthly-card-defaults.ts';

const base = { gameServerId: 'hl', planName: '月卡（30 天）', expiresOn: '2026-12-31' };

/**
 * P10：测试用 hl 月卡 fixture（不再依赖已删除的 first-party azur-lane 插件）。
 * 只声明一个 hl 区服与月卡默认，保持 applyMonthlyCardDefaults / applyRenewalDaysAdded 行为测试。
 */
function hlRegistry() {
  const registry = new PluginRegistry();
  registry.register({
    id: 'hl-fixture',
    contractVersion: PLUGIN_CONTRACT_VERSION,
    games: [{ id: 'hl', title: '碧蓝航线' }],
    servers: [{ id: 'hl', gameId: 'hl', regionLabel: '国服', timezone: 'Asia/Shanghai' }],
    sources: [],
    monthlyCards: [{
      id: 'hl-monthly-card', label: '月卡（30 天）', durationDays: 30,
      defaultStackRule: 'extend_from_expiry', defaultRemindDaysBefore: [7, 3, 1],
    }],
  });
  return registry;
}

describe('P5 月卡默认：新建', () => {
  it('请求未给 stackRule / remindDaysBefore → 注入插件月卡预设默认', () => {
    const defaults = monthlyCardDefaultsFromRegistry(hlRegistry(), 'hl');
    assert.equal(defaults?.defaultStackRule, 'extend_from_expiry');
    assert.deepEqual(defaults?.defaultRemindDaysBefore, [7, 3, 1]);

    const out = applyMonthlyCardDefaults(base, defaults);
    assert.equal(out.stackRule, 'extend_from_expiry');
    assert.deepEqual(out.remindDaysBefore, [7, 3, 1]);
    assert.equal(out.gameServerId, 'hl');
    assert.equal(out.planName, '月卡（30 天）');
    // 纯函数：不修改入参对象。
    assert.equal(base.stackRule, undefined);
    assert.equal(base.remindDaysBefore, undefined);
  });

  it('请求显式给值（含 null / []）→ 不覆盖', () => {
    const defaults = monthlyCardDefaultsFromRegistry(hlRegistry(), 'hl');
    const explicit = applyMonthlyCardDefaults({ ...base, stackRule: 'reset', remindDaysBefore: null }, defaults);
    assert.equal(explicit.stackRule, 'reset');
    assert.equal(explicit.remindDaysBefore, null);

    const empty = applyMonthlyCardDefaults({ ...base, remindDaysBefore: [] }, defaults);
    assert.deepEqual(empty.remindDaysBefore, []);
    assert.equal(empty.stackRule, 'extend_from_expiry');
  });

  it('无插件默认 → 完全原样走原默认', () => {
    const registry = hlRegistry();
    assert.equal(monthlyCardDefaultsFromRegistry(registry, 'ghost'), null);
    const out = applyMonthlyCardDefaults(base, null);
    assert.deepEqual(out, base);
    assert.equal(out.stackRule, undefined);
    assert.equal(out.remindDaysBefore, undefined);
  });
});

describe('P5 月卡默认：续费', () => {
  it('未给 daysAdded → 用插件月卡 durationDays；显式给出不覆盖；无默认保持 undefined', () => {
    const defaults = monthlyCardDefaultsFromRegistry(hlRegistry(), 'hl');
    assert.equal(defaults?.durationDays, 30);

    assert.deepEqual(applyRenewalDaysAdded({}, defaults), { daysAdded: 30 });
    assert.deepEqual(applyRenewalDaysAdded({ daysAdded: 10 }, defaults), { daysAdded: 10 });
    assert.deepEqual(applyRenewalDaysAdded({}, null), {});
    assert.deepEqual(applyRenewalDaysAdded({}, undefined), {});
    // 不修改入参。
    const input = {};
    applyRenewalDaysAdded(input, defaults);
    assert.deepEqual(input, {});
  });
});
