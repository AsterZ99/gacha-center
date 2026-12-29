// P5 周期任务与月卡规则插件化测试。
//
// P10：不再依赖已删除的 first-party / compat 插件。用**测试内 fixture 注册表**声明周期任务与月卡：
//   1. 用 RECURRING_TASKS 声明的 fixture → recurringTasksFromRegistry 逐字段 / occurrences / stageKey 与原口径一致；
//   2. daily 规则在 03:59 / 04:00 / 04:01 邻近时刻的 next / current 与 cadenceLabel；
//   3. 新增插件声明带 rule 的 recurringTask 能读到；无 rule 的 legacy 声明跳过；重复 id / 未知 server / 无法推断 server 抛错；
//      monthlyCardDefaultsFromRegistry 返回预设默认；reminderOffsetsMinutes 原样带出。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  PLUGIN_CONTRACT_VERSION,
  PluginRegistry,
  RecurringRuleError,
  monthlyCardDefaultsFromRegistry,
  recurringTasksFromRegistry,
} from '../src/index.ts';
import { RECURRING_TASKS, cadenceLabel, currentResetAt, nextResetAt, occurrences } from '@gacha-center/shared';
import { materializeRecurringReminders } from '@gacha-center/calendar-adapter';

const CONTRACT = PLUGIN_CONTRACT_VERSION;
const OLD_IDS = new Set(RECURRING_TASKS.map((t) => t.id));
const CORE_SERVERS = [...new Set(RECURRING_TASKS.map((t) => t.gameServerId))];

/** 用 shared RECURRING_TASKS 声明一个 fixture 插件（只保留任务涉及的区服）。 */
function corePresetRegistry() {
  const registry = new PluginRegistry();
  registry.register({
    id: 'core-preset-fixture',
    contractVersion: CONTRACT,
    games: CORE_SERVERS.map((id) => ({ id, title: id })),
    servers: CORE_SERVERS.map((id) => ({ id, gameId: id, regionLabel: '国服', timezone: 'Asia/Shanghai' })),
    sources: [],
    recurringTasks: RECURRING_TASKS.map((t) => ({
      id: t.id,
      gameServerId: t.gameServerId,
      label: t.title,
      subtitle: t.subtitle,
      cadence: 'custom',
      rule: t.cadence,
      trust: t.trust,
      ...(t.note === undefined ? {} : { note: t.note }),
    })),
  });
  return registry;
}

/** 多个 NOW：常规 + 04:00 边界（周一 / 半月 / interval 锚点）。 */
const NOWS = [
  Date.parse('2026-11-26T10:00:00+08:00'),
  Date.parse('2026-11-30T03:59:59.999+08:00'),
  Date.parse('2026-11-30T04:00:00+08:00'),
  Date.parse('2026-11-30T04:00:00.001+08:00'),
  Date.parse('2026-12-01T04:00:00+08:00'),
  Date.parse('2026-11-16T04:00:00+08:00'),
  Date.parse('2026-04-27T04:00:00+08:00'),
  Date.parse('2026-12-31T23:59:59+08:00'),
  Date.parse('2027-01-01T00:00:00+08:00'),
];

describe('P5 周期任务规则插件化：旧 ID / 周期键稳定', () => {
  it('fixture 注册表 → recurringTasksFromRegistry 含原 RECURRING_TASKS 的全部 10 个 id 且逐字段一致', () => {
    const tasks = recurringTasksFromRegistry(corePresetRegistry());
    assert.deepEqual(tasks.map((t) => t.id), [...OLD_IDS].sort(), '按 id 升序且覆盖全部原任务');
    const byId = new Map(tasks.map((t) => [t.id, t]));
    for (const old of RECURRING_TASKS) {
      assert.deepEqual(byId.get(old.id), old, `${old.id} 映射后与原 RECURRING_TASKS 不一致`);
    }
  });

  it('原 10 个 id 的 occurrences（current/next）与 RECURRING_TASKS 逐项 deep-equal（含边界 NOW）', () => {
    const newTasks = recurringTasksFromRegistry(corePresetRegistry()).filter((t) => OLD_IDS.has(t.id));
    assert.equal(newTasks.length, RECURRING_TASKS.length);

    for (const now of NOWS) {
      const oldList = occurrences(now, RECURRING_TASKS);
      const newList = occurrences(now, newTasks);
      assert.equal(newList.length, oldList.length, `NOW=${now} 条数不一致`);
      const pick = (list) => new Map(list.map((o) => [o.task.id, {
        id: o.task.id, currentResetAt: o.currentResetAt, nextResetAt: o.nextResetAt,
      }]));
      assert.deepEqual(pick(newList), pick(oldList), `NOW=${now} current/next 不一致`);
    }
  });

  it('materializeRecurringReminders 的 stageKey（rec:<id>:...@<current>@<next>）与原任务一致', () => {
    const newTasks = recurringTasksFromRegistry(corePresetRegistry()).filter((t) => OLD_IDS.has(t.id));
    const toInputs = (list) => list.map((o) => ({
      id: o.task.id, title: o.task.title,
      currentResetAt: o.currentResetAt, nextResetAt: o.nextResetAt, completed: false,
    }));

    let sawAny = false;
    for (const now of NOWS) {
      const oldKeys = materializeRecurringReminders({ tasks: toInputs(occurrences(now, RECURRING_TASKS)), rules: [], now })
        .map((c) => c.stageKey).sort();
      const newKeys = materializeRecurringReminders({ tasks: toInputs(occurrences(now, newTasks)), rules: [], now })
        .map((c) => c.stageKey).sort();
      assert.deepEqual(newKeys, oldKeys, `NOW=${now} stageKey 不一致`);
      if (oldKeys.length > 0) sawAny = true;
      for (const key of newKeys) assert.match(key, /^rec:.+@\d+@\d+$/);
    }
    assert.equal(sawAny, true, '应至少有一个 NOW 产生提醒候选（否则 stageKey 断言空转）');
    const now = Date.parse('2026-11-26T10:00:00+08:00');
    const [occ] = occurrences(now, RECURRING_TASKS).filter((o) => o.task.id === 'genshin-abyss');
    const keys = materializeRecurringReminders({ tasks: toInputs([occ]), rules: [], now }).map((c) => c.stageKey);
    assert.ok(keys.length > 0);
    for (const key of keys) assert.ok(key.startsWith('rec:genshin-abyss:'), key);
    assert.ok(keys.every((key) => key.endsWith(`@${occ.currentResetAt}@${occ.nextResetAt}`)), keys.join(','));
  });
});

describe('P5 daily 规则', () => {
  const daily = { id: 'd', gameServerId: 'x', title: 'd', subtitle: '', cadence: { kind: 'daily' }, trust: 'community' };

  it('03:59 / 04:00 / 04:01 的 next / current 正确', () => {
    const at = (text) => Date.parse(text);
    assert.equal(nextResetAt(daily, at('2026-11-26T03:59:00+08:00')), at('2026-11-26T04:00:00+08:00'));
    assert.equal(currentResetAt(daily, at('2026-11-26T03:59:00+08:00')), at('2026-11-25T04:00:00+08:00'));

    assert.equal(nextResetAt(daily, at('2026-11-26T04:00:00+08:00')), at('2026-11-27T04:00:00+08:00'));
    assert.equal(currentResetAt(daily, at('2026-11-26T04:00:00+08:00')), at('2026-11-26T04:00:00+08:00'));

    assert.equal(nextResetAt(daily, at('2026-11-26T04:01:00+08:00')), at('2026-11-27T04:00:00+08:00'));
    assert.equal(currentResetAt(daily, at('2026-11-26T04:01:00+08:00')), at('2026-11-26T04:00:00+08:00'));

    assert.equal(nextResetAt(daily, at('2027-01-31T04:00:00+08:00')), at('2027-02-01T04:00:00+08:00'));
  });

  it('cadenceLabel 返回「每日 04:00」', () => {
    assert.equal(cadenceLabel({ kind: 'daily' }), '每日 04:00');
  });
});

describe('P5 新增插件声明 → 平台周期任务', () => {
  function demoPlugin(overrides = {}) {
    return {
      id: 'demo',
      contractVersion: CONTRACT,
      games: [{ id: 'demo', title: 'Demo' }],
      servers: [{ id: 'demo-cn', gameId: 'demo', regionLabel: '国服', timezone: 'Asia/Shanghai' }],
      sources: [],
      ...overrides,
    };
  }

  it('带 rule 的声明可读到（含 gameServerId 推断与字段映射）；无 rule 的 legacy 声明被跳过', () => {
    const registry = new PluginRegistry();
    registry.register(demoPlugin({
      recurringTasks: [
        {
          id: 'demo-daily', label: '每日', cadence: 'daily', rule: { kind: 'daily' },
          gameServerId: 'demo-cn', subtitle: '每天', trust: 'official', note: '备注', sourceUrl: 'https://example.test/r',
        },
        { id: 'demo-legacy', label: '旧声明', cadence: 'daily', schedule: '0 4 * * *' },
      ],
      monthlyCards: [{ id: 'demo-monthly', label: '月卡', durationDays: 30, defaultStackRule: 'extend_from_today', defaultRemindDaysBefore: [3, 1] }],
    }));
    const tasks = recurringTasksFromRegistry(registry);
    assert.deepEqual(tasks.map((t) => t.id), ['demo-daily']);
    const [t] = tasks;
    assert.equal(t.gameServerId, 'demo-cn');
    assert.equal(t.title, '每日');
    assert.equal(t.subtitle, '每天');
    assert.deepEqual(t.cadence, { kind: 'daily' });
    assert.equal(t.trust, 'official');
    assert.equal(t.note, '备注');
    assert.equal(t.sourceUrl, 'https://example.test/r');
    const registry2 = new PluginRegistry();
    registry2.register(demoPlugin({
      recurringTasks: [{ id: 'demo-x', label: 'X', cadence: 'daily', rule: { kind: 'daily' } }],
    }));
    const [x] = recurringTasksFromRegistry(registry2);
    assert.equal(x.subtitle, '');
    assert.equal(x.trust, 'community');
    assert.equal(x.gameServerId, 'demo-cn', '插件只有一个 server 时 gameServerId 可推断');
  });

  it('重复 id → 抛 RecurringRuleError（DUPLICATE_RECURRING_TASK_ID）', () => {
    const registry = new PluginRegistry();
    registry.register(demoPlugin({
      recurringTasks: [
        { id: 'demo-dup', label: 'A', cadence: 'daily', rule: { kind: 'daily' }, gameServerId: 'demo-cn' },
        { id: 'demo-dup', label: 'B', cadence: 'weekly', rule: { kind: 'weekly', weekday: 1 }, gameServerId: 'demo-cn' },
      ],
    }));
    assert.throws(
      () => recurringTasksFromRegistry(registry),
      (err) => err instanceof RecurringRuleError && err.code === 'DUPLICATE_RECURRING_TASK_ID',
    );
  });

  it('gameServerId 不属于该插件 / 多 server 无法推断 → 抛 RecurringRuleError', () => {
    const unknown = new PluginRegistry();
    unknown.register(demoPlugin({
      recurringTasks: [{ id: 'bad-server', label: 'B', cadence: 'daily', rule: { kind: 'daily' }, gameServerId: 'ghost' }],
    }));
    assert.throws(
      () => recurringTasksFromRegistry(unknown),
      (err) => err instanceof RecurringRuleError && err.code === 'UNKNOWN_GAME_SERVER_ID',
    );

    const ambiguous = new PluginRegistry();
    ambiguous.register(demoPlugin({
      servers: [
        { id: 'demo-cn', gameId: 'demo', regionLabel: '国服', timezone: 'Asia/Shanghai' },
        { id: 'demo-jp', gameId: 'demo', regionLabel: '日服', timezone: 'Asia/Tokyo' },
      ],
      recurringTasks: [{ id: 'no-server', label: 'N', cadence: 'daily', rule: { kind: 'daily' } }],
    }));
    assert.throws(
      () => recurringTasksFromRegistry(ambiguous),
      (err) => err instanceof RecurringRuleError && err.code === 'MISSING_GAME_SERVER_ID',
    );
  });

  it('monthlyCardDefaultsFromRegistry：插件月卡预设字段 + 未知 server → null', () => {
    const registry = new PluginRegistry();
    registry.register(demoPlugin({
      monthlyCards: [{ id: 'demo-monthly', label: '月卡', durationDays: 30, defaultStackRule: 'extend_from_expiry', defaultRemindDaysBefore: [7, 3, 1] }],
    }));
    const card = monthlyCardDefaultsFromRegistry(registry, 'demo-cn');
    assert.ok(card, 'demo-cn 应有月卡预设');
    assert.equal(card.durationDays, 30);
    assert.equal(card.defaultStackRule, 'extend_from_expiry');
    assert.deepEqual(card.defaultRemindDaysBefore, [7, 3, 1]);
    assert.equal(monthlyCardDefaultsFromRegistry(registry, 'ghost'), null);
  });
});

describe('P2 周期任务提醒提前量：reminderOffsetsMinutes 进入注册表并用于物化', () => {
  it('声明 [30] 被带出；物化只产生 30m 一条（不再 1d/6h）；未声明任务仍走全局默认', () => {
    const registry = corePresetRegistry();
    registry.register({
      id: 'hl-fixture',
      contractVersion: CONTRACT,
      games: [{ id: 'hl', title: '碧蓝航线' }],
      servers: [{ id: 'hl', gameId: 'hl', regionLabel: '国服', timezone: 'Asia/Shanghai' }],
      sources: [],
      recurringTasks: [{
        id: 'hl-daily-mission', gameServerId: 'hl', label: '每日任务', subtitle: '日常',
        cadence: 'daily', rule: { kind: 'daily' }, trust: 'community', reminderOffsetsMinutes: [30],
      }],
    });
    const tasks = recurringTasksFromRegistry(registry);
    const daily = tasks.find((t) => t.id === 'hl-daily-mission');
    assert.ok(daily, '应有 hl-daily-mission');
    assert.deepEqual(daily.reminderOffsetsMinutes, [30]);
    assert.equal(tasks.find((t) => t.id === 'genshin-abyss').reminderOffsetsMinutes, undefined,
      '未声明 reminderOffsetsMinutes 的旧任务不带该字段');

    const now = Date.parse('2026-11-26T10:00:00+08:00');
    const occ = occurrences(now, tasks).find((o) => o.task.id === 'hl-daily-mission');
    assert.ok(occ);
    const out = materializeRecurringReminders({
      now,
      rules: [],
      tasks: [{
        id: occ.task.id, title: occ.task.title,
        currentResetAt: occ.currentResetAt, nextResetAt: occ.nextResetAt,
        completed: false, reminderOffsetsMinutes: occ.task.reminderOffsetsMinutes,
      }],
    });
    assert.deepEqual(out.map((c) => c.stageKey), [
      `rec:hl-daily-mission:30m@${occ.currentResetAt}@${occ.nextResetAt}`,
    ]);
    assert.equal(out[0].dueAt, occ.nextResetAt - 30 * 60_000);
    assert.ok(!out.some((c) => /:(1d|6h|3d)@/.test(c.stageKey)), '不应再沿用全局 event_end 的 1d/6h');

    const oldOcc = occurrences(now, tasks).find((o) => o.task.id === 'genshin-abyss');
    assert.ok(oldOcc);
    const oldOut = materializeRecurringReminders({
      now,
      rules: [],
      tasks: [{
        id: oldOcc.task.id, title: oldOcc.task.title,
        currentResetAt: oldOcc.currentResetAt, nextResetAt: oldOcc.nextResetAt, completed: false,
      }],
    });
    assert.deepEqual(oldOut.map((c) => c.stageKey).sort(), [
      `rec:genshin-abyss:1d@${oldOcc.currentResetAt}@${oldOcc.nextResetAt}`,
      `rec:genshin-abyss:3d@${oldOcc.currentResetAt}@${oldOcc.nextResetAt}`,
      `rec:genshin-abyss:6h@${oldOcc.currentResetAt}@${oldOcc.nextResetAt}`,
    ].sort());
  });
});
