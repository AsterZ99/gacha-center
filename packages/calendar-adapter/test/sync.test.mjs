// syncAll 编排的离线验收（固定时钟 + 故障注入）
// 覆盖 M1：① 锚点归一 ② 重跑零变更 ③ 改期保 id/进度 ④ 同名新一期独立
//          ⑤ 断源只标受影响侧且行数不变 ⑦ 待核对反复同步不增行 ⑧ 恢复清 stale
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { syncAll } from '../src/sync.ts';
import { buildCatalog } from '../src/normalize.ts';
import { planUpsert, startBucket, endBucket } from '../src/upsert.ts';
import { InMemorySyncStore } from '../src/memory-store.ts';

const T = (iso) => Date.parse(iso);
const NOW0 = T('2026-11-25T10:00:00+08:00');

const GAMES = [
  { id: 'hsr', name: '崩坏：星穹铁道', source: '官方公告', eventSource: 'Bwiki 活动一览' },
  { id: 'hl', name: '碧蓝航线', eventSource: '官网公告' },
  { id: 'zzz', name: '绝区零', source: '官方公告', eventSource: '官方公告' },
];

function anchorRecords() {
  return {
    hsr: {
      gacha: [{
        key: 'hsr:gacha:0',
        title: '「铭心之萃•银狼LV.999」角色活动跃迁',
        show: '银狼LV.999、星神★阿哈',
        roles: ['银狼LV.999（欢愉•虚数）', '星神★阿哈（欢愉•量子）'],
        startTs: T('2026-11-11T10:00:00+08:00'),
        endTs: T('2026-12-02T11:59:00+08:00'),
        tz: 'Asia/Shanghai',
        raw: '2026/11/11 4.7版本更新后 ~ 2026/12/02 11:59',
        source: 'primary',
      }],
      events: [],
      gachaFail: null,
      eventFail: null,
    },
    hl: {
      gacha: [],
      events: [{
        key: 'hl:event:0',
        title: '限时活动「闪耀的夏日祭典」',
        show: '「闪耀的夏日祭典」',
        startTs: T('2026-11-26T11:00:00+08:00'),
        endTs: T('2026-12-17T13:59:00+08:00'),
        tz: 'Asia/Shanghai',
        raw: '11月26日 维护结束后 ~ 12月17日 13:59',
        source: 'primary',
        category: '常规活动',
      }],
      gachaFail: null,
      eventFail: null,
    },
    zzz: {
      gacha: [{
        key: 'zzz:gacha:0',
        title: '「赛维里安」调频',
        show: '赛维里安',
        startTs: T('2026-11-11T12:00:00+08:00'),
        endTs: T('2026-12-01T14:59:00+08:00'),
        tz: 'Asia/Shanghai',
        raw: '11/11 12:00 ~ 12/01 14:59',
      }],
      events: [],
      gachaFail: null,
      eventFail: null,
    },
  };
}

/** 可控的假 core：current 由 prepareEntry 设置，failures 里的区服 refresh 抛错。 */
function makeEngine(recordsFactory = anchorRecords) {
  const state = { current: null, failures: new Set(), refreshCalls: 0 };
  const engine = {
    async listGames() { return GAMES; },
    async refresh() {
      state.refreshCalls++;
      if (state.failures.has(state.current)) throw new Error('simulated-network-down');
      return { schemaVersion: 1, refreshedAt: NOW0, games: recordsFactory() };
    },
  };
  const prepareEntry = async (id) => { state.current = id; };
  return { engine, prepareEntry, state };
}

function makeStore() { return new InMemorySyncStore(); }

function run(engine, store, prepareEntry, { now = NOW0, targetIds = ['hsr', 'hl'] } = {}) {
  return syncAll({ engine, store, prepareEntry, targetIds, now: () => now, trigger: 'manual', log: () => {} });
}

describe('① 锚点公告归一 + ② 重跑零变更', () => {
  it('星铁官方卡池：标题/区服/原文时间/分侧可信度正确；碧蓝航线维护后开始 = inferred', async () => {
    const { engine, prepareEntry } = makeEngine();
    const store = makeStore();
    const report = await run(engine, store, prepareEntry);
    assert.equal(report.status, 'ok');

    const hsr = store.rowsOf('hsr');
    assert.equal(hsr.length, 1);
    const gacha = hsr[0];
    assert.equal(gacha.gameServerId, 'hsr');
    assert.equal(gacha.kind, 'gacha');
    assert.equal(gacha.title, '「铭心之萃•银狼LV.999」角色活动跃迁');
    assert.equal(gacha.startsAt, T('2026-11-11T10:00:00+08:00'));
    assert.equal(gacha.endsAt, T('2026-12-02T11:59:00+08:00'));
    assert.equal(gacha.rawTimeText, '2026/11/11 4.7版本更新后 ~ 2026/12/02 11:59');
    assert.equal(gacha.startsConfidence, 'inferred', '「版本更新后」起点必须标 inferred（ADR-013）');
    assert.equal(gacha.endsConfidence, 'exact');
    assert.equal(gacha.sourceTrust, 'official');
    assert.equal(gacha.sourceKey, 'hsr:gacha');
    // 没有公告/子项 ID 时**不得伪造**稳定身份（ADR-012 选 C）
    assert.equal(gacha.sourceNamespace, null);
    assert.equal(gacha.noticeId, null);
    assert.equal(gacha.itemId, null);

    const hl = store.rowsOf('hl');
    assert.equal(hl.length, 1);
    assert.equal(hl[0].title, '限时活动「闪耀的夏日祭典」');
    assert.equal(hl[0].startsConfidence, 'inferred', '「维护结束后」起点必须标 inferred');
    assert.equal(hl[0].endsConfidence, 'exact');
    assert.equal(hl[0].sourceTrust, 'official');
  });

  it('同批数据再跑一次（固定时钟）→ 新增 0 行、内容变更 0 条', async () => {
    const { engine, prepareEntry } = makeEngine();
    const store = makeStore();
    await run(engine, store, prepareEntry);
    const rowsAfter1 = store.rowsOf().length;
    const changesAfter1 = store.changesOf().filter((c) => c.changeType !== 'source_failed').length;
    assert.equal(rowsAfter1, 2);
    assert.ok(changesAfter1 >= 2, '首轮应有 created 审计');

    const report = await run(engine, store, prepareEntry);
    assert.equal(store.rowsOf().length, rowsAfter1, '重跑不得新增行');
    const contentChanges = store.changesOf().filter((c) => c.changeType !== 'source_failed' && c.changeType !== 'created');
    assert.equal(contentChanges.length, 0, '重跑不得产生变更记录');
    assert.equal(report.counts.down, 0);
  });
});

describe('③ 改期沿用原 id 且个人进度不变；④ 同名新一期独立', () => {
  it('改期：保留原 id，写 rescheduled/postponed 审计，progress 不变', async () => {
    const { engine, prepareEntry } = makeEngine();
    const store = makeStore();
    await run(engine, store, prepareEntry, { targetIds: ['zzz'] });
    const id = store.rowsOf('zzz')[0].id;
    store.setProgress(id, 'completed');

    // 双向平移、窗口仍重叠（非包含关系）：可确认为同一事件改期并保留原 ID。
    const shifted = anchorRecords();
    shifted.zzz.gacha[0] = {
      ...shifted.zzz.gacha[0],
      startTs: T('2026-11-12T12:00:00+08:00'),
      endTs: T('2026-12-08T14:59:00+08:00'),
      raw: '11/12 12:00 ~ 12/08 14:59',
    };
    const engine2 = makeEngine(() => shifted);
    const report = await run(engine2.engine, store, engine2.prepareEntry, { targetIds: ['zzz'] });
    assert.equal(report.status, 'ok');

    const rows = store.rowsOf('zzz');
    assert.equal(rows.length, 1, '改期不得新增行');
    assert.equal(rows[0].id, id, '改期必须沿用原 id（个人进度/提醒历史不丢）');
    assert.equal(rows[0].endsAt, T('2026-12-08T14:59:00+08:00'));
    assert.equal(store.progress.get(id), 'completed', '个人进度不受公开数据刷新影响');
    assert.ok(store.changesOf(id).some((c) => c.changeType === 'postponed'), '应记录 postponed 审计');
  });

  it('同名新一期（相隔 14 天、窗口不重叠且旧期已结束）→ 新 id，旧期进度不受影响', async () => {
    const { engine, prepareEntry } = makeEngine();
    const store = makeStore();
    await run(engine, store, prepareEntry, { targetIds: ['zzz'] });
    const oldRow = store.rowsOf('zzz')[0];
    store.setProgress(oldRow.id, 'reward_claimed');

    // 旧期结束后，同名活动复刻：窗口向后平移 14 天，完全不重叠
    const next = anchorRecords();
    next.zzz.gacha[0] = {
      ...next.zzz.gacha[0],
      startTs: T('2026-12-15T12:00:00+08:00'),
      endTs: T('2027-01-04T14:59:00+08:00'),
      raw: '12/15 12:00 ~ 01/04 14:59',
    };
    const engine2 = makeEngine(() => next);
    const later = T('2026-12-20T10:00:00+08:00');
    await run(engine2.engine, store, engine2.prepareEntry, { now: later, targetIds: ['zzz'] });

    const rows = store.rowsOf('zzz');
    assert.equal(rows.length, 2, '同名新一期必须新建行，不得复用旧 id');
    const newer = rows.find((r) => r.id !== oldRow.id);
    assert.ok(newer, '应存在新一期');
    assert.equal(newer.startsAt, T('2026-12-15T12:00:00+08:00'));
    assert.equal(newer.needsReview, false, '旧期已结束 + 窗口不重叠 = 明确的新一期，不该进待核对');
    assert.equal(store.progress.get(oldRow.id), 'reward_claimed', '旧期个人进度不受影响');
  });
});

describe('⑤ 断源保数据 + ⑧ 只标受影响侧、恢复清 stale', () => {
  it('单侧 down：行数不变、该侧 is_stale=1、另一侧保持 0、记录 down 记账', async () => {
    const { engine, prepareEntry } = makeEngine();
    const store = makeStore();
    await run(engine, store, prepareEntry, { targetIds: ['hsr', 'hl'] });
    const rowsBefore = store.rowsOf().length;
    const hsrId = store.rowsOf('hsr')[0].id;

    const broken = anchorRecords();
    broken.hsr.gachaFail = { kind: 'down', reason: 'simulated-network-down' };
    broken.hsr.gacha = [];
    const engine2 = makeEngine(() => broken);
    const report = await run(engine2.engine, store, engine2.prepareEntry, { targetIds: ['hsr', 'hl'] });

    assert.equal(store.rowsOf().length, rowsBefore, '断源不得删除/新增任何行');
    assert.equal(store.rowsOf('hsr')[0].isStale, true, '受影响侧（hsr 卡池）必须 stale');
    assert.equal(store.rowsOf('hl')[0].isStale, false, '无关来源不得被标 stale');
    assert.equal(report.counts.down, 1);
    const item = store.runItems.filter((i) => i.gameServerId === 'hsr' && i.side === 'gacha').at(-1);
    assert.equal(item.status, 'down');
    assert.equal(store.health.get('src:hsr:gacha').failStreak, 1);
    assert.ok(store.changesOf(hsrId).some((c) => c.changeType === 'source_failed'), '断源应写 source_failed 审计');
  });

  it('源恢复：清除 stale，failStreak 归零', async () => {
    const store = makeStore();
    const first = makeEngine();
    await run(first.engine, store, first.prepareEntry, { targetIds: ['hsr'] });
    const broken = anchorRecords();
    broken.hsr.gachaFail = { kind: 'down', reason: 'down' };
    broken.hsr.gacha = [];
    const brokenEngine = makeEngine(() => broken);
    await run(brokenEngine.engine, store, brokenEngine.prepareEntry, { targetIds: ['hsr'] });
    assert.equal(store.rowsOf('hsr')[0].isStale, true);

    const recovered = makeEngine();
    await run(recovered.engine, store, recovered.prepareEntry, { targetIds: ['hsr'] });
    assert.equal(store.rowsOf('hsr')[0].isStale, false, '恢复后必须清 stale');
    assert.equal(store.health.get('src:hsr:gacha').failStreak, 0);
    assert.ok(store.changesOf(store.rowsOf('hsr')[0].id).some((c) => c.changeType === 'restored'));
  });

  it('整条 refresh 抛错：失败隔离——该条目两侧 down，其它条目照常提交', async () => {
    const { engine, prepareEntry, state } = makeEngine();
    const store = makeStore();
    const report = await run(engine, store, prepareEntry, { targetIds: ['hsr', 'hl', 'zzz'] });
    assert.equal(report.status, 'ok');

    const e2 = makeEngine();
    e2.state.failures.add('zzz');
    e2.state.current = 'zzz';
    const r2 = await syncAll({
      engine: e2.engine, store, prepareEntry: e2.prepareEntry,
      targetIds: ['hsr', 'hl', 'zzz'], now: () => NOW0, trigger: 'manual', log: () => {},
    });
    assert.equal(r2.status, 'partial');
    assert.equal(r2.entries.find((e) => e.gameServerId === 'zzz').status, 'failed');
    assert.ok(store.runItems.some((i) => i.gameServerId === 'zzz' && i.status === 'down'));
    assert.equal(store.rowsOf('zzz')[0].isStale, true);
    assert.equal(store.rowsOf('hsr')[0].isStale, false, '其它条目不受影响');
  });
});

describe('⑦ 待核对：固定时钟反复同步不增行', () => {
  it('时间缺失（只有「版本更新后」无钟点）→ 首次进待核对，重复同步保持 1 行', async () => {
    const records = () => ({
      hsr: {
        gacha: [],
        events: [{
          key: 'hsr:event:0', title: '未来活动「未公布档期」', show: '「未公布档期」',
          startTs: null, endTs: null, tz: 'Asia/Shanghai', raw: '版本更新后 ~ 待定', category: '特殊活动',
        }],
        gachaFail: null, eventFail: null,
      },
      hl: { gacha: [], events: [], gachaFail: null, eventFail: null },
    });
    const { engine, prepareEntry } = makeEngine(records);
    const store = makeStore();
    await run(engine, store, prepareEntry, { targetIds: ['hsr'] });
    const first = store.rowsOf('hsr');
    assert.equal(first.length, 1);
    assert.equal(first[0].needsReview, true);
    assert.equal(first[0].startsConfidence, 'unknown');

    await run(engine, store, prepareEntry, { targetIds: ['hsr'] });
    await run(engine, store, prepareEntry, { targetIds: ['hsr'] });
    assert.equal(store.rowsOf('hsr').length, 1, '同一份输入反复同步不得新增待核对行（ADR-011）');
  });

  it('多候选重叠 → 待核对，且重复同步不增行', async () => {
    // 历史两期互不重叠（A 11/01–11/10、B 11/12–11/20），第三条 C（11/05–11/25）同时与两者重叠 → 多候选
    const event = (title, start, end, raw) => ({ title, startTs: T(start), endTs: T(end), raw, category: '常规活动' });
    const recWith = (events) => ({
      hsr: { gacha: [], events, gachaFail: null, eventFail: null },
      hl: { gacha: [], events: [], gachaFail: null, eventFail: null },
    });
    const clock = T('2026-11-21T10:00:00+08:00');
    const store = makeStore();

    const a = makeEngine(() => recWith([event('「交错活动」', '2026-11-01T10:00:00+08:00', '2026-11-10T10:00:00+08:00', '11/01 10:00 ~ 11/10 10:00')]));
    await run(a.engine, store, a.prepareEntry, { targetIds: ['hsr'], now: clock });
    const b = makeEngine(() => recWith([event('「交错活动」', '2026-11-12T10:00:00+08:00', '2026-11-20T10:00:00+08:00', '11/12 10:00 ~ 11/20 10:00')]));
    await run(b.engine, store, b.prepareEntry, { targetIds: ['hsr'], now: clock });
    assert.equal(store.rowsOf('hsr').length, 2);

    // C 同时重叠 A 与 B：候选不唯一 → 必须进待核对，且不动旧行
    const c = makeEngine(() => recWith([event('「交错活动」', '2026-11-05T10:00:00+08:00', '2026-11-25T10:00:00+08:00', '11/05 10:00 ~ 11/25 10:00')]));
    await run(c.engine, store, c.prepareEntry, { targetIds: ['hsr'], now: clock });
    const rows1 = store.rowsOf('hsr').length;
    assert.equal(rows1, 3, '多候选应新建一行');
    assert.equal(store.rowsOf('hsr').filter((r) => r.needsReview).length, 1, '新行必须进待核对');

    // 同一份输入反复同步：数量不得增长（ADR-011）
    await run(c.engine, store, c.prepareEntry, { targetIds: ['hsr'], now: clock });
    await run(c.engine, store, c.prepareEntry, { targetIds: ['hsr'], now: clock });
    assert.equal(store.rowsOf('hsr').length, rows1, '待核对行不得因重复同步增长');
  });
});

describe('同步记账与运行状态', () => {
  it('sync_run / sync_run_item / source_health 均有记录，run 状态与计数一致', async () => {
    const { engine, prepareEntry } = makeEngine();
    const store = makeStore();
    const report = await run(engine, store, prepareEntry);
    assert.equal(store.runs.size, 1);
    const runRec = store.runs.get(report.runId);
    assert.equal(runRec.status, 'ok');
    assert.equal(runRec.counts.ok, 4); // hsr gacha+event, hl event+gacha（BWiki 补 hl:gacha）
    assert.equal(store.runItems.length, 4);
    assert.ok(store.health.get('src:hsr:gacha'));
    assert.equal(store.health.get('src:hsr:gacha').status, 'ok');
  });
});

describe('同批「主条 + 明细」合并去重（AGENTS §10 已知坑）', () => {
  it('同窗口、标题前缀关系的多行合并为一条主条，保留角色副标题', async () => {
    const records = () => ({
      hsr: {
        gacha: [
          { title: '「铭心之萃•银狼LV.999」角色活动跃迁', show: '银狼LV.999、星神★阿哈', startTs: T('2026-11-11T10:00:00+08:00'), endTs: T('2026-12-02T11:59:00+08:00'), raw: '2026/11/11 4.7版本更新后 ~ 2026/12/02 11:59' },
          { title: '「铭心之萃•银狼LV.999」角色活动跃迁：银狼LV.999（欢愉•虚数）', startTs: T('2026-11-11T10:00:00+08:00'), endTs: T('2026-12-02T11:59:00+08:00'), raw: '11-11 10:00 ~ 12-02 11:59' },
        ],
        events: [], gachaFail: null, eventFail: null,
      },
      hl: { gacha: [], events: [], gachaFail: null, eventFail: null },
    });
    const { engine, prepareEntry } = makeEngine(records);
    const store = makeStore();
    await run(engine, store, prepareEntry, { targetIds: ['hsr'] });
    const rows = store.rowsOf('hsr');
    assert.equal(rows.length, 1, '同窗口主条+明细必须合并为一行');
    assert.equal(rows[0].title, '「铭心之萃•银狼LV.999」角色活动跃迁', '保留主条标题');
    assert.equal(rows[0].subtitle, '银狼LV.999、星神★阿哈', '主条应保留角色明细信息');
    assert.equal(rows[0].startsConfidence, 'inferred');
  });
});


describe('目录构建（M3 前端数据源）', () => {
  it('core 的「游戏·区服」名称去掉区服后缀，避免 UI 显示「蔚蓝档案·国服 · 国服」', () => {
    const catalog = buildCatalog([
      { id: 'ba-cn', name: '蔚蓝档案·国服', source: '官网公告', eventSource: '官网公告' },
      { id: 'hl-jp', name: '碧蓝航线·日服', eventSource: '官网公告' },
    ]);
    assert.equal(catalog.find((c) => c.gameServerId === 'ba-cn').gameName, '蔚蓝档案');
    assert.equal(catalog.find((c) => c.gameServerId === 'hl-jp').gameName, '碧蓝航线');
    assert.equal(catalog.find((c) => c.gameServerId === 'hl-jp').serverCode, 'jp');
  });
});


describe('身份无法确认时的独立入库（复审反例回归）', () => {
  const make = (endTs, title = '「未定档」活动') => ({
    hsr: {
      gacha: [],
      events: [{
        title, startTs: null, endTs, tz: 'Asia/Shanghai',
        raw: '版本更新后 ~ 待定', category: '常规活动',
      }],
      gachaFail: null, eventFail: null,
    },
    hl: { gacha: [], events: [], gachaFail: null, eventFail: null },
  });

  it('两期同名活动相隔 30 天、开始均未知 → 独立两行（新期不继承旧 id）', async () => {
    const store = makeStore();
    const e1 = makeEngine(() => make(T('2026-11-25T10:00:00+08:00')));
    await run(e1.engine, store, e1.prepareEntry, { targetIds: ['hsr'], now: T('2026-11-01T10:00:00+08:00') });
    const first = store.rowsOf('hsr');
    assert.equal(first.length, 1);

    // 相隔 30 天的第二期：开始仍未知，结束日期不同 → 外部键应不同 → 独立入库并待核对
    const e2 = makeEngine(() => make(T('2026-12-25T10:00:00+08:00')));
    await run(e2.engine, store, e2.prepareEntry, { targetIds: ['hsr'], now: T('2026-11-26T10:00:00+08:00') });
    const after = store.rowsOf('hsr');
    assert.equal(after.length, 2, '身份无法确认的新一期必须独立入库（禁止覆盖旧行）');
    assert.notEqual(after[1].id, first[0].id);
    assert.notEqual(after[1].externalKey, first[0].externalKey);
    assert.equal(after[1].needsReview, true);
    assert.equal(after[0].endsAt, T('2026-11-25T10:00:00+08:00'), '旧期数据不得被新期改写');
  });

  it('同一期（时间完全一致）重复同步只更新原待核对行，不新增', async () => {
    const store = makeStore();
    const e1 = makeEngine(() => make(T('2026-12-20T10:00:00+08:00')));
    await run(e1.engine, store, e1.prepareEntry, { targetIds: ['hsr'] });
    const first = store.rowsOf('hsr');
    assert.equal(first.length, 1);
    const e2 = makeEngine(() => make(T('2026-12-20T10:00:00+08:00')));
    await run(e2.engine, store, e2.prepareEntry, { targetIds: ['hsr'], now: T('2026-11-27T10:00:00+08:00') });
    const after = store.rowsOf('hsr');
    assert.equal(after.length, 1, '时间完全一致时应原地更新');
    assert.equal(after[0].id, first[0].id);
    assert.equal(after[0].needsReview, true);
  });

  it('缺开始时间、同一 UTC 日内改截止时间 → 独立新行，旧行/进度保留', async () => {
    const store = makeStore();
    const e1 = makeEngine(() => make(T('2026-12-20T10:00:00+08:00')));
    await run(e1.engine, store, e1.prepareEntry, { targetIds: ['hsr'] });
    const first = store.rowsOf('hsr');
    assert.equal(first.length, 1);
    const e2 = makeEngine(() => make(T('2026-12-20T18:00:00+08:00')));   // 同日、改截止
    await run(e2.engine, store, e2.prepareEntry, { targetIds: ['hsr'], now: T('2026-11-27T10:00:00+08:00') });
    const after = store.rowsOf('hsr');
    assert.equal(after.length, 2, '同日改截止 = 身份无法确认 → 独立入库');
    assert.notEqual(after[1].id, first[0].id);
    assert.equal(after[0].endsAt, T('2026-12-20T10:00:00+08:00'), '旧行不得被改写');
  });

  it('同源同名、同日两个不重叠窗口（时间齐全）→ 两行，不覆盖', async () => {
    const events = [
      // 同一 **UTC 日** 2026-12-01 的两个窗口：00:00–06:00Z / 12:00–18:00Z（本地 +08 分别为 08:00–14:00 / 20:00–次日02:00）
      { title: '「同日双窗口」活动', startTs: T('2026-12-01T08:00:00+08:00'), endTs: T('2026-12-01T14:00:00+08:00'), tz: 'Asia/Shanghai', raw: '08:00 ~ 14:00', category: '常规活动' },
      { title: '「同日双窗口」活动', startTs: T('2026-12-01T20:00:00+08:00'), endTs: T('2026-12-02T02:00:00+08:00'), tz: 'Asia/Shanghai', raw: '20:00 ~ 次日 02:00', category: '常规活动' },
    ];
    const store = makeStore();
    const mk = (evs) => ({
      hsr: { gacha: [], events: evs, gachaFail: null, eventFail: null },
      hl: { gacha: [], events: [], gachaFail: null, eventFail: null },
    });
    // 两窗口分两轮同步（第二轮旧行已 ended，走新建；外部键必须不同）
    const e1 = makeEngine(() => mk([events[0]]));
    await run(e1.engine, store, e1.prepareEntry, { targetIds: ['hsr'], now: T('2026-12-01T08:00:00+08:00') });
    const e2 = makeEngine(() => mk([events[1]]));
    await run(e2.engine, store, e2.prepareEntry, { targetIds: ['hsr'], now: T('2026-12-01T14:00:00+08:00') });
    const rows = store.rowsOf('hsr');
    assert.equal(rows.length, 2, '同日不同窗口必须保留两行（禁止外部键日期桶冲突覆盖）');
    assert.notEqual(rows[0].externalKey, rows[1].externalKey);
    // 证据收紧：确认两窗口确实落在同一个 UTC 日（旧日期桶方案无法区分）
    assert.equal(startBucket(events[0].startTs), startBucket(events[1].startTs), '两窗口应同一 UTC 日');
    assert.equal(endBucket(events[0].endTs), endBucket(events[1].endTs), '两窗口结束应同一 UTC 日');
  });
});


describe('身份键：来源/结束日期必须参与匹配（复审反例单元级）', () => {
  const base = {
    id: 1, gameServerId: 'hsr', kind: 'event', title: '「未定档」活动',
    titleNorm: '「未定档」活动', startsAt: null, endsAt: T('2026-12-20T10:00:00+08:00'),
    category: '常规活动', sourceKey: 'hsr:event', status: 'scheduled', needsReview: true,
    contentHash: 'old-hash',
  };
  it('不同来源、同名同结束、开始均未知 → 必须新建（不得更新旧来源行）', () => {
    const plan = planUpsert([{ ...base }], {
      gameServerId: 'hsr', kind: 'event', title: '「未定档」活动',
      startsAt: null, endsAt: T('2026-12-20T10:00:00+08:00'), category: '常规活动',
      sourceKey: 'hsr:event:other-notice',
    }, { now: T('2026-11-24T10:00:00+08:00') });
    assert.equal(plan.action, 'create');
    assert.equal(plan.event.needsReview, true);
  });
  it('同来源、开始均未知、相隔 30 天的两期 → 必须新建（不得更新旧期）', () => {
    const plan = planUpsert([{ ...base }], {
      gameServerId: 'hsr', kind: 'event', title: '「未定档」活动',
      startsAt: null, endsAt: T('2027-01-19T10:00:00+08:00'), category: '常规活动',
      sourceKey: 'hsr:event',
    }, { now: T('2026-11-24T10:00:00+08:00') });
    assert.equal(plan.action, 'create');
    assert.equal(plan.event.needsReview, true);
  });
});


describe('目标限流边界', () => {
  it('targetIds=[] 必须报错，不能静默全量', async () => {
    const { engine, prepareEntry } = makeEngine();
    const store = makeStore();
    await assert.rejects(
      () => syncAll({ engine, store, prepareEntry, targetIds: [], now: () => NOW0, trigger: 'manual', log: () => {} }),
      /targetIds 已提供但为空/,
    );
  });
  it('targetIds=undefined 才同步全部', async () => {
    const { engine, prepareEntry } = makeEngine();
    const store = makeStore();
    const report = await syncAll({ engine, store, prepareEntry, targetIds: undefined, now: () => NOW0, trigger: 'manual', log: () => {} });
    assert.ok(report.entries.length > 0);
  });
});
