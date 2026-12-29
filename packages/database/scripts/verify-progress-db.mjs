// 真库验收（M2-A 个人进度五态 / 待办）：独立探针区服 probe-pg 跑完整生命周期，结束自动清理。
//
// 为什么用探针事件：这些断言需要精确控制"无进度行 / 各状态 / 结束时间未知"的待办排序，
// 真实公告无法复现（与 verify-sync-db.mjs 同一套路）。
//
// 用法（凭据只在环境变量里，脚本不内置任何连接串）：
//   set -a; . "$HOME/.config/gacha-center/dev-db.env"; set +a
//   node packages/database/scripts/verify-progress-db.mjs
//
// 时间语义断言对应 packages/database/src/repositories/progress.ts 文件头注释：
//   completed → completed_at 置位/刷新；reward_claimed → 领奖时刻保持/补齐且不覆盖完成时刻；
//   ignored → 时间戳保留；not_started / in_progress → 两个时间戳清空。
import { createHash } from 'node:crypto';
import { openConnection } from '../src/connection.ts';
import {
  deleteProgress, eventExists, getProgress, listTodos, upsertProgress,
} from '../src/repositories/progress.ts';

const GAME_ID = 'probe-pg';
const SERVER_ID = 'probe-pg';
const SOURCE_ID = 'probe-pg-src';
const USER = 'me';
/** 探针脚本与数据库可能是两台机器，时间断言用 2 分钟容差（正常情况下毫秒级）。 */
const CLOCK_TOLERANCE_MS = 120_000;

const T = (iso) => new Date(iso);
const results = [];
const record = async (name, fn) => {
  try {
    results.push({ name, ok: true, detail: await fn() });
  } catch (e) {
    results.push({ name, ok: false, detail: e?.message ?? String(e) });
  }
};
const assert = (cond, message) => { if (!cond) throw new Error(message); };
const near = (ms, ref, label) => assert(
  ms != null && Math.abs(ms - ref) <= CLOCK_TOLERANCE_MS,
  `${label} 不在 ${CLOCK_TOLERANCE_MS}ms 容差内：${ms} vs ${ref}`,
);

const conn = await openConnection('app');
const q = async (sql, params = []) => (await conn.query(sql, params))[0];
const one = async (sql, params = []) => (await q(sql, params))[0];
const sha1 = (s) => createHash('sha1').update(s, 'utf8').digest('hex');
const countProgressRows = async (eventId) => Number(
  (await one('SELECT COUNT(*) AS n FROM event_progress WHERE user_id = ? AND event_id = ?', [USER, eventId])).n,
);

/** 清理顺序 = FK 依赖顺序：event_changes/event_progress → events → sources → game_servers → games。 */
async function cleanupProbe() {
  await q("DELETE FROM event_changes WHERE event_id IN (SELECT id FROM events WHERE game_server_id = ?)", [SERVER_ID]);
  await q("DELETE FROM event_progress WHERE event_id IN (SELECT id FROM events WHERE game_server_id = ?)", [SERVER_ID]);
  await q('DELETE FROM events WHERE game_server_id = ?', [SERVER_ID]);
  await q('DELETE FROM sources WHERE game_server_id = ?', [SERVER_ID]);
  await q('DELETE FROM game_servers WHERE id = ?', [SERVER_ID]);
  await q('DELETE FROM games WHERE id = ?', [GAME_ID]);
}

let probe = { early: null, late: null, unknown: null };

async function seedProbe() {
  await cleanupProbe();
  await q(
    "INSERT INTO games (id, name, created_at, updated_at) VALUES (?, '探针游戏', UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))",
    [GAME_ID],
  );
  await q(
    `INSERT INTO game_servers (id, game_id, code, label, timezone, created_at, updated_at)
     VALUES (?, ?, 'cn', '探针区服', 'Asia/Shanghai', UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))`,
    [SERVER_ID, GAME_ID],
  );
  await q(
    `INSERT INTO sources (id, game_server_id, side, source_key, label, trust, created_at, updated_at)
     VALUES (?, ?, 'event', 'probe', '探针来源', 'manual', UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))`,
    [SOURCE_ID, SERVER_ID],
  );

  const insertEvent = async (externalKey, title, endsAt) => {
    await q(
      `INSERT INTO events
         (game_server_id, kind, external_key, title, title_norm, starts_at, ends_at,
          starts_confidence, ends_confidence, status, source_id, content_hash,
          first_seen_at, last_seen_at, updated_at)
       VALUES (?, 'event', ?, ?, ?, NULL, ?, 'exact', 'exact', 'active', ?, ?,
               UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))`,
      [SERVER_ID, externalKey, title, title, endsAt, SOURCE_ID, sha1(`probe-pg:${externalKey}`)],
    );
    const row = await one(
      'SELECT id FROM events WHERE game_server_id = ? AND external_key = ?',
      [SERVER_ID, externalKey],
    );
    return Number(row.id);
  };

  probe = {
    early: await insertEvent('early', '探针活动「结束早」', T('2026-12-01T10:00:00+08:00')),
    late: await insertEvent('late', '探针活动「结束晚」', T('2026-12-05T10:00:00+08:00')),
    unknown: await insertEvent('unknown', '探针活动「结束时间待定」', null),
  };
}

/** 只看探针区服，避免被真实数据干扰。 */
const todosOf = (options = {}) => listTodos(conn, { gameServerIds: [SERVER_ID], ...options });

try {
  await seedProbe();

  await record('seed 探针数据（游戏/区服/来源/3 条事件）', () => {
    assert(probe.early && probe.late && probe.unknown, '三条探针事件 id 缺失');
    return `ids=${probe.early},${probe.late},${probe.unknown}`;
  });

  await record('eventExists 命中 / 未命中', async () => {
    assert(await eventExists(conn, probe.early), '探针事件应存在');
    assert(!(await eventExists(conn, 99_999_999)), '不存在的 id 被判为存在');
    return 'hit/miss 正确';
  });

  await record('首次 upsert(not_started)：建行、时间戳为空、备注写入', async () => {
    const before = Date.now();
    const row = await upsertProgress(conn, { eventId: probe.early, status: 'not_started', note: '探针备注' });
    assert(row.eventId === probe.early, 'eventId 不匹配');
    assert(row.userId === USER && row.status === 'not_started', `userId/status 异常：${row.userId}/${row.status}`);
    assert(row.completedAt === null && row.rewardClaimedAt === null, '未完成态不应有时间戳');
    assert(row.note === '探针备注', `备注丢失：${row.note}`);
    near(row.updatedAt, before, 'updated_at');
    return `id=${row.id} updatedAt=${new Date(row.updatedAt).toISOString()}`;
  });

  await record('重复同状态 upsert 不新增行（unique user_id+event_id）', async () => {
    await upsertProgress(conn, { eventId: probe.early, status: 'not_started' });
    await upsertProgress(conn, { eventId: probe.early, status: 'not_started', note: '探针备注' });
    const n = await countProgressRows(probe.early);
    assert(n === 1, `应只有 1 行，实际 ${n}`);
    return '1 行';
  });

  await record('in_progress：时间戳仍为空、省略 note 保留原备注', async () => {
    const row = await upsertProgress(conn, { eventId: probe.early, status: 'in_progress' });
    assert(row.completedAt === null && row.rewardClaimedAt === null, 'in_progress 不应有时间戳');
    assert(row.note === '探针备注', '省略 note 时不得清空备注');
    return 'OK';
  });

  let completedAt = 0;
  await record('completed：completed_at 置位、reward_claimed_at 仍为空', async () => {
    const before = Date.now();
    const row = await upsertProgress(conn, { eventId: probe.early, status: 'completed' });
    assert(row.completedAt != null, 'completed 未写 completed_at');
    assert(row.rewardClaimedAt === null, 'completed 不应写 reward_claimed_at');
    near(row.completedAt, before, 'completed_at');
    completedAt = row.completedAt;
    return new Date(completedAt).toISOString();
  });

  await record('重复 completed：行数不变、completed_at 刷新（不变更状态机）', async () => {
    const row = await upsertProgress(conn, { eventId: probe.early, status: 'completed' });
    assert(row.completedAt >= completedAt, `completed_at 没有刷新：${row.completedAt} < ${completedAt}`);
    assert((await countProgressRows(probe.early)) === 1, '重复 completed 增行了');
    completedAt = row.completedAt;
    return new Date(completedAt).toISOString();
  });

  await record('getProgress 读回与 upsert 返回一致', async () => {
    const row = await getProgress(conn, { eventId: probe.early });
    assert(row != null, '读不到进度行');
    assert(row.eventId === probe.early && row.status === 'completed', `state 不一致：${row.status}`);
    assert(row.completedAt === completedAt, `completed_at 不一致：${row.completedAt} vs ${completedAt}`);
    return 'round-trip OK';
  });

  let claimedAt = 0;
  await record('reward_claimed：reward_claimed_at 补齐、completed_at 不被覆盖', async () => {
    const before = Date.now();
    const row = await upsertProgress(conn, { eventId: probe.early, status: 'reward_claimed' });
    assert(row.rewardClaimedAt != null, 'reward_claimed 未写 reward_claimed_at');
    near(row.rewardClaimedAt, before, 'reward_claimed_at');
    assert(row.completedAt === completedAt, `completed_at 被覆盖：${row.completedAt} vs ${completedAt}`);
    claimedAt = row.rewardClaimedAt;
    return new Date(claimedAt).toISOString();
  });

  await record('重复 reward_claimed：已领奖时刻不动（保持/补齐）', async () => {
    const row = await upsertProgress(conn, { eventId: probe.early, status: 'reward_claimed' });
    assert(row.rewardClaimedAt === claimedAt, `reward_claimed_at 被刷新：${row.rewardClaimedAt} vs ${claimedAt}`);
    return 'OK';
  });

  await record('ignored：终态保留两个时间戳', async () => {
    const row = await upsertProgress(conn, { eventId: probe.early, status: 'ignored' });
    assert(row.completedAt === completedAt && row.rewardClaimedAt === claimedAt, 'ignored 不应清空时间戳');
    return 'OK';
  });

  await record('回到 in_progress：两个时间戳清空', async () => {
    const row = await upsertProgress(conn, { eventId: probe.early, status: 'in_progress' });
    assert(row.completedAt === null && row.rewardClaimedAt === null, '回退未清空时间戳');
    return 'OK';
  });

  await record('not_started：两个时间戳保持为空', async () => {
    const row = await upsertProgress(conn, { eventId: probe.early, status: 'not_started' });
    assert(row.completedAt === null && row.rewardClaimedAt === null, 'not_started 不应有时间戳');
    return 'OK';
  });

  await record('显式 note 更新备注', async () => {
    const row = await upsertProgress(conn, { eventId: probe.early, status: 'in_progress', note: '更新后的备注' });
    assert(row.note === '更新后的备注', `备注未更新：${row.note}`);
    return row.note;
  });

  await record('未知事件 id → 外键拒绝（1452，不给孤儿进度行）', async () => {
    let caught = false;
    try {
      await upsertProgress(conn, { eventId: 99_999_999, status: 'in_progress' });
    } catch (e) {
      caught = e?.errno === 1452 || e?.code === 'ER_NO_REFERENCED_ROW_2';
    }
    assert(caught, '未知 event_id 未被外键拦住');
    return '1452 caught';
  });

  // ── 待办列表：早期事件 in_progress、晚期事件 completed、未知结束时间无进度行 ──
  await upsertProgress(conn, { eventId: probe.early, status: 'in_progress' });
  await upsertProgress(conn, { eventId: probe.late, status: 'completed' });

  await record('listTodos 默认过滤 not_started/in_progress（无进度行=not_started）', async () => {
    const rows = await todosOf();
    const ids = rows.map((r) => r.id);
    assert(ids.length === 2, `期望 2 行，实际 ${ids.length}`);
    assert(ids[0] === probe.early && ids[1] === probe.unknown, `顺序/过滤不符：${ids.join(',')}`);
    assert(rows[0].progress?.status === 'in_progress', `早期事件进度应为 in_progress：${rows[0].progress?.status}`);
    assert(rows[1].progress === null, '无进度行应返回 progress=null');
    assert(rows[0].timezone === 'Asia/Shanghai', `时区丢失：${rows[0].timezone}`);
    assert(rows[0].sourceLabel === '探针来源' && rows[0].sourceTrust === 'manual', '来源字段丢失');
    assert(rows[0].stale === false, 'stale 字段异常');
    return `${ids.join(',')}（结束时间升序，未知结束排最后）`;
  });

  await record('listTodos status 覆盖：completed → 只剩晚期事件', async () => {
    const rows = await todosOf({ statuses: ['completed'] });
    assert(rows.length === 1 && rows[0].id === probe.late, `期望晚期事件，实际 ${rows.map((r) => r.id).join(',')}`);
    assert(rows[0].progress?.status === 'completed', '进度未附带');
    return 'OK';
  });

  await record('listTodos status 覆盖：not_started → 只剩无进度行事件', async () => {
    const rows = await todosOf({ statuses: ['not_started'] });
    assert(rows.length === 1 && rows[0].id === probe.unknown, `期望未知结束事件，实际 ${rows.map((r) => r.id).join(',')}`);
    assert(rows[0].progress === null, 'not_started 应为 progress=null');
    return 'OK';
  });

  await record('listTodos status 多值（in_progress+completed）按 ends_at 排序', async () => {
    const rows = await todosOf({ statuses: ['in_progress', 'completed'] });
    assert(rows.length === 2 && rows[0].id === probe.early && rows[1].id === probe.late,
      `顺序不符：${rows.map((r) => r.id).join(',')}`);
    return 'OK';
  });

  await record('listTodos limit 截断', async () => {
    const rows = await todosOf({ limit: 1 });
    assert(rows.length === 1 && rows[0].id === probe.early, `limit 未生效：${rows.length}`);
    return 'OK';
  });

  await record('DELETE：删除生效、重复删除 false、列表回到 not_started', async () => {
    assert(await deleteProgress(conn, { eventId: probe.late }), '首次删除应返回 true');
    assert((await getProgress(conn, { eventId: probe.late })) === null, '删除后仍能读到进度');
    assert(!(await deleteProgress(conn, { eventId: probe.late })), '重复删除应返回 false');
    const completed = await todosOf({ statuses: ['completed'] });
    assert(completed.length === 0, `删除后 completed 列表仍有 ${completed.length} 行`);
    const defaults = await todosOf();
    assert(defaults.some((r) => r.id === probe.late), 'Delete 后应回到默认待办');
    return 'true → false → not_started';
  });

  await record('清理探针数据后无残留', async () => {
    const probeIds = [probe.early, probe.late, probe.unknown];
    await cleanupProbe();
    const checks = [
      ['events', 'SELECT COUNT(*) AS n FROM events WHERE game_server_id = ?', [SERVER_ID]],
      ['event_progress', 'SELECT COUNT(*) AS n FROM event_progress WHERE event_id IN (?, ?, ?)', probeIds],
      ['event_changes', 'SELECT COUNT(*) AS n FROM event_changes WHERE event_id IN (?, ?, ?)', probeIds],
      ['sources', 'SELECT COUNT(*) AS n FROM sources WHERE game_server_id = ?', [SERVER_ID]],
      ['game_servers', 'SELECT COUNT(*) AS n FROM game_servers WHERE id = ?', [SERVER_ID]],
      ['games', 'SELECT COUNT(*) AS n FROM games WHERE id = ?', [GAME_ID]],
    ];
    const dirty = [];
    for (const [table, sql, params] of checks) {
      const n = Number((await one(sql, params)).n);
      if (n !== 0) dirty.push(`${table}=${n}`);
    }
    assert(dirty.length === 0, `清理后残留：${dirty.join(', ')}`);
    return `${checks.length} 张表 0 残留`;
  });
} finally {
  // 断言中途失败也必须收尾，避免给下次运行留脏数据（清理失败不掩盖原错误）。
  await cleanupProbe().catch((e) => console.error(`[verify-progress] 清理失败：${e?.message ?? e}`));
  await conn.end().catch(() => {});
}

let failed = 0;
for (const r of results) {
  if (!r.ok) failed++;
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}  ${r.ok ? `— ${r.detail}` : `\n      ↳ ${r.detail}`}`);
}
console.log(`\n[verify-progress-db] ${results.length - failed}/${results.length} 通过${failed ? `，${failed} 项失败` : ''}`);
process.exitCode = failed ? 1 : 0;
