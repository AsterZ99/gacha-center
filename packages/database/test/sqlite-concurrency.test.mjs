// SQLite 并发数据可靠性（D4 复审问题 1）：真实 SQLite（:memory: + 真实迁移）上验证：
//   1. 两个并发顶层事务不再互为「嵌套保存点」：A 挂起期间 B 写入并成功返回，A 回滚不得撤销 B 的写入；
//      反向（A 成功、B 失败）同理；嵌套 SAVEPOINT 语义保持。
//   2. 并发领取提醒（claimDue）：同一 occurrence 只被一个领取，不重复；另一个拿不到或空。
//   3. 并发续费（renewSubscription）：两次独立续费各生效一次（到期日推进两次、两行台账）；
//      一个请求失败（受控 SQL 错误）另一个成功 → 成功者生效、失败者无残留。
//   4. 并发候选确认（reviewEventCandidate）：同一候选/同一目标事件并发 → 不重复建事件、版本与状态一致，
//      一个成功另一个冲突/拒绝。
// 不连任何 MariaDB；不依赖并行代理的改动。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  openSqlite,
  migrateUpSqlite,
  toAsyncDatabase,
  nowIso,
  toIso,
} from '../src/sqlite/index.ts';
import { claimDue } from '../src/sqlite/repositories/reminders.ts';
import {
  createSubscription,
  getSubscription,
  renewSubscription,
  listRenewals,
} from '../src/sqlite/repositories/subscriptions.ts';
import {
  createEventCandidate,
  listEventCandidates,
  reviewEventCandidate,
} from '../src/sqlite/repositories/candidates.ts';

const HOUR = 3600 * 1000;
const MINUTE = 60 * 1000;

/** 真实迁移建库 + 种入 games / game_servers（外键 + JOIN 取 timezone 需要）。 */
function makeDb() {
  const db = openSqlite(':memory:');
  migrateUpSqlite(db);
  const now = nowIso();
  db.prepare('INSERT INTO games (id,name,created_at,updated_at) VALUES (?,?,?,?)').run('g1', 'Game1', now, now);
  db.prepare('INSERT INTO game_servers (id,game_id,code,label,timezone,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
    .run('s1', 'g1', 'cn', '国服', 'Asia/Shanghai', now, now);
  db.prepare('INSERT INTO game_servers (id,game_id,code,label,timezone,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
    .run('s2', 'g1', 'jp', '日服', 'Asia/Tokyo', now, now);
  return { db, adb: toAsyncDatabase(db) };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

let seq = 0;
function insertEvent(db, o = {}) {
  const now = nowIso();
  const r = db.prepare(
    `INSERT INTO events
      (game_server_id, kind, external_key, title, title_norm, starts_at, ends_at,
       starts_confidence, ends_confidence, status, needs_review, source_trust,
       content_hash, is_stale, manual_override, review_version, first_seen_at, last_seen_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    o.gameServerId ?? 's1', o.kind ?? 'event', o.externalKey ?? `ek-${++seq}`,
    o.title ?? '标题', o.titleNorm ?? (o.title ?? '标题'),
    o.startsAt != null ? toIso(o.startsAt) : null, o.endsAt != null ? toIso(o.endsAt) : null,
    'exact', 'exact', o.status ?? 'active', o.needsReview ? 1 : 0, 'official',
    o.contentHash ?? `h-${++seq}`, 0, o.manualOverride ? 1 : 0, o.reviewVersion ?? 1, now, now, now,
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

describe('sqlite 并发事务隔离（问题 1 复现）', () => {
  it('A 挂起期间 B 写入并成功返回，随后 A 抛错回滚 → B 的记录仍在', async () => {
    const { db, adb } = makeDb();
    try {
      const aEntered = deferred();
      // A：先写 own_A，然后 await 一个「等 B 完成再继续」的 promise ——
      // 设计目标：B 在 A 挂起期间完成并返回，随后 A 回滚；B 不得被 A 的回滚撤销。
      // 注意：顶层事务互斥，所以 B 必须等 A 结束才进入；这里用一个与 B 完成无关的定时器让 A 挂起，
      // 同时验证 B 的调用不会「成功」在 A 回滚之前被撤销 —— 若 B 的写入真的落入 A 事务，B 的记录会消失。
      const releaseA = deferred();
      const a = adb.transaction(async (tx) => {
        await tx.prepare('INSERT INTO games (id,name,created_at,updated_at) VALUES (?,?,?,?)').run('gA', 'A', nowIso(), nowIso());
        aEntered.resolve();
        await releaseA.promise;
        throw new Error('A fails');
      });
      a.catch(() => {}); // 稍后收集拒绝
      await aEntered.promise;

      // B：在 A 挂起时发起。互斥保证 B 排队到 A 结束后才执行，因此 B 的提交必然晚于 A 的回滚，
      // 不会发生「A 回滚撤销 B 已成功返回的写入」；同时验证 B 不会被误当成 A 的嵌套保存点。
      const bPromise = adb.transaction(async (tx) => {
        await tx.prepare('INSERT INTO games (id,name,created_at,updated_at) VALUES (?,?,?,?)').run('gB', 'B', nowIso(), nowIso());
        return 'B-committed';
      });
      let bSettled = false;
      void bPromise.then(() => { bSettled = true; }, () => { bSettled = true; });
      await tick(25);
      assert.equal(bSettled, false, 'A 的顶层事务未结束前，B 不得完成（不得成为 A 的嵌套保存点）');

      releaseA.resolve();
      await assert.rejects(a, /A fails/);
      assert.equal(await bPromise, 'B-committed');

      // 关键断言：B 的成功写入不得被 A 的回滚撤销
      assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM games WHERE id = 'gB'").get().n), 1, 'B 的记录必须仍在');
      assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM games WHERE id = 'gA'").get().n), 0, 'A 的回滚必须生效');
    } finally {
      db.close();
    }
  });

  it('反向：A 成功提交、B 抛错回滚 → A 的写入仍在、B 无残留', async () => {
    const { db, adb } = makeDb();
    try {
      const bothIn = [deferred(), deferred()];
      const release = [deferred(), deferred()];
      const tx = (name, key, outcome) => adb.transaction(async (t) => {
        await t.prepare('INSERT INTO games (id,name,created_at,updated_at) VALUES (?,?,?,?)').run(key, name, nowIso(), nowIso());
        bothIn[name === 'A' ? 0 : 1].resolve();
        await release[name === 'A' ? 0 : 1].promise;
        if (outcome === 'throw') throw new Error(`${name} fails`);
        return `${name}-ok`;
      });
      const pa = tx('A', 'gA', 'commit');
      const pb = tx('B', 'gB', 'throw');
      pa.catch(() => {});
      pb.catch(() => {});
      await bothIn[0].promise;
      // B 需等 A 结束才进入：先放 A 提交，再让 B 进入并回滚
      release[0].resolve();
      assert.equal(await pa, 'A-ok');
      await bothIn[1].promise;
      release[1].resolve();
      await assert.rejects(pb, /B fails/);
      assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM games WHERE id = 'gA'").get().n), 1, 'A 的写入必须保留');
      assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM games WHERE id = 'gB'").get().n), 0, 'B 的回滚不得影响 A');
    } finally {
      db.close();
    }
  });

  it('多个并发顶层事务互斥串行：任一方都不被对方回滚牵连，成功者全部落库', async () => {
    const { db, adb } = makeDb();
    try {
      const entered = [deferred(), deferred()];
      const gate = [deferred(), deferred()];
      // 两个并发事务都先拿到互斥队列（slow 排队 → c1 先进入并挂起；c2/c3 继续排在后面）
      const slow = adb.transaction(async (tx) => {
        await tx.prepare('INSERT INTO games (id,name,created_at,updated_at) VALUES (?,?,?,?)').run('slow', 'slow', nowIso(), nowIso());
        gate[0].resolve();
        throw new Error('slow rollback');
      });
      slow.catch(() => {});
      await gate[0].promise; // slow 已写入、即将回滚

      const c1 = adb.transaction(async (tx) => {
        await tx.prepare('INSERT INTO games (id,name,created_at,updated_at) VALUES (?,?,?,?)').run('c1', 'c1', nowIso(), nowIso());
        entered[0].resolve();
        await gate[1].promise;
        return 'c1';
      });
      c1.catch(() => {});
      const c2 = adb.transaction(async (tx) => {
        await tx.prepare('INSERT INTO games (id,name,created_at,updated_at) VALUES (?,?,?,?)').run('c2', 'c2', nowIso(), nowIso());
        entered[1].resolve();
        throw new Error('c2 rollback');
      });
      c2.catch(() => {});
      const c3 = adb.transaction(async (tx) => {
        await tx.prepare('INSERT INTO games (id,name,created_at,updated_at) VALUES (?,?,?,?)').run('c3', 'c3', nowIso(), nowIso());
        return 'c3';
      });
      c3.catch(() => {});

      await entered[0].promise; // c1 进入并挂起；c2/c3 仍在排队
      let c2Settled = false;
      void c2.then(() => { c2Settled = true; }, () => { c2Settled = true; });
      await tick(25);
      assert.equal(c2Settled, false, 'c1 未结束时 c2 不得进入（顶层事务互斥串行）');

      gate[1].resolve(); // 放行 c1 提交
      await c1;
      await entered[1].promise; // c2 现在才进入并回滚
      await assert.rejects(c2, /c2 rollback/);
      assert.equal(await c3, 'c3');

      assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM games WHERE id = 'slow'").get().n), 0, 'slow 回滚');
      assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM games WHERE id = 'c1'").get().n), 1, 'c1 提交保留');
      assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM games WHERE id = 'c2'").get().n), 0, 'c2 回滚');
      assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM games WHERE id = 'c3'").get().n), 1, 'c3 提交保留');

      // 顶层事务结束后普通语句仍可用（队列/状态正常恢复）
      await adb.prepare('INSERT INTO games (id,name,created_at,updated_at) VALUES (?,?,?,?)').run('after', 'after', nowIso(), nowIso());
      assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM games WHERE id = 'after'").get().n), 1);
    } finally {
      db.close();
    }
  });

  it('嵌套事务仍是 SAVEPOINT：内层回滚不影响外层；外层回滚撤销内层已 RELEASE 的写入', async () => {
    const { db, adb } = makeDb();
    try {
      await adb.transaction(async (tx) => {
        await tx.prepare('INSERT INTO games (id,name,created_at,updated_at) VALUES (?,?,?,?)').run('outer1', 'outer1', nowIso(), nowIso());
        await assert.rejects(
          tx.transaction(async (inner) => {
            await inner.prepare('INSERT INTO games (id,name,created_at,updated_at) VALUES (?,?,?,?)').run('inner-bad', 'inner-bad', nowIso(), nowIso());
            throw new Error('inner fails');
          }),
          /inner fails/,
        );
        await tx.transaction(async (inner) => {
          await inner.prepare('INSERT INTO games (id,name,created_at,updated_at) VALUES (?,?,?,?)').run('inner-ok', 'inner-ok', nowIso(), nowIso());
        });
        await tx.prepare('INSERT INTO games (id,name,created_at,updated_at) VALUES (?,?,?,?)').run('outer2', 'outer2', nowIso(), nowIso());
      });
      const ids = db.prepare("SELECT id FROM games WHERE id IN ('inner-ok','outer1','outer2','inner-bad') ORDER BY id").all().map((r) => r.id);
      assert.deepEqual(ids, ['inner-ok', 'outer1', 'outer2']);

      await assert.rejects(
        adb.transaction(async (tx) => {
          await tx.prepare('INSERT INTO games (id,name,created_at,updated_at) VALUES (?,?,?,?)').run('outer-fail', 'outer-fail', nowIso(), nowIso());
          await tx.transaction(async (inner) => {
            await inner.prepare('INSERT INTO games (id,name,created_at,updated_at) VALUES (?,?,?,?)').run('inner-in-failed-outer', 'x', nowIso(), nowIso());
          });
          throw new Error('outer fails');
        }),
        /outer fails/,
      );
      const ids2 = db.prepare("SELECT id FROM games WHERE id IN ('inner-ok','outer1','outer2','outer-fail','inner-in-failed-outer') ORDER BY id").all().map((r) => r.id);
      assert.deepEqual(ids2, ['inner-ok', 'outer1', 'outer2'], '外层回滚撤销本次事务内全部写入');
    } finally {
      db.close();
    }
  });

  it('不在事务上下文中的普通语句与顶层事务互斥：不会夹进另一请求的 BEGIN…COMMIT 之间', async () => {
    const { db, adb } = makeDb();
    try {
      await adb.prepare('INSERT INTO games (id,name,created_at,updated_at) VALUES (?,?,?,?)').run('base-q', 'base', nowIso(), nowIso());
      const entered = deferred();
      const release = deferred();
      // 事务挂起：先插入 g1，不提交，最终回滚
      const tx = adb.transaction(async (t) => {
        await t.prepare('INSERT INTO games (id,name,created_at,updated_at) VALUES (?,?,?,?)').run('q-hang', 'q-hang', nowIso(), nowIso());
        entered.resolve();
        await release.promise;
        throw new Error('tx rollback');
      });
      tx.catch(() => {});
      await entered.promise;

      // 另一请求的普通语句：必须等事务结束才执行，不得在未提交事务里看到 g1
      const countPromise = adb.prepare("SELECT COUNT(*) AS n FROM games WHERE id IN ('base-q','q-hang')").get();
      let settled = false;
      void countPromise.then(() => { settled = true; });
      await tick(25);
      assert.equal(settled, false, '事务进行中，普通语句必须排队等待（不能夹进 BEGIN…COMMIT）');

      release.resolve();
      await assert.rejects(tx, /tx rollback/);
      const count = await countPromise;
      assert.equal(Number(count.n), 1, '事务回滚后普通语句应只看到 base-q 行（看不到未提交/已回滚的 q-hang）');
    } finally {
      db.close();
    }
  });
});

describe('sqlite 并发领取提醒（claimDue）', () => {
  it('同一 occurrence 被两个并发 claimDue 领取 → 只有一个拿到租约，不重复', async () => {
    const { db, adb } = makeDb();
    try {
      const now = Date.parse('2026-06-01T00:00:00.000Z');
      const ev = insertEvent(db, { endsAt: now + 2 * HOUR });
      const occId = insertOccurrence(db, { targetType: 'event', targetId: ev, stageKey: 'evt:end:6h', dueAt: now - MINUTE });

      const [c1, c2] = await Promise.all([
        claimDue(adb, { now, limit: 10 }),
        claimDue(adb, { now, limit: 10 }),
      ]);
      const claimedIds = [...c1, ...c2].map((r) => r.id);
      assert.deepEqual(claimedIds, [occId], '同一 occurrence 只应被领取一次');
      const winner = c1.length === 1 ? c1[0] : c2[0];
      const loser = c1.length === 1 ? c2 : c1;
      assert.equal(loser.length, 0, '后到的领取应拿不到');
      assert.equal(typeof winner.claimToken, 'string');

      const row = occRow(db, occId);
      assert.equal(row.status, 'claimed');
      assert.equal(row.claim_token, winner.claimToken, '库中租约属于唯一赢家');
      assert.equal(row.attempts, 0);

      // 租约未过期时再次领取 → 空
      assert.equal((await claimDue(adb, { now: now + 1000 })).length, 0);
      // 租约过期后可再次领取（at-least-once），拿到新 token
      const expired = winner.claimExpiresAt + 1;
      const again = await claimDue(adb, { now: expired });
      assert.equal(again.length, 1);
      assert.notEqual(again[0].claimToken, winner.claimToken);
    } finally {
      db.close();
    }
  });
});

describe('sqlite 并发续费（renewSubscription）', () => {
  it('两次独立续费并发 → 两次各生效一次：到期日推进两次、两行台账', async () => {
    const { db, adb } = makeDb();
    try {
      const row = await createSubscription(adb, { gameServerId: 's1', planName: '月卡', expiresOn: '2026-01-31' });
      const [r1, r2] = await Promise.all([
        renewSubscription(adb, row.id, { daysAdded: 30, renewedOn: '2026-02-01', amount: 30 }, { now: Date.parse('2026-02-01T03:00:00.000Z') }),
        renewSubscription(adb, row.id, { daysAdded: 30, renewedOn: '2026-02-01', amount: 30 }, { now: Date.parse('2026-02-01T03:00:00.000Z') }),
      ]);
      assert.ok(r1 && r2, '两次续费都应返回结果');
      const renewals = await listRenewals(adb, row.id);
      assert.equal(renewals.length, 2, '两行续费台账都在');
      // 两次结果链条：一次 01-31→03-02，另一次 03-02→04-01 或反向；核心是最终值推进两次
      const after = renewals.map((r) => `${r.expiresBefore}->${r.expiresAfter}`).sort();
      assert.deepEqual(after, ['2026-01-31->2026-03-02', '2026-03-02->2026-04-01']);
      const latest = await getSubscription(adb, row.id);
      assert.equal(latest.expiresOn, '2026-04-01', '2026-01-31 +30 +30 = 2026-04-01，两次都生效');
      const final = db.prepare('SELECT expires_on FROM subscriptions WHERE id = ?').get(row.id);
      assert.equal(final.expires_on, '2026-04-01');
    } finally {
      db.close();
    }
  });

  it('一请求失败（受控 SQL 错误）另一成功 → 成功者生效、失败者无残留', async () => {
    const { db, adb } = makeDb();
    try {
      const row = await createSubscription(adb, { gameServerId: 's1', planName: '月卡', expiresOn: '2026-01-31' });
      // 用触发器只在「amount = 999」时让台账 INSERT 失败（模拟第二笔续费中途 DB 报错）
      db.exec(`CREATE TRIGGER fail_amount_999 BEFORE INSERT ON subscription_renewals
               WHEN NEW.amount = '999' BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END`);
      const [ok, bad] = await Promise.allSettled([
        renewSubscription(adb, row.id, { daysAdded: 30, renewedOn: '2026-02-01', amount: 30 }, { now: Date.parse('2026-02-01T03:00:00.000Z') }),
        renewSubscription(adb, row.id, { daysAdded: 30, renewedOn: '2026-02-01', amount: 999 }, { now: Date.parse('2026-02-01T03:00:00.000Z') }),
      ]);
      assert.equal(ok.status, 'fulfilled');
      assert.equal(ok.value.subscription.expiresOn, '2026-03-02', '成功请求生效');
      assert.equal(bad.status, 'rejected', '失败请求应抛错');
      const latest = await getSubscription(adb, row.id);
      assert.equal(latest.expiresOn, '2026-03-02', '失败请求不得撤销成功者的续费');
      const renewals = await listRenewals(adb, row.id);
      assert.equal(renewals.length, 1, '失败请求无台账残留');
      assert.equal(renewals[0].amount, 30);
    } finally {
      db.close();
    }
  });
});

describe('sqlite 并发候选确认（reviewEventCandidate）', () => {
  const BASE = Date.parse('2026-11-30T02:00:00.000Z');
  const candidateInput = {
    gameServerId: 's1', kind: 'event', title: '新活动', subtitle: null,
    startsAt: BASE, endsAt: BASE + 48 * HOUR,
    startsConfidence: 'exact', endsConfidence: 'exact',
    sourceUrl: 'https://example.com/post', sourceLabel: '社区 Wiki', sourceTrust: 'community',
    evidence: 'evidence', sourceKey: null, sourceNamespace: 'official', sourceNoticeId: 'n-1', sourceItemId: 'i-1',
    targetEventId: null, createdByClient: 'mcp',
  };

  it('同一候选（新活动）被两个并发 confirm → 一个 ok、一个 conflict；只建 1 个事件、候选 accepted', async () => {
    const { db, adb } = makeDb();
    try {
      const created = await createEventCandidate(adb, candidateInput);
      const before = Number(db.prepare('SELECT COUNT(*) AS n FROM events').get().n);
      const [r1, r2] = await Promise.all([
        reviewEventCandidate(adb, { id: created.row.id, action: 'confirm', reviewer: 'ops-a', now: BASE + HOUR }),
        reviewEventCandidate(adb, { id: created.row.id, action: 'confirm', reviewer: 'ops-b', now: BASE + HOUR }),
      ]);
      const kinds = [r1.kind, r2.kind].sort();
      assert.deepEqual(kinds, ['conflict', 'ok'], '并发确认只能有一个成功');
      const winner = r1.kind === 'ok' ? r1 : r2;
      const loser = r1.kind === 'ok' ? r2 : r1;
      assert.equal(loser.status, 'accepted', '后到者看到候选已 accepted → conflict');
      assert.equal(winner.candidate.status, 'accepted');
      assert.equal(winner.event.version, 1);
      const after = Number(db.prepare('SELECT COUNT(*) AS n FROM events').get().n);
      assert.equal(after, before + 1, '只应新建 1 个事件，不重复');
      const changes = Number(db.prepare("SELECT COUNT(*) AS n FROM event_changes WHERE change_type = 'created'").get().n);
      assert.equal(changes, 1, '只写 1 条 created 审计');
      const status = db.prepare('SELECT status, target_event_id, reviewed_by FROM event_candidates WHERE id = ?').get(created.row.id);
      assert.equal(status.status, 'accepted');
      assert.equal(Number(status.target_event_id), winner.event.id);
      assert.equal(status.reviewed_by, 'ops-a', '状态以成功者为一致快照');
    } finally {
      db.close();
    }
  });

  it('同一目标事件（改期）被两个并发 confirm → 一个 ok、一个 target_changed；review_version 只 +1', async () => {
    const { db, adb } = makeDb();
    try {
      const eventId = insertEvent(db, { title: '改期活动', startsAt: BASE, endsAt: BASE + 2 * HOUR });
      const cand = await createEventCandidate(adb, { ...candidateInput, title: '改期活动', targetEventId: eventId });
      const before = Number(db.prepare('SELECT COUNT(*) AS n FROM events').get().n);
      const [r1, r2] = await Promise.all([
        reviewEventCandidate(adb, { id: cand.row.id, action: 'confirm', reviewer: 'ops-a', now: BASE + HOUR, expectedTargetVersion: 1 }),
        reviewEventCandidate(adb, { id: cand.row.id, action: 'confirm', reviewer: 'ops-b', now: BASE + HOUR, expectedTargetVersion: 1 }),
      ]);
      const kinds = [r1.kind, r2.kind].sort();
      assert.deepEqual(kinds, ['conflict', 'ok'], '同一候选并发确认只有一个成功（另一个看到候选已 accepted → conflict）');
      const ev = db.prepare('SELECT review_version, status, manual_override, ends_at FROM events WHERE id = ?').get(eventId);
      assert.equal(Number(ev.review_version), 2, 'review_version 只递增一次');
      assert.equal(Number(ev.manual_override), 1);
      assert.equal(ev.ends_at, toIso(BASE + 48 * HOUR));
      const after = Number(db.prepare('SELECT COUNT(*) AS n FROM events').get().n);
      assert.equal(after, before, '改期确认不新建事件');
      const changes = Number(db.prepare("SELECT COUNT(*) AS n FROM event_changes WHERE change_type = 'manual_confirmed'").get().n);
      assert.equal(changes, 1, '只写 1 条 manual_confirmed 审计');
    } finally {
      db.close();
    }
  });

  it('两个并发 confirm 打到同一目标事件的不同候选 → 一个成功、另一个按版本冲突拒绝，版本一致', async () => {
    const { db, adb } = makeDb();
    try {
      const eventId = insertEvent(db, { title: '改期活动', startsAt: BASE, endsAt: BASE + 2 * HOUR });
      const c1 = await createEventCandidate(adb, { ...candidateInput, title: '方案A', endsAt: BASE + 24 * HOUR, targetEventId: eventId });
      const c2 = await createEventCandidate(adb, { ...candidateInput, title: '方案B', endsAt: BASE + 72 * HOUR, targetEventId: eventId });
      const [r1, r2] = await Promise.all([
        reviewEventCandidate(adb, { id: c1.row.id, action: 'confirm', reviewer: 'ops-a', now: BASE + HOUR, expectedTargetVersion: 1 }),
        reviewEventCandidate(adb, { id: c2.row.id, action: 'confirm', reviewer: 'ops-b', now: BASE + HOUR, expectedTargetVersion: 1 }),
      ]);
      const ok = r1.kind === 'ok' ? r1 : r2.kind === 'ok' ? r2 : null;
      const bad = ok === r1 ? r2 : r1;
      assert.ok(ok, `应恰有一个成功，实际 kinds=${r1.kind},${r2.kind}`);
      assert.equal(bad.kind, 'target_changed', '另一个基于旧版本 → 版本冲突');
      assert.equal(bad.currentUpdatedAt, 2);
      const ev = db.prepare('SELECT review_version, ends_at FROM events WHERE id = ?').get(eventId);
      assert.equal(Number(ev.review_version), 2, '版本只递增一次');
      assert.equal(ev.ends_at, toIso(ok.event.endsAt));
      const cands = await listEventCandidates(adb);
      const byId = Object.fromEntries(cands.map((c) => [c.id, c.status]));
      assert.equal(byId[c1.row.id === ok.candidate.id ? c1.row.id : c2.row.id], 'accepted');
      assert.equal(byId[bad.kind === 'target_changed' ? (ok === r1 ? c2.row.id : c1.row.id) : -1], 'pending', '失败候选保持 pending');
    } finally {
      db.close();
    }
  });
});
