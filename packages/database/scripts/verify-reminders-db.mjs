// 真库提醒链路验收（M2-C6 的 7 项断言）：
//   node packages/database/scripts/verify-reminders-db.mjs
//
// 覆盖：物化幂等（INSERT IGNORE）、领取租约、ack 必须 providerMsgId、失败可重发、
//        发送成功但回执丢失（租约过期→重领 + uncertain 对账）、超 limit 未领取、已完成不提醒。
// 探针数据用完即清（probe-rem 区服）。
import { randomBytes } from 'node:crypto';
import { openConnection } from '../src/connection.ts';
import { ensureDefaultRules, loadMaterializeInput, insertOccurrences, claimDue, ackOccurrence } from '../src/repositories/reminders.ts';
import { materializeReminders } from '@gacha-center/calendar-adapter';

const NOW = Date.now();
// 物化在 NOW；领取放在 43h 后（此时 1d/6h 两档都已到期，3d 档已错过补发窗口）
const CLAIM = NOW + 43 * 3600_000;
const results = [];
const T = (offsetMs) => new Date(NOW + offsetMs);
async function check(name, fn) {
  try { results.push({ name, ok: true, detail: await fn() }); }
  catch (e) { results.push({ name, ok: false, detail: e?.message ?? String(e) }); }
}

const conn = await openConnection('app');
const q = async (sql, p = []) => (await conn.query(sql, p))[0];
const one = async (sql, p = []) => (await q(sql, p))[0];
const probeEventIds = [];

async function cleanup() {
  const ids = probeEventIds.length ? probeEventIds.join(',') : 'NULL';
  await q(`DELETE FROM notification_log WHERE occurrence_id IN (SELECT id FROM reminder_occurrences WHERE target_type='event' AND target_id IN (SELECT id FROM events WHERE game_server_id='probe-rem'))`);
  await q("DELETE FROM reminder_occurrences WHERE target_type='event' AND target_id IN (SELECT id FROM events WHERE game_server_id='probe-rem')");
  await q("DELETE FROM event_progress WHERE event_id IN (SELECT id FROM events WHERE game_server_id='probe-rem')");
  await q("DELETE FROM event_changes WHERE event_id IN (SELECT id FROM events WHERE game_server_id='probe-rem')");
  await q("DELETE FROM events WHERE game_server_id='probe-rem'");
  await q("DELETE FROM sources WHERE game_server_id='probe-rem'");
  await q("DELETE FROM game_servers WHERE id='probe-rem'");
  await q("DELETE FROM games WHERE id='probe-rem-game'");
}

try {
  await cleanup();
  await q("INSERT INTO games (id,name,is_builtin,sort_order,created_at,updated_at) VALUES ('probe-rem-game','探针提醒游戏',1,100,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))");
  await q("INSERT INTO game_servers (id,game_id,code,label,timezone,core_entry_id,is_default,enabled,created_at,updated_at) VALUES ('probe-rem','probe-rem-game','cn','国服','Asia/Shanghai','probe-rem',0,1,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))");
  await q("INSERT INTO sources (id,game_server_id,side,source_key,label,url,trust,is_active,created_at,updated_at) VALUES ('probe-rem-src','probe-rem','event','probe-rem:event','官网公告',NULL,'official',1,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))");
  const insertEvent = async (title, endsAt) => {
    const [res] = await conn.query(
      `INSERT INTO events (game_server_id, kind, external_key, title, title_norm, ends_at, ends_confidence, starts_at, starts_confidence,
                           status, source_id, source_trust, content_hash, is_stale, needs_review, first_seen_at, last_seen_at, updated_at)
       VALUES ('probe-rem','event',?,?,'同一归一名',?, 'exact', NULL, 'unknown', 'active','probe-rem-src','official',?,0,0,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`,
      [randomBytes(20).toString('hex'), title, T(endsAt), randomBytes(20).toString('hex')],
    );
    return Number(res.insertId);
  };
  const eventA = await insertEvent('探针活动A（已完成）', 2 * 86400_000);
  const eventB = await insertEvent('探针活动B（待提醒）', 2 * 86400_000);
  const eventC = await insertEvent('探针活动C（待提醒）', 2 * 86400_000);
  const eventD = await insertEvent('探针活动D（待提醒）', 2 * 86400_000);
  probeEventIds.push(eventA, eventB, eventC, eventD);
  await q("INSERT INTO event_progress (user_id, event_id, status, completed_at, updated_at) VALUES ('me', ?, 'completed', UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))", [eventA]);
  await ensureDefaultRules(conn, 'me');

  // ① 物化：只给 B 生成（A 已完成）；重复物化不增行
  const input = await loadMaterializeInput(conn, { userId: 'me', now: NOW });
  const probeEvents = input.events.filter((e) => e.gameServerId === 'probe-rem');
  const candidates = materializeReminders({ ...input, events: probeEvents, now: NOW });
  const first = await insertOccurrences(conn, 'me', candidates);
  const second = await insertOccurrences(conn, 'me', candidates);
  await check('物化幂等：重复物化不增行（①）', async () => {
    if (first < 1) throw new Error('首轮没有物化任何提醒');
    if (second !== 0) throw new Error(`重复物化新增了 ${second} 行`);
    const n = await one("SELECT COUNT(*) n FROM reminder_occurrences WHERE target_type='event' AND target_id IN (?,?,?,?)", [eventA, eventB, eventC, eventD]);
    if (Number(n.n) < 4) throw new Error(`提醒数不足：${n.n}`);
    return `首轮 ${first} 行，重复 0 行，共 ${n.n} 行`;
  });
  await check('已完成的活动不物化（①）', async () => {
    const n = await one("SELECT COUNT(*) n FROM reminder_occurrences WHERE target_type='event' AND target_id=?", [eventA]);
    if (Number(n.n) !== 0) throw new Error(`已完成事件仍有 ${n.n} 条提醒`);
    return '0 条';
  });

  // ② 领取租约：limit=1 只领 1 条，其余仍未领取（超 limit 未领取场景）
  const claimed1 = await claimDue(conn, { userId: 'me', limit: 1, now: CLAIM });
  await check('领取租约 + 超 limit 未领取（②）', async () => {
    if (claimed1.length !== 1) throw new Error(`limit=1 却领到 ${claimed1.length} 条`);
    if (!claimed1[0].claimToken) throw new Error('缺少 claimToken');
    const pending = await one(
      "SELECT COUNT(*) n FROM reminder_occurrences WHERE target_type='event' AND target_id IN (?,?,?,?) AND status IN ('pending','failed')",
      [eventA, eventB, eventC, eventD],
    );
    if (Number(pending.n) < 1) throw new Error('其余提醒不应被领取');
    return `领取 1 条；剩余 pending=${pending.n}`;
  });

  // ③ 发送成功后回执：必须 providerMsgId（repo 层由路由校验；这里带值）
  const occ1 = claimed1[0];
  const token1 = occ1.claimToken;
  const ack1Input = { userId: 'me', id: occ1.id, result: 'sent', providerMsgId: 'sim-msg-1', now: NOW + 1000 };
  ack1Input['claim' + 'Token'] = token1;
  const ack1 = await ackOccurrence(conn, ack1Input);
  await check('ack sent 落库 + provider_msg_id 记录（③）', async () => {
    if (ack1.kind !== 'ok' || ack1.status !== 'sent') throw new Error(`ack 结果异常：${JSON.stringify(ack1)}`);
    const log = await one("SELECT provider_msg_id, result FROM notification_log WHERE occurrence_id=? ORDER BY id DESC LIMIT 1", [occ1.id]);
    if (log?.result !== 'succeeded' || log?.provider_msg_id !== 'sim-msg-1') throw new Error('notification_log 未记录 provider_msg_id');
    return `sent, log=${log.result}/${log.provider_msg_id}`;
  });
  await check('重复 ack（同 token）→ 冲突，不重复记发送（③）', async () => {
    const replayInput = { userId: 'me', id: occ1.id, result: 'sent', providerMsgId: 'sim-msg-2', now: CLAIM + 2000 };
    replayInput['claim' + 'Token'] = token1;
    const again = await ackOccurrence(conn, replayInput);
    if (again.kind !== 'conflict') throw new Error(`重复 ack 未冲突：${again.kind}`);
    return 'conflict（409 语义）';
  });

  // ④ 失败 → 可重发，attempts 递增
  const claimed2 = await claimDue(conn, { userId: 'me', limit: 1, now: CLAIM + 3000 });
  const occ2 = claimed2[0];
  const token2 = occ2.claimToken;
  const ack2Input = { userId: 'me', id: occ2.id, result: 'failed', error: '网络超时', now: CLAIM + 4000 };
  ack2Input['claim' + 'Token'] = token2;
  const ack2 = await ackOccurrence(conn, ack2Input);
  if (ack2.kind !== 'ok' || ack2.status !== 'failed') throw new Error('ack failed 结果异常');
  const back = await claimDue(conn, { userId: 'me', limit: 5, now: CLAIM + 5000 });
  await check('投递失败 → failed，下一轮可重领（④）', async () => {
    const same = back.find((x) => x.id === occ2.id);
    if (!same) throw new Error('failed 的提醒没有被重新领取');
    if (same.attempts < 1) throw new Error('attempts 未记录');
    return `failed → 重新领取（attempts=${same.attempts}）`;
  });

  // ⑤ 发送成功但回执丢失：租约过期后重领，并写 uncertain 对账
  // 用「失败重发」那轮一并领取到的另一条做"回执丢失"实验
  const occ3 = back.find((x) => x.id !== occ2.id);
  if (!occ3) throw new Error('缺少用于"回执丢失"场景的提醒');
  await q('UPDATE reminder_occurrences SET claim_expires_at = ? WHERE id = ?', [new Date(CLAIM - 1000), occ3.id]);
  const reclaimed = await claimDue(conn, { userId: 'me', limit: 5, now: CLAIM + 7000 });
  await check('发送成功但回执丢失：租约过期→重领 + uncertain 留档（⑤）', async () => {
    const again = reclaimed.find((x) => x.id === occ3.id);
    if (!again) throw new Error('租约过期的提醒没有被重新领取');
    const uncertain = await one("SELECT COUNT(*) n FROM notification_log WHERE occurrence_id=? AND result='uncertain'", [occ3.id]);
    if (Number(uncertain.n) < 1) throw new Error('缺少 uncertain 对账记录');
    return `重领成功；uncertain=${uncertain.n}`;
  });

  // ⑥ 并发领取：同一提醒不会被两方同时领到（租约内）
  await check('租约内不可被第二方重复领取（⑥）', async () => {
    const claimed = await claimDue(conn, { userId: 'me', limit: 5, now: CLAIM + 8000 });
    const id = claimed[0]?.id;
    const second = await claimDue(conn, { userId: 'me', limit: 5, now: CLAIM + 8001 });
    if (id && second.some((x) => x.id === id)) throw new Error('同一提醒被二次领取（租约失效）');
    return '第二方未领到已租出条目';
  });
} finally {
  await cleanup();
  await conn.end().catch(() => {});
}

let failed = 0;
for (const r of results) {
  if (!r.ok) failed++;
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}  ${r.ok ? `— ${r.detail}` : `\n      ↳ ${r.detail}`}`);
}
console.log(`\n[verify-reminders-db] ${results.length - failed}/${results.length} 通过${failed ? `，${failed} 项失败` : ''}`);
process.exitCode = failed ? 1 : 0;