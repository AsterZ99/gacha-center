// 领取 SQL 回归：候选查询只能 LIMIT，参数必须完整绑定（不能残留 OFFSET ?）。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { claimDue, listUpcomingReminders, countUpcomingReminders } from '../src/repositories/reminders.ts';

describe('claimDue SQL', () => {
  it('候选查询 LIMIT 参数与占位符数量一致，且不含 OFFSET', async () => {
    const calls = [];
    const conn = {
      beginTransaction: async () => {},
      commit: async () => {},
      rollback: async () => {},
      query: async (sql, params) => {
        calls.push({ sql, params });
        return [[], []];
      },
    };
    const result = await claimDue(conn, { userId: 'me', now: Date.now(), limit: 1 });
    assert.deepEqual(result, []);
    const candidate = calls.find((c) => c.sql.includes('SELECT o.id, o.attempts, o.status'));
    assert.ok(candidate, 'missing claim candidate query');
    assert.doesNotMatch(candidate.sql, /OFFSET/);
    const placeholders = (candidate.sql.match(/\?/g) ?? []).length;
    assert.equal(candidate.params.length, placeholders);
  });
});

function makeFakeConn({ expiredRows = [] } = {}) {
  const calls = [];
  const conn = {
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    query: async (sql, params) => {
      calls.push({ sql, params });
      if (sql.includes("o.status = 'claimed' AND o.claim_expires_at <= ?")) return [expiredRows, []];
      if (/^\s*(INSERT|UPDATE)/i.test(sql)) return [{ affectedRows: 1 }, []];
      return [[], []];
    },
  };
  return { conn, calls };
}

describe('claimDue SQL — recurringStagePlan（P2：已领取旧 stage 租约过期后不得绕过规则对账）', () => {
  const NOW = Date.parse('2026-06-01T00:00:00.000Z');
  const stageOld = 'rec:t1:1h@100@200';
  const stageNew = 'rec:t1:30m@100@200';

  it('提供 recurringStagePlan：候选查询追加 o.stage_key IN (...) 且参数对齐（紧随 recurringTaskIds）', async () => {
    const { conn, calls } = makeFakeConn();
    await claimDue(conn, {
      userId: 'me', now: NOW, limit: 3, recurringTaskIds: ['t1'],
      recurringStagePlan: [{ taskId: 't1', stageKeys: [stageNew, stageOld] }],
    });
    const candidate = calls.find((c) => c.sql.includes('SELECT o.id, o.attempts, o.status'));
    assert.ok(candidate, 'missing claim candidate query');
    assert.match(candidate.sql, /o\.stage_key IN \(\?, \?\)/);
    assert.equal((candidate.sql.match(/\?/g) ?? []).length, candidate.params.length, '占位符与参数一致');
    const i = candidate.params.indexOf(stageNew);
    assert.ok(i > 0);
    assert.equal(candidate.params[i + 1], stageOld);
    assert.equal(candidate.params[i - 1], 't1', 'recurringTaskIds 参数紧邻 stage 参数之前');
    assert.equal(candidate.params[candidate.params.length - 1], 3, 'limit 仍在最后');
  });

  it('不传 recurringStagePlan：候选查询无 stage IN 条件（旧行为）', async () => {
    const { conn, calls } = makeFakeConn();
    await claimDue(conn, { userId: 'me', now: NOW, limit: 1, recurringTaskIds: ['t1'] });
    const candidate = calls.find((c) => c.sql.includes('SELECT o.id, o.attempts, o.status'));
    assert.ok(candidate);
    assert.doesNotMatch(candidate.sql, /stage_key IN \(/);
    assert.equal((candidate.sql.match(/\?/g) ?? []).length, candidate.params.length);
  });

  it('过期 claimed 的旧 stage 不在 plan → skipped/recurring_stage_superseded + uncertain 日志', async () => {
    const row = {
      id: 7, channel: 'feishu', attempts: 0, target_type: 'recurring_task', stage_key: stageOld,
      due_at: new Date(NOW - 1000), expires_on: null, sub_status: null, remind_enabled: null,
      ev_status: null, needs_review: null, is_stale: null, starts_at: null, ends_at: null, prog: null,
    };
    const { conn, calls } = makeFakeConn({ expiredRows: [row] });
    const res = await claimDue(conn, {
      userId: 'me', now: NOW, limit: 5, recurringTaskIds: ['t1'],
      recurringStagePlan: [{ taskId: 't1', stageKeys: [stageNew] }],
    });
    assert.deepEqual(res, []);
    const upd = calls.find((c) => c.sql.includes('SET status = ?, last_error = ?')
      && c.sql.includes('claim_token = NULL, claim_expires_at = NULL'));
    assert.ok(upd, 'missing expired-claimed settle UPDATE');
    assert.deepEqual(upd.params, ['skipped', 'recurring_stage_superseded', 7]);
    const log = calls.find((c) => c.sql.includes('INSERT INTO notification_log'));
    assert.ok(log, '缺少 uncertain 对账日志');
    assert.match(String(log.params[3]), /recurring_stage_superseded/);
  });

  it('过期 claimed 的 stage 仍在 plan → 不做 skipped 结算（留给候选重领）；unregistered 仍优先', async () => {
    const row = {
      id: 8, channel: 'feishu', attempts: 0, target_type: 'recurring_task', stage_key: stageNew,
      due_at: new Date(NOW - 1000), expires_on: null, sub_status: null, remind_enabled: null,
      ev_status: null, needs_review: null, is_stale: null, starts_at: null, ends_at: null, prog: null,
    };
    const { conn, calls } = makeFakeConn({ expiredRows: [row] });
    await claimDue(conn, {
      userId: 'me', now: NOW, limit: 5, recurringTaskIds: ['t1'],
      recurringStagePlan: [{ taskId: 't1', stageKeys: [stageNew] }],
    });
    assert.equal(calls.some((c) => c.sql.includes('SET status = ?, last_error = ?')
      && c.sql.includes('claim_token = NULL, claim_expires_at = NULL')), false, 'still-valid stage 不得被跳过');

    // unregistered 优先于 stage superseded（recurringTaskIds=[] → 不在名单）
    const { conn: conn2, calls: calls2 } = makeFakeConn({ expiredRows: [row] });
    await claimDue(conn2, {
      userId: 'me', now: NOW, limit: 5, recurringTaskIds: [],
      recurringStagePlan: [{ taskId: 't1', stageKeys: [] }],
    });
    const upd = calls2.find((c) => c.sql.includes('SET status = ?, last_error = ?')
      && c.sql.includes('claim_token = NULL, claim_expires_at = NULL'));
    assert.ok(upd);
    assert.equal(upd.params[1], 'recurring_task_unregistered', 'unregistered 优先');
  });

  it('listUpcomingReminders / countUpcomingReminders 的 stage 条件同样参数对齐', async () => {
    const { conn, calls } = makeFakeConn();
    await listUpcomingReminders(conn, {
      now: NOW, windowHours: 48, limit: 10, recurringTaskIds: ['t1'],
      recurringStagePlan: [{ taskId: 't1', stageKeys: [stageNew] }],
    });
    const listQ = calls.find((c) => c.sql.includes('ORDER BY o.due_at, o.id LIMIT ? OFFSET ?'));
    assert.ok(listQ);
    assert.match(listQ.sql, /o\.stage_key IN \(\?\)/);
    assert.equal((listQ.sql.match(/\?/g) ?? []).length, listQ.params.length);

    await countUpcomingReminders(conn, {
      now: NOW, windowHours: 48, recurringTaskIds: ['t1'],
      recurringStagePlan: [{ taskId: 't1', stageKeys: [stageNew] }],
    });
    const countQ = calls.find((c) => c.sql.includes('SELECT COUNT(*) AS n'));
    assert.ok(countQ);
    assert.match(countQ.sql, /o\.stage_key IN \(\?\)/);
    assert.equal((countQ.sql.match(/\?/g) ?? []).length, countQ.params.length);
  });
});
