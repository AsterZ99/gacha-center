// 月卡仓库（ADR-009）：CRUD + 续费。
//
// 约定（docs/database.md / AGENTS §3）：
//   · 到期日是**游戏本地日** `DATE`（YYYY-MM-DD），不是时刻；因此这里全部按纯日期比较，
//     不做时区换算（时区只用于「今天是哪一天」与「已过期几天」的展示层计算）。
//   · `subscriptions.game_server_id` 必须带区服（ADR-003）；任何写入都带 `user_id`（M2 单用户固定 me）。
//   · 续费是**单事务**：SELECT ... FOR UPDATE → 写 `subscription_renewals` 台账 → 更新周期
//     → 作废旧周期未发提醒（ADR-007/009：已发历史保留，未发的一律 skipped）。
//
// 日期列读出时统一用 `DATE_FORMAT(..., '%Y-%m-%d')` 转成字符串，避免 mysql2 把 DATE 解析成
// 本地时区 Date 产生 ±1 天漂移（多时区坑，AGENTS §10）。
import type { Connection } from 'mysql2/promise';
import { withTransaction, type DbClient } from '../connection.ts';

const DEFAULT_USER_ID = 'me';
/** 月卡一个周期默认天数（ADR-009 / 需求 §5-C：月卡默认 30 天）。 */
const DEFAULT_CYCLE_DAYS = 30;

// ───────────────────────────── 对外类型 ─────────────────────────────

export interface SubscriptionRow {
  id: number;
  userId: string;
  gameServerId: string;
  /** 区服 IANA 时区（JOIN game_servers 取得），供路由算「游戏本地今天」 */
  timezone: string;
  accountLabel: string | null;
  planName: string;
  planType: string;
  /** YYYY-MM-DD */
  startsOn: string | null;
  /** YYYY-MM-DD */
  expiresOn: string;
  stackRule: string;
  remindEnabled: boolean;
  remindDaysBefore: number[] | null;
  channels: string[] | null;
  status: string;
  note: string | null;
  /** epoch ms（UTC） */
  createdAt: number;
  /** epoch ms（UTC） */
  updatedAt: number;
}

export interface RenewalRow {
  id: number;
  subscriptionId: number;
  /** YYYY-MM-DD（游戏本地续费日） */
  renewedOn: string;
  daysAdded: number;
  /** YYYY-MM-DD；首期无记录时为 null */
  expiresBefore: string | null;
  /** YYYY-MM-DD */
  expiresAfter: string;
  amount: number | null;
  currency: string | null;
  source: string;
  note: string | null;
  /** epoch ms（UTC） */
  createdAt: number;
}

export interface SubscriptionScope {
  userId?: string;
  /** 缺省 renewedOn / 「今天」基准用的时钟（epoch ms；route 层注入固定时钟便于测试） */
  now?: number;
}

export interface SubscriptionCreateInput {
  gameServerId: string;
  planName: string;
  planType?: string;
  accountLabel?: string | null;
  startsOn?: string | null;
  expiresOn: string;
  stackRule?: string;
  remindEnabled?: boolean;
  remindDaysBefore?: number[] | null;
  channels?: string[] | null;
  note?: string | null;
}

export interface SubscriptionPatchInput {
  expiresOn?: string;
  planName?: string;
  accountLabel?: string | null;
  stackRule?: string;
  remindEnabled?: boolean;
  remindDaysBefore?: number[] | null;
  channels?: string[] | null;
  note?: string | null;
  status?: string;
}

export interface RenewalInput {
  /** 缺省 = 30（月卡默认周期） */
  daysAdded?: number;
  /** 缺省 = 区服时区的今天 */
  renewedOn?: string;
  amount?: number;
  currency?: string;
  note?: string;
  source?: string;
}

// ───────────────────────────── 行映射 ─────────────────────────────

interface SubscriptionDbRow {
  id: number;
  user_id: string;
  game_server_id: string;
  timezone: string;
  account_label: string | null;
  plan_name: string;
  plan_type: string;
  starts_on: string | null;
  expires_on: string;
  stack_rule: string;
  remind_enabled: number;
  remind_days_before: unknown;
  channels: unknown;
  status: string;
  note: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface RenewalDbRow {
  id: number;
  subscription_id: number;
  renewed_on: string;
  days_added: number;
  expires_before: string | null;
  expires_after: string;
  amount: string | number | null;
  currency: string | null;
  source: string;
  note: string | null;
  created_at: Date | string;
}

/** 日期列读出为字符串（DATE_FORMAT），时刻列按 UTC 转 epoch ms。 */
const toEpochMs = (value: Date | string | null): number => {
  if (value == null) return 0;
  if (value instanceof Date) return value.getTime();
  return Date.parse(String(value));
};

/** JSON 列：mysql2 可能给已解析的数组，也可能给字符串（MariaDB JSON = LONGTEXT）。 */
function parseArray(value: unknown): unknown[] | null {
  if (value == null) return null;
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

const asStringArray = (value: unknown): string[] | null => {
  const list = parseArray(value);
  return list == null ? null : list.map(String);
};

const asNumberArray = (value: unknown): number[] | null => {
  const list = parseArray(value);
  return list == null ? null : list.map(Number);
};

const jsonParam = (value: unknown[] | null | undefined): string | null =>
  value == null ? null : JSON.stringify(value);

function mapSubscription(row: SubscriptionDbRow): SubscriptionRow {
  return {
    id: Number(row.id),
    userId: row.user_id,
    gameServerId: row.game_server_id,
    timezone: row.timezone,
    accountLabel: row.account_label,
    planName: row.plan_name,
    planType: row.plan_type,
    startsOn: row.starts_on,
    expiresOn: row.expires_on,
    stackRule: row.stack_rule,
    remindEnabled: Number(row.remind_enabled) === 1,
    remindDaysBefore: asNumberArray(row.remind_days_before),
    channels: asStringArray(row.channels),
    status: row.status,
    note: row.note,
    createdAt: toEpochMs(row.created_at),
    updatedAt: toEpochMs(row.updated_at),
  };
}

function mapRenewal(row: RenewalDbRow): RenewalRow {
  return {
    id: Number(row.id),
    subscriptionId: Number(row.subscription_id),
    renewedOn: row.renewed_on,
    daysAdded: Number(row.days_added),
    expiresBefore: row.expires_before,
    expiresAfter: row.expires_after,
    amount: row.amount == null ? null : Number(row.amount),
    currency: row.currency,
    source: row.source,
    note: row.note,
    createdAt: toEpochMs(row.created_at),
  };
}

// ───────────────────────────── 纯日期工具（游戏本地日，无时区换算） ─────────────────────────────

const DAY_MS = 86_400_000;

function dateOnlyToUtcMs(dateOnly: string): number {
  const [y, m, d] = dateOnly.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

/** 日期 + N 天（日历日，UTC 基准；日期本身就是游戏本地日，不需要 DST 补偿）。 */
export function addDaysToDateOnly(dateOnly: string, days: number): string {
  return new Date(dateOnlyToUtcMs(dateOnly) + days * DAY_MS).toISOString().slice(0, 10);
}

/** b - a 的日历天数差（可为负）。 */
export function diffDateOnly(a: string, b: string): number {
  return Math.round((dateOnlyToUtcMs(b) - dateOnlyToUtcMs(a)) / DAY_MS);
}

/** 在指定 IANA 时区里，「现在」是哪一个本地日（YYYY-MM-DD）。 */
export function localDateInTimeZone(timeZone: string, epochMs: number): string {
  const zone = safeTimeZone(timeZone);
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(new Date(epochMs));
    const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
    return `${get('year')}-${get('month')}-${get('day')}`;
  } catch {
    return new Date(epochMs).toISOString().slice(0, 10);
  }
}

function safeTimeZone(timeZone: string | null | undefined): string {
  if (!timeZone) return 'Asia/Shanghai';
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone }).format(0);
    return timeZone;
  } catch {
    return 'Asia/Shanghai';
  }
}

// ───────────────────────────── 查询 ─────────────────────────────

const SUBSCRIPTION_SELECT = `
  SELECT s.id, s.user_id, s.game_server_id, g.timezone, s.account_label, s.plan_name, s.plan_type,
         DATE_FORMAT(s.starts_on, '%Y-%m-%d') AS starts_on,
         DATE_FORMAT(s.expires_on, '%Y-%m-%d') AS expires_on,
         s.stack_rule, s.remind_enabled, s.remind_days_before, s.channels, s.status, s.note,
         s.created_at, s.updated_at
    FROM subscriptions s
    JOIN game_servers g ON g.id = s.game_server_id`;

/** 列表：JOIN 区服取 IANA 时区（路由算 daysRemaining 用）。 */
export async function listSubscriptions(
  conn: DbClient,
  options: SubscriptionScope = {},
): Promise<SubscriptionRow[]> {
  const userId = options.userId ?? DEFAULT_USER_ID;
  const [rows] = await conn.query(
    `${SUBSCRIPTION_SELECT}
     WHERE s.user_id = ?
     ORDER BY s.expires_on, s.id`,
    [userId],
  );
  return (rows as SubscriptionDbRow[]).map(mapSubscription);
}

/** 单条；不存在（或不属于该用户）→ null。 */
export async function getSubscription(
  conn: DbClient,
  id: number,
  options: SubscriptionScope = {},
): Promise<SubscriptionRow | null> {
  const userId = options.userId ?? DEFAULT_USER_ID;
  const [rows] = await conn.query(
    `${SUBSCRIPTION_SELECT} WHERE s.id = ? AND s.user_id = ?`,
    [id, userId],
  );
  const row = (rows as SubscriptionDbRow[])[0];
  return row ? mapSubscription(row) : null;
}

// ───────────────────────────── 创建 / 修改 ─────────────────────────────

/**
 * 新建月卡。
 * 默认值：`planType=monthly_card`、`stackRule=extend_from_expiry`、`remindEnabled=1`、`status=active`。
 * `remindDaysBefore` 不传时存 NULL（提醒层按需求 §5-E 用全局默认 [7,3,1]；显式给 [] 表示不提醒）。
 */
export async function createSubscription(
  conn: DbClient,
  input: SubscriptionCreateInput,
  options: SubscriptionScope = {},
): Promise<SubscriptionRow> {
  const userId = options.userId ?? DEFAULT_USER_ID;
  const [result] = await conn.query(
    `INSERT INTO subscriptions
       (user_id, game_server_id, account_label, plan_name, plan_type, starts_on, expires_on,
        stack_rule, remind_enabled, remind_days_before, channels, status, note, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))`,
    [
      userId,
      input.gameServerId,
      input.accountLabel ?? null,
      input.planName,
      input.planType ?? 'monthly_card',
      input.startsOn ?? null,
      input.expiresOn,
      input.stackRule ?? 'extend_from_expiry',
      input.remindEnabled === false ? 0 : 1,
      jsonParam(input.remindDaysBefore),
      jsonParam(input.channels),
      input.note ?? null,
    ],
  );
  const id = Number((result as { insertId: number }).insertId);
  const created = await getSubscription(conn, id, { userId });
  if (!created) throw new Error('新建月卡后读回失败');
  return created;
}

/** 只更新**给定字段**；不存在 → null。 `expires_on` 直接改（改期不做续费台账，续费走 renew）。 */
export async function patchSubscription(
  conn: DbClient,
  id: number,
  patch: SubscriptionPatchInput,
  options: SubscriptionScope = {},
): Promise<SubscriptionRow | null> {
  const userId = options.userId ?? DEFAULT_USER_ID;
  const sets: string[] = [];
  const params: unknown[] = [];

  if (patch.expiresOn !== undefined) {
    sets.push('expires_on = ?');
    params.push(patch.expiresOn);
  }
  if (patch.planName !== undefined) {
    sets.push('plan_name = ?');
    params.push(patch.planName);
  }
  if (patch.accountLabel !== undefined) {
    sets.push('account_label = ?');
    params.push(patch.accountLabel);
  }
  if (patch.stackRule !== undefined) {
    sets.push('stack_rule = ?');
    params.push(patch.stackRule);
  }
  if (patch.remindEnabled !== undefined) {
    sets.push('remind_enabled = ?');
    params.push(patch.remindEnabled ? 1 : 0);
  }
  if (patch.remindDaysBefore !== undefined) {
    sets.push('remind_days_before = ?');
    params.push(jsonParam(patch.remindDaysBefore));
  }
  if (patch.channels !== undefined) {
    sets.push('channels = ?');
    params.push(jsonParam(patch.channels));
  }
  if (patch.note !== undefined) {
    sets.push('note = ?');
    params.push(patch.note);
  }
  if (patch.status !== undefined) {
    sets.push('status = ?');
    params.push(patch.status);
  }
  sets.push('updated_at = UTC_TIMESTAMP(3)');
  params.push(id, userId);

  await conn.query(
    `UPDATE subscriptions SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`,
    params,
  );
  // 不用 affectedRows 判断存在性：值未变时它可能是 0（MySQL 语义），读回才准确。
  return getSubscription(conn, id, { userId });
}

// ───────────────────────────── 续费（单事务，ADR-009） ─────────────────────────────

/**
 * 按 `stackRule` 算续费后的到期日：
 *   · `extend_from_expiry` = 从**当前到期日**顺延（已过期也从原到期日顺延，不跳到今天）；
 *   · `stack`             = 与 `extend_from_expiry` **等价**（累加，语义保留给调用方/UI 区分）；
 *   · `extend_from_today` = 从**续费登记日（游戏本地今天）**起算；
 *   · `reset`             = 从续费登记日重新起算（同样以今天为基准）。
 */
function baselineDate(row: SubscriptionRow, renewedOn: string, stackRule: string): string {
  if (stackRule === 'extend_from_today' || stackRule === 'reset') return renewedOn;
  return row.expiresOn;
}

export interface RenewalResult {
  subscription: SubscriptionRow;
  renewal: RenewalRow;
}

/**
 * 登记续费：**单事务**完成 ①锁订阅 ②写台账 ③更新到期日/状态 ④作废旧周期未发提醒。
 * 订阅不存在（或不属于该用户）→ null；任一步失败 → ROLLBACK 并抛出。
 *
 * 作废范围：`status IN ('pending','failed') AND sent_at IS NULL`（claimed 在途保留，ADR-007：
 * 渠道真实成功后仍能 ack 记账）；已发（sent/acked，或带 sent_at）历史**保留**。
 */
export async function renewSubscription(
  conn: DbClient,
  id: number,
  input: RenewalInput,
  options: SubscriptionScope = {},
): Promise<RenewalResult | null> {
  const userId = options.userId ?? DEFAULT_USER_ID;
  const nowMs = options.now ?? Date.now();

  // 事务必须跑在**独占连接**上：连接池下并发续费各自 FOR UPDATE 串行，避免两次续费都从同一到期日计算。
  return withTransaction(conn, async (tx) => {
    const [locked] = await tx.query(
      `${SUBSCRIPTION_SELECT} WHERE s.id = ? AND s.user_id = ? FOR UPDATE`,
      [id, userId],
    );
    const lockedRow = (locked as SubscriptionDbRow[])[0];
    if (!lockedRow) return null;
    const before = mapSubscription(lockedRow);

    const renewedOn = input.renewedOn ?? localDateInTimeZone(before.timezone, nowMs);
    const daysAdded = input.daysAdded ?? DEFAULT_CYCLE_DAYS;
    const expiresAfter = addDaysToDateOnly(baselineDate(before, renewedOn, before.stackRule), daysAdded);

    const [insert] = await tx.query(
      `INSERT INTO subscription_renewals
         (subscription_id, renewed_on, days_added, expires_before, expires_after,
          amount, currency, source, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3))`,
      [
        id,
        renewedOn,
        daysAdded,
        before.expiresOn,
        expiresAfter,
        input.amount ?? null,
        input.currency ?? null,
        input.source ?? 'manual',
        input.note ?? null,
      ],
    );
    const renewalId = Number((insert as { insertId: number }).insertId);

    await tx.query(
      `UPDATE subscriptions SET expires_on = ?, status = 'active', updated_at = UTC_TIMESTAMP(3)
        WHERE id = ? AND user_id = ?`,
      [expiresAfter, id, userId],
    );

    // 旧周期**尚未发送**的提醒作废（作废理由落台账）；已发历史保留。
    // 关键：`claimed` 是"已领取、正在投递"的在途状态（ADR-007），不能作废 ——
    // 否则渠道真实发送成功后 ack 会因 status 已变而返回 conflict，成功回执永久丢失（复审反例）。
    // 在途行由领取侧按「周期键 != 当前 expires_on」排除，不会重复发送；回执成功仍记账。
    await tx.query(
      `UPDATE reminder_occurrences
          SET status = 'skipped', last_error = 'superseded_by_renewal', updated_at = UTC_TIMESTAMP(3)
        WHERE target_type = 'subscription' AND target_id = ?
          AND status IN ('pending', 'failed') AND sent_at IS NULL`,
      [id],
    );

    const subscription = await getSubscription(tx, id, { userId });
    const renewal = await getRenewal(tx, renewalId);
    if (!subscription || !renewal) throw new Error('续费后读回失败');
    return { subscription, renewal };
  });
}

const RENEWAL_SELECT = `
  SELECT id, subscription_id,
         DATE_FORMAT(renewed_on, '%Y-%m-%d') AS renewed_on,
         days_added,
         DATE_FORMAT(expires_before, '%Y-%m-%d') AS expires_before,
         DATE_FORMAT(expires_after, '%Y-%m-%d') AS expires_after,
         amount, currency, source, note, created_at
    FROM subscription_renewals`;

async function getRenewal(conn: DbClient, id: number): Promise<RenewalRow | null> {
  const [rows] = await conn.query(`${RENEWAL_SELECT} WHERE id = ?`, [id]);
  const row = (rows as RenewalDbRow[])[0];
  return row ? mapRenewal(row) : null;
}

/** 续费历史：按续费日倒序（同日按 id 倒序）。 */
export async function listRenewals(conn: DbClient, subscriptionId: number): Promise<RenewalRow[]> {
  const [rows] = await conn.query(
    `${RENEWAL_SELECT} WHERE subscription_id = ? ORDER BY renewed_on DESC, id DESC`,
    [subscriptionId],
  );
  return (rows as RenewalDbRow[]).map(mapRenewal);
}