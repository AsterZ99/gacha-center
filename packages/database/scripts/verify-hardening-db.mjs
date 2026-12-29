// 审计修复的真库回归（隔离库专用）
//
//   GC_DEV_DB_NAME=gacha_center_probe ... node packages/database/scripts/verify-hardening-db.mjs
//
// 安全约束（复审要求）：
//   · 只在库名含 probe/test 的**隔离库**运行，拒绝在共享开发/生产库执行；
//   · 所有个人数据（进度/提醒/规则）都使用专用探针用户 probe-fix-user，不触碰 'me'；
//   · 探针数据以 probe-fix 前缀创建，结束自动清理。
import { randomBytes } from 'node:crypto';
import { openPool, closeDb } from '../src/connection.ts';
import {
  beginIdempotency, completeIdempotency, abortIdempotency, markIdempotencyUnknown, purgeExpiredIdempotency,
  createSubscription, renewSubscription, getSubscription, listRenewals,
  ensureDefaultRules, loadMaterializeInput, insertOccurrences, claimDue, ackOccurrence,
  upsertProgress, getProgress,
} from '../src/index.ts';
import { MariaDbSyncStore } from '../src/sync-store.ts';
import { materializeReminders, syncAll } from '@gacha-center/calendar-adapter';

const PROBE_USER = 'probe-fix-user';
const dbName = process.env.GC_DEV_DB_NAME ?? process.env.GC_EXPECTED_DB_NAME ?? '';
if (!/(^|[_-])(probe|test)([_-]|$)/i.test(dbName)) {
  console.error(`[verify-hardening-db] 拒绝运行：库名 "${dbName}" 不是隔离探针库。`);
  console.error('  需要 GC_DEV_DB_NAME 含 probe/test（例如 gacha_center_probe），或在临时 MariaDB 容器中执行。');
  process.exit(2);
}

const T = (iso) => Date.parse(iso);
const NOW = T('2026-11-24T10:00:00+08:00');
const results = [];
async function check(name, fn) {
  try { results.push({ name, ok: true, detail: await fn() }); }
  catch (e) { results.push({ name, ok: false, detail: e?.message ?? String(e) }); }
}

const db = await openPool('app', process.env, { connectionLimit: 6 });
// 守卫必须看**实际连接**的库名（DATABASE_URL 优先于 GC_DEV_DB_NAME；只看 env 可能误写共享库）。
const [dbInfo] = await db.query('SELECT DATABASE() AS db');
const actualDb = String(dbInfo[0]?.db ?? '');
const declaredDb = process.env.GC_EXPECTED_DB_NAME ?? process.env.GC_DEV_DB_NAME ?? '';
// 证据收紧：不能只查"像 probe"，实际连接库必须与声明的目标库**完全一致**（防 DATABASE_URL 指向别处）。
if (!/(^|[_-])(probe|test)([_-]|$)/i.test(actualDb) || actualDb !== declaredDb) {
  console.error(`[verify-hardening-db] 拒绝运行：实际库 "${actualDb}" ≠ 声明库 "${declaredDb}"（且必须含 probe/test）。`);
  await closeDb(db);
  process.exit(2);
}
const q = async (sql, p = []) => (await db.query(sql, p))[0];
const one = async (sql, p = []) => (await q(sql, p))[0];

async function cleanup() {
  // 只清理**探针用户**、且目标属于 probe-fix 区服的通知日志与提醒（不碰共享库其它数据）。
  await q(
    `DELETE FROM notification_log WHERE occurrence_id IN (
       SELECT id FROM reminder_occurrences
        WHERE user_id = ? AND (
          (target_type = 'event' AND target_id IN (SELECT id FROM events WHERE game_server_id='probe-fix'))
          OR (target_type = 'subscription' AND target_id IN (SELECT id FROM subscriptions WHERE game_server_id='probe-fix'))
        )
     )`,
    [PROBE_USER],
  );
  await q("DELETE FROM reminder_occurrences WHERE target_type='event' AND target_id IN (SELECT id FROM events WHERE game_server_id='probe-fix')");
  await q("DELETE FROM reminder_occurrences WHERE target_type='subscription' AND target_id IN (SELECT id FROM subscriptions WHERE game_server_id='probe-fix')");
  await q("DELETE FROM event_progress WHERE event_id IN (SELECT id FROM events WHERE game_server_id='probe-fix')");
  await q("DELETE FROM event_changes WHERE event_id IN (SELECT id FROM events WHERE game_server_id='probe-fix')");
  await q("DELETE FROM subscription_renewals WHERE subscription_id IN (SELECT id FROM subscriptions WHERE game_server_id='probe-fix')");
  await q("DELETE FROM subscriptions WHERE game_server_id='probe-fix'");
  await q("DELETE FROM events WHERE game_server_id='probe-fix'");
  await q("DELETE FROM source_health WHERE source_id IN (SELECT id FROM sources WHERE game_server_id='probe-fix')");
  await q("DELETE FROM sync_run_items WHERE game_server_id='probe-fix'");
  await q("DELETE FROM sources WHERE game_server_id='probe-fix'");
  await q("DELETE FROM reminder_rules WHERE user_id = ?", [PROBE_USER]);
  await q("DELETE FROM game_servers WHERE id='probe-fix'");
  await q("DELETE FROM games WHERE id='probe-fix-game'");
  await q("DELETE FROM idempotency_keys WHERE `key` LIKE 'probe-fix-%'");
}

async function materializeForProbe() {
  const input = await loadMaterializeInput(db, { userId: PROBE_USER, now: NOW });
  const probe = input.subscriptions.filter((s) => s.gameServerId === 'probe-fix');
  const candidates = materializeReminders({ ...input, subscriptions: probe, now: NOW });
  await insertOccurrences(db, PROBE_USER, candidates);
  return candidates;
}

try {
  await cleanup();
  await q("INSERT INTO games (id,name,is_builtin,sort_order,created_at,updated_at) VALUES ('probe-fix-game','探针修复',1,100,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))");
  await q("INSERT INTO game_servers (id,game_id,code,label,timezone,core_entry_id,is_default,enabled,created_at,updated_at) VALUES ('probe-fix','probe-fix-game','cn','国服','Asia/Shanghai','probe-fix',0,1,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))");
  await q("INSERT INTO sources (id,game_server_id,side,source_key,label,url,trust,is_active,created_at,updated_at) VALUES ('probe-fix-src','probe-fix','event','probe-fix:event','官网公告',NULL,'official',1,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))");
  await ensureDefaultRules(db, PROBE_USER);

  // ── ① 并发续费不得少记有效期 ──
  const sub = await createSubscription(db, {
    gameServerId: 'probe-fix', planName: '探针月卡', expiresOn: '2026-12-01', stackRule: 'extend_from_expiry',
  }, { userId: PROBE_USER });
  await Promise.all([
    renewSubscription(db, sub.id, { daysAdded: 30 }, { userId: PROBE_USER, now: NOW }),
    renewSubscription(db, sub.id, { daysAdded: 30 }, { userId: PROBE_USER, now: NOW }),
  ]);
  await check('并发续费两次各 30 天 → 到期日累计到 2027-01-30（不少记）', async () => {
    const after = await getSubscription(db, sub.id, { userId: PROBE_USER });
    const history = await listRenewals(db, sub.id);
    const chain = history.map((h) => `${h.expiresBefore}→${h.expiresAfter}`).sort();
    if (after?.expiresOn !== '2027-01-30') throw new Error(`到期日=${after?.expiresOn}（期望 2027-01-30）`);
    if (history.length !== 2) throw new Error(`历史条数=${history.length}（期望 2）`);
    if (new Set(history.map((h) => h.expiresAfter)).size !== 2) throw new Error(`两次续费写成了相同到期日：${chain.join(', ')}`);
    return `到期 ${after.expiresOn}；历史 ${chain.join(' / ')}`;
  });

  // ── ② 幂等：先占位后执行（并发只执行一次；冲突/复放） ──
  const key = `probe-fix-idem-${randomBytes(4).toString('hex')}`;
  const hash = 'h'.repeat(64);
  const [b1, b2] = await Promise.all([
    beginIdempotency(db, { key, requestHash: hash, now: NOW }),
    beginIdempotency(db, { key, requestHash: hash, now: NOW }),
  ]);
  await check('并发同键占位：一个 fresh、一个 in_progress（不会双执行）', async () => {
    const kinds = [b1.kind, b2.kind].sort();
    if (kinds.join(',') !== 'fresh,in_progress') throw new Error(`占位结果=${kinds.join(',')}`);
    if ((await beginIdempotency(db, { key, requestHash: 'x'.repeat(64), now: NOW })).kind !== 'conflict') {
      throw new Error('异 payload 未冲突');
    }
    await completeIdempotency(db, { key, statusCode: 200, responseJson: { ok: 1 }, now: NOW });
    const replay = await beginIdempotency(db, { key, requestHash: hash, now: NOW });
    if (replay.kind !== 'replay' || replay.record.statusCode !== 200) throw new Error(`复放异常：${replay.kind}`);
    await abortIdempotency(db, key).catch(() => {});
    return 'fresh/in_progress → complete → replay(200)';
  });

  // ── ③ 续费后新周期物化（stage_key 含周期，不与旧周期撞键） ──
  const sub2 = await createSubscription(db, {
    gameServerId: 'probe-fix', planName: '周期探针月卡', expiresOn: '2026-12-10', stackRule: 'extend_from_expiry',
    remindEnabled: true,
  }, { userId: PROBE_USER });
  const oldCandidates = await materializeForProbe();
  const oldKeys = oldCandidates.filter((c) => c.targetId === sub2.id).map((c) => c.stageKey).sort();
  await renewSubscription(db, sub2.id, { daysAdded: 30 }, { userId: PROBE_USER, now: NOW });
  const newCandidates = await materializeForProbe();
  const newKeys = newCandidates.filter((c) => c.targetId === sub2.id).map((c) => c.stageKey).sort();
  await check('续费后新周期物化 3 条（键不同、旧周期已作废）', async () => {
    if (oldKeys.length !== 3) throw new Error(`旧周期物化=${oldKeys.length}`);
    if (newKeys.length !== 3) throw new Error(`新周期物化=${newKeys.length}`);
    if (oldKeys.some((k) => newKeys.includes(k))) throw new Error('新旧周期 stage_key 相同');
    const skipped = await one("SELECT COUNT(*) n FROM reminder_occurrences WHERE target_type='subscription' AND target_id=? AND status='skipped'", [sub2.id]);
    if (Number(skipped.n) < 3) throw new Error(`旧周期未作废：skipped=${skipped.n}`);
    return `旧 ${oldKeys.join(',')} → 新 ${newKeys.join(',')}`;
  });

  // ── ④ 活动已完成 → 领取前复核，不进入 due ──
  const [evRes] = await db.query(
    `INSERT INTO events (game_server_id, kind, external_key, title, title_norm, ends_at, ends_confidence,
                         starts_at, starts_confidence, status, source_id, source_trust, content_hash, is_stale, needs_review,
                         first_seen_at, last_seen_at, updated_at)
     VALUES ('probe-fix','event',?,?,'已完成探针',?,'exact',NULL,'unknown','active','probe-fix-src','official',?,0,0,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`,
    [randomBytes(20).toString('hex'), '已完成探针活动', new Date(NOW + 2 * 86400_000), randomBytes(20).toString('hex')],
  );
  const evId = Number(evRes.insertId);
  await materializeForProbe();
  await q("UPDATE reminder_occurrences SET status='claimed', claim_token='probe-pre', claim_expires_at=DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 120 SECOND) WHERE target_type='event' AND target_id=? AND status='pending'", [evId]);
  await q("UPDATE reminder_occurrences SET status='pending', claim_token=NULL, claim_expires_at=NULL WHERE target_type='event' AND target_id=?", [evId]);
  await upsertProgress(db, { userId: PROBE_USER, eventId: evId, status: 'completed' });
  const dueAfterDone = await claimDue(db, { userId: PROBE_USER, limit: 50, now: NOW + 36 * 3600_000 });
  await check('活动标记完成 → 已生成提醒不再被领取，并落 skipped', async () => {
    if (dueAfterDone.some((x) => x.targetType === 'event' && x.targetId === evId)) throw new Error('完成后仍领到了该活动提醒');
    const skipped = await one("SELECT COUNT(*) n FROM reminder_occurrences WHERE target_type='event' AND target_id=? AND status='skipped' AND last_error='target_done_or_cancelled'", [evId]);
    if (Number(skipped.n) < 1) throw new Error('没有把失效提醒落为 skipped');
    return `skipped=${skipped.n}`;
  });

  // ── ⑤ 升级兼容：旧版 sub:<offset> 旧周期键不得与新键重复领取 ──
  const subL = await createSubscription(db, {
    gameServerId: 'probe-fix', planName: '旧键兼容探针', expiresOn: '2026-12-10', stackRule: 'extend_from_expiry',
    remindEnabled: true,
  }, { userId: PROBE_USER });
  // 预置旧版（升级前）行 + 新版周期键行，二者同卡同渠道同到期周期
  await q(
    `INSERT INTO reminder_occurrences (user_id, target_type, target_id, stage_key, channel, due_at, priority, status, created_at, updated_at)
     VALUES (?, 'subscription', ?, 'sub:1d', 'feishu', ?, 'important', 'pending', UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))`,
    [PROBE_USER, subL.id, new Date(NOW - 3600_000)],
  );
  await q(
    `INSERT INTO reminder_occurrences (user_id, target_type, target_id, stage_key, channel, due_at, priority, status, created_at, updated_at)
     VALUES (?, 'subscription', ?, 'sub:1d@2026-12-10', 'feishu', ?, 'important', 'pending', UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))`,
    [PROBE_USER, subL.id, new Date(NOW - 3600_000)],
  );
  const legacyClaim = await claimDue(db, { userId: PROBE_USER, limit: 10, now: NOW, channel: 'feishu' });
  await check('升级兼容：旧版 sub:1d 不被领取，领取时校验周期＝当前 expires_on', async () => {
    const gotLegacy = legacyClaim.filter((x) => x.targetType === 'subscription' && x.targetId === subL.id && !x.stageKey.includes('@'));
    if (gotLegacy.length) throw new Error('旧版无周期键仍可被领取');
    const gotNew = legacyClaim.filter((x) => x.targetType === 'subscription' && x.targetId === subL.id && x.stageKey === 'sub:1d@2026-12-10');
    if (gotNew.length !== 1) throw new Error(`新键应被领取 1 条，实际 ${gotNew.length}`);
    const legacy = await one("SELECT status, last_error FROM reminder_occurrences WHERE target_type='subscription' AND target_id=? AND stage_key='sub:1d'", [subL.id]);
    if (legacy?.status !== 'skipped' || legacy?.last_error !== 'legacy_stage_key_no_cycle') {
      throw new Error(`旧键未落 skipped：${JSON.stringify(legacy)}`);
    }
    return '旧键 skipped(legacy_stage_key_no_cycle)，仅新键可领取';
  });

  // ── ⑥ 续费不得丢失在途提醒的成功回执（ADR-007） ──
  const subA = await createSubscription(db, {
    gameServerId: 'probe-fix', planName: '在途回执探针', expiresOn: '2026-11-25', stackRule: 'extend_from_expiry',
    remindEnabled: true,
  }, { userId: PROBE_USER });
  await materializeForProbe();
  const claimed = await claimDue(db, { userId: PROBE_USER, limit: 50, now: NOW });
  const inFlight = claimed.find((x) => x.targetType === 'subscription' && x.targetId === subA.id);
  await check('续费后，在途提醒仍可 ack 成功（providerMsgId 落账）', async () => {
    if (!inFlight) throw new Error('未领取到在途提醒（时间窗构造失败）');
    const token = inFlight.claimToken;
    await renewSubscription(db, subA.id, { daysAdded: 30 }, { userId: PROBE_USER, now: NOW });
    const ack = await ackOccurrence(db, {
      userId: PROBE_USER, id: inFlight.id, claimToken: token, result: 'sent',
      providerMsgId: 'probe-msg-1', now: NOW + 1000,
    });
    if (ack.kind !== 'ok' || ack.status !== 'sent') throw new Error(`ack 结果=${JSON.stringify(ack)}（期望 ok/sent）`);
    const row = await one('SELECT status, sent_at FROM reminder_occurrences WHERE id=?', [inFlight.id]);
    if (row?.status !== 'sent' || !row?.sent_at) throw new Error(`回执未落账：${JSON.stringify(row)}`);
    const log = await one('SELECT provider_msg_id FROM notification_log WHERE occurrence_id=? ORDER BY id DESC LIMIT 1', [inFlight.id]);
    if (log?.provider_msg_id !== 'probe-msg-1') throw new Error('notification_log 未记录 provider_msg_id');
    return 'renew 后 ack=ok/sent，provider_msg_id=probe-msg-1 已记账';
  });

  // ── ⑦ 身份无法确认的新一期必须独立入库，不继承旧进度 ──
  const syncStore = new MariaDbSyncStore(db, dbName);
  const state = { endTs: NOW + 10 * 86400_000 };
  const engine = {
    async listGames() { return [{ id: 'probe-fix', name: '探针修复', source: '官方公告', eventSource: '官网公告' }]; },
    async refresh() {
      return {
        games: {
          'probe-fix': {
            gacha: [],
            events: [{ title: '「未定档」探针活动', startTs: null, endTs: state.endTs, tz: 'Asia/Shanghai', raw: '版本更新后 ~ 待定', category: '常规活动' }],
            gachaFail: null, eventFail: null,
          },
        },
      };
    },
  };
  const runSync = () => syncAll({ engine, store: syncStore, targetIds: ['probe-fix'], now: () => NOW, trigger: 'manual', log: () => {} });
  const firstRun = await runSync();
  const firstRows = await q("SELECT id, ends_at FROM events WHERE game_server_id='probe-fix' AND title='「未定档」探针活动'");
  await upsertProgress(db, { userId: PROBE_USER, eventId: Number(firstRows[0].id), status: 'completed' });
  state.endTs = NOW + 40 * 86400_000;                        // 30 天后的一期，开始时间仍未知
  const secondRun = await runSync();
  await check('开始未知、相隔 30 天的两期 → 独立两行；旧进度不继承', async () => {
    const rows = await q("SELECT id, needs_review, ends_at, is_stale FROM events WHERE game_server_id='probe-fix' AND title='「未定档」探针活动' ORDER BY id");
    if (rows.length !== 2) throw new Error(`行数=${rows.length}（期望 2，新一期独立入库）`);
    if (Number(rows[1].needs_review) !== 1) throw new Error('新一期应进待核对');
    if (rows[0].id === rows[1].id) throw new Error('新一期复用了旧 id');
    if (new Date(rows[0].ends_at).getTime() === new Date(rows[1].ends_at).getTime()) throw new Error('两期结束时间相同');
    const oldProgress = await getProgress(db, { userId: PROBE_USER, eventId: Number(rows[0].id) });
    const newProgress = await getProgress(db, { userId: PROBE_USER, eventId: Number(rows[1].id) });
    if (oldProgress?.status !== 'completed') throw new Error('旧期进度被覆盖/丢失');
    if (newProgress) throw new Error('新一期继承了旧期进度（必须为 null）');
    if (Number(rows[0].is_stale) !== 0) throw new Error('旧期被标 stale');
    if (secondRun.status !== 'ok') throw new Error(`第二轮 run status=${secondRun.status}`);
    return `ids=${rows.map((r) => r.id).join(',')}；旧进度保留、新期 progress=null；run=${firstRun.status}/${secondRun.status}`;
  });

  // ── ⑧ 同日两个不重叠窗口 → 两行（禁止日期桶冲突覆盖） ──
  const engine2 = {
    async listGames() { return [{ id: 'probe-fix', name: '探针修复', source: '官方公告', eventSource: '官网公告' }]; },
    async refresh() {
      return {
        games: {
          'probe-fix': {
            gacha: [],
            events: [{
              title: '「同日双窗口」探针活动',
              startTs: state2.startTs, endTs: state2.endTs,
              tz: 'Asia/Shanghai', raw: '同日两窗口', category: '常规活动',
            }],
            gachaFail: null, eventFail: null,
          },
        },
      };
    },
  };
  // 同一 UTC 日（12-01）的两个窗口：00–06Z / 12–18Z
  const state2 = { startTs: T('2026-12-01T08:00:00+08:00'), endTs: T('2026-12-01T14:00:00+08:00') };
  const runSync2 = () => syncAll({ engine: engine2, store: syncStore, targetIds: ['probe-fix'], now: () => NOW, trigger: 'manual', log: () => {} });
  await runSync2();
  state2.startTs = T('2026-12-01T20:00:00+08:00');
  state2.endTs = T('2026-12-02T02:00:00+08:00');
  const run2 = await runSync2();
  await check('同源同名、同日两个不重叠窗口 → 独立两行（不覆盖）', async () => {
    const rows = await q("SELECT id, external_key, starts_at, ends_at FROM events WHERE title='「同日双窗口」探针活动' ORDER BY id");
    if (rows.length !== 2) throw new Error(`行数=${rows.length}（期望 2）`);
    if (rows[0].external_key === rows[1].external_key) throw new Error('外部键相同（日期桶冲突）');
    if (run2.status !== 'ok') throw new Error(`run status=${run2.status}`);
    const utcDay = (v) => new Date(v).toISOString().slice(0, 10);
    if (utcDay(rows[0].starts_at) !== utcDay(rows[1].starts_at) || utcDay(rows[0].ends_at) !== utcDay(rows[1].ends_at)) {
      throw new Error('用例窗口未落在同一 UTC 日，证据不可信');
    }
    return `ids=${rows.map((r) => r.id).join(',')}，键不同，同一 UTC 日`;
  });

  // ── ⑨ 升级前已发送的旧版 sub:7d 不得导致同周期再次发送 ──
  const subS = await createSubscription(db, {
    gameServerId: 'probe-fix', planName: '已发送旧键探针', expiresOn: '2026-12-10', stackRule: 'extend_from_expiry',
    remindEnabled: true,
  }, { userId: PROBE_USER });
  const due7 = new Date(T('2026-12-03T09:00:00+08:00'));
  await q(
    `INSERT INTO reminder_occurrences (user_id, target_type, target_id, stage_key, channel, due_at, priority, status, sent_at, created_at, updated_at)
     VALUES (?, 'subscription', ?, 'sub:7d', 'feishu', ?, 'normal', 'sent', UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))`,
    [PROBE_USER, subS.id, due7],
  );
  await materializeForProbe();
  await check('已发送的旧版 sub:7d → 新周期键同阶段不再插入（防重复发送）', async () => {
    const row = await one("SELECT COUNT(*) n FROM reminder_occurrences WHERE target_type='subscription' AND target_id=? AND stage_key='sub:7d@2026-12-10'", [subS.id]);
    if (Number(row.n) !== 0) throw new Error('已发送旧键仍插入了新版行');
    const others = await one("SELECT COUNT(*) n FROM reminder_occurrences WHERE target_type='subscription' AND target_id=? AND stage_key LIKE 'sub:%@%'", [subS.id]);
    if (Number(others.n) < 2) throw new Error('其余阶段（1d/3d）应正常物化');
    return `7d 被抑制，1d/3d 已物化；sent 行保留`;
  });

  // ── ⑩ 暂时关闭提醒不永久作废；恢复后可领取 ──
  const subP = await createSubscription(db, {
    gameServerId: 'probe-fix', planName: '暂停恢复探针', expiresOn: '2026-11-25', stackRule: 'extend_from_expiry',
    remindEnabled: true,
  }, { userId: PROBE_USER });
  await materializeForProbe();
  await q("UPDATE subscriptions SET remind_enabled=0 WHERE id=?", [subP.id]);
  const whileOff = await claimDue(db, { userId: PROBE_USER, limit: 50, now: NOW });
  const offRow = await one("SELECT status, last_error FROM reminder_occurrences WHERE target_type='subscription' AND target_id=? AND stage_key LIKE 'sub:1d@%'", [subP.id]);
  await q("UPDATE subscriptions SET remind_enabled=1 WHERE id=?", [subP.id]);
  const afterOn = await claimDue(db, { userId: PROBE_USER, limit: 50, now: NOW });
  await check('关闭提醒期间不可领取但**不落 skipped**；重新打开后仍可领取', async () => {
    if (whileOff.some((x) => x.targetType === 'subscription' && x.targetId === subP.id)) throw new Error('关闭提醒期间仍被领取');
    if (offRow?.status !== 'pending') throw new Error(`关闭期间状态=${offRow?.status}（应为 pending 而非 skipped）`);
    const got = afterOn.filter((x) => x.targetType === 'subscription' && x.targetId === subP.id);
    if (got.length !== 1) throw new Error(`恢复后应能领取 1 条，实际 ${got.length}`);
    return '关闭期间 pending、恢复后领取成功';
  });

  // ── ⑪ 旧周期过期 claimed 租约独立结算（uncertain + 不阻塞积压） ──
  const subX = await createSubscription(db, {
    gameServerId: 'probe-fix', planName: '过期租约探针', expiresOn: '2026-12-10', stackRule: 'extend_from_expiry',
    remindEnabled: true,
  }, { userId: PROBE_USER });
  const [occX] = await db.query(
    `INSERT INTO reminder_occurrences (user_id, target_type, target_id, stage_key, channel, due_at, priority, status, claim_token, claimed_at, claim_expires_at, created_at, updated_at)
     VALUES (?, 'subscription', ?, 'sub:1d@2026-11-01', 'feishu', ?, 'important', 'claimed', 'probe-expired-token', ?, ?, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))`,
    [PROBE_USER, subX.id, new Date(NOW - 3600_000), new Date(NOW - 1800_000), new Date(NOW - 600_000)],
  );
  await ensureDefaultRules(db, PROBE_USER);
  await claimDue(db, { userId: PROBE_USER, limit: 5, now: NOW });
  await check('旧周期过期 claimed 租约 → uncertain 对账 + skipped（不长期占用 claimed 积压）', async () => {
    const row = await one('SELECT status, last_error FROM reminder_occurrences WHERE id=?', [Number(occX.insertId)]);
    if (row?.status !== 'skipped' || !String(row?.last_error ?? '').startsWith('claim_expired_')) {
      throw new Error(`未独立结算：${JSON.stringify(row)}`);
    }
    const log = await one("SELECT result FROM notification_log WHERE occurrence_id=? ORDER BY id DESC LIMIT 1", [Number(occX.insertId)]);
    if (log?.result !== 'uncertain') throw new Error('缺少 uncertain 对账记录');
    return `status=${row.status}/${row.last_error}，uncertain 已记录`;
  });

  // ── ⑫ 业务异常 → 幂等 unknown（保留占位，不自动重试执行） ──
  const unknownKey = `probe-fix-unknown-${randomBytes(4).toString('hex')}`;
  await beginIdempotency(db, { key: unknownKey, requestHash: hash, now: NOW });
  await markIdempotencyUnknown(db, { key: unknownKey, message: '模拟 INSERT 后回读失败', now: NOW });
  const unknownBegin = await beginIdempotency(db, { key: unknownKey, requestHash: hash, now: NOW });
  await check('业务提交状态不明 → 同 key 得到 unknown（禁止重复执行）', async () => {
    if (unknownBegin.kind !== 'unknown') throw new Error(`begin=${unknownBegin.kind}（期望 unknown）`);
    return 'status=-1/unknown，占位保留';
  });

  // ── ⑬ 连续改期后原窗口再次出现 → 不得回滚/旧行不得 stale ──
  const W1 = { start: T('2026-12-09T08:00:00+08:00'), end: T('2026-12-09T14:00:00+08:00') };   // 00–06Z
  const RESCHEDULE = [
    W1,
    { start: T('2026-12-09T13:00:00+08:00'), end: T('2026-12-09T20:00:00+08:00') },           // 05–12Z
    { start: T('2026-12-09T19:00:00+08:00'), end: T('2026-12-10T02:00:00+08:00') },           // 11–18Z
    W1,                                                                                       // 原窗口重现
  ];
  const state3 = { i: 0 };
  const engine3 = {
    async listGames() { return [{ id: 'probe-fix', name: '探针修复', source: '官方公告', eventSource: '官网公告' }]; },
    async refresh() {
      const w = RESCHEDULE[state3.i];
      return { games: { 'probe-fix': { gacha: [], events: [{ title: '「改期回归」探针活动', startTs: w.start, endTs: w.end, tz: 'Asia/Shanghai', raw: '连续改期', category: '常规活动' }], gachaFail: null, eventFail: null } } };
    },
  };
  const runStatuses = [];
  for (let i = 0; i < RESCHEDULE.length; i++) {
    state3.i = i;
    const r = await syncAll({ engine: engine3, store: syncStore, targetIds: ['probe-fix'], now: () => NOW, trigger: 'manual', log: () => {} });
    runStatuses.push(r.status);
  }
  await check('四轮改期（00–06→05–12→11–18→00–06）→ 全部 ok，原窗口重现不撞键回滚', async () => {
    if (runStatuses.some((st) => st !== 'ok')) throw new Error(`run status=${runStatuses.join(',')}`);
    const rows = await q("SELECT id, external_key, is_stale, starts_at FROM events WHERE title='「改期回归」探针活动' ORDER BY id");
    if (rows.length < 2) throw new Error(`行数=${rows.length}（原窗口重现应独立插入）`);
    if (rows.some((r) => Number(r.is_stale) === 1)) throw new Error('有行被标 stale（说明本轮失败）');
    if (new Set(rows.map((r) => r.external_key)).size !== rows.length) throw new Error('外部键重复');
    return `statuses=${runStatuses.join(',')}；rows=${rows.length}；无 stale`;
  });

  // ── ⑭ 旧周期 1d 已发送，续费 +2 天使新周期 3d 恰好同刻 → 不得误吞 ──
  const subD = await createSubscription(db, {
    gameServerId: 'probe-fix', planName: '跨档同刻探针', expiresOn: '2026-11-25', stackRule: 'extend_from_expiry', remindEnabled: true,
  }, { userId: PROBE_USER });
  await q(
    `INSERT INTO reminder_occurrences (user_id, target_type, target_id, stage_key, channel, due_at, priority, status, sent_at, created_at, updated_at)
     VALUES (?, 'subscription', ?, 'sub:1d', 'feishu', ?, 'important', 'sent', UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))`,
    [PROBE_USER, subD.id, new Date(T('2026-11-24T09:00:00+08:00'))],
  );
  await renewSubscription(db, subD.id, { daysAdded: 2 }, { userId: PROBE_USER, now: NOW });
  await materializeForProbe();
  await check('续费 +2 天后新周期 3d 与旧 1d 同刻 → 3d 必须插入（档位+周期参与去重）', async () => {
    const three = await one("SELECT COUNT(*) n FROM reminder_occurrences WHERE target_type='subscription' AND target_id=? AND stage_key='sub:3d@2026-11-27'", [subD.id]);
    if (Number(three.n) !== 1) throw new Error(`新周期 3d 条数=${three.n}（应为 1，未被旧 1d 误吞）`);
    const legacy = await one("SELECT status FROM reminder_occurrences WHERE target_type='subscription' AND target_id=? AND stage_key='sub:1d'", [subD.id]);
    if (legacy?.status !== 'sent') throw new Error('旧 1d 已发送行被改动');
    return '3d@2026-11-27 已插入；旧 1d(sent) 保留';
  });

  // ── ⑮ 断源恢复后按当前时间复核：已结束 → 不发；仍有效 → 可发 ──
  const insertEventRow = async (title, startsAt, endsAt, stale) => {
    const [r] = await db.query(
      `INSERT INTO events (game_server_id, kind, external_key, title, title_norm, starts_at, ends_at,
                           starts_confidence, ends_confidence, status, source_id, source_trust, content_hash, is_stale, needs_review,
                           first_seen_at, last_seen_at, updated_at)
       VALUES ('probe-fix','event',?,?,'', ?, ?,'exact','exact','active','probe-fix-src','official',?,?,0,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`,
      [randomBytes(20).toString('hex'), title, new Date(startsAt), new Date(endsAt), randomBytes(20).toString('hex'), stale ? 1 : 0],
    );
    return Number(r.insertId);
  };
  const insertOcc = async (eventId, stageKey, dueAt) => {
    const [r] = await db.query(
      `INSERT INTO reminder_occurrences (user_id, target_type, target_id, stage_key, channel, due_at, priority, status, created_at, updated_at)
       VALUES (?, 'event', ?, ?, 'feishu', ?, 'important', 'pending', UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))`,
      [PROBE_USER, eventId, stageKey, new Date(dueAt)],
    );
    return Number(r.insertId);
  };
  const endedEv = await insertEventRow('「断源恢复-已结束」探针', NOW - 5 * 3600_000, NOW - 1 * 3600_000, 1);
  const endedOcc = await insertOcc(endedEv, 'evt:end:6h', NOW - 7 * 3600_000);
  await q("UPDATE events SET is_stale=0 WHERE id=?", [endedEv]);
  const validEv = await insertEventRow('「断源恢复-仍有效」探针', NOW - 2 * 3600_000, NOW + 2 * 3600_000, 1);
  const validOcc = await insertOcc(validEv, 'evt:end:1h', NOW - 1 * 3600_000);
  await q("UPDATE events SET is_stale=0 WHERE id=?", [validEv]);
  const claimedAfterRecovery = await claimDue(db, { userId: PROBE_USER, limit: 50, now: NOW });
  await check('断源恢复后：已结束活动不补发结束提醒；仍有效活动可领取', async () => {
    if (claimedAfterRecovery.some((x) => x.targetType === 'event' && x.targetId === endedEv)) throw new Error('已结束活动仍被领取');
    const endedRow = await one('SELECT status, last_error FROM reminder_occurrences WHERE id=?', [endedOcc]);
    if (endedRow?.status !== 'skipped' || endedRow?.last_error !== 'event_already_ended') {
      throw new Error(`已结束提醒未按当前时间跳过：${JSON.stringify(endedRow)}`);
    }
    const validRow = await one('SELECT status FROM reminder_occurrences WHERE id=?', [validOcc]);
    if (validRow?.status !== 'claimed') throw new Error(`仍有效提醒应被领取，实际=${validRow?.status}`);
    return '已结束 → skipped(event_already_ended)；仍有效 → claimed';
  });

  // ── ⑯ 结果写入失败（模拟 complete 3 次失败 → server 标 unknown）后 24h 不得 fresh ──
  const unknownKey2 = `probe-fix-unknown-ttl-${randomBytes(4).toString('hex')}`;
  await beginIdempotency(db, { key: unknownKey2, requestHash: hash, now: NOW });
  await markIdempotencyUnknown(db, { key: unknownKey2, message: '模拟提交状态不明', now: NOW });
  const laterBegin = await beginIdempotency(db, { key: unknownKey2, requestHash: hash, now: NOW + 25 * 3600_000 });
  const purged = await purgeExpiredIdempotency(db, NOW + 25 * 3600_000);
  const still = await one('SELECT status_code FROM idempotency_keys WHERE `key`=?', [unknownKey2]);
  await check('unknown 占位 24h 后仍不得 fresh；purge 不自动清理（仅人工对账删 key）', async () => {
    if (laterBegin.kind !== 'unknown') throw new Error(`25h 后 begin=${laterBegin.kind}（期望 unknown）`);
    if (!still) throw new Error('purge 把 unknown 键删除了（应保留供对账）');
    if (Number(still.status_code) !== -1) throw new Error(`status_code=${still.status_code}`);
    return `25h 后 unknown，未清理（purge 本次清理 ${purged} 条其余过期键）`;
  });

  // ── ⑰ 七轮同源同名改期（含原窗口第二次重现） → 全部 ok、不 stale ──
  const day = T('2026-12-15T00:00:00+08:00');
  const HOUR = 3600_000;
  const WIN7 = [
    { s: day + 8 * HOUR, e: day + 14 * HOUR },                       // 00–06Z
    { s: day + 13 * HOUR, e: day + 19 * HOUR },                      // 05–11Z
    { s: day + 18 * HOUR, e: day + 24 * HOUR },                      // 10–16Z
    { s: day + 23 * HOUR, e: day + 29 * HOUR },                      // 15–21Z
    { s: day + 28 * HOUR, e: day + 34 * HOUR },                      // 20–次日02Z
    { s: day + 33 * HOUR, e: day + 39 * HOUR },                      // 01–07Z（次日）
    { s: day + 8 * HOUR, e: day + 14 * HOUR },                       // 原窗口第二次出现
  ];
  const state7 = { i: 0 };
  const engine7 = {
    async listGames() { return [{ id: 'probe-fix', name: '探针修复', source: '官方公告', eventSource: '官网公告' }]; },
    async refresh() {
      const w = WIN7[state7.i];
      return { games: { 'probe-fix': { gacha: [], events: [{ title: '「七轮改期」探针活动', startTs: w.s, endTs: w.e, tz: 'Asia/Shanghai', raw: '七轮改期', category: '常规活动' }], gachaFail: null, eventFail: null } } };
    },
  };
  const statuses7 = [];
  for (let i = 0; i < WIN7.length; i++) {
    state7.i = i;
    const r = await syncAll({ engine: engine7, store: syncStore, targetIds: ['probe-fix'], now: () => NOW, trigger: 'manual', log: () => {} });
    statuses7.push(r.status);
  }
  await check('七轮改期：原窗口第二次重现也不得使同步 partial / 旧行 stale', async () => {
    if (statuses7.some((st) => st !== 'ok')) throw new Error(`run statuses=${statuses7.join(',')}`);
    const rows = await q("SELECT id, external_key, is_stale FROM events WHERE title='「七轮改期」探针活动'");
    if (rows.length < 2) throw new Error(`行数=${rows.length}`);
    if (rows.some((r) => Number(r.is_stale) === 1)) throw new Error('有行被标 stale');
    if (new Set(rows.map((r) => r.external_key)).size !== rows.length) throw new Error('外部键重复');
    return `statuses=${statuses7.join(',')}；rows=${rows.length}；无 stale`;
  });

  // ── ⑱ 原键+备用键均被历史行占用 → 仍能插入并本轮 ok ──
  const { fallbackKeyOf } = await import('@gacha-center/calendar-adapter');
  const W18 = { s: T('2026-12-20T08:00:00+08:00'), e: T('2026-12-20T14:00:00+08:00') };
  const base18 = fallbackKeyOf({ gameServerId: 'probe-fix', kind: 'event', title: '「键占用」探针活动', startsAt: W18.s, endsAt: W18.e, sourceKey: 'probe-fix:event' });
  const mkRow18 = async (key, s, e) => {
    const [r] = await db.query(
      `INSERT INTO events (game_server_id, kind, external_key, title, title_norm, starts_at, ends_at,
                           starts_confidence, ends_confidence, status, source_id, source_trust, content_hash, is_stale, needs_review,
                           first_seen_at, last_seen_at, updated_at)
       VALUES ('probe-fix','event',?, '「键占用」探针活动','「键占用」探针活动', ?, ?,'exact','exact','scheduled','probe-fix-src','official',?,0,0,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`,
      [key, new Date(s), new Date(e), randomBytes(20).toString('hex')],
    );
    return Number(r.insertId);
  };
  await mkRow18(base18, W18.s + 5 * 86400_000, W18.e + 5 * 86400_000);
  await mkRow18(`alt-${randomBytes(10).toString('hex')}`, W18.s + 9 * 86400_000, W18.e + 9 * 86400_000);
  const engine18 = {
    async listGames() { return [{ id: 'probe-fix', name: '探针修复', source: '官方公告', eventSource: '官网公告' }]; },
    async refresh() {
      return { games: { 'probe-fix': { gacha: [], events: [{ title: '「键占用」探针活动', startTs: W18.s, endTs: W18.e, tz: 'Asia/Shanghai', raw: '键占用', category: '常规活动' }], gachaFail: null, eventFail: null } } };
    },
  };
  const run18 = await syncAll({ engine: engine18, store: syncStore, targetIds: ['probe-fix'], now: () => NOW, trigger: 'manual', log: () => {} });
  await check('原键与备用键均被历史行占用 → 唯一键插入成功，本轮 ok', async () => {
    if (run18.status !== 'ok') throw new Error(`run status=${run18.status}`);
    const rows = await q("SELECT id, external_key FROM events WHERE title='「键占用」探针活动'");
    if (rows.length !== 3) throw new Error(`行数=${rows.length}（期望 3：历史两行 + 新行）`);
    return `3 行、外部键唯一、run=ok`;
  });

  // ── ⑲ 领取后推进至补发窗口关闭 → 租约必须结算（uncertain），不能卡 claimed ──
  const evExp = await insertEventRow('「补发窗口关闭」探针', NOW - 3 * HOUR, NOW + 2 * HOUR, 0);
  const occExp = await insertOcc(evExp, 'evt:end:1h', NOW - HOUR);
  const claimedNow = await claimDue(db, { userId: PROBE_USER, limit: 50, now: NOW });
  const gotExp = claimedNow.find((x) => x.targetType === 'event' && x.targetId === evExp);
  const laterClaim = await claimDue(db, { userId: PROBE_USER, limit: 50, now: NOW + 7 * HOUR });
  await check('领取后推进 7h（超出补发窗口）→ 租约结算 skipped + uncertain，claimed 积压归零', async () => {
    if (!gotExp) throw new Error('初始领取失败（用例构造问题）');
    const row = await one('SELECT status, last_error FROM reminder_occurrences WHERE id=?', [occExp]);
    if (row?.status === 'claimed') throw new Error('租约仍卡在 claimed');
    if (row?.status !== 'skipped' || !String(row?.last_error ?? '').startsWith('claim_expired_')) {
      throw new Error(`结算结果异常：${JSON.stringify(row)}`);
    }
    const log = await one("SELECT COUNT(*) n FROM notification_log WHERE occurrence_id=? AND result='uncertain'", [occExp]);
    if (Number(log.n) < 1) throw new Error('缺少 uncertain 对账记录');
    if (laterClaim.some((x) => x.targetId === evExp)) throw new Error('已过补发窗口仍被重新领取');
    const backlog = await one("SELECT COUNT(*) n FROM reminder_occurrences WHERE user_id=? AND target_type='event' AND target_id=? AND status='claimed'", [PROBE_USER, evExp]);
    if (Number(backlog.n) !== 0) throw new Error(`claimed 积压=${backlog.n}`);
    return `status=${row.status}/${row.last_error}，uncertain=1，claimed=0`;
  });

  // ── ⑳ 已完成记录：24h 内复放/冲突；满 24h 后按契约失效（同/异 payload 均可新执行） ──
  const doneKey = `probe-fix-done-${randomBytes(4).toString('hex')}`;
  await beginIdempotency(db, { key: doneKey, requestHash: hash, now: NOW });
  await completeIdempotency(db, { key: doneKey, statusCode: 201, responseJson: { id: 42 }, now: NOW });
  const at23Replay = await beginIdempotency(db, { key: doneKey, requestHash: hash, now: NOW + 23 * 3600_000 });
  const at23Conflict = await beginIdempotency(db, { key: doneKey, requestHash: 'x'.repeat(64), now: NOW + 23 * 3600_000 });
  const at25Same = await beginIdempotency(db, { key: doneKey, requestHash: hash, now: NOW + 25 * 3600_000 });
  const doneKey2 = `probe-fix-done2-${randomBytes(4).toString('hex')}`;
  await beginIdempotency(db, { key: doneKey2, requestHash: hash, now: NOW });
  await completeIdempotency(db, { key: doneKey2, statusCode: 201, responseJson: { id: 43 }, now: NOW });
  const at25Other = await beginIdempotency(db, { key: doneKey2, requestHash: 'y'.repeat(64), now: NOW + 25 * 3600_000 });
  await check('已完成记录：24h 内 replay(同)/conflict(异)；满 24h 后失效为 fresh（同/异 payload）', async () => {
    if (at23Replay.kind !== 'replay' || at23Replay.record.statusCode !== 201) throw new Error(`23h 同 payload=${at23Replay.kind}`);
    if (at23Conflict.kind !== 'conflict') throw new Error(`23h 异 payload=${at23Conflict.kind}`);
    if (at25Same.kind !== 'fresh') throw new Error(`25h 同 payload=${at25Same.kind}（应失效为 fresh）`);
    if (at25Other.kind !== 'fresh') throw new Error(`25h 异 payload=${at25Other.kind}（应失效为 fresh）`);
    return '23h replay/conflict；25h fresh';
  });

  // ── ㉑ status=0（结果与 unknown 均写不回）→ 25h 后不得 fresh；purge 不清理 ──
  const stuckKey = `probe-fix-stuck-${randomBytes(4).toString('hex')}`;
  await beginIdempotency(db, { key: stuckKey, requestHash: hash, now: NOW });   // 只占位，模拟 complete/unknown 均失败
  const stuckLater = await beginIdempotency(db, { key: stuckKey, requestHash: hash, now: NOW + 25 * 3600_000 });
  const stuckConflict = await beginIdempotency(db, { key: stuckKey, requestHash: 'z'.repeat(64), now: NOW + 25 * 3600_000 });
  await purgeExpiredIdempotency(db, NOW + 25 * 3600_000);
  const stuckRow = await one('SELECT status_code FROM idempotency_keys WHERE `key`=?', [stuckKey]);
  await check('status=0 占位（结果/unknown 都写不回）25h 后不得 fresh/不得重执行；purge 不清理', async () => {
    if (stuckLater.kind !== 'unknown') throw new Error(`25h 后 begin=${stuckLater.kind}（期望 unknown，不得 fresh）`);
    if (stuckConflict.kind !== 'unknown') throw new Error(`25h 异 payload=${stuckConflict.kind}（不得因 hash 不同放行）`);
    if (!stuckRow || Number(stuckRow.status_code) !== 0) throw new Error('purge 删除了 status=0 占位');
    return '25h 后 unknown；占位保留（status=0）';
  });

  // ── ㉒ purge 只清理已完成过期记录 ──
  const purgeKey = `probe-fix-purge-${randomBytes(4).toString('hex')}`;
  await beginIdempotency(db, { key: purgeKey, requestHash: hash, now: NOW });
  await completeIdempotency(db, { key: purgeKey, statusCode: 200, responseJson: { ok: true }, now: NOW });
  await purgeExpiredIdempotency(db, NOW + 25 * 3600_000);
  const purgeGone = await one('SELECT 1 AS x FROM idempotency_keys WHERE `key`=?', [purgeKey]);
  const unknownStill = await one('SELECT 1 AS x FROM idempotency_keys WHERE `key`=?', [unknownKey2]);
  await check('purge：清理已完成过期记录，但保留 unknown 与 status=0', async () => {
    if (purgeGone) throw new Error('已完成过期记录未被 purge');
    if (!unknownStill) throw new Error('purge 删除了 unknown 记录');
    if (!stuckRow) throw new Error('status=0 记录丢失');
    return 'completed 过期已清理；unknown/status=0 保留';
  });

  // ── ㉓ 三请求交错：A 占位→释放，B/C 并发 begin → 恰好一个 fresh，库中仅 1 条占位 ──
  const raceKey = `probe-fix-race-${randomBytes(4).toString('hex')}`;
  const a = await beginIdempotency(db, { key: raceKey, requestHash: hash, now: NOW });
  await abortIdempotency(db, raceKey);
  const [b, c] = await Promise.all([
    beginIdempotency(db, { key: raceKey, requestHash: hash, now: NOW }),
    beginIdempotency(db, { key: raceKey, requestHash: hash, now: NOW }),
  ]);
  const raceRows = await one('SELECT COUNT(*) n FROM idempotency_keys WHERE `key`=?', [raceKey]);
  const d = await beginIdempotency(db, { key: raceKey, requestHash: hash, now: NOW });
  await check('A 释放后 B/C 并发：恰好一个 fresh、另一个 in_progress；仅 1 条占位（复审 6）', async () => {
    if (a.kind !== 'fresh') throw new Error(`A=${a.kind}`);
    const fresh = [b, c].filter((x) => x.kind === 'fresh').length;
    const other = [b, c].filter((x) => x.kind === 'in_progress').length;
    if (fresh !== 1 || other !== 1) throw new Error(`B/C fresh=${fresh}, in_progress=${other}（期望各 1）`);
    if (Number(raceRows.n) !== 1) throw new Error(`占位行数=${raceRows.n}（期望 1）`);
    if (d.kind !== 'in_progress') throw new Error(`后续 D=${d.kind}（期望 in_progress）`);
    return 'B/C 恰好一个 fresh；占位行=1；D=in_progress';
  });
} finally {
  await cleanup().catch(() => {});
  await closeDb(db);
}

let failed = 0;
for (const r of results) {
  if (!r.ok) failed++;
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}  ${r.ok ? `— ${r.detail}` : `\n      ↳ ${r.detail}`}`);
}
console.log(`\n[verify-hardening-db] ${results.length - failed}/${results.length} 通过${failed ? `，${failed} 项失败` : ''}（隔离库：${dbName}，用户：${PROBE_USER}）`);
process.exitCode = failed ? 1 : 0;