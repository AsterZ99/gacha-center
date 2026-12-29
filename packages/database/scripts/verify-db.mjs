// 真库验收脚本（T2 / M1 验收 ⑥⑨ 的证据来源）：
//   node scripts/verify-db.mjs
//
// 只连隔离库 gacha_center_dev（ADR-015）；使用 gc_app（仅 DML）做业务事务回滚测试，
// 使用 gc_migrate 做迁移幂等测试。任何一步失败 → 非零退出。
//
// 输出只打印状态，不打印主机/账号/密码。
import { openConnection } from '../src/connection.ts';
import { runPreflight } from '../src/preflight.ts';
import { migrateUp } from '../src/migrate.ts';

const results = [];
function check(name, fn) {
  try {
    const detail = fn();
    results.push({ name, ok: true, detail });
  } catch (e) {
    results.push({ name, ok: false, detail: e?.message ?? String(e) });
  }
}
async function checkAsync(name, fn) {
  try {
    results.push({ name, ok: true, detail: await fn() });
  } catch (e) {
    results.push({ name, ok: false, detail: e?.message ?? String(e) });
  }
}

const EXPECTED_TABLES = [
  'games', 'game_servers', 'sources', 'events', 'event_changes',
  'user_preferences', 'game_subscriptions', 'subscriptions', 'subscription_renewals', 'event_progress',
  'reminder_rules', 'reminder_occurrences', 'notification_log',
  'sync_runs', 'sync_run_items', 'source_health', 'api_clients',
];

const migrate = await openConnection('migrate');
const app = await openConnection('app');

try {
  // ── ① 连接与 preflight（库名 / root / 版本 / 字符集 / 授权范围） ──
  await checkAsync('preflight(gc_migrate)', async () => {
    const r = await runPreflight(migrate, process.env.GC_DEV_DB_NAME);
    return `db=${r.database} charset=${r.charset} v=${r.serverVersion} tz=${r.sessionTimezone}`;
  });
  await checkAsync('preflight(gc_app)', async () => {
    const r = await runPreflight(app, process.env.GC_DEV_DB_NAME);
    return `grants=${r.grants.length} 条，仅本库`;
  });

  // ── ② 17 张业务表 + schema_migrations ──
  await checkAsync('表数量 = 17 业务表 + schema_migrations', async () => {
    const [rows] = await migrate.query(
      'SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?',
      [process.env.GC_DEV_DB_NAME],
    );
    const names = new Set(rows.map((r) => r.t));
    const missing = EXPECTED_TABLES.filter((t) => !names.has(t));
    if (missing.length) throw new Error(`缺表：${missing.join(', ')}`);
    if (!names.has('schema_migrations')) throw new Error('缺 schema_migrations');
    return `${names.size} 张（17 + schema_migrations）`;
  });

  // ── ③ events 结构与 ADR-004/005/012 一致性 ──
  await checkAsync('events 列：分侧 confidence + 稳定身份三列 + needs_review，且无 time_confidence', async () => {
    const [rows] = await migrate.query(
      'SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = \'events\'',
      [process.env.GC_DEV_DB_NAME],
    );
    const cols = new Set(rows.map((r) => r.c));
    const need = ['starts_confidence', 'ends_confidence', 'source_namespace', 'source_notice_id', 'source_item_id', 'needs_review'];
    const missing = need.filter((c) => !cols.has(c));
    if (missing.length) throw new Error(`缺列：${missing.join(', ')}`);
    if (cols.has('time_confidence')) throw new Error('旧列 time_confidence 仍在（ADR-005 已改为分侧）');
    return 'OK';
  });

  await checkAsync('uq_event_stable 唯一键存在（区服+命名空间+公告ID+子项ID）', async () => {
    const [rows] = await migrate.query(
      `SELECT INDEX_NAME AS n, GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS cols
         FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'events' AND INDEX_NAME = 'uq_event_stable'
        GROUP BY INDEX_NAME`,
      [process.env.GC_DEV_DB_NAME],
    );
    if (!rows.length) throw new Error('缺 uq_event_stable');
    const expected = 'game_server_id,source_namespace,source_notice_id,source_item_id';
    if (rows[0].cols !== expected) throw new Error(`列序不符：${rows[0].cols}`);
    return rows[0].cols;
  });

  // ── ④ 迁移二次运行 = no-op（验收 ⑥） ──
  await checkAsync('迁移二次运行 no-op', async () => {
    const r = await migrateUp(migrate, process.env.GC_DEV_DB_NAME);
    if (!r.noop) throw new Error(`二次运行仍有待应用迁移：${r.applied.join(', ')}`);
    return 'noop=true';
  });

  // ── ⑤ 业务写入事务回滚（验收 ⑨） ──
  await checkAsync('故意失败的业务写入可回滚（重复主键 → ROLLBACK → 0 残留）', async () => {
    await app.beginTransaction();
    try {
      await app.query(
        "INSERT INTO api_clients (id, name, token_hash, scopes, created_at) VALUES ('probe1', 'probe', 'hash-probe', '[\"read\"]', UTC_TIMESTAMP(3))",
      );
      let dupCaught = false;
      try {
        await app.query(
          "INSERT INTO api_clients (id, name, token_hash, scopes, created_at) VALUES ('probe2', 'probe', 'hash-probe', '[\"read\"]', UTC_TIMESTAMP(3))",
        );
      } catch (e) {
        dupCaught = e.errno === 1062 || e.code === 'ER_DUP_ENTRY';
      }
      if (!dupCaught) throw new Error('预期的唯一键冲突没有发生（约束未生效？）');
    } finally {
      await app.rollback();
    }
    const [rows] = await app.query("SELECT COUNT(*) AS n FROM api_clients WHERE id IN ('probe1','probe2')");
    if (Number(rows[0].n) !== 0) throw new Error(`回滚后仍有残留：${rows[0].n} 行`);
    return 'dup→rollback→0 行';
  });

  await checkAsync('外键约束真实生效（未知区服 → 1452，回滚无残留）', async () => {
    await app.beginTransaction();
    let fkCaught = false;
    try {
      await app.query(
        `INSERT INTO events (game_server_id, kind, external_key, title, title_norm, content_hash, first_seen_at, last_seen_at, updated_at)
         VALUES ('no-such-server', 'event', REPEAT('a',40), 't', 't', REPEAT('b',40), UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))`,
      );
    } catch (e) {
      fkCaught = e.errno === 1452 || e.code === 'ER_NO_REFERENCED_ROW_2';
    } finally {
      await app.rollback();
    }
    if (!fkCaught) throw new Error('外键没有拦住未知 game_server_id');
    return '1452 caught';
  });

  // ── ⑥ 稳定四元组唯一键 + 事务回滚（结合任务介绍里的身份约束） ──
  await checkAsync('uq_event_stable 真实生效（相同四元组第二条 → 1062）', async () => {
    await app.beginTransaction();
    try {
      await app.query("INSERT INTO games (id, name, created_at, updated_at) VALUES ('probe-game', 'Probe', UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))");
      await app.query(
        "INSERT INTO game_servers (id, game_id, code, label, created_at, updated_at) VALUES ('probe-srv', 'probe-game', 'cn', '国服', UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))",
      );
      const insertEvent = (i) => app.query(
        `INSERT INTO events (game_server_id, kind, external_key, title, title_norm, source_namespace, source_notice_id, source_item_id, content_hash, first_seen_at, last_seen_at, updated_at)
         VALUES ('probe-srv', 'gacha', ?, '探针卡池', '探针卡池', 'official:probe', 'notice-1', 'item-1', ?, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))`,
        [require_digest('external' + i), require_digest('content' + i)],
      );
      await insertEvent(1);
      let dupCaught = false;
      try { await insertEvent(2); } catch (e) { dupCaught = e.errno === 1062 || e.code === 'ER_DUP_ENTRY'; }
      if (!dupCaught) throw new Error('相同稳定四元组被允许插入（唯一键未生效）');
      return '1062 caught';
    } finally {
      await app.rollback();
    }
  });

  await checkAsync('JSON 列校验真实生效（非法 JSON → 拒绝）', async () => {
    await app.beginTransaction();
    let caught = false;
    try {
      await app.query(
        "INSERT INTO user_preferences (user_id, active_channels, updated_at) VALUES ('probe', 'not-json', UTC_TIMESTAMP(3))",
      );
    } catch (e) {
      caught = e.errno === 4025 || /CHECK constraint/i.test(String(e.message));
    } finally {
      await app.rollback();
    }
    if (!caught) throw new Error('JSON 列接受了非法 JSON（MariaDB 隐式 CHECK 缺失？）');
    return '4025 caught';
  });

  await checkAsync('UTC 存储往返（datetime(3) 读出与写入同一时刻）', async () => {
    await app.beginTransaction();
    try {
      const iso = '2026-11-24T10:00:00.000Z';
      await app.query(
        "INSERT INTO api_clients (id, name, token_hash, scopes, created_at) VALUES ('probe-utc', 'probe', 'hash-utc', '[]', ?)",
        [new Date(iso)],
      );
      const [rows] = await app.query("SELECT created_at FROM api_clients WHERE id = 'probe-utc'");
      const got = rows[0].created_at.toISOString();
      if (got !== iso) throw new Error(`UTC 往返不一致：写入 ${iso}，读出 ${got}`);
      return got;
    } finally {
      await app.rollback();
    }
  });
} finally {
  await migrate.end().catch(() => {});
  await app.end().catch(() => {});
}

// 测试里需要 40 hex 的内容指纹；用确定性字符串即可
function require_digest(seed) {
  return (seed.padEnd(40, '0')).slice(0, 40).replace(/[^0-9a-f]/g, 'a');
}

let failed = 0;
for (const r of results) {
  if (!r.ok) failed++;
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}  ${r.ok ? `— ${r.detail}` : `\n      ↳ ${r.detail}`}`);
}
console.log(`\n[verify-db] ${results.length - failed}/${results.length} 通过${failed ? `，${failed} 项失败` : ''}`);
process.exitCode = failed ? 1 : 0;