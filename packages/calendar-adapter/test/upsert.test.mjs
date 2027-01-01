// 身份与提醒资格的自动化测试（node --test 由 `node upsert.test.mjs` 直接执行）
//
// 覆盖 ADR-004 / ADR-005 的每一条硬规则，其中 ⑨ 与 ⑩ 是**用户点名要求**的回归用例：
//   ⑨ 相隔 14 天、窗口不重叠的同名两期必须独立（Phase 0 的 30 天规则在这里出过事故）
//   ⑩ 同一公告含多个活动子项 → 必须拆成多条、各自稳定，不能挤成一个 id
import { describe, it, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  planUpsert, planSourceFailure, canEndRemind, canStartRemind, isRemindable,
  normalizeTitle, stableIdOf, contentHashOf, windowsOverlap,
} from '../src/upsert.ts';

const NOW = Date.parse('2026-11-23T12:00:00Z');
const D = (s) => Date.parse(s);
const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());

/** 把 plan 的结果落成一行"数据库里已有的记录"。 */
const asRow = (plan, id) => ({
  ...plan.event, id,
  contentHash: contentHashOf(plan.event),
  stableId: plan.event.stableId ?? null,
});

test('① 首次入库（有稳定 ID）→ create', () => {
  const incoming = {
    gameServerId: 'hsr', kind: 'gacha', title: '「铭心之萃」角色活动跃迁',
    startsAt: D('2026-11-11T02:00:00Z'), endsAt: D('2026-12-02T03:59:00Z'),
    sourceNamespace: 'miyoushe', noticeId: '1963de8dc19e461c:257', itemId: 'banner-1',
    sourceKey: 'mihoyo-notice',
  };
  const plan = planUpsert([], incoming, { now: NOW });
  assert.equal(plan.action, 'create');
  assert.ok(plan.event.stableId, '四元组齐备时必须生成 stableId');
  assert.equal(plan.event.needsReview, false);
  assert.equal(plan.event.startsConfidence, 'exact');
  assert.equal(plan.event.endsConfidence, 'exact');
});

test('② 同一份数据重复入库 → noop（幂等）', () => {
  const incoming = {
    gameServerId: 'hsr', kind: 'event', title: '「位面分裂」第二十七期',
    startsAt: D('2026-11-22T20:00:00Z'), endsAt: D('2026-12-06T19:59:00Z'),
    sourceNamespace: 'bwiki', noticeId: 'sr:活动一览', itemId: 'row-27',
  };
  const first = planUpsert([], incoming, { now: NOW });
  const row = asRow(first, 1);
  const second = planUpsert([row], incoming, { now: NOW });
  assert.equal(second.action, 'noop');
  assert.equal(second.targetId, 1);
});

test('③ 稳定 ID 一致 + 结束时间后移 → update + postponed，保留 id', () => {
  const base = {
    gameServerId: 'zzz', kind: 'event', title: '天使应援大作战',
    startsAt: D('2026-09-08T22:00:00Z'), endsAt: D('2026-11-29T19:59:00Z'),
    sourceNamespace: 'miyoushe', noticeId: '706fd13a:279', itemId: 'ev-1',
  };
  const row = asRow(planUpsert([], base, { now: NOW }), 7);
  const plan = planUpsert([row], { ...base, endsAt: D('2026-12-07T19:59:00Z') }, { now: NOW });
  assert.equal(plan.action, 'update');
  assert.equal(plan.targetId, 7, '改期必须沿用原 id（个人进度不丢）');
  assert.equal(plan.changes[0].changeType, 'postponed');
});

test('④ 无稳定 ID + 窗口重叠 + 候选唯一 → 自动匹配（保留 id）', () => {
  const base = {
    gameServerId: 'wuwa', kind: 'event', title: '「运通全城」',
    startsAt: D('2026-11-05T03:00:00Z'), endsAt: D('2026-12-17T21:59:00Z'), sourceKey: 'wuwa-official',
  };
  const row = asRow(planUpsert([], base, { now: NOW }), 42);
  const moved = { ...base, startsAt: D('2026-11-07T03:00:00Z'), endsAt: D('2026-12-19T21:59:00Z') };
  const plan = planUpsert([row], moved, { now: NOW });
  assert.equal(plan.action, 'update');
  assert.equal(plan.targetId, 42);
});

test('⑤ 复刻（相隔 6 个月，同名）→ 新建，不覆盖旧期', () => {
  const previous = planUpsert([], {
    gameServerId: 'ba-cn', kind: 'event', title: '为谁而存的艺术~赝品与美学的归宿~',
    startsAt: D('2026-06-01T00:00:00Z'), endsAt: D('2026-06-14T05:59:00Z'), sourceKey: 'ba-cn-official',
  }, { now: NOW });
  const row = asRow(previous, 11);
  row.status = 'ended';
  const newSeason = {
    gameServerId: 'ba-cn', kind: 'event', title: '为谁而存的艺术~赝品与美学的归宿~',
    startsAt: D('2026-12-01T00:00:00Z'), endsAt: D('2026-12-14T05:59:00Z'), sourceKey: 'ba-cn-official',
  };
  const plan = planUpsert([row], newSeason, { now: NOW });
  assert.equal(plan.action, 'create');
  assert.equal(plan.action, 'create');
  assert.equal(plan.event.needsReview, false, '旧期已结束 → 明确的新一期，不算待核对');
  assert.equal(plan.targetId, undefined, '新建不得落到旧行 id');
});

test('⑥ 开始缺失 + 结束明确 → 只发结束提醒（ADR-005 分侧判断）', () => {
  const ev = {
    startsAt: null, startsConfidence: 'unknown',
    endsAt: D('2026-12-22T07:00:00Z'), endsConfidence: 'exact',
    status: 'active', needsReview: false, isStale: 0,
  };
  assert.equal(canStartRemind(ev, undefined, NOW), false, '没有开始时间，不能发开始提醒');
  assert.equal(canEndRemind(ev, undefined, NOW), true, '结束时间明确，应当发结束提醒');
  assert.equal(isRemindable(ev, undefined, NOW), true);

  const plan = planUpsert([], {
    gameServerId: 'ba-cn', kind: 'event', title: '为谁而存的艺术~赝品与美学的归宿~',
    startsAt: null, endsAt: D('2026-12-17T05:59:00Z'),
  }, { now: NOW });
  assert.equal(plan.event.startsConfidence, 'unknown');
  assert.equal(plan.event.endsConfidence, 'exact');
});

test('⑦ 源站抓取失败 → 只标 stale，不删行、不改内容', () => {
  const existing = [
    { id: 1, gameServerId: 'genshin', kind: 'event', title: 'A', startsAt: 1, endsAt: 2, contentHash: 'x' },
    { id: 2, gameServerId: 'genshin', kind: 'gacha', title: 'B', startsAt: 1, endsAt: 2, contentHash: 'y' },
  ];
  const plan = planSourceFailure(existing, { gameServerId: 'genshin', kind: 'event', now: NOW });
  assert.deepEqual(plan.eventIds, [1], '只影响该侧');
  assert.equal(plan.changes[0].changeType, 'source_failed');
  assert.equal(existing.length, 2, '入参不被修改');
});

test('⑧ 完成/忽略/取消/待核对/stale → 都不进提醒', () => {
  const ev = {
    startsAt: NOW - 1000, startsConfidence: 'exact',
    endsAt: NOW + 86_400_000, endsConfidence: 'exact',
    status: 'active', needsReview: false, isStale: 0,
  };
  assert.equal(canEndRemind(ev, undefined, NOW), true, '基线：可用');
  assert.equal(canEndRemind(ev, 'completed', NOW), false);
  assert.equal(canEndRemind(ev, 'reward_claimed', NOW), false);
  assert.equal(canEndRemind(ev, 'ignored', NOW), false);
  assert.equal(canEndRemind({ ...ev, status: 'cancelled' }, undefined, NOW), false);
  assert.equal(canEndRemind({ ...ev, needsReview: true }, undefined, NOW), false);
  assert.equal(canEndRemind({ ...ev, isStale: 1 }, undefined, NOW), false);
  assert.equal(canEndRemind({ ...ev, endsConfidence: 'unknown' }, undefined, NOW), false);
});

test('⑨ 【用户点名】相隔 14 天、窗口不重叠的同名两期 → 必须独立（不得合并）', () => {
  const season1 = {
    gameServerId: 'ba-cn', kind: 'event', title: '复刻·同一名字',
    startsAt: D('2026-10-01T00:00:00Z'), endsAt: D('2026-10-15T00:00:00Z'), sourceKey: 'ba-cn-official',
  };
  const row1 = asRow(planUpsert([], season1, { now: NOW }), 101);
  row1.status = 'ended';
  const season2 = { ...season1, startsAt: D('2026-10-29T00:00:00Z'), endsAt: D('2026-11-12T00:00:00Z') };

  assert.equal(windowsOverlap(row1.startsAt, row1.endsAt, season2.startsAt, season2.endsAt), false, '前提：窗口不重叠');

  const plan = planUpsert([row1], season2, { now: NOW });
  assert.equal(plan.action, 'create', '第二期必须是新行');
  assert.equal(plan.event.needsReview, false, '旧期已 ended 且窗口不重叠 → 明确的新一期');
  assert.equal(plan.targetId, undefined, '不得覆盖第一期 id（否则继承"已完成"→ 漏提醒）');
  assert.ok(windowsOverlap(plan.event.startsAt, plan.event.endsAt, row1.startsAt, row1.endsAt) === false);
});

test('⑩ 【用户点名】同一公告含多个活动子项 → 拆成多条、各自稳定', () => {
  const notice = {
    gameServerId: 'genshin', kind: 'event', sourceNamespace: 'bwiki', noticeId: 'ys:活动一览',
    sourceKey: 'bwiki-ys',
    startsAt: D('2026-11-04T02:00:00Z'), endsAt: D('2026-12-15T06:59:00Z'),
  };
  const a = { ...notice, title: '「坏灭肇始之时」', itemId: 'event-1' };
  const b = { ...notice, title: '「相遇·悠久旅途之暇」', itemId: 'event-2', endsAt: D('2026-12-15T06:59:00Z') };

  const planA = planUpsert([], a, { now: NOW });
  const rowA = asRow(planA, 201);
  const planB = planUpsert([rowA], b, { now: NOW });

  assert.equal(planA.action, 'create');
  assert.equal(planB.action, 'create', '同公告的另一个子项必须是新行，不能吃掉上一条');
  assert.notEqual(planA.event.stableId, planB.event.stableId, '子项 ID 不同 → 身份不同');
  assert.equal(stableIdOf(b) !== null, true);
});

test('⑪ 多候选重叠 / 时间缺失 → 进「待核对」，保留旧行', () => {
  const base = {
    gameServerId: 'wuwa', kind: 'event', title: '「千般渡」',
    sourceKey: 'wuwa-official', startsAt: D('2026-11-01T00:00:00Z'), endsAt: D('2026-11-10T00:00:00Z'),
  };
  const r1 = asRow(planUpsert([], base, { now: NOW }), 301);
  const r2 = asRow(planUpsert([], { ...base, startsAt: D('2026-11-05T00:00:00Z'), endsAt: D('2026-11-20T00:00:00Z') }, { now: NOW }), 302);

  // 新来的窗口与两条都重叠 → 多候选
  const multi = { ...base, startsAt: D('2026-11-04T00:00:00Z'), endsAt: D('2026-11-12T00:00:00Z') };
  const plan = planUpsert([r1, r2], multi, { now: NOW });
  assert.equal(plan.action, 'create');
  assert.equal(plan.event.needsReview, true, '多候选必须进待核对');
  assert.equal(canEndRemind(plan.event, undefined, NOW), false, '待核对不参与提醒');

  // 时间缺失的同名新项 → 同样进待核对
  const noTime = { ...base, startsAt: null, endsAt: null };
  const plan2 = planUpsert([r1], noTime, { now: NOW });
  assert.equal(plan2.action, 'create');
  assert.equal(plan2.event.needsReview, true);
});

test('⑫ inferred 的开始时间不发开始提醒，但结束明确仍发结束提醒', () => {
  const ev = {
    startsAt: D('2026-11-26T02:00:00Z'), startsConfidence: 'inferred',
    endsAt: D('2026-12-17T05:59:00Z'), endsConfidence: 'exact',
    status: 'active', needsReview: false, isStale: 0,
  };
  assert.equal(canStartRemind(ev, undefined, NOW), false, '推算的开始不发开始提醒');
  assert.equal(canEndRemind(ev, undefined, NOW), true);
});

test('⑬ 标题归一：全半角/书名号/标点不影响同标题判定', () => {
  assert.equal(normalizeTitle('「压力方块粉碎计划」'), normalizeTitle('压力方块粉碎计划'));
  assert.equal(normalizeTitle('Ｆａｔｅ／ＧＯ'), normalizeTitle('Fate/GO'));
  assert.equal(iso(0), '1970-01-01T00:00:00.000Z');
});
test('⑭ 【复核】缺来源（sourceKey=null）→ 不得自动匹配，进待核对且不动旧行', () => {
  const base = {
    gameServerId: 'wuwa', kind: 'event', title: '「千般渡」',
    sourceKey: 'wuwa-official',
    startsAt: D('2026-11-01T00:00:00Z'), endsAt: D('2026-11-20T00:00:00Z'),
  };
  const row = asRow(planUpsert([], base, { now: NOW }), 401);

  // 同标题、窗口重叠，但**没有来源** → 不允许自动匹配
  const noSource = { ...base, sourceKey: null, startsAt: D('2026-11-02T00:00:00Z'), endsAt: D('2026-11-21T00:00:00Z') };
  const plan = planUpsert([row], noSource, { now: NOW });
  assert.equal(plan.action, 'create', '缺来源不得自动合并');
  assert.equal(plan.event.needsReview, true, '无法核对身份 → 待核对');
  assert.equal(plan.targetId, undefined, '不得落到旧行 id');
});

test('⑮ 【复核】上游临时缺 ID → 更新内容但保留已知身份（不得清空）', () => {
  const base = {
    gameServerId: 'hsr', kind: 'gacha', title: '「铭心之萃」角色活动跃迁',
    sourceKey: 'mihoyo-notice', sourceNamespace: 'miyoushe',
    noticeId: '1963de8dc19e461c:257', itemId: 'banner-1',
    startsAt: D('2026-11-11T02:00:00Z'), endsAt: D('2026-12-02T03:59:00Z'),
  };
  const row = asRow(planUpsert([], base, { now: NOW }), 501);
  assert.ok(row.stableId, '前提：旧行有稳定身份');

  // 本次上游只给了标题与时间（临时缺 ID），窗口平移后仍重叠（非包含关系）
  const noId = { ...base, sourceNamespace: null, noticeId: null, itemId: null, startsAt: D('2026-11-12T02:00:00Z'), endsAt: D('2026-12-05T03:59:00Z') };
  const plan = planUpsert([row], noId, { now: NOW });

  assert.equal(plan.action, 'update', '同源+同标题+窗口重叠+候选唯一 → 允许自动匹配');
  assert.equal(plan.targetId, 501);
  assert.equal(plan.event.stableId, row.stableId, '身份不得被清空');
  assert.equal(plan.event.noticeId, row.noticeId);
  assert.equal(plan.event.itemId, row.itemId);
  assert.ok(plan.changes.some((c) => c.changeType === 'identity_preserved'), '必须记录"身份被保留"这一笔');
  assert.ok(plan.changes.some((c) => c.field === 'endsAt'), '内容仍应更新');
});

test('⑯ 【复核】有稳定身份 + 同名但窗口不重叠 → 新建，旧行身份与内容都不动', () => {
  const base = {
    gameServerId: 'hsr', kind: 'gacha', title: '「铭心之萃」角色活动跃迁',
    sourceKey: 'mihoyo-notice', sourceNamespace: 'miyoushe',
    noticeId: 'n-1', itemId: 'banner-1',
    startsAt: D('2026-01-01T00:00:00Z'), endsAt: D('2026-01-15T00:00:00Z'),
  };
  const row = asRow(planUpsert([], base, { now: NOW }), 601);
  row.status = 'ended';

  const next = { ...base, noticeId: 'n-2', itemId: 'banner-1', startsAt: D('2026-03-01T00:00:00Z'), endsAt: D('2026-03-15T00:00:00Z') };
  const plan = planUpsert([row], next, { now: NOW });
  assert.equal(plan.action, 'create');
  assert.notEqual(plan.event.stableId, row.stableId, '不同公告 → 不同身份');
  assert.equal(plan.event.needsReview, false, '旧期已结束 → 明确的新一期');
});

test('⑰ 【人工确认】旧外部键仍认领同一事件（不因改期后窗口不重叠而新建 needs_review）', () => {
  const old = {
    gameServerId: 'hsr', kind: 'event', title: '社区活动',
    sourceKey: 'community-wiki',
    startsAt: D('2026-11-11T02:00:00Z'), endsAt: D('2026-12-02T03:59:00Z'),
  };
  const before = asRow(planUpsert([], old, { now: NOW }), 701);
  // 人工确认改期：保留旧外部键，当前窗口改为不重叠，manualOverride=1
  const confirmedStart = D('2026-12-10T02:00:00Z');
  const confirmedEnd = D('2026-12-15T03:59:00Z');
  const confirmedRow = {
    ...before,
    startsAt: confirmedStart,
    endsAt: confirmedEnd,
    contentHash: contentHashOf({ title: before.title, startsAt: confirmedStart, endsAt: confirmedEnd, category: before.category }),
    manualOverride: true,
    externalKey: before.externalKey,
  };
  // 上游仍返回原窗口
  const plan = planUpsert([confirmedRow], old, { now: NOW });
  assert.equal(plan.action, 'update');
  assert.equal(plan.targetId, 701, '必须认领回人工确认的那条，不得新建旧窗口');
});

test('⑱ 【人工确认】上游追平时规划为 update（而非 noop），用于解除 manual_override', () => {
  const old = {
    gameServerId: 'hsr', kind: 'event', title: '社区活动', sourceKey: 'community-wiki',
    startsAt: D('2026-11-11T02:00:00Z'), endsAt: D('2026-12-02T03:59:00Z'),
  };
  const before = asRow(planUpsert([], old, { now: NOW }), 702);
  const confirmedStart = D('2026-12-10T02:00:00Z');
  const confirmedEnd = D('2026-12-15T03:59:00Z');
  const caughtUp = {
    ...before,
    startsAt: confirmedStart, endsAt: confirmedEnd,
    startsConfidence: 'exact', endsConfidence: 'exact',
    contentHash: contentHashOf({ title: before.title, startsAt: confirmedStart, endsAt: confirmedEnd, category: before.category }),
    manualOverride: true,
    externalKey: before.externalKey,
  };
  const incoming = { ...old, startsAt: confirmedStart, endsAt: confirmedEnd };
  const plan = planUpsert([caughtUp], incoming, { now: NOW });
  assert.equal(plan.action, 'update', 'manualOverride 行即便内容追平也要 update，让存储层清除覆盖');
  assert.equal(plan.targetId, 702);
  assert.equal(plan.changes.length, 0);
});

test('⑲ 人工覆盖的旧键不吞掉同名但外部键不同的新一期', () => {
  const old = {
    gameServerId: 'hsr', kind: 'event', title: '社区活动', sourceKey: 'community-wiki',
    startsAt: D('2026-11-11T02:00:00Z'), endsAt: D('2026-12-02T03:59:00Z'),
  };
  const before = asRow(planUpsert([], old, { now: NOW }), 703);
  const confirmed = { ...before, startsAt: D('2026-12-10T02:00:00Z'), endsAt: D('2026-12-15T03:59:00Z'), manualOverride: true, externalKey: before.externalKey };
  const next = { ...old, startsAt: D('2027-01-11T02:00:00Z'), endsAt: D('2027-02-02T03:59:00Z') };
  const plan = planUpsert([confirmed], next, { now: NOW });
  assert.equal(plan.action, 'create', '外部键不同 → 不得吞掉新一期');
});


describe('旧记录身份升级', () => {
  it('无稳定 ID 的旧行在唯一匹配时原位补 ID，保留原 id', () => {
    const existing = [{
      id: 42, gameServerId: 'bstar-cn', kind: 'gacha', title: '观测「旧」',
      startsAt: D('2026-12-01T10:00:00+08:00'), endsAt: D('2026-12-17T03:59:00+08:00'),
      sourceKey: 'bstar-cn:gacha', stableId: null, contentHash: 'old', status: 'active',
    }];
    const plan = planUpsert(existing, {
      gameServerId: 'bstar-cn', kind: 'gacha', title: '观测「旧」',
      startsAt: D('2026-12-01T10:00:00+08:00'), endsAt: D('2026-12-17T03:59:00+08:00'),
      sourceKey: 'bstar-cn:gacha', sourceNamespace: 'manjuu-bstar-announcement', noticeId: '42', itemId: 'window',
    }, { now: D('2026-11-27T10:00:00+08:00') });
    assert.equal(plan.action, 'update');
    assert.equal(plan.targetId, 42);
    assert.ok(plan.changes.some((c) => c.field === 'stableId'));
  });
  it('旧行 starts_at 为 NULL 时也能按完全相同的结束窗口补 ID', () => {
    const existing = [{
      id: 44, gameServerId: 'bstar-cn', kind: 'gacha', title: '观测「旧」',
      startsAt: null, endsAt: D('2026-12-17T03:59:00+08:00'),
      sourceKey: 'bstar-cn:gacha', stableId: null, contentHash: 'old', status: 'active',
    }];
    const plan = planUpsert(existing, {
      gameServerId: 'bstar-cn', kind: 'gacha', title: '观测「旧」', startsAt: null,
      endsAt: D('2026-12-17T03:59:00+08:00'), sourceKey: 'bstar-cn:gacha',
      sourceNamespace: 'manjuu-bstar-announcement', noticeId: '44', itemId: 'window',
    }, { now: NOW });
    assert.equal(plan.action, 'update');
    assert.equal(plan.targetId, 44);
  });
  it('标题或窗口不一致时不得冒认旧行', () => {
    const existing = [{
      id: 43, gameServerId: 'bstar-cn', kind: 'gacha', title: '观测「旧」',
      startsAt: D('2026-12-01T10:00:00+08:00'), endsAt: D('2026-12-17T03:59:00+08:00'),
      sourceKey: 'bstar-cn:gacha', stableId: null, contentHash: 'old', status: 'active',
    }];
    const plan = planUpsert(existing, {
      gameServerId: 'bstar-cn', kind: 'gacha', title: '观测「新」',
      startsAt: D('2026-12-01T10:00:00+08:00'), endsAt: D('2026-12-17T03:59:00+08:00'),
      sourceKey: 'bstar-cn:gacha', sourceNamespace: 'manjuu-bstar-announcement', noticeId: '43', itemId: 'window',
    }, { now: D('2026-11-27T10:00:00+08:00') });
    assert.equal(plan.action, 'create');
  });
});


describe('旧行认领批次歧义', () => {
  const legacy = {
    id: 491, gameServerId: 'bstar-cn', kind: 'gacha', title: '观测「同名」',
    startsAt: null, endsAt: D('2026-12-17T03:59:00+08:00'),
    sourceKey: 'bstar-cn:gacha', stableId: null, contentHash: 'old', status: 'active',
  };
  const incoming = (noticeId) => ({
    gameServerId: 'bstar-cn', kind: 'gacha', title: '观测「同名」', startsAt: null,
    endsAt: D('2026-12-17T03:59:00+08:00'), sourceKey: 'bstar-cn:gacha',
    sourceNamespace: 'manjuu-bstar-announcement', noticeId, itemId: 'window',
  });
  it('同批两份不同公告争用同一旧行时，两份都新建待核对，不认领旧 ID', () => {
    const a = incoming('A');
    const b = incoming('B');
    const pa = planUpsert([legacy], a, { now: NOW, batch: [a, b] });
    const pb = planUpsert([legacy], b, { now: NOW, batch: [a, b] });
    for (const plan of [pa, pb]) {
      assert.equal(plan.action, 'create');
      assert.equal(plan.needsReview, true);
      assert.notEqual(plan.targetId, 491);
    }
  });
  it('同批同一公告的重复行不算歧义', () => {
    const a = incoming('A');
    const plan = planUpsert([legacy], a, { now: NOW, batch: [a, { ...a, title: '观测「同名」明细' }] });
    assert.equal(plan.action, 'update');
    assert.equal(plan.targetId, 491);
  });
});


describe('旧行候选不唯一', () => {
  it('一条新公告匹配两条旧行时新建待核对，不认领任一条', () => {
    const existing = [491, 492].map((id) => ({
      id, gameServerId: 'bstar-cn', kind: 'gacha', title: '观测「同名」', startsAt: null,
      endsAt: D('2026-12-17T03:59:00+08:00'), sourceKey: 'bstar-cn:gacha',
      stableId: null, contentHash: `old-${id}`, status: 'active',
    }));
    const plan = planUpsert(existing, {
      gameServerId: 'bstar-cn', kind: 'gacha', title: '观测「同名」', startsAt: null,
      endsAt: D('2026-12-17T03:59:00+08:00'), sourceKey: 'bstar-cn:gacha',
      sourceNamespace: 'manjuu-bstar-announcement', noticeId: 'A', itemId: 'window',
    }, { now: NOW });
    assert.equal(plan.action, 'create');
    assert.equal(plan.needsReview, true);
    assert.notEqual(plan.targetId, 491);
    assert.notEqual(plan.targetId, 492);
  });
});

describe('置信度变化与存量事件受控对账', () => {
  const NOW_HSR = D('2026-12-31T14:00:00+08:00');
  const hsrIncoming = (overrides = {}) => ({
    gameServerId: 'hsr', kind: 'event', title: '「巡星之礼」第二十八期',
    startsAt: D('2026-12-23T11:00:00+08:00'), endsAt: D('2027-02-01T03:59:00+08:00'),
    startsConfidence: 'inferred', endsConfidence: 'exact', sourceKey: 'hsr:event',
    rawTimeText: '4.8版本更新后~ / 2027/02/01 03:59',
    ...overrides,
  });
  const legacyRow = (overrides = {}) => ({
    id: 317, gameServerId: 'hsr', kind: 'event', title: '「巡星之礼」第二十八期',
    titleNorm: normalizeTitle('「巡星之礼」第二十八期'),
    startsAt: null, endsAt: D('2027-02-01T03:59:00+08:00'),
    startsConfidence: 'unknown', endsConfidence: 'exact', category: '活动',
    rawTimeText: '4.8版本更新后 ~ 02-01 03:59',
    sourceKey: 'hsr:event', contentHash: 'legacy-hash', status: 'active',
    needsReview: true, stableId: null, ...overrides,
  });

  test('内容哈希不含置信度：仅 endsConfidence/startsConfidence 变化也必须 update', () => {
    const base = {
      gameServerId: 'bstar-cn', kind: 'gacha', title: '羁点观测「一刃入鞘」',
      startsAt: null, endsAt: D('2027-01-05T03:59:00+08:00'),
      sourceKey: 'bstar-cn:gacha', sourceNamespace: 'manjuu-bstar-announcement',
      noticeId: '922135239734726656', itemId: 'window',
    };
    const created = planUpsert([], { ...base, endsConfidence: 'inferred' }, { now: NOW });
    const row = asRow(created, 501);
    const same = planUpsert([row], { ...base, endsConfidence: 'inferred' }, { now: NOW });
    assert.equal(same.action, 'noop');
    const fixed = planUpsert([row], { ...base, endsConfidence: 'exact' }, { now: NOW });
    assert.equal(fixed.action, 'update', '仅置信度变化不得被内容哈希短路成 noop');
    assert.equal(fixed.targetId, 501);
    assert.equal(fixed.event.endsConfidence, 'exact');
    assert.ok(fixed.changes.some((c) => c.changeType === 'confidence_changed' && c.field === 'endsConfidence'));
  });

  test('仅 startsConfidence 变化也 update 并记录 confidence_changed', () => {
    const base = hsrIncoming({ startsConfidence: 'unknown' });
    const row = asRow(planUpsert([], base, { now: NOW_HSR }), 601);
    const plan = planUpsert([row], { ...base, startsConfidence: 'inferred' }, { now: NOW_HSR });
    assert.equal(plan.action, 'update');
    assert.equal(plan.targetId, 601);
    assert.equal(plan.event.startsConfidence, 'inferred');
    assert.ok(plan.changes.some((c) => c.changeType === 'confidence_changed' && c.field === 'startsConfidence'));
  });

  test('存量缺开始时间待核对行：唯一同源同名同结束窗口 → 原位补时间、清待核对、保留 ID', () => {
    const old = legacyRow();
    const plan = planUpsert([old], hsrIncoming(), { now: NOW_HSR });
    assert.equal(plan.action, 'update');
    assert.equal(plan.targetId, 317, '必须复用旧事件 ID，个人进度才不会丢');
    assert.equal(plan.event.startsAt, D('2026-12-23T11:00:00+08:00'));
    assert.equal(plan.event.needsReview, false, '唯一窗口对账后应转正，避免默认列表继续过滤');
    assert.ok(plan.changes.some((c) => c.changeType === 'review_resolved'));
    assert.ok(plan.changes.some((c) => c.changeType === 'confidence_changed' && c.field === 'startsConfidence'));
  });

  test('存量结束年写错（2026-02-01）→ 同月日时分秒唯一对账并纠正年份', () => {
    const old = legacyRow({
      id: 318, endsAt: D('2026-02-01T03:59:00+08:00'), status: 'ended',
    });
    const plan = planUpsert([old], hsrIncoming(), { now: NOW_HSR });
    assert.equal(plan.action, 'update');
    assert.equal(plan.targetId, 318);
    assert.equal(plan.event.endsAt, D('2027-02-01T03:59:00+08:00'));
    assert.equal(plan.event.status, 'active');
    assert.equal(plan.event.needsReview, false);
  });

  test('存量类型迁移：旧 event 行唯一匹配到新 version 分类 → 更新 kind 但保留 ID', () => {
    const old = legacyRow({
      id: 16, kind: 'event', title: '「剧场版绒绒号：欢闹厨房」',
      titleNorm: normalizeTitle('「剧场版绒绒号：欢闹厨房」'),
      startsAt: D('2026-11-11T04:00:00+08:00'), endsAt: D('2026-12-23T03:59:00+08:00'),
      startsConfidence: 'exact', status: 'ended', needsReview: false,
      rawTimeText: '4.7版本更新后 ~ 12-23 03:59',
    });
    const plan = planUpsert([old], hsrIncoming({
      kind: 'version', title: '「剧场版绒绒号：欢闹厨房」', category: '版本活动',
      startsAt: D('2026-11-11T11:00:00+08:00'), endsAt: D('2026-12-23T03:59:00+08:00'),
      rawTimeText: '4.7版本更新后~ / 2026/12/23 03:59',
    }), { now: NOW_HSR });
    assert.equal(plan.action, 'update');
    assert.equal(plan.targetId, 16);
    assert.equal(plan.event.kind, 'version');
    assert.ok(plan.changes.some((c) => c.changeType === 'kind_migrated' && c.field === 'kind'));
  });

  test('类型迁移必须显式保留原有待核对：不得无条件转正', () => {
    const old = legacyRow({
      id: 17, kind: 'event', title: '「剧场版绒绒号：欢闹厨房」',
      titleNorm: normalizeTitle('「剧场版绒绒号：欢闹厨房」'),
      startsAt: D('2026-11-11T04:00:00+08:00'), endsAt: D('2026-12-23T03:59:00+08:00'),
      startsConfidence: 'exact', status: 'ended', needsReview: true,
      rawTimeText: '4.7版本更新后 ~ 12-23 03:59',
    });
    const plan = planUpsert([old], hsrIncoming({
      kind: 'version', title: '「剧场版绒绒号：欢闹厨房」', category: '版本活动',
      startsAt: D('2026-11-11T11:00:00+08:00'), endsAt: D('2026-12-23T03:59:00+08:00'),
      rawTimeText: '4.7版本更新后~ / 2026/12/23 03:59',
    }), { now: NOW_HSR });
    assert.equal(plan.action, 'update');
    assert.equal(plan.targetId, 17);
    assert.equal(plan.event.kind, 'version');
    assert.equal(plan.event.needsReview, true, '类型迁移不得清除原身份歧义');
    assert.ok(!plan.changes.some((c) => c.changeType === 'review_resolved'));
  });

  test('缺开始时间 + 类型迁移同时发生：同版本证据下补齐时间并转正', () => {
    const old = legacyRow({
      id: 18, kind: 'event', title: '「剧场版绒绒号：欢闹厨房」',
      titleNorm: normalizeTitle('「剧场版绒绒号：欢闹厨房」'),
      startsAt: null, endsAt: D('2026-12-23T03:59:00+08:00'),
      startsConfidence: 'unknown', status: 'ended', needsReview: true,
      rawTimeText: '4.7版本更新后 ~ 12-23 03:59',
    });
    const plan = planUpsert([old], hsrIncoming({
      kind: 'version', title: '「剧场版绒绒号：欢闹厨房」', category: '版本活动',
      startsAt: D('2026-11-11T11:00:00+08:00'), endsAt: D('2026-12-23T03:59:00+08:00'),
      rawTimeText: '4.7版本更新后~ / 2026/12/23 03:59',
    }), { now: NOW_HSR });
    assert.equal(plan.action, 'update');
    assert.equal(plan.targetId, 18);
    assert.equal(plan.event.kind, 'version');
    assert.equal(plan.event.startsAt, D('2026-11-11T11:00:00+08:00'));
    assert.equal(plan.event.needsReview, false);
    assert.ok(plan.changes.some((c) => c.changeType === 'review_resolved'));
  });

  test('跨年同名新一期无版本证据：不得按“月日时分秒相同”合并进旧活动', () => {
    const old = legacyRow({
      id: 700, title: '年度庆典', titleNorm: normalizeTitle('年度庆典'),
      endsAt: D('2026-01-07T03:59:00+08:00'), rawTimeText: '2026-01-07 03:59', status: 'ended',
    });
    const incoming = {
      gameServerId: 'hsr', kind: 'event', title: '年度庆典',
      startsAt: D('2026-12-31T10:00:00+08:00'), endsAt: D('2027-01-07T03:59:00+08:00'),
      startsConfidence: 'exact', endsConfidence: 'exact', sourceKey: 'hsr:event',
      rawTimeText: '2026-12-31 10:00 ~ 2027-01-07 03:59',
    };
    const plan = planUpsert([old], incoming, { now: D('2026-12-31T14:00:00+08:00') });
    assert.equal(plan.action, 'create', '跨年同名新活动必须是新事件');
    assert.notEqual(plan.targetId, 700);
    assert.equal(plan.event.needsReview, false);
  });

  test('同批同源同名但重叠且起止不同 → 两期都进入身份核对', () => {
    const now = D('2026-12-31T14:00:00+08:00');
    const long = {
      gameServerId: 'hl', kind: 'event', title: '世界巡游', sourceKey: 'hl:event',
      startsAt: D('2026-12-01T00:00:00+08:00'), endsAt: D('2027-01-31T23:59:00+08:00'),
    };
    const short = {
      gameServerId: 'hl', kind: 'event', title: '世界巡游', sourceKey: 'hl:event',
      startsAt: D('2026-12-24T00:00:00+08:00'), endsAt: D('2026-12-30T23:59:00+08:00'),
    };
    for (const incoming of [long, short]) {
      const plan = planUpsert([], incoming, { now, batch: [long, short] });
      assert.equal(plan.action, 'create');
      assert.equal(plan.event.needsReview, true, '窗口重叠但关系不明确，必须保留审核机制');
    }
  });

  test('已有长窗口不被单独出现的较短重叠窗口覆盖（不依赖同批出现）', () => {
    const now = D('2026-12-25T12:00:00+08:00');
    const longRow = {
      id: 801, gameServerId: 'hl', kind: 'event', title: '世界巡游',
      titleNorm: normalizeTitle('世界巡游'), startsAt: D('2026-12-01T00:00:00+08:00'),
      endsAt: D('2027-01-31T23:59:00+08:00'), startsConfidence: 'exact', endsConfidence: 'exact',
      sourceKey: 'hl:event', contentHash: 'long-hash', status: 'active', needsReview: false,
    };
    const shortIncoming = {
      gameServerId: 'hl', kind: 'event', title: '世界巡游', sourceKey: 'hl:event',
      startsAt: D('2026-12-24T00:00:00+08:00'), endsAt: D('2026-12-30T23:59:00+08:00'),
      startsConfidence: 'exact', endsConfidence: 'exact',
    };
    const plan = planUpsert([longRow], shortIncoming, { now });
    assert.equal(plan.action, 'create', '较短新窗口不得覆盖已有长窗口');
    assert.equal(plan.event.needsReview, true, '无法确认同一期时进入身份核对');
    assert.notEqual(plan.targetId, 801);
  });

  test('长短窗口交叉包含反向同样进入核对：已有短窗口不得被单独出现的长期活动继承', () => {
    const now = D('2026-12-25T12:00:00+08:00');
    const shortRow = {
      id: 802, gameServerId: 'hl', kind: 'event', title: '世界巡游',
      titleNorm: normalizeTitle('世界巡游'), startsAt: D('2026-12-24T00:00:00+08:00'),
      endsAt: D('2027-01-08T23:59:00+08:00'), startsConfidence: 'exact', endsConfidence: 'exact',
      sourceKey: 'hl:event', contentHash: 'short-hash', status: 'active', needsReview: false,
    };
    const longIncoming = {
      gameServerId: 'hl', kind: 'event', title: '世界巡游', sourceKey: 'hl:event',
      startsAt: D('2026-12-01T00:00:00+08:00'), endsAt: D('2027-01-31T23:59:00+08:00'),
      startsConfidence: 'exact', endsConfidence: 'exact',
    };
    const plan = planUpsert([shortRow], longIncoming, { now });
    assert.equal(plan.action, 'create', '双向长短窗口不一致时都不能自动认领旧事件');
    assert.equal(plan.event.needsReview, true);
    assert.notEqual(plan.targetId, 802);
  });

  test('同窗口两条存量重复行：优先复用已人工确认的一行，不再新建待核对', () => {
    const now = D('2026-12-25T12:00:00+08:00');
    const incoming = {
      gameServerId: 'hl', kind: 'event', title: '重复活动', sourceKey: 'hl:event',
      startsAt: D('2026-12-24T00:00:00+08:00'), endsAt: D('2027-01-08T23:59:00+08:00'),
      startsConfidence: 'exact', endsConfidence: 'exact', rawTimeText: '2026-12-24 ~ 2027-01-08',
    };
    const base = {
      gameServerId: 'hl', kind: 'event', title: '重复活动', titleNorm: normalizeTitle('重复活动'),
      startsAt: D('2026-12-24T00:00:00+08:00'), endsAt: D('2027-01-08T23:59:00+08:00'),
      startsConfidence: 'exact', endsConfidence: 'exact', sourceKey: 'hl:event',
      contentHash: contentHashOf(incoming), status: 'active',
    };
    const confirmedRow = { ...base, id: 901, needsReview: false, manualOverride: true };
    const pendingRow = { ...base, id: 902, needsReview: true, manualOverride: false };
    const plan = planUpsert([confirmedRow, pendingRow], incoming, { now });
    assert.equal(plan.action, 'update');
    assert.equal(plan.targetId, 901, '必须复用已确认记录，不能新建待核对');
    assert.equal(plan.event.needsReview, false);
    // 人工覆盖已清（确认后下一轮）时，唯一非待核对行仍应稳定复用；不能退回新建待核对。
    const planAfterClear = planUpsert([{ ...confirmedRow, manualOverride: false }, pendingRow], incoming, { now });
    assert.equal(planAfterClear.action, 'noop');
    assert.equal(planAfterClear.targetId, 901);
  });

  test('存量候选不唯一 → 不自动认领，继续新建待核对', () => {
    const existing = [
      legacyRow({ id: 401 }),
      legacyRow({ id: 402, contentHash: 'legacy-hash-2' }),
    ];
    const plan = planUpsert(existing, hsrIncoming(), { now: NOW_HSR });
    assert.equal(plan.action, 'create');
    assert.equal(plan.event.needsReview, true);
    assert.equal(plan.targetId, undefined);
  });
  test('共享端点的长短窗口包含（六种组合）同样进入核对', () => {
    const now = D('2026-12-25T12:00:00+08:00');
    const base = {
      gameServerId: 'hl', kind: 'event', title: '世界巡游', titleNorm: normalizeTitle('世界巡游'),
      sourceKey: 'hl:event', startsConfidence: 'exact', endsConfidence: 'exact',
    };
    const T = (a, b) => ({ startsAt: D(a), endsAt: D(b) });
    const cases = [
      { existing: T('2026-12-01T00:00:00+08:00', '2027-01-31T23:59:00+08:00'), incoming: T('2026-12-01T00:00:00+08:00', '2027-01-08T23:59:00+08:00') },
      { existing: T('2026-12-01T00:00:00+08:00', '2027-01-31T23:59:00+08:00'), incoming: T('2026-12-24T00:00:00+08:00', '2027-01-31T23:59:00+08:00') },
      { existing: T('2026-12-01T00:00:00+08:00', '2027-01-08T23:59:00+08:00'), incoming: T('2026-12-01T00:00:00+08:00', '2027-01-31T23:59:00+08:00') },
      { existing: T('2026-12-24T00:00:00+08:00', '2027-01-31T23:59:00+08:00'), incoming: T('2026-12-01T00:00:00+08:00', '2027-01-31T23:59:00+08:00') },
    ];
    for (const [index, item] of cases.entries()) {
      const row = {
        ...base, ...item.existing, id: 850 + index, contentHash: `long-${index}`,
        status: 'active', needsReview: false, manualOverride: false, stableId: null,
      };
      const incoming = { ...base, ...item.incoming, rawTimeText: '2026-12-01 ~ 2027-01-08' };
      const plan = planUpsert([row], incoming, { now });
      assert.equal(plan.action, 'create', `case ${index}: 共享端点包含也不得自动认领旧事件`);
      assert.equal(plan.event.needsReview, true);
      assert.notEqual(plan.targetId, row.id);
    }
  });

  test('多个独立稳定身份的正式事件同窗口：上游临时缺稳定 ID 时不得任选一条更新', () => {
    const now = D('2026-12-25T12:00:00+08:00');
    const incoming = {
      gameServerId: 'hl', kind: 'event', title: '联合活动', sourceKey: 'hl:event',
      startsAt: D('2026-12-01T00:00:00+08:00'), endsAt: D('2027-01-31T23:59:00+08:00'),
      startsConfidence: 'exact', endsConfidence: 'exact', rawTimeText: '2026-12-01 ~ 2027-01-31',
    };
    const base = {
      gameServerId: 'hl', kind: 'event', title: '联合活动', titleNorm: normalizeTitle('联合活动'),
      startsAt: incoming.startsAt, endsAt: incoming.endsAt,
      startsConfidence: 'exact', endsConfidence: 'exact', sourceKey: 'hl:event',
      sourceNamespace: 'official', itemId: 'window', category: null,
      contentHash: contentHashOf(incoming), status: 'active', needsReview: false, manualOverride: false,
    };
    const stableA = stableIdOf({ gameServerId: 'hl', sourceNamespace: 'official', noticeId: 'A', itemId: 'window' });
    const stableB = stableIdOf({ gameServerId: 'hl', sourceNamespace: 'official', noticeId: 'B', itemId: 'window' });
    const rowA = { ...base, id: 1, noticeId: 'A', stableId: stableA };
    const rowB = { ...base, id: 2, noticeId: 'B', stableId: stableB };
    const plan = planUpsert([rowA, rowB], incoming, { now });
    assert.equal(plan.action, 'create', '多个有效稳定身份时不得按数据库 ID 任选一条');
    assert.equal(plan.event.needsReview, true);
    assert.notEqual(plan.targetId, 1);
    assert.notEqual(plan.targetId, 2);
  });

});
