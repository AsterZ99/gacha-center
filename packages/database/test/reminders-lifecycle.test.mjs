// MariaDB 版 insertOccurrences 生命周期 SQL 契约（不连真库）：
// 校验 fix 1（恢复 recurring_task_unregistered）与 fix 2（失效旧 stage → recurring_stage_superseded）
// 的语句存在性、占位符数量与参数次序，避免与 SQLite 版逐句镜像时出现参数错位。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { insertOccurrences } from '../src/repositories/reminders.ts';

function makeFake() {
  const calls = [];
  const conn = {
    query: async (sql, params) => {
      calls.push({ sql, params });
      // mysql2：UPDATE / INSERT 返回 [ResultSetHeader, fields]；SELECT 返回 [rows, fields]。
      if (/^\s*(INSERT|UPDATE)/i.test(sql)) return [{ affectedRows: 1 }, []];
      return [[], []];
    },
  };
  return { conn, calls };
}

const cands = [
  { targetType: 'recurring_task', targetId: 0, stageKey: 'rec:t1:1h@100@200', channel: 'feishu', dueAt: 1000, priority: 'important', title: 'x', message: 'y' },
  { targetType: 'recurring_task', targetId: 0, stageKey: 'rec:t1:30m@100@200', channel: 'feishu', dueAt: 2000, priority: 'important', title: 'x', message: 'y' },
];

describe('insertOccurrences（MariaDB）生命周期 SQL', () => {
  it('fix 1 恢复 + fix 2 失效旧 stage 的语句与参数一致', async () => {
    const { conn, calls } = makeFake();
    const n = await insertOccurrences(conn, 'me', cands);
    assert.equal(n, 4, '2 条恢复 affectedRows + 2 条新增 affectedRows（fake 恒为 1）');

    // fix 1：候选插入前恢复被停用 / 规则改回原值跳过的行
    const restore = calls.find((c) => c.sql.includes("last_error IN ('recurring_task_unregistered','recurring_stage_superseded')"));
    assert.ok(restore, '缺少恢复 skipped/unregistered 行的 UPDATE');
    assert.match(restore.sql, /status = 'pending'/);
    assert.match(restore.sql, /claim_token = NULL, claim_expires_at = NULL/);
    assert.match(restore.sql, /recurring_task_unregistered','recurring_stage_superseded/);
    assert.equal((restore.sql.match(/\?/g) ?? []).length, restore.params.length);
    assert.deepEqual(restore.params, ['me', 0, 'rec:t1:1h@100@200', 'feishu']);

    // 插入语句仍然只在恢复之后
    const inserts = calls.filter((c) => /INSERT IGNORE INTO reminder_occurrences/.test(c.sql));
    assert.equal(inserts.length, 2);
    for (const ins of inserts) assert.equal((ins.sql.match(/\?/g) ?? []).length, ins.params.length);

    // fix 2：本轮有候选的任务，旧 stage（不在有效集合）→ skipped/recurring_stage_superseded
    const supersede = calls.find((c) => c.sql.includes("last_error = 'recurring_stage_superseded'"));
    assert.ok(supersede, '缺少旧 stage 失效 UPDATE');
    assert.match(supersede.sql, /status IN \('pending','failed'\)/);
    assert.match(supersede.sql, /SUBSTRING_INDEX\(SUBSTRING_INDEX\(stage_key, ':', 2\), ':', -1\) = \?/);
    assert.match(supersede.sql, /stage_key NOT IN \(\?, \?\)/);
    assert.equal((supersede.sql.match(/\?/g) ?? []).length, supersede.params.length);
    assert.deepEqual(supersede.params, ['me', 't1', 'rec:t1:1h@100@200', 'rec:t1:30m@100@200']);
  });

  it('无 recurring 候选时不产生 fix 1 / fix 2 语句（行为与旧版一致）', async () => {
    const { conn, calls } = makeFake();
    const eventCands = [
      { targetType: 'event', targetId: 7, stageKey: 'evt:end:6h', channel: 'feishu', dueAt: 1000, priority: 'important', title: 'x', message: 'y' },
    ];
    const n = await insertOccurrences(conn, 'me', eventCands);
    assert.equal(n, 1);
    assert.equal(calls.some((c) => c.sql.includes("last_error IN ('recurring_task_unregistered'")), false);
    assert.equal(calls.some((c) => c.sql.includes('recurring_stage_superseded')), false);
  });

  it('提供 recurringStagePlan 时：零候选也按 plan 对账；stageKeys=[] 安全失效全部（无 NOT IN ()）', async () => {
    const { conn, calls } = makeFake();
    // 本轮零候选（例如提前量 3d 的 due 已超补发窗口），但 plan 说明当前周期只应有 3d 这一条。
    const n = await insertOccurrences(conn, 'me', [], {
      recurringStagePlan: [
        { taskId: 't1', stageKeys: ['rec:t1:3d@100@200'] },
        { taskId: 't2', stageKeys: [] },
      ],
    });
    assert.equal(n, 0, '无候选 → 无插入/恢复');
    const supersedes = calls.filter((c) => c.sql.includes("last_error = 'recurring_stage_superseded'"));
    assert.equal(supersedes.length, 2, '每个 plan 任务各一条对账 UPDATE（含零候选任务）');

    const t1 = supersedes.find((c) => c.params[1] === 't1');
    assert.match(t1.sql, /stage_key NOT IN \(\?\)/);
    assert.deepEqual(t1.params, ['me', 't1', 'rec:t1:3d@100@200']);

    const t2 = supersedes.find((c) => c.params[1] === 't2');
    assert.doesNotMatch(t2.sql, /NOT IN/);
    assert.doesNotMatch(t2.sql, /NOT IN \(\)/);
    assert.deepEqual(t2.params, ['me', 't2'], 'stageKeys=[] → 只按 taskId 失效全部');
  });
});
