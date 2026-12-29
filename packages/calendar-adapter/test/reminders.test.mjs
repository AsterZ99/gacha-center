// 提醒物化纯函数测试（M2 ④：默认提前量、分侧可信度、待核对/stale/已完成过滤、时区换算）
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  materializeReminders, materializeRecurringReminders, planRecurringStageKeys, renderOccurrence, zonedMidnightUtc, stageKeyOf, DEFAULT_RULES,
} from '../src/reminders.ts';

const T = (iso) => Date.parse(iso);
const NOW = T('2026-11-25T10:00:00+08:00');

const event = (over = {}) => ({
  id: 1, gameServerId: 'hsr', kind: 'event', title: '「位面分裂」第二十七期',
  startsAt: T('2026-11-23T04:00:00+08:00'), endsAt: T('2026-12-07T03:59:00+08:00'),
  startsConfidence: 'exact', endsConfidence: 'exact', needsReview: false, isStale: false,
  status: 'active', progressStatus: null, timezone: 'Asia/Shanghai', ...over,
});

const subscription = (over = {}) => ({
  id: 2, gameServerId: 'hsr', planName: '列车补给凭证', expiresOn: '2026-11-29', status: 'active',
  remindEnabled: true, remindDaysBefore: null, channels: null, timezone: 'Asia/Shanghai', ...over,
});

const run = (over = {}) => materializeReminders({
  events: [], subscriptions: [], rules: DEFAULT_RULES, now: NOW, ...over,
});

describe('活动提醒（ADR-005/013）', () => {
  it('结束时间 exact → 默认 3d/1d/6h 三个阶段 × 默认渠道', () => {
    const out = run({ events: [event()] });
    const keys = out.filter((o) => o.targetType === 'event').map((o) => o.stageKey).sort();
    assert.deepEqual(keys, ['evt:end:1d', 'evt:end:3d', 'evt:end:6h']);
    assert.equal(out[0].channel, 'feishu');
    assert.equal(out.find((o) => o.stageKey === 'evt:end:6h').priority, 'important');
  });

  it('结束提醒只有 exact 才物化（inferred/unknown 都不发，与查询/领取一致）', () => {
    for (const confidence of ['unknown', 'inferred']) {
      const out = run({ events: [event({ endsConfidence: confidence })] });
      assert.equal(out.filter((o) => o.stageKey.startsWith('evt:end')).length, 0, confidence);
    }
  });

  it('待核对 / stale / 已完成 → 全部静默', () => {
    assert.equal(run({ events: [event({ needsReview: true })] }).length, 0);
    assert.equal(run({ events: [event({ isStale: true })] }).length, 0);
    assert.equal(run({ events: [event({ progressStatus: 'completed' })] }).length, 0);
    assert.equal(run({ events: [event({ progressStatus: 'ignored' })] }).length, 0);
  });

  it('开始提醒只对 exact；inferred 的开始不发（ADR-005）', () => {
    const exactStart = event({ startsAt: T('2026-11-26T10:00:00+08:00'), startsConfidence: 'exact' });
    assert.equal(run({ events: [exactStart] }).filter((o) => o.stageKey.includes(':start:')).length, 1);
    const inferred = { ...exactStart, startsConfidence: 'inferred' };
    assert.equal(run({ events: [inferred] }).filter((o) => o.stageKey.includes(':start:')).length, 0);
  });
});

describe('月卡提醒（F1：默认 7/3/1 天）', () => {
  it('默认三档（7/3/1 天），1 天档为 important；时区按 Asia/Shanghai 计算 due', () => {
    const out = run({ subscriptions: [subscription({ expiresOn: '2026-12-10' })] });
    const keys = out.map((o) => o.stageKey).sort();
    assert.deepEqual(keys, ['sub:1d@2026-12-10', 'sub:3d@2026-12-10', 'sub:7d@2026-12-10']);
    const d1 = out.find((o) => o.stageKey.startsWith('sub:1d'));
    assert.equal(d1.priority, 'important');
    // 到期日 2026-12-10 00:00 +08 → UTC 2026-12-09T16:00Z；1 天前 + 09:00 → 2026-12-09T01:00Z
    assert.equal(d1.dueAt, Date.parse('2026-12-09T01:00:00Z'));
  });

  it('首次物化时已错过 >24h 的旧阶段不补发（避免一次性轰炸）', () => {
    // 现在 11-25；到期 11-29 的 7 天档 due 是 11-22，已错过 3 天 → 只物化 3d/1d
    const out = run({ subscriptions: [subscription()] });
    assert.deepEqual(out.map((o) => o.stageKey).sort(), ['sub:1d@2026-11-29', 'sub:3d@2026-11-29']);
  });

  it('订阅级覆盖天数/渠道；暂停或关闭提醒 → 不物化', () => {
    const out = run({ subscriptions: [subscription({ remindDaysBefore: [2], channels: ['qq'] })] });
    assert.equal(out.length, 1);
    assert.equal(out[0].stageKey, 'sub:2d@2026-11-29');
    assert.equal(out[0].channel, 'qq');
    assert.equal(run({ subscriptions: [subscription({ remindEnabled: false })] }).length, 0);
    assert.equal(run({ subscriptions: [subscription({ status: 'paused' })] }).length, 0);
  });

  it('已过期不补发', () => {
    const out = run({ subscriptions: [subscription({ expiresOn: '2026-11-01' })] });
    assert.equal(out.length, 0);
  });
});

describe('工具函数', () => {
  it('zonedMidnightUtc：IANA 时区当日 00:00 → UTC', () => {
    assert.equal(zonedMidnightUtc('2026-12-01', 'Asia/Shanghai'), Date.parse('2026-11-30T16:00:00Z'));
    assert.equal(zonedMidnightUtc('2026-12-01', 'UTC'), Date.parse('2026-12-01T00:00:00Z'));
    assert.equal(zonedMidnightUtc('2026-12-01', 'Asia/Tokyo'), Date.parse('2026-11-30T15:00:00Z'));
  });

  it('stageKey 可读且稳定', () => {
    assert.equal(stageKeyOf('subscription', 'subscription_expiry', 1440), 'sub:1d');
    assert.equal(stageKeyOf('subscription', 'subscription_expiry', 1440, '2026-12-01'), 'sub:1d@2026-12-01');
    assert.equal(stageKeyOf('event', 'event_end', 4320), 'evt:end:3d');
    assert.equal(stageKeyOf('event', 'event_start', 60), 'evt:start:1h');
  });

  it('超出 30 天窗口的不物化，避免提前造一年后的行', () => {
    const far = event({ endsAt: T('2027-03-01T00:00:00+08:00') });
    assert.equal(run({ events: [far] }).length, 0);
  });
});

describe('周期任务提醒物化', () => {
  it('按任务+周期生成 3d/1d/6h 提醒，完成的本期跳过', () => {
    const now = Date.parse('2026-11-26T10:00:00+08:00');
    const next = Date.parse('2026-12-01T04:00:00+08:00');
    const out = materializeRecurringReminders({
      now,
      rules: DEFAULT_RULES,
      tasks: [
        { id: 'genshin-abyss', title: '深境螺旋', currentResetAt: now - 1, nextResetAt: next, completed: false },
        { id: 'hsr-echo', title: '历战余响', currentResetAt: now - 1, nextResetAt: next, completed: true },
      ],
    });
    assert.ok(out.length > 0);
    assert.ok(out.every((c) => c.targetType === 'recurring_task'));
    assert.ok(out.some((c) => c.stageKey === `rec:genshin-abyss:3d@${now - 1}@${next}`));
    assert.ok(!out.some((c) => c.stageKey.includes('hsr-echo')));
  });

  it('任务声明 reminderOffsetsMinutes:[30] → 只生成 30m 一条（stageKey 含 30m，dueAt = next-30min）', () => {
    const now = Date.parse('2026-11-26T10:00:00+08:00');
    const current = now - 1;
    const next = Date.parse('2026-12-01T04:00:00+08:00');
    const out = materializeRecurringReminders({
      now,
      rules: DEFAULT_RULES,
      tasks: [{
        id: 'hl-daily-mission', title: '每日任务', currentResetAt: current, nextResetAt: next,
        completed: false, reminderOffsetsMinutes: [30],
      }],
    });
    assert.deepEqual(out.map((c) => c.stageKey), [`rec:hl-daily-mission:30m@${current}@${next}`]);
    assert.equal(out[0].dueAt, next - 30 * 60_000);
    assert.match(out[0].message, /提前 30 分钟/);
    assert.ok(!out.some((c) => /:(1d|6h|3d)@/.test(c.stageKey)), '不应再出现全局 event_end 的 1d/6h/3d');
  });

  it('无 reminderOffsetsMinutes（旧任务）仍走全局 event_end 规则默认 3d/1d/6h（与改前一致）', () => {
    const now = Date.parse('2026-11-26T10:00:00+08:00');
    const current = now - 1;
    const next = Date.parse('2026-12-01T04:00:00+08:00');
    const out = materializeRecurringReminders({
      now,
      rules: DEFAULT_RULES,
      tasks: [{ id: 'genshin-abyss', title: '深境螺旋', currentResetAt: current, nextResetAt: next, completed: false }],
    });
    assert.deepEqual(out.map((c) => c.stageKey).sort(), [
      `rec:genshin-abyss:1d@${current}@${next}`,
      `rec:genshin-abyss:3d@${current}@${next}`,
      `rec:genshin-abyss:6h@${current}@${next}`,
    ].sort());
    // 空数组同样回退全局规则。
    const empty = materializeRecurringReminders({
      now,
      rules: DEFAULT_RULES,
      tasks: [{ id: 'genshin-abyss', title: '深境螺旋', currentResetAt: current, nextResetAt: next, completed: false, reminderOffsetsMinutes: [] }],
    });
    assert.deepEqual(empty.map((c) => c.stageKey).sort(), out.map((c) => c.stageKey).sort());
  });
});


describe('周期任务有效 stage 清单（planRecurringStageKeys）', () => {
  const HOUR_MS = 3600 * 1000;
  const now = Date.parse('2026-11-26T10:00:00+08:00');
  const current = now - 1;
  const next = Date.parse('2026-12-01T04:00:00+08:00');

  it('无 reminderOffsetsMinutes → 回退全局 event_end 的 3d/1d/6h（顺序固定）', () => {
    const plan = planRecurringStageKeys({
      tasks: [{ id: 'genshin-abyss', title: '深境螺旋', currentResetAt: current, nextResetAt: next, completed: false }],
      rules: DEFAULT_RULES,
    });
    assert.deepEqual(plan, [{
      taskId: 'genshin-abyss',
      stageKeys: [
        `rec:genshin-abyss:3d@${current}@${next}`,
        `rec:genshin-abyss:1d@${current}@${next}`,
        `rec:genshin-abyss:6h@${current}@${next}`,
      ],
    }]);
  });

  it('任务声明 offsets 优先；全 stage 不受 due/horizon 影响（3d 也列出）', () => {
    // nextResetAt 仅 +2h：3d 的 due 早已超出任何补发窗口，物化会 0 条；plan 仍必须列出全部 stage。
    const nearNext = now + 2 * HOUR_MS;
    const task = { id: 't1', title: '深渊', currentResetAt: now - 22 * HOUR_MS, nextResetAt: nearNext, completed: false, reminderOffsetsMinutes: [3 * 1440, 30] };
    const plan = planRecurringStageKeys({ tasks: [task], rules: DEFAULT_RULES });
    assert.deepEqual(plan[0].stageKeys, [
      `rec:t1:3d@${task.currentResetAt}@${nearNext}`,
      `rec:t1:30m@${task.currentResetAt}@${nearNext}`,
    ]);
    // 对照：物化此时对同一任务返回 0 条（3d due<now-24h、30m due=next-30m 在窗口内→应 1 条）。
    const mat = materializeRecurringReminders({ tasks: [task], rules: DEFAULT_RULES, now });
    assert.deepEqual(mat.map((c) => c.stageKey), [`rec:t1:30m@${task.currentResetAt}@${nearNext}`]);
  });

  it('同一任务内 stage 去重；tasks 顺序保持输入顺序', () => {
    const t1 = { id: 't1', title: 'A', currentResetAt: current, nextResetAt: next, completed: false, reminderOffsetsMinutes: [30, 30, 60] };
    const t2 = { id: 't2', title: 'B', currentResetAt: current, nextResetAt: next, completed: false, reminderOffsetsMinutes: [60] };
    const plan = planRecurringStageKeys({ tasks: [t1, t2], rules: DEFAULT_RULES });
    assert.deepEqual(plan.map((p) => p.taskId), ['t1', 't2']);
    assert.deepEqual(plan[0].stageKeys, [`rec:t1:30m@${current}@${next}`, `rec:t1:1h@${current}@${next}`]);
    assert.deepEqual(plan[1].stageKeys, [`rec:t2:1h@${current}@${next}`]);
  });

  it('启用中的 event_end 自定义 offsets 作为无声明任务的回退', () => {
    const rules = [
      { kind: 'event_end', offsetsMinutes: [120], channels: ['feishu'], minPriority: 'normal', enabled: true },
    ];
    const plan = planRecurringStageKeys({
      tasks: [{ id: 't1', title: 'A', currentResetAt: current, nextResetAt: next, completed: false }],
      rules,
    });
    assert.deepEqual(plan[0].stageKeys, [`rec:t1:2h@${current}@${next}`]);
  });
});


describe('周期任务提醒渲染', () => {
  it('用任务标题、下次重置与提前量生成文案', () => {
    const out = renderOccurrence({
      targetType: 'recurring_task', stageKey: 'rec:genshin-abyss:3d@1794772800000@1796068800000',
      priority: 'normal', targetId: 0, dueAt: 0, eventTitle: '深境螺旋',
      endsAt: 1796068800000, timezone: 'Asia/Shanghai',
    });
    assert.match(out.title, /深境螺旋 即将重置/);
    assert.match(out.message, /2026\/12\/01 04:00/);
    assert.match(out.message, /提前 3 天/);
  });

  it('30m 的 stage_key 能解析出分钟偏移（不渲染成 0 天）', () => {
    const out = renderOccurrence({
      targetType: 'recurring_task', stageKey: 'rec:hl-daily-mission:30m@1794772800000@1796068800000',
      priority: 'important', targetId: 0, dueAt: 0, eventTitle: '每日任务',
      endsAt: 1796068800000, timezone: 'Asia/Shanghai',
    });
    assert.match(out.message, /提前 30 分钟/);
  });
});
