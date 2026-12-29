// P2 Web 月卡默认：resolveMonthlyCardDefaults / applyMonthlyCardDefaults 纯函数单测。
//
// 插件数据样例先经 `pluginsResponseSchema.parse`（shared 真源），以证明 P5 新字段
// （monthlyCards.defaultStackRule / defaultRemindDaysBefore 与 recurringTasks 的 rule 等）
// 不会被 zod 剥掉。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { pluginRecurringTaskDtoSchema, pluginsResponseSchema } from '@gacha-center/shared';
import {
  FALLBACK_MONTHLY_CARD_DEFAULTS,
  applyMonthlyCardDefaults,
  resolveMonthlyCardDefaults,
} from '../src/lib/subscription-defaults.ts';
import { addDaysToDateOnly, todayInTimeZone } from '../src/lib/subscription-date.ts';

const RAW_PLUGINS = {
  plugins: [
    {
      id: 'azur-lane',
      games: [{ id: 'hl', title: '碧蓝航线' }],
      servers: [{ id: 'hl', gameId: 'hl', regionLabel: '国服', timezone: 'Asia/Shanghai' }],
      sources: [],
      monthlyCards: [{
        id: 'hl-monthly-card', label: '月卡（30 天）', durationDays: 30, renewBeforeDays: 3,
        defaultStackRule: 'extend_from_expiry', defaultRemindDaysBefore: [7, 3, 1],
      }],
      recurringTasks: [{
        id: 'hl-daily-mission', label: '每日任务', cadence: 'daily', rule: { kind: 'daily' },
        gameServerId: 'hl', subtitle: '每日', trust: 'community', note: '备注',
        sourceUrl: 'https://example.com/hl',
      }],
    },
    {
      id: 'slow-card',
      games: [{ id: 'slow', title: '慢卡游戏' }],
      servers: [{ id: 'slow', gameId: 'slow', regionLabel: '国服', timezone: 'Asia/Tokyo' }],
      sources: [],
      monthlyCards: [{
        id: 'slow-monthly-card', label: '季卡', durationDays: 45,
        defaultStackRule: 'reset', defaultRemindDaysBefore: [10, 2],
      }],
    },
    {
      id: 'no-card',
      games: [{ id: 'nocard', title: '无月卡' }],
      servers: [{ id: 'nocard', gameId: 'nocard', regionLabel: '国服', timezone: 'UTC' }],
      sources: [],
    },
  ],
};

const plugins = pluginsResponseSchema.parse(RAW_PLUGINS);

describe('shared plugins DTO：P5 新字段透传', () => {
  it('monthlyCards 的 defaultStackRule / defaultRemindDaysBefore 经 schema parse 后仍保留', () => {
    const card = plugins.plugins[0].monthlyCards[0];
    assert.equal(card.defaultStackRule, 'extend_from_expiry');
    assert.deepEqual(card.defaultRemindDaysBefore, [7, 3, 1]);
  });

  it('recurringTasks 的 rule / gameServerId / subtitle / trust / note / sourceUrl 经 schema parse 后仍保留', () => {
    const task = plugins.plugins[0].recurringTasks[0];
    assert.deepEqual(task.rule, { kind: 'daily' });
    assert.equal(task.gameServerId, 'hl');
    assert.equal(task.subtitle, '每日');
    assert.equal(task.trust, 'community');
    assert.equal(task.note, '备注');
    assert.equal(task.sourceUrl, 'https://example.com/hl');
  });

  it('rule 的四种 kind 均可解析；非法 kind 被拒', () => {
    const base = { id: 't', label: '任务', cadence: 'weekly' };
    for (const rule of [
      { kind: 'daily' },
      { kind: 'weekly', weekday: 1 },
      { kind: 'semimonthly', days: [1, 16] },
      { kind: 'interval', days: 14, anchor: '2026-11-16T04:00:00+08:00' },
    ]) {
      assert.equal(pluginRecurringTaskDtoSchema.safeParse({ ...base, rule }).success, true);
    }
    assert.equal(pluginRecurringTaskDtoSchema.safeParse({ ...base, rule: { kind: 'monthly' } }).success, false);
  });
});

describe('resolveMonthlyCardDefaults', () => {
  it('命中：按 plugin.servers 找到区服所属插件 → monthlyCards[0]', () => {
    assert.deepEqual(resolveMonthlyCardDefaults(plugins, 'hl'), {
      durationDays: 30,
      defaultStackRule: 'extend_from_expiry',
      defaultRemindDaysBefore: [7, 3, 1],
    });
    assert.deepEqual(resolveMonthlyCardDefaults(plugins, 'slow'), {
      durationDays: 45,
      defaultStackRule: 'reset',
      defaultRemindDaysBefore: [10, 2],
    });
  });

  it('多个插件：按区服归属选中正确插件（不会误取别的插件）', () => {
    assert.equal(resolveMonthlyCardDefaults(plugins, 'slow')?.durationDays, 45);
    assert.equal(resolveMonthlyCardDefaults(plugins, 'hl')?.durationDays, 30);
  });

  it('未命中：未知区服 / 插件无 monthlyCards / 空输入 → null', () => {
    assert.equal(resolveMonthlyCardDefaults(plugins, 'ghost'), null);
    assert.equal(resolveMonthlyCardDefaults(plugins, 'nocard'), null);
    assert.equal(resolveMonthlyCardDefaults(null, 'hl'), null);
    assert.equal(resolveMonthlyCardDefaults(undefined, 'hl'), null);
    assert.equal(resolveMonthlyCardDefaults(plugins, ''), null);
  });

  it('也接受 plugins 数组', () => {
    assert.equal(resolveMonthlyCardDefaults(plugins.plugins, 'hl')?.durationDays, 30);
  });

  it('预设缺省字段用回退补齐', () => {
    const partial = pluginsResponseSchema.parse({
      plugins: [{
        id: 'p', games: [], sources: [],
        servers: [{ id: 'p', gameId: 'p', regionLabel: '国服', timezone: 'Asia/Shanghai' }],
        monthlyCards: [{ id: 'm', label: '月卡', durationDays: 20 }],
      }],
    });
    assert.deepEqual(resolveMonthlyCardDefaults(partial, 'p'), {
      ...FALLBACK_MONTHLY_CARD_DEFAULTS,
      durationDays: 20,
    });
  });
});

describe('applyMonthlyCardDefaults', () => {
  const defaults = resolveMonthlyCardDefaults(plugins, 'hl');

  it('默认套用：覆盖到期日（today + durationDays）、stackRule、remindDays', () => {
    const before = { expiresOn: '', stackRule: 'stack', remindDays: '' };
    const out = applyMonthlyCardDefaults(before, defaults, {}, 'Asia/Shanghai');
    assert.equal(out.expiresOn, addDaysToDateOnly(todayInTimeZone('Asia/Shanghai'), 30));
    assert.equal(out.stackRule, 'extend_from_expiry');
    assert.equal(out.remindDays, '7, 3, 1');
    // 纯函数：不改入参。
    assert.deepEqual(before, { expiresOn: '', stackRule: 'stack', remindDays: '' });
  });

  it('到期日按默认 durationDays 推导（45 天 / Asia/Tokyo 时区）', () => {
    const slow = resolveMonthlyCardDefaults(plugins, 'slow');
    const out = applyMonthlyCardDefaults(
      { expiresOn: '', stackRule: '', remindDays: '' }, slow, {}, 'Asia/Tokyo');
    assert.equal(out.expiresOn, addDaysToDateOnly(todayInTimeZone('Asia/Tokyo'), 45));
    assert.equal(out.stackRule, 'reset');
    assert.equal(out.remindDays, '10, 2');
  });

  it('用户手改的字段不覆盖（touched flag 全 true → 原样保留）', () => {
    const before = { expiresOn: '2030-01-01', stackRule: 'reset', remindDays: '9, 1' };
    const out = applyMonthlyCardDefaults(
      before, defaults, { expiresOn: true, stackRule: true, remindDays: true }, 'Asia/Shanghai');
    assert.deepEqual(out, before);
  });

  it('只保留手改字段：未手改的仍套默认', () => {
    const before = { expiresOn: '2030-01-01', stackRule: 'reset', remindDays: '9, 1' };
    const out = applyMonthlyCardDefaults(before, defaults, { stackRule: true }, 'Asia/Shanghai');
    assert.equal(out.expiresOn, addDaysToDateOnly(todayInTimeZone('Asia/Shanghai'), 30));
    assert.equal(out.stackRule, 'reset');
    assert.equal(out.remindDays, '7, 3, 1');
  });

  it('defaults 为 null → 使用 FALLBACK（30 天 / extend_from_expiry / 7,3,1）', () => {
    const out = applyMonthlyCardDefaults(
      { expiresOn: '', stackRule: '', remindDays: '' }, null, {}, 'Asia/Shanghai');
    assert.equal(out.expiresOn, addDaysToDateOnly(todayInTimeZone('Asia/Shanghai'), 30));
    assert.equal(out.stackRule, 'extend_from_expiry');
    assert.equal(out.remindDays, '7, 3, 1');
  });
});
