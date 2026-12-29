// SQLite 契约测试：月卡订阅（建/改/列/详情、两次续费周期推进、续费历史、参数校验错误）
// + 周期任务完成（set 幂等、list 过滤）。
// 全部跑在**真实 SQLite**（:memory:）上，用 `openSqlite → migrateUpSqlite` 初始化，
// 与 MariaDB 版语义对齐验证。node:test。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { openSqlite, migrateUpSqlite, appliedSqliteMigrations, toAsyncDatabase, nowIso } from '../src/sqlite/index.ts';
import {
  listSubscriptions,
  getSubscription,
  createSubscription,
  patchSubscription,
  renewSubscription,
  listRenewals,
} from '../src/sqlite/repositories/subscriptions.ts';
import {
  listRecurringCompletions,
  setRecurringCompletion,
} from '../src/sqlite/repositories/recurring.ts';

/** 通过真实迁移建库，并种入 games / game_servers（外键 + JOIN 取 timezone 需要）。 */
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

describe('sqlite subscriptions repo', () => {
  it('迁移 0010/0011 已应用，subscriptions/subscription_renewals/recurring_task_completions 表存在', () => {
    const { db } = makeDb();
    const versions = appliedSqliteMigrations(db).map((m) => m.version);
    assert.ok(versions.includes('0010'), `applied=${versions.join(',')}`);
    assert.ok(versions.includes('0011'));
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    for (const t of ['subscriptions', 'subscription_renewals', 'recurring_task_completions']) {
      assert.ok(names.includes(t), `missing table ${t}`);
    }
  });

  it('创建：默认值、JSON 列、区服时区、epoch ms 时间；列表与详情一致', async () => {
    const { adb } = makeDb();
    const row = await createSubscription(adb, {
      gameServerId: 's1',
      planName: '月卡',
      startsOn: '2026-01-01',
      expiresOn: '2026-01-31',
      remindDaysBefore: [7, 3, 1],
      channels: ['web', 'email'],
      note: '首期',
    });
    assert.equal(typeof row.id, 'number');
    assert.equal(row.userId, 'me');
    assert.equal(row.gameServerId, 's1');
    assert.equal(row.timezone, 'Asia/Shanghai', 'JOIN 区服取 IANA 时区');
    assert.equal(row.planType, 'monthly_card', '默认 planType');
    assert.equal(row.stackRule, 'extend_from_expiry', '默认 stackRule');
    assert.equal(row.remindEnabled, true, '默认开启提醒');
    assert.deepEqual(row.remindDaysBefore, [7, 3, 1]);
    assert.deepEqual(row.channels, ['web', 'email']);
    assert.equal(row.startsOn, '2026-01-01');
    assert.equal(row.expiresOn, '2026-01-31');
    assert.equal(row.status, 'active');
    assert.equal(row.note, '首期');
    assert.equal(typeof row.createdAt, 'number', 'createdAt = epoch ms');
    assert.equal(typeof row.updatedAt, 'number');

    const list = await listSubscriptions(adb);
    assert.equal(list.length, 1);
    assert.equal(list[0].id, row.id);
    const got = await getSubscription(adb, row.id);
    assert.deepEqual(got, row);
  });

  it('创建：remindDaysBefore 不传存 null，显式 [] 表示不提醒', async () => {
    const { adb } = makeDb();
    const a = await createSubscription(adb, { gameServerId: 's1', planName: 'A', expiresOn: '2026-02-01' });
    assert.equal(a.remindDaysBefore, null);
    assert.equal(a.channels, null);
    const b = await createSubscription(adb, { gameServerId: 's1', planName: 'B', expiresOn: '2026-02-02', remindDaysBefore: [] });
    assert.deepEqual(b.remindDaysBefore, [], '显式 [] 应保留为空数组而非 null');
  });

  it('修改：只改给定字段；空数组保留；note 传 null 清空；不存在返回 null', async () => {
    const { adb } = makeDb();
    const row = await createSubscription(adb, {
      gameServerId: 's1', planName: '原名', expiresOn: '2026-01-31',
      remindDaysBefore: [7], channels: ['web'], note: '备注',
    });
    const patched = await patchSubscription(adb, row.id, {
      planName: '新名', expiresOn: '2026-02-15', remindEnabled: false, remindDaysBefore: [], note: null,
    });
    assert.ok(patched);
    assert.equal(patched.planName, '新名');
    assert.equal(patched.expiresOn, '2026-02-15');
    assert.equal(patched.remindEnabled, false);
    assert.deepEqual(patched.remindDaysBefore, []);
    assert.deepEqual(patched.channels, ['web'], '未给定的 channels 保留原值');
    assert.equal(patched.note, null, 'note 传 null 清空');
    assert.equal(patched.stackRule, 'extend_from_expiry', '未给定字段保留');
    assert.ok(patched.updatedAt >= row.updatedAt);

    assert.equal(await patchSubscription(adb, 9999, { planName: 'x' }), null, '不存在的 id → null');
    assert.equal(await getSubscription(adb, 9999), null);
  });

  it('两次独立续费各生效一次：到期周期逐次推进，续费历史逐条、金额保留', async () => {
    const { db, adb } = makeDb();
    const row = await createSubscription(adb, { gameServerId: 's1', planName: '月卡', expiresOn: '2026-01-31' });

    const r1 = await renewSubscription(adb, row.id, {
      daysAdded: 30, renewedOn: '2026-02-01', amount: 30, currency: 'CNY',
    }, { now: Date.parse('2026-02-01T03:00:00.000Z') });
    assert.ok(r1);
    assert.equal(r1.subscription.expiresOn, '2026-03-02', '从原到期日 +30 天');
    assert.equal(r1.subscription.status, 'active');
    assert.equal(r1.renewal.renewedOn, '2026-02-01');
    assert.equal(r1.renewal.daysAdded, 30);
    assert.equal(r1.renewal.expiresBefore, '2026-01-31');
    assert.equal(r1.renewal.expiresAfter, '2026-03-02');
    assert.equal(r1.renewal.amount, 30);
    assert.equal(r1.renewal.currency, 'CNY');
    assert.equal(r1.renewal.source, 'manual');
    assert.equal(typeof r1.renewal.createdAt, 'number');

    const r2 = await renewSubscription(adb, row.id, {
      daysAdded: 30, renewedOn: '2026-03-01', amount: 50,
    }, { now: Date.parse('2026-03-01T03:00:00.000Z') });
    assert.ok(r2);
    assert.equal(r2.subscription.expiresOn, '2026-04-01', '第二次续费在推进后的到期日上继续 +30 天');
    assert.equal(r2.renewal.expiresBefore, '2026-03-02');
    assert.equal(r2.renewal.expiresAfter, '2026-04-01');
    assert.equal(r2.renewal.amount, 50);

    // 详情是最新状态
    const latest = await getSubscription(adb, row.id);
    assert.equal(latest.expiresOn, '2026-04-01');

    // 续费历史：两条，按 renewed_on 倒序（同日按 id 倒序）
    const renewals = await listRenewals(adb, row.id);
    assert.equal(renewals.length, 2, '两次续费各一行台账');
    assert.deepEqual(renewals.map((r) => r.amount), [50, 30]);
    assert.deepEqual(renewals.map((r) => r.renewedOn), ['2026-03-01', '2026-02-01']);
    const count = db.prepare('SELECT COUNT(*) AS c FROM subscription_renewals WHERE subscription_id = ?').get(row.id);
    assert.equal(Number(count.c), 2, '库中确有两行续费记录');
  });

  it('参数校验 / 边界：未知订阅续费返回 null；未知区服创建被外键拒绝', async () => {
    const { adb } = makeDb();
    assert.equal(await renewSubscription(adb, 12345, { daysAdded: 30 }), null, '不存在的订阅 → null');
    await assert.rejects(
      () => createSubscription(adb, { gameServerId: 'does-not-exist', planName: 'X', expiresOn: '2026-01-31' }),
      /FOREIGN KEY|constraint/i,
      '未知 game_server_id 违反外键约束',
    );
    // 失败后不应留下半成品
    assert.equal((await listSubscriptions(adb)).length, 0);
  });

  it('列表按 expires_on、id 升序', async () => {
    const { adb } = makeDb();
    const late = await createSubscription(adb, { gameServerId: 's1', planName: 'late', expiresOn: '2026-05-01' });
    const early = await createSubscription(adb, { gameServerId: 's2', planName: 'early', expiresOn: '2026-01-01' });
    const list = await listSubscriptions(adb);
    assert.deepEqual(list.map((r) => r.id), [early.id, late.id]);
  });
});

describe('sqlite recurring completions repo', () => {
  const P = Date.parse('2026-11-24T16:00:00.000Z'); // 某个周期起点（epoch ms）
  const Q = P + 7 * 86_400_000;

  it('set 幂等：同一周期重复完成只保留一行；period_key 规范化为无小数毫秒串', async () => {
    const { db, adb } = makeDb();
    const first = await setRecurringCompletion(adb, { userId: 'me', taskId: 'genshin-abyss', periodStart: P, completed: true });
    assert.ok(first);
    assert.equal(first.taskId, 'genshin-abyss');
    assert.equal(first.periodStart, P);
    assert.equal(typeof first.completedAt, 'number');

    const second = await setRecurringCompletion(adb, { userId: 'me', taskId: 'genshin-abyss', periodStart: P, completed: true });
    assert.ok(second);
    assert.equal(second.periodStart, P);
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS c FROM recurring_task_completions').get().c), 1, '重复完成不新增行');
    const periodKey = db.prepare('SELECT period_key FROM recurring_task_completions').get().period_key;
    assert.equal(periodKey, String(P), 'period_key = epoch 毫秒字符串');
    assert.doesNotMatch(String(periodKey), /\./, 'period_key 不应带小数点');
  });

  it('list 过滤：按 taskIds；空 taskIds 返回 []；按 userId 隔离', async () => {
    const { adb } = makeDb();
    await setRecurringCompletion(adb, { userId: 'me', taskId: 'taskA', periodStart: P, completed: true });
    await setRecurringCompletion(adb, { userId: 'me', taskId: 'taskA', periodStart: Q, completed: true });
    await setRecurringCompletion(adb, { userId: 'me', taskId: 'taskB', periodStart: P, completed: true });
    await setRecurringCompletion(adb, { userId: 'other', taskId: 'taskA', periodStart: P, completed: true });

    const a = await listRecurringCompletions(adb, { userId: 'me', taskIds: ['taskA'] });
    assert.equal(a.length, 2, 'taskA 两个周期');
    assert.deepEqual(a.map((r) => r.periodStart).sort((x, y) => x - y), [P, Q]);

    const ab = await listRecurringCompletions(adb, { userId: 'me', taskIds: ['taskA', 'taskB'] });
    assert.equal(ab.length, 3);

    assert.deepEqual(await listRecurringCompletions(adb, { userId: 'me', taskIds: [] }), [], '空 taskIds 直接返回 []');
    assert.deepEqual(await listRecurringCompletions(adb, { userId: 'me', taskIds: ['nope'] }), []);
    const other = await listRecurringCompletions(adb, { userId: 'other', taskIds: ['taskA'] });
    assert.equal(other.length, 1, '按 userId 隔离');
  });

  it('completed=false 删除该周期完成行并返回 null；重复撤销幂等', async () => {
    const { db, adb } = makeDb();
    const set = await setRecurringCompletion(adb, { userId: 'me', taskId: 'taskA', periodStart: P, completed: true });
    assert.ok(set);
    assert.equal((await listRecurringCompletions(adb, { userId: 'me', taskIds: ['taskA'] })).length, 1);

    const undone = await setRecurringCompletion(adb, { userId: 'me', taskId: 'taskA', periodStart: P, completed: false });
    assert.equal(undone, null);
    assert.deepEqual(await listRecurringCompletions(adb, { userId: 'me', taskIds: ['taskA'] }), []);
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS c FROM recurring_task_completions').get().c), 0);

    // 再撤销一次（无行）也应幂等、不抛
    assert.equal(await setRecurringCompletion(adb, { userId: 'me', taskId: 'taskA', periodStart: P, completed: false }), null);
  });
});
