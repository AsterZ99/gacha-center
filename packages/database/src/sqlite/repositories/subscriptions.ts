// SQLite 版「月卡订阅 + 续费」仓库 —— 与 MariaDB src/repositories/subscriptions.ts
// 同名同返回结构（类型直接从 MariaDB 版 `import type` 复用，运行时零依赖）。
//
// 语义复刻要点（与 MariaDB 版一致）：
//   · 到期日/续费日是**游戏本地日** `YYYY-MM-DD`（DATE 语义），按纯日期比较，不做时区换算；
//     时区只用于「今天是哪一天」（renewedOn 缺省 = 区服 IANA 时区的今天）。
//   · 续费是**单事务**：锁订阅 → 写 `subscription_renewals` 台账 → 更新到期日/状态（周期推进）
//     → 作废旧周期未发提醒（若该后端已有 reminder_occurrences 表，见下方 guarded 逻辑）。
//   · 每次续费=一行台账；两次独立续费各生效一次，周期逐次推进。
//   · 时刻字段（created_at/updated_at）返回 epoch ms；日期字段返回 `YYYY-MM-DD` 字符串。
//   · JSON 列（remind_days_before/channels）在 SQLite 里是 TEXT，读写两端用 JSON 转换。
//
// 方言差异：SQLite 无 `SELECT ... FOR UPDATE`，但 `BEGIN IMMEDIATE`（AsyncDatabase.transaction）
// 已取得写锁，事务内先读后写即等价于 MariaDB 的 FOR UPDATE 串行化语义。
import type { AsyncDatabase } from '../connection.ts';
import { isoToMs, nowIso } from '../connection.ts';
import type {
  RenewalInput,
  RenewalResult,
  RenewalRow,
  SubscriptionCreateInput,
  SubscriptionPatchInput,
  SubscriptionRow,
  SubscriptionScope,
} from '../../repositories/subscriptions.ts';

// 复用 MariaDB 版的行/入参类型，保证「同返回结构」；type-only 导出，无运行时耦合。
export type {
  RenewalInput,
  RenewalResult,
  RenewalRow,
  SubscriptionCreateInput,
  SubscriptionPatchInput,
  SubscriptionRow,
  SubscriptionScope,
};

const DEFAULT_USER_ID = 'me';
/** 月卡一个周期默认天数（ADR-009 / 需求 §5-C：月卡默认 30 天）。 */
const DEFAULT_CYCLE_DAYS = 30;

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
  remind_days_before: string | null;
  channels: string | null;
  status: string;
  note: string | null;
  created_at: string;
  updated_at: string;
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
  created_at: string;
}

/** 时刻列 TEXT（UTC ISO8601）→ epoch ms；NULL → 0（与 MariaDB 版 toEpochMs 一致）。 */
const toEpochMs = (value: string | null): number => {
  if (value == null) return 0;
  return isoToMs(value) ?? 0;
};

/** JSON 列：SQLite 里是 TEXT，解析失败按 null（与 MariaDB 版容错一致）。 */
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

function safeTimeZone(timeZone: string | null | undefined): string {
  if (!timeZone) return 'Asia/Shanghai';
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone }).format(0);
    return timeZone;
  } catch {
    return 'Asia/Shanghai';
  }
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

// ───────────────────────────── 查询 ─────────────────────────────

const SUBSCRIPTION_SELECT = `
  SELECT s.id, s.user_id, s.game_server_id, g.timezone, s.account_label, s.plan_name, s.plan_type,
         s.starts_on, s.expires_on,
         s.stack_rule, s.remind_enabled, s.remind_days_before, s.channels, s.status, s.note,
         s.created_at, s.updated_at
    FROM subscriptions s
    JOIN game_servers g ON g.id = s.game_server_id`;

/** 列表：JOIN 区服取 IANA 时区（路由算 daysRemaining 用）；按到期日、id 升序。 */
export async function listSubscriptions(
  db: AsyncDatabase,
  options: SubscriptionScope = {},
): Promise<SubscriptionRow[]> {
  const userId = options.userId ?? DEFAULT_USER_ID;
  const rows = await db
    .prepare(`${SUBSCRIPTION_SELECT} WHERE s.user_id = ? ORDER BY s.expires_on, s.id`)
    .all<SubscriptionDbRow>(userId);
  return rows.map(mapSubscription);
}

/** 单条；不存在（或不属于该用户）→ null。 */
export async function getSubscription(
  db: AsyncDatabase,
  id: number,
  options: SubscriptionScope = {},
): Promise<SubscriptionRow | null> {
  const userId = options.userId ?? DEFAULT_USER_ID;
  const row = await db
    .prepare(`${SUBSCRIPTION_SELECT} WHERE s.id = ? AND s.user_id = ?`)
    .get<SubscriptionDbRow>(id, userId);
  return row ? mapSubscription(row) : null;
}

// ───────────────────────────── 创建 / 修改 ─────────────────────────────

/**
 * 新建月卡。
 * 默认值：`planType=monthly_card`、`stackRule=extend_from_expiry`、`remindEnabled=1`、`status=active`。
 * `remindDaysBefore` 不传时存 NULL（提醒层按全局默认 [7,3,1]；显式给 [] 表示不提醒）。
 */
export async function createSubscription(
  db: AsyncDatabase,
  input: SubscriptionCreateInput,
  options: SubscriptionScope = {},
): Promise<SubscriptionRow> {
  const userId = options.userId ?? DEFAULT_USER_ID;
  const now = nowIso();
  const result = await db
    .prepare(
      `INSERT INTO subscriptions
         (user_id, game_server_id, account_label, plan_name, plan_type, starts_on, expires_on,
          stack_rule, remind_enabled, remind_days_before, channels, status, note, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
    )
    .run(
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
      now,
      now,
    );
  const id = Number(result.lastInsertRowid);
  const created = await getSubscription(db, id, { userId });
  if (!created) throw new Error('新建月卡后读回失败');
  return created;
}

/** 只更新**给定字段**；不存在 → null。`expires_on` 直接改（改期不做续费台账，续费走 renew）。 */
export async function patchSubscription(
  db: AsyncDatabase,
  id: number,
  patch: SubscriptionPatchInput,
  options: SubscriptionScope = {},
): Promise<SubscriptionRow | null> {
  const userId = options.userId ?? DEFAULT_USER_ID;
  const sets: string[] = [];
  const params: (string | number | null)[] = [];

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
  sets.push('updated_at = ?');
  params.push(nowIso());
  params.push(id, userId);

  await db
    .prepare(`UPDATE subscriptions SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`)
    .run(...params);
  // 不用 changes 判断存在性：值未变时 SQLite 也可能报 0；读回才准确（与 MariaDB 版一致）。
  return getSubscription(db, id, { userId });
}

// ───────────────────────────── 续费（单事务，ADR-009） ─────────────────────────────

/**
 * 按 `stackRule` 算续费后的到期日：
 *   · `extend_from_expiry` = 从**当前到期日**顺延（已过期也从原到期日顺延，不跳到今天）；
 *   · `stack`             = 与 `extend_from_expiry` 等价（累加，语义保留给调用方/UI 区分）；
 *   · `extend_from_today` = 从**续费登记日（游戏本地今天）**起算；
 *   · `reset`             = 从续费登记日重新起算。
 */
function baselineDate(row: SubscriptionRow, renewedOn: string, stackRule: string): string {
  if (stackRule === 'extend_from_today' || stackRule === 'reset') return renewedOn;
  return row.expiresOn;
}

/** 该后端是否已建 reminder_occurrences 表（提醒切片尚未移植到 SQLite 时不存在）。 */
async function hasReminderOccurrences(db: AsyncDatabase): Promise<boolean> {
  const row = await db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'reminder_occurrences' LIMIT 1")
    .get<{ name: string }>();
  return Boolean(row);
}

/**
 * 作废旧周期**尚未发送**的提醒（作废理由落 last_error）；已发历史保留。
 * 仅当 reminder_occurrences 已存在时执行 —— 提醒切片未移植前是无害 no-op；移植后自动生效，
 * 语义与 MariaDB renewSubscription 内的一致性：claimed 在途行保留（ADR-007 回执仍可 ack）。
 */
async function supersedeSubscriptionReminders(
  tx: AsyncDatabase,
  subscriptionId: number,
  now: string,
): Promise<void> {
  if (!(await hasReminderOccurrences(tx))) return;
  await tx
    .prepare(
      `UPDATE reminder_occurrences
          SET status = 'skipped', last_error = 'superseded_by_renewal', updated_at = ?
        WHERE target_type = 'subscription' AND target_id = ?
          AND status IN ('pending', 'failed') AND sent_at IS NULL`,
    )
    .run(now, subscriptionId);
}

/**
 * 登记续费：**单事务**完成 ①取订阅（BEGIN IMMEDIATE 写锁）②写台账 ③更新到期日/状态
 * ④作废旧周期未发提醒。订阅不存在（或不属于该用户）→ null；任一步失败 → ROLLBACK 并抛出。
 */
export async function renewSubscription(
  db: AsyncDatabase,
  id: number,
  input: RenewalInput,
  options: SubscriptionScope = {},
): Promise<RenewalResult | null> {
  const userId = options.userId ?? DEFAULT_USER_ID;
  const nowMs = options.now ?? Date.now();

  return db.transaction(async (tx) => {
    const lockedRow = await tx
      .prepare(`${SUBSCRIPTION_SELECT} WHERE s.id = ? AND s.user_id = ?`)
      .get<SubscriptionDbRow>(id, userId);
    if (!lockedRow) return null;
    const before = mapSubscription(lockedRow);

    const renewedOn = input.renewedOn ?? localDateInTimeZone(before.timezone, nowMs);
    const daysAdded = input.daysAdded ?? DEFAULT_CYCLE_DAYS;
    const expiresAfter = addDaysToDateOnly(baselineDate(before, renewedOn, before.stackRule), daysAdded);
    const now = nowIso();

    const insert = await tx
      .prepare(
        `INSERT INTO subscription_renewals
           (subscription_id, renewed_on, days_added, expires_before, expires_after,
            amount, currency, source, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        renewedOn,
        daysAdded,
        before.expiresOn,
        expiresAfter,
        input.amount == null ? null : String(input.amount),
        input.currency ?? null,
        input.source ?? 'manual',
        input.note ?? null,
        now,
      );
    const renewalId = Number(insert.lastInsertRowid);

    await tx
      .prepare(
        `UPDATE subscriptions SET expires_on = ?, status = 'active', updated_at = ?
          WHERE id = ? AND user_id = ?`,
      )
      .run(expiresAfter, now, id, userId);

    await supersedeSubscriptionReminders(tx, id, now);

    const subscription = await getSubscription(tx, id, { userId });
    const renewal = await getRenewal(tx, renewalId);
    if (!subscription || !renewal) throw new Error('续费后读回失败');
    return { subscription, renewal };
  });
}

const RENEWAL_SELECT = `
  SELECT id, subscription_id, renewed_on, days_added,
         expires_before, expires_after,
         amount, currency, source, note, created_at
    FROM subscription_renewals`;

async function getRenewal(db: AsyncDatabase, id: number): Promise<RenewalRow | null> {
  const row = await db.prepare(`${RENEWAL_SELECT} WHERE id = ?`).get<RenewalDbRow>(id);
  return row ? mapRenewal(row) : null;
}

/** 续费历史：按续费日倒序（同日按 id 倒序）。 */
export async function listRenewals(db: AsyncDatabase, subscriptionId: number): Promise<RenewalRow[]> {
  const rows = await db
    .prepare(`${RENEWAL_SELECT} WHERE subscription_id = ? ORDER BY renewed_on DESC, id DESC`)
    .all<RenewalDbRow>(subscriptionId);
  return rows.map(mapRenewal);
}
