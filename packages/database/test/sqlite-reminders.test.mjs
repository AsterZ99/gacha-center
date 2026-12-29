// SQLite 契约测试：提醒（默认规则 / 物化幂等 / 领取租约 / 回执 / upcoming 过滤 / backlog）
// + 运维（健康 / 同步状态 / 告警 / ping）+ API 客户端（创建 / 按 hash 查 / 触达 / 禁用）。
// 全部跑在**真实 SQLite**（:memory:）上，用 `openSqlite → migrateUpSqlite` 初始化，node:test。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  openSqlite,
  migrateUpSqlite,
  appliedSqliteMigrations,
  toAsyncDatabase,
  nowIso,
  toIso,
} from '../src/sqlite/index.ts';
import {
  ensureDefaultRules,
  listRules,
  loadMaterializeInput,
  insertOccurrences,
  rescheduleEventOccurrences,
  claimDue,
  listUpcomingReminders,
  countUpcomingReminders,
  ackOccurrence,
  reminderBacklog,
} from '../src/sqlite/repositories/reminders.ts';
import {
  getHealthDetailed,
  getLastSyncActivity,
  getLastCompletedSyncAt,
  getSyncStatus,
  listSourceAlerts,
  pingDb,
} from '../src/sqlite/repositories/ops.ts';
import {
  hashToken,
  createApiClient,
  findApiClientByTokenHash,
  touchApiClient,
  listApiClients,
  setApiClientEnabled,
} from '../src/sqlite/repositories/api-clients.ts';
import { createSubscription } from '../src/sqlite/repositories/subscriptions.ts';
import { materializeReminders, materializeRecurringReminders, planRecurringStageKeys } from '../../calendar-adapter/src/reminders.ts';

const HOUR = 3600 * 1000;
const MINUTE = 60 * 1000;

/** 通过真实迁移建库，并种入 games / game_servers / sources（外键 + JOIN 取 timezone 需要）。 */
function makeDb() {
  const db = openSqlite(':memory:');
  migrateUpSqlite(db);
  const now = nowIso();
  db.prepare('INSERT INTO games (id,name,created_at,updated_at) VALUES (?,?,?,?)').run('g1', 'Game1', now, now);
  db.prepare('INSERT INTO game_servers (id,game_id,code,label,timezone,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
    .run('s1', 'g1', 'cn', '国服', 'Asia/Shanghai', now, now);
  db.prepare('INSERT INTO sources (id,game_server_id,side,source_key,label,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
    .run('src1', 's1', 'event', 's1:event', '来源1', now, now);
  return { db, adb: toAsyncDatabase(db) };
}

let seq = 0;
function insertEvent(db, o = {}) {
  const now = nowIso();
  const r = db.prepare(
    `INSERT INTO events
      (game_server_id, kind, external_key, title, title_norm, subtitle, category,
       starts_at, ends_at, starts_confidence, ends_confidence, status, raw_time_text,
       needs_review, source_id, source_trust, content_hash, is_stale, first_seen_at, last_seen_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    o.gameServerId ?? 's1', o.kind ?? 'event', o.externalKey ?? `ek-${++seq}`,
    o.title ?? '活动', o.titleNorm ?? (o.title ?? '活动'), o.subtitle ?? null, o.category ?? null,
    o.startsAt != null ? toIso(o.startsAt) : null, o.endsAt != null ? toIso(o.endsAt) : null,
    o.startsConfidence ?? 'exact', o.endsConfidence ?? 'exact', o.status ?? 'active', o.rawTimeText ?? null,
    o.needsReview ? 1 : 0, o.sourceId ?? null, 'official', o.contentHash ?? `h-${++seq}`, o.stale ? 1 : 0,
    now, now, now,
  );
  return Number(r.lastInsertRowid);
}

function insertOccurrence(db, o) {
  const now = nowIso();
  const r = db.prepare(
    `INSERT INTO reminder_occurrences
      (user_id, target_type, target_id, stage_key, channel, due_at, priority, status,
       claim_token, claim_expires_at, attempts, last_error, sent_at, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    o.userId ?? 'me', o.targetType, o.targetId, o.stageKey, o.channel ?? 'feishu', toIso(o.dueAt),
    o.priority ?? 'normal', o.status ?? 'pending', o.claimToken ?? null,
    o.claimExpiresAt != null ? toIso(o.claimExpiresAt) : null, o.attempts ?? 0, o.lastError ?? null,
    o.sentAt != null ? toIso(o.sentAt) : null, now, now,
  );
  return Number(r.lastInsertRowid);
}

function occRow(db, id) {
  return db.prepare('SELECT * FROM reminder_occurrences WHERE id = ?').get(id);
}

describe('sqlite reminders migrations', () => {
  it('0020/0021/0022 已应用，提醒/运维/API 表存在', () => {
    const { db } = makeDb();
    const versions = appliedSqliteMigrations(db).map((m) => m.version);
    for (const v of ['0020', '0021', '0022']) assert.ok(versions.includes(v), `missing migration ${v}`);
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    for (const t of ['reminder_rules', 'reminder_occurrences', 'notification_log', 'api_clients', 'sync_runs', 'sync_run_items', 'source_health']) {
      assert.ok(names.includes(t), `missing table ${t}`);
    }
  });
});

describe('sqlite reminders — 规则', () => {
  it('ensureDefaultRules 初始化三类默认规则，二次调用幂等', async () => {
    const { adb } = makeDb();
    await ensureDefaultRules(adb);
    const rules = await listRules(adb);
    const byKind = Object.fromEntries(rules.map((r) => [r.kind, r]));
    assert.deepEqual(byKind.subscription_expiry.offsetsMinutes, [10080, 4320, 1440]);
    assert.deepEqual(byKind.event_end.offsetsMinutes, [4320, 1440, 360]);
    assert.deepEqual(byKind.event_start.offsetsMinutes, [1440]);
    assert.deepEqual(byKind.subscription_expiry.channels, ['feishu']);
    assert.equal(byKind.subscription_expiry.minPriority, 'normal');
    assert.equal(byKind.event_end.enabled, true);
    assert.deepEqual(byKind.event_start.channelScope, []);

    await ensureDefaultRules(adb);
    assert.equal((await listRules(adb)).length, 3, '二次调用不得重复插入');
  });
});

describe('sqlite reminders — 物化', () => {
  it('loadMaterializeInput → materialize → insertOccurrences 幂等（二次新增为 0）', async () => {
    const { db, adb } = makeDb();
    const now = Date.parse('2026-06-01T00:00:00.000Z');
    insertEvent(db, { title: '活动A', startsAt: now + 12 * HOUR, endsAt: now + 4 * 24 * HOUR });
    await createSubscription(adb, { gameServerId: 's1', planName: '月卡', expiresOn: '2026-06-10' });
    await ensureDefaultRules(adb);

    const input = await loadMaterializeInput(adb, { now });
    assert.equal(input.events.length, 1);
    assert.equal(input.subscriptions.length, 1);
    assert.equal(input.rules.length, 3);
    const candidates = materializeReminders(input);
    assert.ok(candidates.length > 0, '应物化出候选');

    const n1 = await insertOccurrences(adb, 'me', candidates);
    assert.equal(n1, candidates.length, '首次应全部写入');
    const n2 = await insertOccurrences(adb, 'me', candidates);
    assert.equal(n2, 0, '二次应被唯一键忽略');
    const cnt = Number(db.prepare('SELECT COUNT(*) AS n FROM reminder_occurrences').get().n);
    assert.equal(cnt, candidates.length);
  });

  it('rescheduleEventOccurrences 只重算 pending/failed 的 due_at', async () => {
    const { db, adb } = makeDb();
    const now = Date.parse('2026-06-01T00:00:00.000Z');
    const ev = insertEvent(db, { endsAt: now + 2 * HOUR });
    const id = insertOccurrence(db, { targetType: 'event', targetId: ev, stageKey: 'evt:end:6h', dueAt: now - HOUR });
    const changed = await rescheduleEventOccurrences(
      adb, ev, { startsAt: null, endsAt: now + 4 * HOUR, startsConfidence: 'exact', endsConfidence: 'exact' }, now,
    );
    assert.equal(changed, 1);
    assert.equal(occRow(db, id).due_at, toIso(now + 4 * HOUR - 6 * HOUR), '结束前 6h = 新结束时间 - 6h');
  });
});

describe('sqlite reminders — 领取与回执', () => {
  it('claim 领取租约，ack 成功（带 providerMsgId）落 sent + notification_log', async () => {
    const { db, adb } = makeDb();
    const now = Date.parse('2026-06-01T00:00:00.000Z');
    const ev = insertEvent(db, { title: '活动X', startsAt: now + 2 * HOUR, endsAt: now + 2 * HOUR });
    const occId = insertOccurrence(db, { targetType: 'event', targetId: ev, stageKey: 'evt:end:6h', dueAt: now - MINUTE });

    const claimed = await claimDue(adb, { now, limit: 10 });
    assert.equal(claimed.length, 1);
    const item = claimed[0];
    assert.equal(item.id, occId);
    assert.equal(typeof item.claimToken, 'string');
    assert.ok(item.claimExpiresAt >= now + 100 * 1000, '租约约 120s');
    assert.match(item.title, /即将结束/, '渲染标题');

    // 租约未过期 → 立即再领取拿不到
    assert.equal((await claimDue(adb, { now: now + 1000 })).length, 0);

    const out = await ackOccurrence(adb, { id: occId, claimToken: item.claimToken, result: 'sent', providerMsgId: 'sim-1', now });
    assert.equal(out.kind, 'ok');
    assert.equal(out.status, 'sent');
    assert.equal(out.attempts, 1);
    assert.equal(out.sentAt, now);

    const row = occRow(db, occId);
    assert.equal(row.status, 'sent');
    assert.equal(row.attempts, 1);
    assert.equal(row.claim_token, null, '回执后清空 token');
    assert.equal(row.sent_at, toIso(now));
    const log = db.prepare('SELECT result, provider_msg_id FROM notification_log WHERE occurrence_id = ?').get(occId);
    assert.equal(log.result, 'succeeded');
    assert.equal(log.provider_msg_id, 'sim-1');
  });

  it('ack 失败可重试：落 failed + last_error，随后可再次领取', async () => {
    const { db, adb } = makeDb();
    const now = Date.parse('2026-06-01T00:00:00.000Z');
    const ev = insertEvent(db, { endsAt: now + 2 * HOUR });
    const occId = insertOccurrence(db, { targetType: 'event', targetId: ev, stageKey: 'evt:end:6h', dueAt: now - MINUTE });

    const c1 = await claimDue(adb, { now });
    assert.equal(c1.length, 1);
    const out = await ackOccurrence(adb, { id: occId, claimToken: c1[0].claimToken, result: 'failed', error: 'boom', now });
    assert.equal(out.kind, 'ok');
    assert.equal(out.status, 'failed');
    const row = occRow(db, occId);
    assert.equal(row.status, 'failed');
    assert.equal(row.last_error, 'boom');
    assert.equal(row.attempts, 1);
    assert.equal(db.prepare('SELECT result FROM notification_log WHERE occurrence_id = ?').get(occId).result, 'failed');

    const c2 = await claimDue(adb, { now: now + 1000 });
    assert.equal(c2.length, 1, 'failed 可被再次领取');
    assert.notEqual(c2[0].claimToken, c1[0].claimToken);
  });

  it('ack result=sent 缺 providerMsgId → 拒绝，状态不变（AGENTS §5）', async () => {
    const { db, adb } = makeDb();
    const now = Date.parse('2026-06-01T00:00:00.000Z');
    const ev = insertEvent(db, { endsAt: now + 2 * HOUR });
    const occId = insertOccurrence(db, { targetType: 'event', targetId: ev, stageKey: 'evt:end:6h', dueAt: now - MINUTE });
    const c = await claimDue(adb, { now });
    assert.equal(c.length, 1);

    await assert.rejects(
      () => ackOccurrence(adb, { id: occId, claimToken: c[0].claimToken, result: 'sent', now }),
      /providerMsgId/,
    );
    const row = occRow(db, occId);
    assert.equal(row.status, 'claimed', '拒绝后仍为 claimed');
    assert.equal(row.claim_token, c[0].claimToken);
  });

  it('错误 claimToken → conflict；租约过期 → claim_expired', async () => {
    const { db, adb } = makeDb();
    const now = Date.parse('2026-06-01T00:00:00.000Z');
    const ev = insertEvent(db, { endsAt: now + 2 * HOUR });
    const occId = insertOccurrence(db, { targetType: 'event', targetId: ev, stageKey: 'evt:end:6h', dueAt: now - MINUTE });
    const c = await claimDue(adb, { now });
    assert.equal(c.length, 1);

    const bad = await ackOccurrence(adb, { id: occId, claimToken: 'wrong-token', result: 'sent', providerMsgId: 'x', now });
    assert.equal(bad.kind, 'conflict');
    assert.equal(bad.claimedUntil, c[0].claimExpiresAt);

    const late = await ackOccurrence(adb, {
      id: occId, claimToken: c[0].claimToken, result: 'sent', providerMsgId: 'x', now: c[0].claimExpiresAt + 1,
    });
    assert.equal(late.kind, 'claim_expired');
    assert.equal(late.claimedUntil, c[0].claimExpiresAt);

    const missing = await ackOccurrence(adb, { id: 99999, claimToken: 'x', result: 'failed', now });
    assert.equal(missing.kind, 'not_found');
  });
});

describe('sqlite reminders — upcoming 只读过滤', () => {
  it('窗口 + inferred 开始/unknown 结束/已完成/日期级端点过滤；count 与之一致', async () => {
    const { db, adb } = makeDb();
    const now = Date.parse('2026-06-01T00:00:00.000Z');

    // E1：起止均 exact → end + start 均纳入
    const e1 = insertEvent(db, {
      title: 'E1', startsAt: now + 2 * HOUR, startsConfidence: 'exact',
      endsAt: now + 2 * HOUR, endsConfidence: 'exact',
    });
    insertOccurrence(db, { targetType: 'event', targetId: e1, stageKey: 'evt:end:6h', dueAt: now - MINUTE });
    insertOccurrence(db, { targetType: 'event', targetId: e1, stageKey: 'evt:start:1d', dueAt: now - 2 * MINUTE });

    // E2：结束 unknown + 开始 inferred → 两条都应被过滤
    const e2 = insertEvent(db, {
      title: 'E2', startsAt: now + 2 * HOUR, startsConfidence: 'inferred',
      endsAt: now + 2 * HOUR, endsConfidence: 'unknown',
    });
    insertOccurrence(db, { targetType: 'event', targetId: e2, stageKey: 'evt:end:6h', dueAt: now - MINUTE });
    insertOccurrence(db, { targetType: 'event', targetId: e2, stageKey: 'evt:start:1d', dueAt: now - MINUTE });

    // E3：日期级端点（starts_at NULL / unknown），ends exact → 仅 end 纳入
    const e3 = insertEvent(db, {
      title: 'E3', startsAt: null, startsConfidence: 'unknown',
      endsAt: now + 2 * HOUR, endsConfidence: 'exact',
    });
    insertOccurrence(db, { targetType: 'event', targetId: e3, stageKey: 'evt:end:6h', dueAt: now - MINUTE });
    insertOccurrence(db, { targetType: 'event', targetId: e3, stageKey: 'evt:start:1d', dueAt: now - MINUTE });

    // E4：到期在 48h 窗口外（end-6h ≈ now+94h）
    const e4 = insertEvent(db, { title: 'E4', endsAt: now + 100 * HOUR, endsConfidence: 'exact' });
    insertOccurrence(db, { targetType: 'event', targetId: e4, stageKey: 'evt:end:6h', dueAt: now + 94 * HOUR });

    // E5：个人进度已完成 → 不提醒
    const e5 = insertEvent(db, { title: 'E5', endsAt: now + 2 * HOUR, endsConfidence: 'exact' });
    db.prepare('INSERT INTO event_progress (user_id, event_id, status, updated_at) VALUES (?,?,?,?)')
      .run('me', e5, 'completed', nowIso());
    insertOccurrence(db, { targetType: 'event', targetId: e5, stageKey: 'evt:end:6h', dueAt: now - MINUTE });

    const items = await listUpcomingReminders(adb, { now, windowHours: 48, limit: 50 });
    const keys = items.map((i) => `${i.eventId}:${i.stageKey}`).sort();
    assert.deepEqual(keys, [
      `${e1}:evt:end:6h`, `${e1}:evt:start:1d`, `${e3}:evt:end:6h`,
    ].sort());
    assert.ok(!items.some((i) => i.eventId === e2), 'inferred/unknown 应被过滤');
    assert.ok(!items.some((i) => i.eventId === e4), '窗口外应被过滤');
    assert.ok(!items.some((i) => i.eventId === e5), '已完成应被过滤');
    assert.equal(await countUpcomingReminders(adb, { now, windowHours: 48 }), 3);

    // 放大窗口 100h → E4 也纳入
    const wide = await listUpcomingReminders(adb, { now, windowHours: 100, limit: 50 });
    assert.ok(wide.some((i) => i.eventId === e4), '窗口放大后 E4 应纳入');
    assert.equal(await countUpcomingReminders(adb, { now, windowHours: 100 }), 4);

    // 只读：不改变状态/租约
    const stillPending = db.prepare("SELECT COUNT(*) AS n FROM reminder_occurrences WHERE status = 'pending'").get();
    assert.ok(Number(stillPending.n) > 0);
    const leased = db.prepare("SELECT COUNT(*) AS n FROM reminder_occurrences WHERE claim_token IS NOT NULL").get();
    assert.equal(Number(leased.n), 0, 'upcoming 不得领取');
  });

  it('claimDue 同样过滤 inferred/unknown，只领取有效条目', async () => {
    const { adb, db } = makeDb();
    const now = Date.parse('2026-06-01T00:00:00.000Z');
    const e1 = insertEvent(db, { endsAt: now + 2 * HOUR, endsConfidence: 'exact' });
    insertOccurrence(db, { targetType: 'event', targetId: e1, stageKey: 'evt:end:6h', dueAt: now - MINUTE });
    const e2 = insertEvent(db, { endsAt: now + 2 * HOUR, endsConfidence: 'unknown' });
    insertOccurrence(db, { targetType: 'event', targetId: e2, stageKey: 'evt:end:6h', dueAt: now - MINUTE });

    const claimed = await claimDue(adb, { now });
    assert.equal(claimed.length, 1, '只领取 ends exact 的一条');
    assert.equal(claimed[0].targetId, e1);
    // 无效目标被落 skipped（unknown 结束 → end_confidence_not_exact）
    const bad = db.prepare('SELECT status, last_error FROM reminder_occurrences WHERE target_id = ?').get(e2);
    assert.equal(bad.status, 'skipped');
    assert.equal(bad.last_error, 'end_confidence_not_exact');
  });

  it('周期任务提醒：rec: 键解析 + 标题前缀 + 完成当前周期后不提醒', async () => {
    const { db, adb } = makeDb();
    const now = Date.parse('2026-06-01T00:00:00.000Z');
    const periodStart = now - 5 * HOUR;
    const nextReset = now + 6 * HOUR;
    const stageKey = `rec:t1:6h@${periodStart}@${nextReset}`;
    insertOccurrence(db, { targetType: 'recurring_task', targetId: 0, stageKey, dueAt: now - MINUTE });

    const items = await listUpcomingReminders(adb, { now, windowHours: 48, recurringTitles: { t1: '深渊' }, limit: 10 });
    assert.equal(items.length, 1);
    assert.equal(items[0].targetType, 'recurring_task');
    assert.equal(items[0].taskId, 't1');
    assert.match(items[0].title, /深渊.*即将重置/, '周期任务标题前缀按任务名渲染');

    const claimed = await claimDue(adb, { now, recurringTitles: { t1: '深渊' } });
    assert.equal(claimed.length, 1);
    assert.match(claimed[0].title, /即将重置/);

    // 标记当前周期完成 → 同周期的新提醒不出现在 upcoming（NOT EXISTS 生效）
    db.prepare(
      'INSERT INTO recurring_task_completions (user_id, task_id, period_start, period_key, completed_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?)',
    ).run('me', 't1', toIso(periodStart), String(periodStart), nowIso(), nowIso(), nowIso());
    const stageKey2 = `rec:t1:3d@${periodStart}@${nextReset}`;
    insertOccurrence(db, { targetType: 'recurring_task', targetId: 0, stageKey: stageKey2, dueAt: now - MINUTE });
    const items2 = await listUpcomingReminders(adb, { now, windowHours: 48, recurringTitles: { t1: '深渊' }, limit: 10 });
    assert.ok(!items2.some((i) => i.stageKey === stageKey2), '完成当前周期后不提醒');
  });
});

describe('sqlite reminders — recurringTaskIds 过滤（P2：停用插件后的旧提醒）', () => {
  const NOW = Date.parse('2026-06-01T00:00:00.000Z');

  /** 两条周期提醒：disabled-task 不在当前注册表，live-task 在；外加一条有效活动提醒。 */
  function seed(db) {
    const periodStart = NOW - 5 * HOUR;
    const nextReset = NOW + 6 * HOUR;
    const disabledKey = `rec:disabled-task:1d@${periodStart}@${nextReset}`;
    const liveKey = `rec:live-task:6h@${periodStart}@${nextReset}`;
    insertOccurrence(db, { targetType: 'recurring_task', targetId: 0, stageKey: disabledKey, dueAt: NOW - MINUTE });
    insertOccurrence(db, { targetType: 'recurring_task', targetId: 0, stageKey: liveKey, dueAt: NOW - MINUTE });
    const ev = insertEvent(db, { endsAt: NOW + 2 * HOUR, endsConfidence: 'exact' });
    insertOccurrence(db, { targetType: 'event', targetId: ev, stageKey: 'evt:end:6h', dueAt: NOW - MINUTE });
    return { disabledKey, liveKey, ev };
  }

  it('listUpcomingReminders / countUpcomingReminders 按 recurringTaskIds 排除未注册周期任务，其它 target 不受影响', async () => {
    const { db, adb } = makeDb();
    const { disabledKey, liveKey, ev } = seed(db);

    // 不传 recurringTaskIds：完全保持旧行为（两条周期提醒都在）。
    const all = await listUpcomingReminders(adb, { now: NOW, windowHours: 48, limit: 50 });
    assert.ok(all.some((i) => i.stageKey === disabledKey));
    assert.ok(all.some((i) => i.stageKey === liveKey));
    assert.equal(await countUpcomingReminders(adb, { now: NOW, windowHours: 48 }), 3);

    // 传当前注册表：disabled-task 的提醒不出现；live-task 与活动提醒照常。
    const filtered = await listUpcomingReminders(adb, {
      now: NOW, windowHours: 48, limit: 50, recurringTaskIds: ['live-task'],
    });
    assert.ok(!filtered.some((i) => i.stageKey === disabledKey), '未注册任务不得出现在 upcoming');
    assert.ok(filtered.some((i) => i.stageKey === liveKey), '名单内任务行为不变');
    assert.ok(filtered.some((i) => i.eventId === ev), '其它 target 不受影响');
    assert.equal(await countUpcomingReminders(adb, { now: NOW, windowHours: 48, recurringTaskIds: ['live-task'] }), 2);
    assert.equal(await countUpcomingReminders(adb, { now: NOW, windowHours: 48, recurringTaskIds: ['nope'] }), 1);

    // 空数组 = 没有任何已注册周期任务 → recurring_task 全被排除（不得因 IN () 出错）。
    const none = await listUpcomingReminders(adb, { now: NOW, windowHours: 48, limit: 50, recurringTaskIds: [] });
    assert.ok(none.every((i) => i.targetType !== 'recurring_task'), '空名单应排除全部 recurring_task');
    assert.equal(none.length, 1);
    assert.ok(none.some((i) => i.eventId === ev));
    assert.equal(await countUpcomingReminders(adb, { now: NOW, windowHours: 48, recurringTaskIds: [] }), 1);
  });

  it('claimDue：未注册周期任务不领取（落 skipped / recurring_task_unregistered）；名单内照常；undefined 保持旧行为', async () => {
    // 1. 提供 recurringTaskIds → 只领到 live-task 的提醒
    const { db, adb } = makeDb();
    const { disabledKey, liveKey } = seed(db);
    const claimed = await claimDue(adb, { now: NOW, recurringTaskIds: ['live-task'] });
    assert.deepEqual(claimed.filter((c) => c.targetType === 'recurring_task').map((c) => c.stageKey), [liveKey]);
    assert.ok(claimed.some((c) => c.targetType === 'event'), '其它 target 仍可领取');
    const skipped = db.prepare('SELECT status, last_error FROM reminder_occurrences WHERE stage_key = ?').get(disabledKey);
    assert.equal(skipped.status, 'skipped');
    assert.equal(skipped.last_error, 'recurring_task_unregistered');

    // 2. 空数组 → 没有任何周期任务可领（活动提醒仍可领）
    const { db: db2, adb: adb2 } = makeDb();
    seed(db2);
    const claimedEmpty = await claimDue(adb2, { now: NOW, recurringTaskIds: [] });
    assert.ok(claimedEmpty.every((c) => c.targetType !== 'recurring_task'));
    assert.equal(claimedEmpty.length, 1, '活动提醒不受影响');

    // 3. undefined → 完全保持旧行为：两条周期提醒都可被领取
    const { db: db3, adb: adb3 } = makeDb();
    seed(db3);
    const legacy = await claimDue(adb3, { now: NOW });
    assert.equal(legacy.filter((c) => c.targetType === 'recurring_task').length, 2);
  });
});

describe('sqlite reminders — 周期提醒生命周期（P2：停用恢复 / 规则变更失效）', () => {
  const NOW = Date.parse('2026-06-01T00:00:00.000Z');

  /** 单个周期任务候选：下次重置 +2h，按 offsets 提前；currentResetAt 为上一周期起点。 */
  function recCandidates(offsets) {
    const currentResetAt = NOW - 22 * HOUR;
    const nextResetAt = NOW + 2 * HOUR;
    return materializeRecurringReminders({
      tasks: [{ id: 't1', title: '深渊', currentResetAt, nextResetAt, completed: false, reminderOffsetsMinutes: offsets }],
      rules: [],
      now: NOW,
    });
  }

  it('停用→领取→重新启用：被 skipped/recurring_task_unregistered 的提醒恢复 pending 并重新可领取', async () => {
    const { db, adb } = makeDb();
    const candidates = recCandidates([30]);
    assert.equal(candidates.length, 1);
    const stageKey = candidates[0].stageKey;
    const dueAt = candidates[0].dueAt;

    // 物化落库 → pending
    assert.equal(await insertOccurrences(adb, 'me', candidates), 1);
    const occId = db.prepare('SELECT id FROM reminder_occurrences WHERE stage_key = ?').get(stageKey).id;
    assert.equal(occRow(db, occId).status, 'pending');
    assert.equal((await listUpcomingReminders(adb, { now: NOW, windowHours: 48, limit: 10 })).length, 1);

    // 停用插件后领取：recurringTaskIds=[] → 该行被标 skipped/recurring_task_unregistered，且不被领取
    const claimedDisabled = await claimDue(adb, { now: NOW, recurringTaskIds: [] });
    assert.equal(claimedDisabled.length, 0, '停用后不得领取');
    const skipped = db.prepare('SELECT status, last_error FROM reminder_occurrences WHERE stage_key = ?').get(stageKey);
    assert.equal(skipped.status, 'skipped');
    assert.equal(skipped.last_error, 'recurring_task_unregistered');
    assert.equal((await listUpcomingReminders(adb, { now: NOW, windowHours: 48, limit: 10 })).length, 0, 'skipped 不在 upcoming');

    // 到期前重新启用：再次物化同一候选 → 恢复 pending（恢复条数计入返回值）
    assert.equal(await insertOccurrences(adb, 'me', candidates), 1, '恢复被计为 1，且不新增行');
    const rowAfter = db.prepare('SELECT status, last_error, claim_token FROM reminder_occurrences WHERE stage_key = ?').get(stageKey);
    assert.equal(rowAfter.status, 'pending');
    assert.equal(rowAfter.last_error, null);
    assert.equal(rowAfter.claim_token, null);

    // upcoming 重新包含；传回该 taskId 后可在到期时领取
    const upcoming = await listUpcomingReminders(adb, { now: NOW, windowHours: 48, limit: 10 });
    assert.equal(upcoming.length, 1);
    assert.equal(upcoming[0].stageKey, stageKey);
    const claimed = await claimDue(adb, {
      now: dueAt + 1000, recurringTaskIds: ['t1'], recurringTitles: { t1: '深渊' },
    });
    assert.equal(claimed.length, 1, '恢复后应可领取');
    assert.equal(claimed[0].stageKey, stageKey);
    assert.match(claimed[0].title, /即将重置/);
  });

  it('规则变更（提前量 60→30 分钟）：同一周期旧 stage 被 skipped/recurring_stage_superseded，新 stage pending，upcoming 仅新 stage', async () => {
    const { db, adb } = makeDb();
    const cand60 = recCandidates([60]);
    const cand30 = recCandidates([30]);
    assert.equal(cand60.length, 1);
    assert.equal(cand30.length, 1);
    assert.notEqual(cand60[0].stageKey, cand30[0].stageKey);

    await insertOccurrences(adb, 'me', cand60);
    const upBefore = await listUpcomingReminders(adb, { now: NOW, windowHours: 48, limit: 10 });
    assert.deepEqual(upBefore.map((i) => i.stageKey), [cand60[0].stageKey]);

    // 规则改为 30m → 物化新候选；旧 1h 行应被 superseded
    assert.equal(await insertOccurrences(adb, 'me', cand30), 1, '新增 30m 行');
    const oldRow = db.prepare('SELECT status, last_error FROM reminder_occurrences WHERE stage_key = ?').get(cand60[0].stageKey);
    assert.equal(oldRow.status, 'skipped');
    assert.equal(oldRow.last_error, 'recurring_stage_superseded');
    assert.equal(db.prepare('SELECT status FROM reminder_occurrences WHERE stage_key = ?').get(cand30[0].stageKey).status, 'pending');

    const upAfter = await listUpcomingReminders(adb, { now: NOW, windowHours: 48, limit: 10 });
    assert.deepEqual(upAfter.map((i) => i.stageKey), [cand30[0].stageKey], 'upcoming 只剩 30m');
  });

  it('回归：无 recurring 候选时行为不变，其它任务的 recurring / event / subscription 行不受影响', async () => {
    const { db, adb } = makeDb();
    const now = NOW;
    // 其它任务的一条 pending recurring 行（本轮没有它的候选，不得被 supersede）
    const otherKey = `rec:other:1d@${now - 5 * HOUR}@${now + 6 * HOUR}`;
    insertOccurrence(db, { targetType: 'recurring_task', targetId: 0, stageKey: otherKey, dueAt: now - MINUTE });

    insertEvent(db, { title: '活动E', startsAt: now + 12 * HOUR, endsAt: now + 4 * 24 * HOUR });
    await createSubscription(adb, { gameServerId: 's1', planName: '月卡', expiresOn: '2026-06-10' });
    await ensureDefaultRules(adb);
    const input = await loadMaterializeInput(adb, { now });
    const candidates = materializeReminders(input);
    assert.ok(candidates.every((c) => c.targetType !== 'recurring_task'), '本轮无 recurring 候选');

    assert.equal(await insertOccurrences(adb, 'me', candidates), candidates.length);
    const other = db.prepare('SELECT status, last_error FROM reminder_occurrences WHERE stage_key = ?').get(otherKey);
    assert.equal(other.status, 'pending');
    assert.equal(other.last_error, null);
    const evCnt = Number(db.prepare("SELECT COUNT(*) AS n FROM reminder_occurrences WHERE target_type='event' AND status='pending'").get().n);
    const subCnt = Number(db.prepare("SELECT COUNT(*) AS n FROM reminder_occurrences WHERE target_type='subscription' AND status='pending'").get().n);
    assert.ok(evCnt > 0);
    assert.ok(subCnt > 0);
  });

  it('规则改回原值（60→30→60）：改回 60 时旧 1h 行恢复 pending、30m 被失效，upcoming 只剩 1h', async () => {
    const { db, adb } = makeDb();
    const currentResetAt = NOW - 22 * HOUR;
    const nextResetAt = NOW + 2 * HOUR;
    const task = (offsets) => ({ id: 't1', title: '深渊', currentResetAt, nextResetAt, completed: false, reminderOffsetsMinutes: offsets });
    const cand = (offsets) => materializeRecurringReminders({ tasks: [task(offsets)], rules: [], now: NOW });
    const plan = (offsets) => planRecurringStageKeys({ tasks: [task(offsets)], rules: [] });

    const c60 = cand([60]);
    const c30 = cand([30]);
    assert.equal(c60.length, 1);
    assert.equal(c30.length, 1);
    assert.notEqual(c60[0].stageKey, c30[0].stageKey);

    // 60 → 1h pending
    assert.equal(await insertOccurrences(adb, 'me', c60, { recurringStagePlan: plan([60]) }), 1);
    assert.equal(db.prepare('SELECT status FROM reminder_occurrences WHERE stage_key = ?').get(c60[0].stageKey).status, 'pending');

    // 30 → 旧 1h skipped/superseded，30m pending
    assert.equal(await insertOccurrences(adb, 'me', c30, { recurringStagePlan: plan([30]) }), 1, '新增 30m');
    const old1h = db.prepare('SELECT status, last_error FROM reminder_occurrences WHERE stage_key = ?').get(c60[0].stageKey);
    assert.equal(old1h.status, 'skipped');
    assert.equal(old1h.last_error, 'recurring_stage_superseded');
    assert.equal(db.prepare('SELECT status FROM reminder_occurrences WHERE stage_key = ?').get(c30[0].stageKey).status, 'pending');
    assert.deepEqual((await listUpcomingReminders(adb, { now: NOW, windowHours: 48, limit: 10 })).map((i) => i.stageKey), [c30[0].stageKey]);

    // 60 → 旧 1h 恢复 pending（计入返回数），30m 被失效，upcoming 只剩 1h
    assert.equal(await insertOccurrences(adb, 'me', c60, { recurringStagePlan: plan([60]) }), 1, '恢复 1h 计入返回数');
    const restored1h = db.prepare('SELECT status, last_error FROM reminder_occurrences WHERE stage_key = ?').get(c60[0].stageKey);
    assert.equal(restored1h.status, 'pending');
    assert.equal(restored1h.last_error, null);
    const old30 = db.prepare('SELECT status, last_error FROM reminder_occurrences WHERE stage_key = ?').get(c30[0].stageKey);
    assert.equal(old30.status, 'skipped');
    assert.equal(old30.last_error, 'recurring_stage_superseded');
    assert.deepEqual(
      (await listUpcomingReminders(adb, { now: NOW, windowHours: 48, limit: 10 })).map((i) => i.stageKey),
      [c60[0].stageKey],
      'upcoming 只剩恢复后的 1h',
    );
  });

  it('零候选对账（30m → 3d）：3d 产生 0 候选，旧 30m 仍被失效，upcoming=0', async () => {
    const { db, adb } = makeDb();
    const currentResetAt = NOW - 22 * HOUR;
    const nextResetAt = NOW + 2 * HOUR;
    const task = (offsets) => ({ id: 't1', title: '深渊', currentResetAt, nextResetAt, completed: false, reminderOffsetsMinutes: offsets });

    const cand30 = materializeRecurringReminders({ tasks: [task([30])], rules: [], now: NOW });
    assert.equal(cand30.length, 1);
    await insertOccurrences(adb, 'me', cand30, {
      recurringStagePlan: planRecurringStageKeys({ tasks: [task([30])], rules: [] }),
    });
    assert.equal(db.prepare('SELECT status FROM reminder_occurrences WHERE stage_key = ?').get(cand30[0].stageKey).status, 'pending');
    assert.equal((await listUpcomingReminders(adb, { now: NOW, windowHours: 48, limit: 10 })).length, 1);

    // 改为 3d：nextResetAt=now+2h → due=now+2h-3d 早于 now-24h → 0 候选
    const cand3d = materializeRecurringReminders({ tasks: [task([3 * 1440])], rules: [], now: NOW });
    assert.equal(cand3d.length, 0, '3d 的 due 已超 24h 补发窗口 → 零候选');
    const plan3d = planRecurringStageKeys({ tasks: [task([3 * 1440])], rules: [] });
    assert.equal(await insertOccurrences(adb, 'me', [], { recurringStagePlan: plan3d }), 0, '零候选 → 无插入/恢复');

    const old30 = db.prepare('SELECT status, last_error FROM reminder_occurrences WHERE stage_key = ?').get(cand30[0].stageKey);
    assert.equal(old30.status, 'skipped');
    assert.equal(old30.last_error, 'recurring_stage_superseded');
    assert.equal((await listUpcomingReminders(adb, { now: NOW, windowHours: 48, limit: 10 })).length, 0, 'upcoming 不再含旧 30m');
  });
});

describe('sqlite reminders — P2 已领取旧 stage 租约过期后不得绕过规则对账', () => {
  const NOW = Date.parse('2026-06-01T00:00:00.000Z');
  const NEXT_RESET = NOW + 30 * MINUTE;          // +30m：60 分钟档 due=NOW-30m，30 分钟档 due=NOW
  const CURRENT_RESET = NEXT_RESET - 24 * HOUR;
  const task = (offsets) => ({
    id: 't1', title: '深渊', currentResetAt: CURRENT_RESET, nextResetAt: NEXT_RESET,
    completed: false, reminderOffsetsMinutes: offsets,
  });
  const cand = (offsets) => materializeRecurringReminders({ tasks: [task(offsets)], rules: [], now: NOW });
  const plan = (offsets) => planRecurringStageKeys({ tasks: [task(offsets)], rules: [] });

  it('审查复现：60 分钟旧 stage 已领取 → 规则改 30 并对账 → 租约过期后不再被领取，落 skipped/recurring_stage_superseded', async () => {
    const { db, adb } = makeDb();
    const c60 = cand([60]);
    const c30 = cand([30]);
    assert.equal(c60.length, 1);
    assert.equal(c30.length, 1);
    const oldKey = c60[0].stageKey;
    const newKey = c30[0].stageKey;

    // 1) 提前量 60 物化 → 领取（claimed）
    assert.equal(await insertOccurrences(adb, 'me', c60, { recurringStagePlan: plan([60]) }), 1);
    const first = await claimDue(adb, { now: NOW, recurringTaskIds: ['t1'], recurringStagePlan: plan([60]) });
    assert.equal(first.length, 1);
    assert.equal(first[0].stageKey, oldKey);
    const oldId = first[0].id;
    assert.equal(occRow(db, oldId).status, 'claimed');

    // 2) 规则改 30 分钟并执行新版完整阶段对账：旧 claimed 行不被 pending/failed 对账篡改
    assert.equal(await insertOccurrences(adb, 'me', c30, { recurringStagePlan: plan([30]) }), 1);
    assert.equal(occRow(db, oldId).status, 'claimed', 'pending/failed 对账不得篡改 claimed 行');
    const newId = db.prepare('SELECT id FROM reminder_occurrences WHERE stage_key = ?').get(newKey).id;
    assert.equal(occRow(db, newId).status, 'pending');

    // 3) 租约过期后重新领取：旧 60 分钟行不得再次被选中；新 30 分钟行可领
    const afterLease = NOW + 121_000; // 默认租约 120s
    const second = await claimDue(adb, { now: afterLease, recurringTaskIds: ['t1'], recurringStagePlan: plan([30]) });
    assert.equal(second.length, 1, '只应领取新的 30 分钟 stage');
    assert.equal(second[0].stageKey, newKey);
    assert.ok(!second.some((r) => r.stageKey === oldKey), '不得再拿到旧的 60 分钟提醒');
    const oldRow = occRow(db, oldId);
    assert.equal(oldRow.status, 'skipped');
    assert.equal(oldRow.last_error, 'recurring_stage_superseded');
    assert.equal(oldRow.claim_token, null);
    const log = db.prepare('SELECT result, payload FROM notification_log WHERE occurrence_id = ? ORDER BY id').get(oldId);
    assert.equal(log.result, 'uncertain');
    assert.match(String(log.payload), /recurring_stage_superseded/);
  });

  it('有效租约内 ack 仍可：plan 改 30 后、租约未过期时原 claimToken ack sent 成功，未被过期回收触碰', async () => {
    const { db, adb } = makeDb();
    const c60 = cand([60]);
    const c30 = cand([30]);
    await insertOccurrences(adb, 'me', c60, { recurringStagePlan: plan([60]) });
    const first = await claimDue(adb, { now: NOW, recurringTaskIds: ['t1'], recurringStagePlan: plan([60]) });
    assert.equal(first.length, 1);
    const oldId = first[0].id;
    const token = first[0].claimToken;

    // plan 改 30 并完成过渡（旧 claimed 不动）
    await insertOccurrences(adb, 'me', c30, { recurringStagePlan: plan([30]) });
    assert.equal(occRow(db, oldId).status, 'claimed');

    // 租约未过期（NOW+60s < NOW+120s）时 claimDue(plan30)：不得把旧 claimed 行落 skipped / 抢走
    const mid = await claimDue(adb, { now: NOW + 60_000, recurringTaskIds: ['t1'], recurringStagePlan: plan([30]) });
    assert.ok(mid.every((r) => r.stageKey !== c60[0].stageKey), '有效租约内的 claimed 不能被抢走');
    assert.equal(occRow(db, oldId).status, 'claimed');
    assert.equal(occRow(db, oldId).claim_token, token);

    // 原 claimToken 回执成功
    const ack = await ackOccurrence(adb, { id: oldId, claimToken: token, result: 'sent', providerMsgId: 'pm-1', now: NOW + 60_000 });
    assert.equal(ack.kind, 'ok');
    assert.equal(ack.status, 'sent');
    assert.equal(occRow(db, oldId).status, 'sent');

    // 已发历史保留：之后再 claimDue（plan30）也不得影响 sent 行
    await claimDue(adb, { now: NOW + 121_000, recurringTaskIds: ['t1'], recurringStagePlan: plan([30]) });
    assert.equal(occRow(db, oldId).status, 'sent', 'sent 历史不得被 plan 对账/claim 影响');
    assert.equal(occRow(db, oldId).last_error, null);
  });

  it('已发历史保留：sent 的旧 stage 行不受 insertOccurrences(plan) / claimDue(plan) 影响', async () => {
    const { db, adb } = makeDb();
    const c60 = cand([60]);
    const c30 = cand([30]);
    await insertOccurrences(adb, 'me', c60, { recurringStagePlan: plan([60]) });
    const f = await claimDue(adb, { now: NOW, recurringTaskIds: ['t1'], recurringStagePlan: plan([60]) });
    await ackOccurrence(adb, { id: f[0].id, claimToken: f[0].claimToken, result: 'sent', providerMsgId: 'm-1', now: NOW });
    assert.equal(occRow(db, f[0].id).status, 'sent');
    await insertOccurrences(adb, 'me', c30, { recurringStagePlan: plan([30]) });
    assert.equal(occRow(db, f[0].id).status, 'sent', 'sent 历史保留');
    await claimDue(adb, { now: NOW + 121_000, recurringTaskIds: ['t1'], recurringStagePlan: plan([30]) });
    assert.equal(occRow(db, f[0].id).status, 'sent');
  });

  it('候选查询 stage 条件：pending 旧 stage 不属于 plan 时不领取；其它 target 不受影响；空 plan 安全排除', async () => {
    const { db, adb } = makeDb();
    const c60 = cand([60]);
    const c30 = cand([30]);
    // 直接播种 pending 旧 60 stage（跳过对账），模拟"规则已改但尚未被 insertOccurrences 失效"
    insertOccurrence(db, { targetType: 'recurring_task', targetId: 0, stageKey: c60[0].stageKey, dueAt: c60[0].dueAt });
    insertOccurrence(db, { targetType: 'recurring_task', targetId: 0, stageKey: c30[0].stageKey, dueAt: c30[0].dueAt });
    const ev = insertEvent(db, { endsAt: NOW + 2 * HOUR, endsConfidence: 'exact' });
    insertOccurrence(db, { targetType: 'event', targetId: ev, stageKey: 'evt:end:6h', dueAt: NOW - MINUTE });

    const claimed = await claimDue(adb, { now: NOW, recurringTaskIds: ['t1'], recurringStagePlan: plan([30]) });
    assert.deepEqual(
      claimed.filter((r) => r.targetType === 'recurring_task').map((r) => r.stageKey),
      [c30[0].stageKey],
      '只有 plan 内的 stage 可被领取',
    );
    assert.ok(claimed.some((r) => r.targetType === 'event'), '其它 target 不受 stage 计划影响');
  });

  it('不传 recurringStagePlan → 旧行为：租约过期的 claimed 旧 stage 仍按原逻辑可重领', async () => {
    const { db, adb } = makeDb();
    const c60 = cand([60]);
    await insertOccurrences(adb, 'me', c60);
    const f = await claimDue(adb, { now: NOW, recurringTaskIds: ['t1'] });
    assert.equal(f.length, 1);
    const again = await claimDue(adb, { now: NOW + 121_000, recurringTaskIds: ['t1'] });
    assert.equal(again.length, 1);
    assert.equal(again[0].stageKey, c60[0].stageKey, 'undefined plan 保持旧行为（可重领）');
  });

  it('listUpcomingReminders / countUpcomingReminders 也支持 recurringStagePlan（仅 plan 内 stage）', async () => {
    const { db, adb } = makeDb();
    const c60 = cand([60]);
    const c30 = cand([30]);
    insertOccurrence(db, { targetType: 'recurring_task', targetId: 0, stageKey: c60[0].stageKey, dueAt: c60[0].dueAt });
    insertOccurrence(db, { targetType: 'recurring_task', targetId: 0, stageKey: c30[0].stageKey, dueAt: c30[0].dueAt });

    const all = await listUpcomingReminders(adb, { now: NOW, windowHours: 48, limit: 10 });
    assert.equal(all.length, 2, '不传 plan → 旧行为');
    const only30 = await listUpcomingReminders(adb, {
      now: NOW, windowHours: 48, limit: 10, recurringTaskIds: ['t1'], recurringStagePlan: plan([30]),
    });
    assert.deepEqual(only30.map((i) => i.stageKey), [c30[0].stageKey]);
    assert.equal(await countUpcomingReminders(adb, {
      now: NOW, windowHours: 48, recurringTaskIds: ['t1'], recurringStagePlan: plan([30]),
    }), 1);
    const none = await listUpcomingReminders(adb, {
      now: NOW, windowHours: 48, limit: 10, recurringTaskIds: ['t1'], recurringStagePlan: [{ taskId: 't1', stageKeys: [] }],
    });
    assert.equal(none.length, 0, 'stageKeys=[] → 安全排除该任务全部 stage');
  });
});

describe('sqlite reminders — backlog', () => {
  it('reminderBacklog 统计 pending/failed/claimed 与最早到期', async () => {
    const { db, adb } = makeDb();
    const now = Date.parse('2026-06-01T00:00:00.000Z');
    const ev = insertEvent(db, { endsAt: now + 2 * HOUR });
    insertOccurrence(db, { targetType: 'event', targetId: ev, stageKey: 'evt:end:6h', dueAt: now - 3 * HOUR, status: 'pending' });
    insertOccurrence(db, { targetType: 'event', targetId: ev, stageKey: 'evt:end:3d', dueAt: now - 2 * HOUR, status: 'failed' });
    insertOccurrence(db, {
      targetType: 'event', targetId: ev, stageKey: 'evt:end:1d', dueAt: now - HOUR,
      status: 'claimed', claimToken: 'tok', claimExpiresAt: now + MINUTE,
    });
    insertOccurrence(db, { targetType: 'event', targetId: ev, stageKey: 'evt:start:1d', dueAt: now - 4 * HOUR, status: 'sent', sentAt: now - 4 * HOUR });

    const b = await reminderBacklog(adb);
    assert.equal(b.pending, 2, 'pending+failed 计为 pending');
    assert.equal(b.claimed, 1);
    assert.equal(b.oldestDueAt, now - 3 * HOUR);
  });
});

describe('sqlite ops repo', () => {
  it('健康 / 同步活动与状态 / 来源告警 / ping', async () => {
    const { db, adb } = makeDb();
    const now = Date.parse('2026-06-01T00:00:00.000Z');

    const h0 = await getHealthDetailed(adb);
    assert.equal(h0.status, 'ok');
    assert.equal(h0.db, 'ok');
    assert.equal(h0.sync.lastStatus, 'none');
    assert.deepEqual(h0.counts, { events: 0, staleEvents: 0, needsReview: 0, pendingReminders: 0 });

    // 记录一次完成(ok) + 一次仍在 running 的尝试
    db.prepare('INSERT INTO sync_runs (trigger, status, started_at, finished_at) VALUES (?,?,?,?)')
      .run('cron', 'ok', toIso(now - 2 * HOUR), toIso(now - HOUR));
    db.prepare('INSERT INTO sync_runs (trigger, status, started_at) VALUES (?,?,?)')
      .run('cron', 'running', toIso(now - 10 * MINUTE));

    const act = await getLastSyncActivity(adb);
    assert.equal(act.lastCompletedAt, now - HOUR);
    assert.equal(act.lastAttemptAt, now - 10 * MINUTE);
    assert.equal(act.lastAttemptFinished, false);
    assert.equal(await getLastCompletedSyncAt(adb), now - HOUR);

    const h1 = await getHealthDetailed(adb);
    assert.equal(h1.sync.lastStatus, 'running');
    assert.equal(h1.sync.lastRunAt, now - 10 * MINUTE);
    assert.equal(h1.sync.lastOkAt, now - HOUR);

    // 来源健康 + 范围判定
    db.prepare('INSERT INTO source_health (source_id, last_status, last_checked_at, fail_streak, nomatch_streak, updated_at) VALUES (?,?,?,?,?,?)')
      .run('src1', 'ok', toIso(now), 0, 0, nowIso());
    const st = await getSyncStatus(adb);
    assert.equal(st.length, 1);
    assert.equal(st[0].sourceKey, 's1:event');
    assert.equal(st[0].inSyncScope, true);
    assert.equal(st[0].lastCheckedAt, now);
    const stOut = await getSyncStatus(adb, { sourceKeys: [] });
    assert.equal(stOut[0].inSyncScope, false, '空来源集合 → 范围外');

    // 告警（默认阈值 3、2 小时内）
    db.prepare('UPDATE source_health SET fail_streak = ?, last_error = ?, last_checked_at = ? WHERE source_id = ?')
      .run(3, 'HTTP 567', toIso(Date.now()), 'src1');
    const alerts = await listSourceAlerts(adb);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].gameServerId, 's1');
    assert.equal(alerts[0].side, 'event');
    assert.equal(alerts[0].failStreak, 3);
    assert.equal(alerts[0].lastError, 'HTTP 567');
    assert.equal((await listSourceAlerts(adb, 5)).length, 0, '阈值抬高后不告警');

    // 过旧（超过 maxAgeHours）不告警
    db.prepare('UPDATE source_health SET last_checked_at = ? WHERE source_id = ?')
      .run(toIso(Date.now() - 10 * HOUR), 'src1');
    assert.equal((await listSourceAlerts(adb)).length, 0);

    // ping
    assert.equal(await pingDb(adb), true);
    assert.equal(await pingDb({ prepare() { throw new Error('closed'); } }), false);
  });
});

describe('sqlite api-clients repo', () => {
  it('创建 / 按 hash 查 / 触达 / 禁用 / 列表', async () => {
    const { db, adb } = makeDb();
    const { client, token } = await createApiClient(adb, { name: 'agent', scopes: ['read', 'write'] });
    assert.equal(typeof token, 'string');
    assert.ok(token.length > 0);
    assert.equal(client.name, 'agent');
    assert.deepEqual(client.scopes, ['read', 'write']);
    assert.equal(client.enabled, true);
    assert.equal(client.lastUsedAt, null);
    assert.equal(typeof client.createdAt, 'number');

    const stored = db.prepare('SELECT token_hash, scopes FROM api_clients WHERE id = ?').get(client.id);
    assert.equal(stored.token_hash, hashToken(token), '库里只存 sha256');
    assert.deepEqual(JSON.parse(stored.scopes), ['read', 'write']);

    const found = await findApiClientByTokenHash(adb, hashToken(token));
    assert.ok(found);
    assert.equal(found.id, client.id);
    assert.equal(await findApiClientByTokenHash(adb, 'deadbeef'), null);

    await touchApiClient(adb, client.id);
    const touched = await findApiClientByTokenHash(adb, hashToken(token));
    assert.equal(typeof touched.lastUsedAt, 'number', '触达后记录 last_used_at');

    const list = await listApiClients(adb);
    assert.equal(list.length, 1);
    assert.equal(list[0].id, client.id);

    assert.equal(await setApiClientEnabled(adb, client.id, false), true);
    assert.equal(await findApiClientByTokenHash(adb, hashToken(token)), null, '禁用后按 hash 查不到');
    const list2 = await listApiClients(adb);
    assert.equal(list2[0].enabled, false);
    assert.equal(await setApiClientEnabled(adb, 'nope', true), false);
  });
});
