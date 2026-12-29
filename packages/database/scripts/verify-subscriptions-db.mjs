// 真库验收（M2-B / ADR-009）：月卡续费单事务语义。
//
// 用**独立探针区服** probe-sub（游戏 probe-sub-game，均唯一）跑一遍：
//   建月卡 expires_on=2026-12-01（extend_from_expiry）
//   → 插入该订阅的一条 pending 提醒 + 一条已发（sent）提醒
//   → 续费 30 天：到期日 2026-12-31、台账 1 行、pending 作废 skipped/superseded_by_renewal、
//      已发历史保留
//   → 再续 30 天：到期日 2027-01-30、台账 2 行
// 结束后按 FK 顺序清理探针数据；任何断言失败 → 非零退出。
//
// 用法（凭据只从环境注入，ADR-015）：
//   set -a; . "$HOME/.config/gacha-center/dev-db.env"; set +a
//   node packages/database/scripts/verify-subscriptions-db.mjs
//
// 只打印状态，不打印主机/账号/密码。
import { openConnection } from '../src/connection.ts';
import {
  createSubscription, getSubscription, listRenewals, listSubscriptions, patchSubscription,
  renewSubscription,
} from '../src/repositories/subscriptions.ts';

const SERVER = 'probe-sub';
const GAME = 'probe-sub-game';
const NOW = Date.parse('2026-11-23T10:00:00+08:00');

const results = [];
async function check(name, fn) {
  try {
    results.push({ name, ok: true, detail: await fn() });
  } catch (e) {
    results.push({ name, ok: false, detail: e?.message ?? String(e) });
  }
}

const conn = await openConnection('app');
const q = async (sql, params = []) => (await conn.query(sql, params))[0];
const one = async (sql, params = []) => (await q(sql, params))[0];
const placeholders = (n) => Array.from({ length: n }, () => '?').join(',');

const state = { subId: null, pendingOccId: null, sentOccId: null };

function assertEqual(actual, expected, label) {
  if (actual !== expected) throw new Error(`${label}：期望 ${expected}，实际 ${actual}`);
}

/** 按 FK 依赖顺序清理探针数据（可重复执行）。 */
async function cleanupProbe() {
  const subs = await q('SELECT id FROM subscriptions WHERE game_server_id = ?', [SERVER]);
  const ids = subs.map((r) => Number(r.id));
  if (ids.length) {
    const ph = placeholders(ids.length);
    await q(
      `DELETE FROM notification_log
        WHERE occurrence_id IN (
          SELECT id FROM reminder_occurrences WHERE target_type = 'subscription' AND target_id IN (${ph})
        )`,
      ids,
    );
    await q(`DELETE FROM reminder_occurrences WHERE target_type = 'subscription' AND target_id IN (${ph})`, ids);
    await q(`DELETE FROM subscription_renewals WHERE subscription_id IN (${ph})`, ids);
    await q(`DELETE FROM subscriptions WHERE id IN (${ph})`, ids);
  }
  await q('DELETE FROM sources WHERE game_server_id = ?', [SERVER]);
  await q('DELETE FROM game_servers WHERE id = ?', [SERVER]);
  await q('DELETE FROM games WHERE id = ?', [GAME]);
}

try {
  await cleanupProbe();

  // ── ① 探针游戏 / 区服（IANA 时区 Asia/Shanghai） ──
  await check('探针游戏 + 区服已建立', async () => {
    await q(
      "INSERT INTO games (id, name, created_at, updated_at) VALUES (?, 'Probe Subscriptions', UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))",
      [GAME],
    );
    await q(
      `INSERT INTO game_servers (id, game_id, code, label, timezone, created_at, updated_at)
       VALUES (?, ?, 'probe', '探针区服', 'Asia/Shanghai', UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))`,
      [SERVER, GAME],
    );
    const row = await one('SELECT id, timezone FROM game_servers WHERE id = ?', [SERVER]);
    assertEqual(row?.timezone, 'Asia/Shanghai', '区服时区');
    return `server=${SERVER} tz=Asia/Shanghai`;
  });

  // ── ② 建月卡：到期日 2026-12-01，规则 extend_from_expiry ──
  await check('创建月卡（expires_on=2026-12-01，extend_from_expiry）', async () => {
    const row = await createSubscription(conn, {
      gameServerId: SERVER,
      planName: '探针月卡',
      planType: 'monthly_card',
      accountLabel: '探针主号',
      startsOn: '2026-11-02',
      expiresOn: '2026-12-01',
      stackRule: 'extend_from_expiry',
      remindEnabled: true,
      remindDaysBefore: [7, 3, 1],
      channels: ['feishu'],
      note: 'verify-subscriptions-db',
    });
    state.subId = row.id;
    assertEqual(row.expiresOn, '2026-12-01', 'expiresOn');
    assertEqual(row.timezone, 'Asia/Shanghai', 'JOIN 区服 timezone');
    assertEqual(row.planType, 'monthly_card', 'planType 默认');
    assertEqual(row.stackRule, 'extend_from_expiry', 'stackRule');
    assertEqual(row.status, 'active', 'status 默认');
    assertEqual(row.remindEnabled, true, 'remindEnabled 默认');
    assertEqual(row.channels?.join(','), 'feishu', 'channels JSON');
    return `id=${row.id} timezone=${row.timezone}`;
  });

  // ── ③ 插入旧周期提醒：1 条 pending + 1 条已发（sent），用于验证作废/保留 ──
  await check('插入旧周期 pending 与已发（sent）提醒', async () => {
    if (state.subId == null) throw new Error('前置步骤失败：没有订阅 id');
    const [pending] = await conn.query(
      `INSERT INTO reminder_occurrences
         (user_id, target_type, target_id, stage_key, channel, due_at, priority, status, created_at, updated_at)
       VALUES ('me', 'subscription', ?, 'sub:7d', 'feishu', '2026-11-24 00:00:00', 'normal', 'pending', UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))`,
      [state.subId],
    );
    state.pendingOccId = Number(pending.insertId);
    const [sent] = await conn.query(
      `INSERT INTO reminder_occurrences
         (user_id, target_type, target_id, stage_key, channel, due_at, priority, status, sent_at, created_at, updated_at)
       VALUES ('me', 'subscription', ?, 'sub:1d', 'feishu', '2026-11-24 00:00:00', 'normal', 'sent', UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))`,
      [state.subId],
    );
    state.sentOccId = Number(sent.insertId);
    const rows = await q(
      "SELECT id, status FROM reminder_occurrences WHERE target_type = 'subscription' AND target_id = ? ORDER BY id",
      [state.subId],
    );
    assertEqual(rows.length, 2, '旧周期提醒行数');
    return `pending=${state.pendingOccId} sent=${state.sentOccId}`;
  });

  // ── ④ 续费 30 天：2026-12-01 → 2026-12-31 ──
  await check('续费 30 天：expires_on=2026-12-31，台账 1 行', async () => {
    if (state.subId == null) throw new Error('前置步骤失败：没有订阅 id');
    const result = await renewSubscription(
      conn,
      state.subId,
      { daysAdded: 30, renewedOn: '2026-11-23', note: '续费一' },
      { userId: 'me', now: NOW },
    );
    if (!result) throw new Error('续费返回 null（订阅不存在？）');
    assertEqual(result.renewal.daysAdded, 30, 'daysAdded');
    assertEqual(result.renewal.expiresBefore, '2026-12-01', 'expiresBefore');
    assertEqual(result.renewal.expiresAfter, '2026-12-31', 'expiresAfter');
    assertEqual(result.renewal.renewedOn, '2026-11-23', 'renewedOn');
    assertEqual(result.renewal.source, 'manual', 'source 默认');
    assertEqual(result.subscription.expiresOn, '2026-12-31', '续费后 subscription.expiresOn');

    const dbRow = await one(
      "SELECT DATE_FORMAT(expires_on, '%Y-%m-%d') AS expires_on, status FROM subscriptions WHERE id = ?",
      [state.subId],
    );
    assertEqual(dbRow.expires_on, '2026-12-31', '库里 expires_on');
    assertEqual(dbRow.status, 'active', '库里 status');
    const renewals = await listRenewals(conn, state.subId);
    assertEqual(renewals.length, 1, '台账行数');
    assertEqual(renewals[0].expiresAfter, '2026-12-31', '最近一条台账 expiresAfter');
    return `2026-12-01 → 2026-12-31（history=1）`;
  });

  // ── ⑤ 旧周期未发提醒被作废；已发历史保留（ADR-007/009） ──
  await check('旧 pending = skipped/superseded_by_renewal；已发 sent 保留', async () => {
    const pending = await one('SELECT status, last_error, sent_at FROM reminder_occurrences WHERE id = ?', [state.pendingOccId]);
    assertEqual(pending?.status, 'skipped', 'pending 旧提醒 status');
    assertEqual(pending?.last_error, 'superseded_by_renewal', 'pending 旧提醒 last_error');
    assertEqual(pending?.sent_at, null, 'pending 旧提醒 sent_at');
    const sent = await one('SELECT status, sent_at FROM reminder_occurrences WHERE id = ?', [state.sentOccId]);
    assertEqual(sent?.status, 'sent', '已发历史 status');
    if (sent?.sent_at == null) throw new Error('已发历史 sent_at 被清空');
    return 'pending→skipped(理由落台账)，sent 原状';
  });

  // ── ⑥ 再续 30 天：2026-12-31 → 2027-01-30，台账 2 行（按续费日倒序） ──
  await check('再续 30 天：expires_on=2027-01-30，台账 2 行倒序', async () => {
    const result = await renewSubscription(
      conn,
      state.subId,
      { daysAdded: 30, renewedOn: '2026-11-24', note: '续费二' },
      { userId: 'me', now: NOW },
    );
    if (!result) throw new Error('第二次续费返回 null');
    assertEqual(result.subscription.expiresOn, '2027-01-30', '第二次续费后 expiresOn');
    assertEqual(result.renewal.expiresBefore, '2026-12-31', '第二次 expiresBefore');
    assertEqual(result.renewal.expiresAfter, '2027-01-30', '第二次 expiresAfter');

    const row = await one("SELECT DATE_FORMAT(expires_on, '%Y-%m-%d') AS expires_on FROM subscriptions WHERE id = ?", [state.subId]);
    assertEqual(row.expires_on, '2027-01-30', '库里第二次 expires_on');
    const renewals = await listRenewals(conn, state.subId);
    assertEqual(renewals.length, 2, '台账行数');
    assertEqual(renewals[0].renewedOn, '2026-11-24', '台账 DESC 第一条');
    assertEqual(renewals[1].renewedOn, '2026-11-23', '台账 DESC 第二条');
    return '2026-12-31 → 2027-01-30（history=2）';
  });

  // ── ⑦ 列表可见 + 不存在 → null（用户隔离语义） ──
  await check('listSubscriptions 含探针月卡；getSubscription 不存在 → null', async () => {
    const rows = await listSubscriptions(conn, { userId: 'me' });
    const probe = rows.find((r) => r.id === state.subId);
    if (!probe) throw new Error('列表里找不到探针月卡');
    assertEqual(probe.timezone, 'Asia/Shanghai', '列表 JOIN timezone');
    if ((await getSubscription(conn, 999999999, { userId: 'me' })) !== null) {
      throw new Error('不存在的 id 应返回 null');
    }
    return `列表 ${rows.length} 行，探针 id=${state.subId}`;
  });

  // ── ⑧ stackRule 矩阵 + 默认值（daysAdded=30 / renewedOn=区服今天） + 已过期从原到期日顺延 ──
  await check('stackRule 矩阵：stack≡extend_from_expiry，today/reset 以续费日为基准', async () => {
    const make = (stackRule, expiresOn = '2026-12-01') => createSubscription(conn, {
      gameServerId: SERVER, planName: `规则-${stackRule}`, expiresOn, stackRule,
    });
    const renew = async (row, input = {}) => {
      const result = await renewSubscription(
        conn, row.id, { daysAdded: 30, renewedOn: '2026-11-23', ...input }, { userId: 'me', now: NOW },
      );
      if (!result) throw new Error('矩阵续费返回 null');
      return result;
    };
    const stack = (await renew(await make('stack'))).subscription.expiresOn;
    const fromExpiry = (await renew(await make('extend_from_expiry'))).subscription.expiresOn;
    const fromToday = (await renew(await make('extend_from_today'))).subscription.expiresOn;
    const reset = (await renew(await make('reset'))).subscription.expiresOn;
    assertEqual(stack, '2026-12-31', 'stack');
    assertEqual(fromExpiry, '2026-12-31', 'extend_from_expiry');
    assertEqual(fromToday, '2026-12-23', 'extend_from_today');
    assertEqual(reset, '2026-12-23', 'reset');

    // 缺省 daysAdded=30 + renewedOn=区服今天（NOW = 2026-11-23T10:00+08:00）
    const defaults = await renew(await make('extend_from_expiry'), { daysAdded: undefined, renewedOn: undefined });
    assertEqual(defaults.renewal.daysAdded, 30, '缺省 daysAdded');
    assertEqual(defaults.renewal.renewedOn, '2026-11-23', '缺省 renewedOn = Asia/Shanghai 今天');
    assertEqual(defaults.subscription.expiresOn, '2026-12-31', '缺省续费后 expiresOn');

    // 已过期也从**原到期日**顺延（不跳到今天）
    const expired = await renew(await make('extend_from_expiry', '2026-10-01'));
    assertEqual(expired.subscription.expiresOn, '2026-10-31', '已过期从原到期日顺延');
    return 'stack=12-31 / expiry=12-31 / today=12-23 / reset=12-23；缺省 30 天+区服今天；过期 10-01→10-31';
  });

  // ── ⑨ PATCH 只改给定字段（真实 JSON 列往返） ──
  await check('patchSubscription 只改给定字段，JSON 列真实往返', async () => {
    const row = await createSubscription(conn, {
      gameServerId: SERVER, planName: '待修改月卡', startsOn: '2026-11-02', expiresOn: '2026-12-01',
      stackRule: 'extend_from_expiry', remindDaysBefore: [7, 3, 1], channels: ['feishu'],
    });
    const patched = await patchSubscription(conn, row.id, {
      expiresOn: '2026-12-02',
      remindEnabled: false,
      remindDaysBefore: [3, 1],
      channels: ['webpush'],
      note: '只改这些',
      status: 'paused',
    }, { userId: 'me' });
    if (!patched) throw new Error('patch 返回 null（行不存在？）');
    assertEqual(patched.expiresOn, '2026-12-02', 'expiresOn 已改');
    assertEqual(patched.remindEnabled, false, 'remindEnabled 已改');
    assertEqual(patched.remindDaysBefore?.join(','), '3,1', 'remindDaysBefore JSON 往返');
    assertEqual(patched.channels?.join(','), 'webpush', 'channels JSON 往返');
    assertEqual(patched.note, '只改这些', 'note 已改');
    assertEqual(patched.status, 'paused', 'status 已改');
    assertEqual(patched.planName, '待修改月卡', '未给定字段 planName 保持原值');
    assertEqual(patched.startsOn, '2026-11-02', '未给定字段 startsOn 保持原值');
    assertEqual(patched.stackRule, 'extend_from_expiry', '未给定字段 stackRule 保持原值');
    if ((await patchSubscription(conn, 999999999, { note: 'x' }, { userId: 'me' })) !== null) {
      throw new Error('patch 不存在的订阅应返回 null');
    }
    return 'expiresOn/remindEnabled/remindDaysBefore/channels/note/status 已改，其余保持';
  });
} catch (e) {
  results.push({ name: '未预期异常（脚本中止）', ok: false, detail: e?.message ?? String(e) });
} finally {
  try {
    await cleanupProbe();
    await check('探针数据已清理（0 残留）', async () => {
      const subs = await one('SELECT COUNT(*) AS n FROM subscriptions WHERE game_server_id = ?', [SERVER]);
      const servers = await one('SELECT COUNT(*) AS n FROM game_servers WHERE id = ?', [SERVER]);
      const games = await one('SELECT COUNT(*) AS n FROM games WHERE id = ?', [GAME]);
      assertEqual(Number(subs.n), 0, 'subscriptions 残留');
      assertEqual(Number(servers.n), 0, 'game_servers 残留');
      assertEqual(Number(games.n), 0, 'games 残留');
      if (state.subId != null) {
        const occ = await one(
          "SELECT COUNT(*) AS n FROM reminder_occurrences WHERE target_type = 'subscription' AND target_id = ?",
          [state.subId],
        );
        const ren = await one('SELECT COUNT(*) AS n FROM subscription_renewals WHERE subscription_id = ?', [state.subId]);
        assertEqual(Number(occ.n), 0, 'reminder_occurrences 残留');
        assertEqual(Number(ren.n), 0, 'subscription_renewals 残留');
      }
      return 'subscriptions / renewals / occurrences / servers / games 均 0 行';
    });
  } catch (e) {
    results.push({ name: '清理阶段失败', ok: false, detail: e?.message ?? String(e) });
  }
  await conn.end().catch(() => {});
}

let failed = 0;
for (const r of results) {
  if (!r.ok) failed++;
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? ` — ${r.detail}` : `\n      ↳ ${r.detail}`}`);
}
console.log(`\n[verify-subscriptions-db] ${results.length - failed}/${results.length} 通过${failed ? `，${failed} 项失败` : ''}`);
process.exitCode = failed ? 1 : 0;
