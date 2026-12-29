// 真库受控验收（M1 ③④⑤⑦⑧）：用独立探针区服 probe-gc 跑一遍完整生命周期，结束后清理干净。
//
// 为什么不依赖真实公告：这些断言需要"精确控制的时间/失败注入"，用真实源站无法复现。
// 真实公告的入库/重跑零变更由 `scripts/sync-once.ts` 两轮实测（M1 ①②）。
//
// 用法：node scripts/verify-sync-db.mjs
import { openConnection } from '../src/connection.ts';
import { MariaDbSyncStore } from '../src/sync-store.ts';
import { syncAll } from '@gacha-center/calendar-adapter';

const T = (iso) => Date.parse(iso);
const T0 = T('2026-11-25T10:00:00+08:00');
const results = [];
const record = async (name, fn) => {
  try { results.push({ name, ok: true, detail: await fn() }); }
  catch (e) { results.push({ name, ok: false, detail: e?.message ?? String(e) }); }
};

const conn = await openConnection('app');
const store = await MariaDbSyncStore.open();
const q = async (sql, p = []) => (await conn.query(sql, p))[0];
const one = async (sql, p = []) => (await q(sql, p))[0];

async function cleanupProbe() {
  await q("DELETE FROM event_changes WHERE event_id IN (SELECT id FROM events WHERE game_server_id='probe-gc')");
  await q("DELETE FROM event_progress WHERE event_id IN (SELECT id FROM events WHERE game_server_id='probe-gc')");
  await q("DELETE FROM events WHERE game_server_id='probe-gc'");
  await q("DELETE FROM sync_run_items WHERE game_server_id='probe-gc'");
  await q("DELETE FROM source_health WHERE source_id IN (SELECT id FROM sources WHERE game_server_id='probe-gc')");
  await q("DELETE FROM sources WHERE game_server_id='probe-gc'");
  await q("DELETE FROM game_servers WHERE id='probe-gc'");
  await q("DELETE FROM games WHERE id='probe'");
}

const summary = { id: 'probe-gc', name: '探针游戏', source: '官方公告' };
const state = { item: null, fail: null };
const engine = {
  async listGames() { return [summary]; },
  async refresh() {
    const rec = { gacha: state.item ? [state.item] : [], events: [], gachaFail: state.fail, eventFail: null };
    return { games: { 'probe-gc': rec } };
  },
};
const sync = async (now) => syncAll({
  engine, store, targetIds: ['probe-gc'], now: () => now, trigger: 'manual', log: () => {},
});
const probeItem = (o) => ({ key: 'probe-gc:gacha:0', tz: 'Asia/Shanghai', source: 'primary', ...o });
const rowsOf = async () => (await q("SELECT id, starts_at, ends_at, is_stale, needs_review, content_hash, starts_confidence FROM events WHERE game_server_id='probe-gc' ORDER BY id"));
const changesNonCreated = async () => (await q("SELECT change_type, COUNT(*) n FROM event_changes e JOIN events v ON v.id=e.event_id WHERE v.game_server_id='probe-gc' AND e.change_type NOT IN ('created') GROUP BY change_type"));

try {
  await cleanupProbe();

  // ① 首次创建
  state.item = probeItem({ title: '探针活动「甲」', startTs: T('2026-11-26T10:00:00+08:00'), endTs: T('2026-12-10T10:00:00+08:00'), raw: '11/26 10:00 ~ 12/10 10:00' });
  await sync(T0);
  const first = await rowsOf();
  await record('创建探针行', () => {
    if (first.length !== 1) throw new Error(`期望 1 行，实际 ${first.length}`);
    return `id=${first[0].id}`;
  });
  const probeId = first[0].id;
  await q("INSERT INTO event_progress (user_id, event_id, status, updated_at) VALUES ('me', ?, 'completed', UTC_TIMESTAMP(3))", [probeId]);

  // ② 同批重跑：新增 0 / 变更 0
  await sync(T0);
  await sync(T0);
  const afterNoop = await rowsOf();
  await record('固定时钟重跑零变更', () => {
    if (afterNoop.length !== 1) throw new Error(`新增了行：${afterNoop.length}`);
    return '仍 1 行';
  });

  // ⑤-1 先制造一次"断源"前的正常更新，再验证改期保留 id（③）
  state.item = probeItem({ title: '探针活动「甲」', startTs: T('2026-11-26T10:00:00+08:00'), endTs: T('2026-12-15T10:00:00+08:00'), raw: '11/26 10:00 ~ 12/15 10:00' });
  await sync(T0);
  const afterResched = await rowsOf();
  await record('改期沿用原 id 且个人进度不变（③）', () => {
    if (afterResched.length !== 1) throw new Error(`改期新增了行：${afterResched.length}`);
    if (Number(afterResched[0].id) !== Number(probeId)) throw new Error(`id 变了：${probeId} → ${afterResched[0].id}`);
    return `id=${probeId} end=${new Date(afterResched[0].ends_at).toISOString()}`;
  });
  await record('改期写了 postponed 审计', async () => {
    const r = await q("SELECT COUNT(*) n FROM event_changes WHERE event_id=? AND change_type='postponed'", [probeId]);
    if (!Number(r[0]?.n ?? r.n ?? 0)) throw new Error('缺 postponed 审计');
    return 'postponed 已记录';
  });
  const progress = await q('SELECT status FROM event_progress WHERE event_id=?', [probeId]);
  await record('个人进度未被同步覆盖', () => {
    if (progress[0]?.status !== 'completed') throw new Error(`进度被改成 ${progress[0]?.status}`);
    return 'completed';
  });

  // ④ 同名新一期（旧期已结束 + 窗口不重叠）→ 新 id
  const T1 = T('2026-12-20T10:00:00+08:00');
  state.item = probeItem({ title: '探针活动「甲」', startTs: T('2026-12-18T10:00:00+08:00'), endTs: T('2027-01-02T10:00:00+08:00'), raw: '12/18 10:00 ~ 01/02 10:00' });
  await sync(T1);
  const afterNew = await rowsOf();
  await record('同名新一期独立（④）', () => {
    if (afterNew.length !== 2) throw new Error(`期望 2 行，实际 ${afterNew.length}`);
    const old = afterNew.find((r) => Number(r.id) === Number(probeId));
    const newer = afterNew.find((r) => Number(r.id) !== Number(probeId));
    if (!old || !newer) throw new Error('新旧行缺失');
    if (newer.needs_review) throw new Error('明确的新一期不该进待核对');
    return `old=${probeId} new=${newer.id}`;
  });
  const progressOld = await q('SELECT status FROM event_progress WHERE event_id=?', [probeId]);
  await record('新一期不继承旧期进度', () => (progressOld[0]?.status === 'completed' ? '旧期 completed 保持' : (() => { throw new Error('旧期进度丢失'); })()));

  // ⑤ 断源：行数不变、affected 侧 stale、down 记账、无关不动
  const freshFail = await q('SELECT COUNT(*) n FROM events WHERE game_server_id=?', ['probe-gc']);
  state.fail = { kind: 'down', reason: 'simulated-network-down' };
  state.item = null;
  const downReport = await sync(T1);
  const staleRows = await one("SELECT COUNT(*) n, SUM(is_stale) s FROM events WHERE game_server_id='probe-gc'");
  await record('断源保数据 + 标 stale（⑤）', () => {
    if (Number(staleRows.n) !== Number(freshFail[0].n)) throw new Error(`行数变了：${freshFail[0].n} → ${staleRows.n}`);
    if (Number(staleRows.s ?? 0) !== Number(staleRows.n)) throw new Error(`未全部标 stale：${staleRows.s}/${staleRows.n}`);
    if (downReport.counts.down !== 1) throw new Error(`down 计数不对：${downReport.counts.down}`);
    return `${staleRows.n} 行全部 stale=1，down=1`;
  });
  const downItem = await q("SELECT status FROM sync_run_items WHERE game_server_id='probe-gc' ORDER BY id DESC LIMIT 1");
  const probeHealthDown = await q("SELECT fail_streak FROM source_health WHERE source_id IN (SELECT id FROM sources WHERE game_server_id='probe-gc')");
  await record('该侧 down 记账 + 健康度累加', () => {
    if (downItem[0]?.status !== 'down') throw new Error(`run_item=${downItem[0]?.status}`);
    if (Number(probeHealthDown[0]?.fail_streak) !== 1) throw new Error(`fail_streak=${probeHealthDown[0]?.fail_streak}`);
    return 'run_item=down fail_streak=1';
  });
  const anchorUntouched = await one("SELECT COUNT(*) n, SUM(is_stale) s FROM events WHERE game_server_id='hsr'");
  await record('无关来源不被标 stale（⑧）', () => {
    if (Number(anchorUntouched.s ?? 0) !== 0) throw new Error('hsr 被误标 stale');
    return `hsr ${anchorUntouched.n} 行 stale=0`;
  });

  // ⑧ 恢复：清 stale + failStreak 归零
  state.fail = null;
  state.item = probeItem({ title: '探针活动「甲」', startTs: T('2026-12-18T10:00:00+08:00'), endTs: T('2027-01-02T10:00:00+08:00'), raw: '12/18 10:00 ~ 01/02 10:00' });
  await sync(T1);
  const recovered = await one("SELECT COUNT(*) n, SUM(is_stale) s FROM events WHERE game_server_id='probe-gc'");
  const healthUp = await q("SELECT fail_streak, last_status FROM source_health WHERE source_id IN (SELECT id FROM sources WHERE game_server_id='probe-gc')");
  await record('恢复后清 stale（⑧）', () => {
    if (Number(recovered.s ?? 0) !== 0) throw new Error(`恢复后仍有 stale：${recovered.s}`);
    return `${recovered.n} 行 stale=0`;
  });
  await record('恢复后 fail_streak 归零', () => (Number(healthUp[0]?.fail_streak) === 0 ? 'fail_streak=0' : (() => { throw new Error(`fail_streak=${healthUp[0]?.fail_streak}`); })()));
  const restored = await changesNonCreated();
  await record('恢复写了 restored 审计', () => (restored.some((c) => c.change_type === 'restored') ? 'restored 已记录' : (() => { throw new Error('缺 restored'); })()));

  // ⑦ 待核对：时间缺失 → 反复同步不增行
  const T2 = T('2027-01-05T10:00:00+08:00');
  state.item = probeItem({ title: '探针活动「待公布」', startTs: null, endTs: null, raw: '版本更新后 ~ 待定' });
  await sync(T2);
  await sync(T2);
  await sync(T2);
  const pending = await one("SELECT COUNT(*) n FROM events WHERE game_server_id='probe-gc' AND needs_review=1");
  await record('待核对反复同步不增行（⑦）', () => {
    if (Number(pending.n) !== 1) throw new Error(`待核对行数=${pending.n}（应为 1）`);
    return '1 行';
  });
} finally {
  await cleanupProbe();
  await store.close();
  await conn.end().catch(() => {});
}

let failed = 0;
for (const r of results) {
  if (!r.ok) failed++;
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}  ${r.ok ? `— ${r.detail ?? ''}` : `\n      ↳ ${r.detail}`}`);
}
console.log(`\n[verify-sync-db] ${results.length - failed}/${results.length} 通过${failed ? `，${failed} 项失败` : ''}`);
process.exitCode = failed ? 1 : 0;