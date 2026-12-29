// SQLite 版「提醒」仓库 —— 与 MariaDB src/repositories/reminders.ts 同名同返回结构
// （类型直接从 MariaDB 版 `import type` 复用，运行时零依赖）。
//
// 复刻的关键语义（ADR-005 / ADR-007 / ADR-009）：
//   · insertOccurrences 幂等：唯一键 (target_type,target_id,stage_key,channel) + INSERT OR IGNORE；
//     月卡额外做「同触发时刻 + 同档位 + 同到期周期」判重，防止升级/续费误吞新周期（复审反例）。
//   · claimDue 领取租约（120s）：只返回未完成/未发送、超限、按到期排序的条目，并复核目标有效性。
//   · ackOccurrence 必须带 claimToken 复核，result=sent 必须带 providerMsgId（AGENTS §5）；
//     状态机 sent/failed/skipped 与 MariaDB 一致，租约过期→claim_expired。
//   · listUpcomingReminders / countUpcomingReminders 只读、不领取；窗口 + 目标有效性过滤与 MariaDB 一致：
//       inferred 开始不提醒、unknown 结束不提醒、日期级端点（starts_at NULL 但 ends_at exact）允许结束前提醒。
//   · reminderBacklog 统计 pending/failed/claimed 与最早到期。
//
// 方言差异（SQLite，详见本切片报告）：
//   · 时刻列存 UTC ISO8601 文本，`DATE_SUB(?, INTERVAL n HOUR)` 之类的阈值改由 JS 先算好 ISO 文本再绑定，
//     区间比较靠定长文本的字典序。
//   · `DATE_FORMAT(expires_on,'%Y-%m-%d')` → expires_on 本身就是 `YYYY-MM-DD` 文本；`CURRENT_DATE()` → 由 now 求 UTC 日。
//   · `SUBSTRING_INDEX(...)` → 用 instr/substr 组合表达（月卡一个 '@'、周期任务两个 '@'），见下方 helper。
//   · 无 `SELECT ... FOR UPDATE`：BEGIN IMMEDIATE（AsyncDatabase.transaction）已拿写锁，先读后写等价串行化。
import { randomBytes } from 'node:crypto';
import type { AsyncDatabase } from '../connection.ts';
import { isoToMs, nowIso, toIso } from '../connection.ts';
import type {
  AckOutcome,
  ReminderOccurrenceRow,
  ReminderRuleRow,
  UpcomingReminderRow,
} from '../../repositories/reminders.ts';
import type {
  MaterializeInput,
  OccurrenceCandidate,
  ReminderEventInput,
  ReminderRuleInput,
  ReminderSubscriptionInput,
} from '@gacha-center/calendar-adapter';

export type { AckOutcome, ReminderOccurrenceRow, ReminderRuleRow, UpcomingReminderRow };

const DEFAULT_USER_ID = 'me';
const HOUR_MS = 3600_000;
const MINUTE_MS = 60_000;
const CATCHUP_EVENT_MS = 6 * HOUR_MS;
const CATCHUP_SUB_MS = 24 * HOUR_MS;
const EVENT_GRACE_MS = 30 * MINUTE_MS;

function parseJson<T>(value: unknown, fallback: T): T {
  if (value == null) return fallback;
  if (typeof value === 'string') {
    try { return JSON.parse(value) as T; } catch { return fallback; }
  }
  return value as T;
}

// ── stage_key 取段（替代 MariaDB SUBSTRING_INDEX） ──
// 月卡键：`sub:<offset>@<YYYY-MM-DD>`（一个 '@'）
// 周期任务键：`rec:<taskId>:<human>@<periodKey>@<nextResetAt>`（两个 '@'）
const afterFirstAt = (col: string): string => `substr(${col}, instr(${col}, '@') + 1)`;
const recurringPeriodKey = (col: string): string =>
  `substr(${afterFirstAt(col)}, 1, instr(${afterFirstAt(col)}, '@') - 1)`;
const recurringNextReset = (col: string): string =>
  `substr(${col}, instr(${col}, '@') + instr(${afterFirstAt(col)}, '@') + 1)`;
const recurringTaskId = (col: string): string =>
  `substr(substr(${col}, instr(${col}, ':') + 1), 1, instr(substr(${col}, instr(${col}, ':') + 1), ':') - 1)`;

/**
 * `recurringTaskIds` 过滤条件（P2）：
 *   · undefined → 不启用（完全保持旧行为）；
 *   · 空数组   → 没有任何已注册周期任务 → 恒假（`0 = 1`），recurring_task 全部排除；
 *   · 非空     → `column IN (?, ...)`（参数化，不拼字面量）。
 */
function recurringTaskIdCondition(
  column: string,
  ids: string[] | undefined,
): { sql: string; params: string[] } | null {
  if (ids === undefined) return null;
  if (ids.length === 0) return { sql: '0 = 1', params: [] };
  return { sql: `${column} IN (${ids.map(() => '?').join(', ')})`, params: ids };
}

/**
 * `recurringStagePlan` 的 stage 有效条件（P2：已领取旧 stage 租约过期后不得绕过规则对账）：
 *   · undefined → 不启用（完全保持旧行为）；
 *   · 提供 plan 但没有任何 stageKey → 恒假（`0 = 1`），recurring_task 全部排除；
 *   · 非空 → `column IN (?, ...)`（参数化，不拼字面量）。
 * 只在 recurring_task 的 OR 分支里拼，其它 target 不受影响。
 */
function recurringStageCondition(
  column: string,
  plan: ReadonlyArray<{ taskId: string; stageKeys: string[] }> | undefined,
): { sql: string; params: string[] } | null {
  if (plan === undefined) return null;
  const keys = plan.flatMap((p) => p.stageKeys);
  if (keys.length === 0) return { sql: '0 = 1', params: [] };
  return { sql: `${column} IN (${keys.map(() => '?').join(', ')})`, params: keys };
}

/** 该 stage_key 是否属于 plan 中「对应 task」的 stageKeys（过期租约回收的 JS 判断）。 */
function stageKeyInRecurringPlan(
  plan: ReadonlyArray<{ taskId: string; stageKeys: string[] }>,
  stageKey: string,
): boolean {
  const taskId = /^rec:([^:]+):/.exec(stageKey)?.[1] ?? null;
  if (taskId == null) return false;
  return plan.some((p) => p.taskId === taskId && p.stageKeys.includes(stageKey));
}

// ───────────────────────────── 规则 ─────────────────────────────

/** 默认规则（月卡 7/3/1 天；活动 3d/1d/6h；开始 24h）——只在表里完全没有该 kind 时插入。 */
export async function ensureDefaultRules(db: AsyncDatabase, userId = DEFAULT_USER_ID): Promise<void> {
  const defaults: Array<{ kind: ReminderRuleInput['kind']; offsets: number[] }> = [
    { kind: 'subscription_expiry', offsets: [7 * 1440, 3 * 1440, 1 * 1440] },
    { kind: 'event_end', offsets: [3 * 1440, 1 * 1440, 6 * 60] },
    { kind: 'event_start', offsets: [1 * 1440] },
  ];
  for (const d of defaults) {
    const found = await db
      .prepare('SELECT COUNT(*) AS n FROM reminder_rules WHERE user_id = ? AND kind = ?')
      .get<{ n: number }>(userId, d.kind);
    if (Number(found?.n ?? 0) > 0) continue;
    await db
      .prepare(
        `INSERT INTO reminder_rules (user_id, scope, kind, offsets_minutes, channels, min_priority, enabled, updated_at)
         VALUES (?, 'global', ?, ?, ?, 'normal', 1, ?)`,
      )
      .run(userId, d.kind, JSON.stringify(d.offsets), JSON.stringify(['feishu']), nowIso());
  }
}

export async function listRules(db: AsyncDatabase, userId = DEFAULT_USER_ID): Promise<ReminderRuleRow[]> {
  const rows = await db
    .prepare(
      `SELECT id, scope, game_server_id, subscription_id, kind, offsets_minutes, channels, min_priority, enabled, updated_at
         FROM reminder_rules WHERE user_id = ? ORDER BY id`,
    )
    .all<Record<string, unknown>>(userId);
  return rows.map((r) => ({
    id: Number(r.id),
    channelScope: [] as string[],
    kind: String(r.kind) as ReminderRuleInput['kind'],
    offsetsMinutes: parseJson<number[]>(r.offsets_minutes, []),
    channels: parseJson<string[]>(r.channels, []),
    minPriority: String(r.min_priority ?? 'normal') as 'normal' | 'important',
    enabled: Number(r.enabled) === 1,
  }));
}

/** 读取物化输入（事件 + 订阅 + 规则 + 个人进度）。 */
export async function loadMaterializeInput(
  db: AsyncDatabase,
  { userId = DEFAULT_USER_ID, now }: { userId?: string; now: number },
): Promise<MaterializeInput> {
  const eventRows = await db
    .prepare(
      `SELECT e.id, e.game_server_id, e.kind, e.title, e.starts_at, e.ends_at,
              e.starts_confidence, e.ends_confidence, e.needs_review, e.is_stale, e.status,
              g.timezone, p.status AS progress_status
         FROM events e
         JOIN game_servers g ON g.id = e.game_server_id
         LEFT JOIN event_progress p ON p.event_id = e.id AND p.user_id = ?
        WHERE e.status <> 'cancelled' AND e.is_stale = 0 AND e.needs_review = 0
          AND (e.ends_at IS NULL OR e.ends_at > ?)`,
    )
    .all<Record<string, unknown>>(userId, toIso(now - CATCHUP_SUB_MS));
  const events: ReminderEventInput[] = eventRows.map((r) => ({
    id: Number(r.id),
    gameServerId: String(r.game_server_id),
    kind: String(r.kind),
    title: String(r.title),
    startsAt: isoToMs(r.starts_at as string | null),
    endsAt: isoToMs(r.ends_at as string | null),
    startsConfidence: String(r.starts_confidence ?? 'unknown'),
    endsConfidence: String(r.ends_confidence ?? 'unknown'),
    needsReview: Number(r.needs_review) === 1,
    isStale: Number(r.is_stale) === 1,
    status: String(r.status ?? 'active'),
    progressStatus: r.progress_status == null ? null : String(r.progress_status),
    timezone: String(r.timezone ?? 'Asia/Shanghai'),
  }));

  const subRows = await db
    .prepare(
      `SELECT s.id, s.game_server_id, s.plan_name, s.expires_on, s.status, s.remind_enabled,
              s.remind_days_before, s.channels, g.timezone
         FROM subscriptions s JOIN game_servers g ON g.id = s.game_server_id
        WHERE s.user_id = ? AND s.status = 'active' AND s.remind_enabled = 1`,
    )
    .all<Record<string, unknown>>(userId);
  const subscriptions: ReminderSubscriptionInput[] = subRows.map((r) => {
    const dateOnly = String(r.expires_on ?? '').slice(0, 10);
    return {
      id: Number(r.id),
      gameServerId: String(r.game_server_id),
      planName: String(r.plan_name),
      expiresOn: dateOnly,
      status: String(r.status ?? 'active'),
      remindEnabled: Number(r.remind_enabled) === 1,
      remindDaysBefore: parseJson<number[] | null>(r.remind_days_before, null),
      channels: parseJson<string[] | null>(r.channels, null),
      timezone: String(r.timezone ?? 'Asia/Shanghai'),
    };
  });

  const rules = await listRules(db, userId);
  return { events, subscriptions, rules, now };
}

// ───────────────────────────── 物化 ─────────────────────────────

/**
 * 物化：INSERT OR IGNORE（唯一键 = target_type+target_id+stage_key+channel ⇒ 天然幂等）。
 *
 * 周期任务（P2 生命周期）额外两步：
 *  · fix 1：候选插入前，先恢复「本轮仍是有效 stage、但因插件停用 / 规则改回原值被跳过」的行
 *    （`status='skipped' AND last_error IN ('recurring_task_unregistered','recurring_stage_superseded')`
 *    → pending）。这样停用后重新启用、或提前量 60→30→60 改回原值时，不会因唯一键冲突永久丢失
 *    未到期提醒（P2）。保留 attempts/created_at。
 *    只有当前物化候选里存在的 stage 才会被恢复（已完成任务/超 catchup 窗口不会产生候选，自然不恢复）。
 *  · fix 2：候选人处理后，把不在有效 stage 集合中的 pending/failed 旧 stage
 *    （规则/提前量变更后残留）置 skipped / `recurring_stage_superseded`，避免旧提醒照发。
 *    若调用方传入 `options.recurringStagePlan`（完整当前周期有效 stage 清单），则**以 plan 为准**逐一
 *    对账——即使某任务本轮零候选（如 3d 提前量的 due 已超补发窗口）也能失效其旧 stage；
 *    `stageKeys=[]` 时安全地失效该任务全部 pending/failed（不生成 `NOT IN ()`）。
 *    未提供 plan 时退回旧行为：只处理本轮有候选的任务（用候选推导的 stage 集合）。
 */
export async function insertOccurrences(
  db: AsyncDatabase,
  userId: string,
  candidates: OccurrenceCandidate[],
  options?: { recurringStagePlan?: ReadonlyArray<{ taskId: string; stageKeys: string[] }> },
): Promise<number> {
  let inserted = 0;
  // 本轮 recurring 候选：taskId → 该任务的有效 stage_key 集合（fix 1 恢复 / fix 2 失效共用）。
  const recurringStageKeysByTask = new Map<string, Set<string>>();
  for (const c of candidates) {
    if (c.targetType === 'subscription') {
      // 升级兼容 + 防误吞（复审）：去重必须同时匹配「同触发时刻 + 同档位 + 同到期周期」。
      // 旧版无周期键（sub:1d）按「档位 + 时刻」兼容；仅凭 due 时刻会把新周期不同档位（如新 3d
      // 恰好与旧 1d 同刻）误吞（复审反例）。
      const sentRows = await db
        .prepare(
          `SELECT stage_key FROM reminder_occurrences
            WHERE user_id = ? AND target_type = 'subscription' AND target_id = ? AND channel = ?
              AND due_at = ? AND status IN ('sent', 'claimed')`,
        )
        .all<{ stage_key: string }>(userId, c.targetId, c.channel, toIso(c.dueAt));
      const offsetOf = (stageKey: string): string | null => {
        const m = /:(\d+)([dhm])(?:@|$)/.exec(stageKey);
        return m ? `${m[1]}${m[2]}` : null;
      };
      const cycleOf = (stageKey: string): string | null =>
        stageKey.includes('@') ? stageKey.split('@').pop() ?? null : null;
      const candOffset = offsetOf(c.stageKey);
      const candCycle = cycleOf(c.stageKey);
      const isSameStage = sentRows.some((row) => {
        const rowOffset = offsetOf(String(row.stage_key ?? ''));
        if (!candOffset || !rowOffset || candOffset !== rowOffset) return false; // 档位不同 → 不是同一阶段
        const rowCycle = cycleOf(String(row.stage_key ?? ''));
        return rowCycle == null || candCycle == null || rowCycle === candCycle;
      });
      if (isSameStage) continue;
    }
    if (c.targetType === 'recurring_task') {
      const taskId = /^rec:([^:]+):/.exec(c.stageKey)?.[1] ?? null;
      if (taskId != null) {
        let keys = recurringStageKeysByTask.get(taskId);
        if (!keys) { keys = new Set(); recurringStageKeysByTask.set(taskId, keys); }
        keys.add(c.stageKey);
      }
      // fix 1：恢复因插件停用 / 规则改回原值被跳过、而本轮仍是有效候选的提醒（保留 attempts 等）。
      const restored = await db
        .prepare(
          `UPDATE reminder_occurrences
              SET status = 'pending', last_error = NULL, claim_token = NULL, claim_expires_at = NULL, updated_at = ?
            WHERE user_id = ? AND target_type = 'recurring_task' AND target_id = ? AND stage_key = ? AND channel = ?
              AND status = 'skipped' AND last_error IN ('recurring_task_unregistered','recurring_stage_superseded')`,
        )
        .run(nowIso(), userId, c.targetId, c.stageKey, c.channel);
      inserted += Number(restored.changes);
    }
    const res = await db
      .prepare(
        `INSERT OR IGNORE INTO reminder_occurrences
           (user_id, target_type, target_id, stage_key, channel, due_at, priority, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(
        userId,
        c.targetType,
        c.targetId,
        c.stageKey,
        c.channel,
        toIso(c.dueAt),
        c.priority,
        nowIso(),
        nowIso(),
      );
    inserted += Number(res.changes);
  }

  // fix 2：未出现在有效 stage 集合中的 pending/failed 旧 stage → skipped。
  // 优先用调用方传入的完整 plan 对账（零候选任务也覆盖）；否则退回「本轮有候选的任务」集合。
  // 仅按 taskId 分组处理（不动其它任务、不动 skipped/sent/claimed 行）。
  const reconcile: Array<{ taskId: string; stageKeys: string[] }> = options?.recurringStagePlan
    ? options.recurringStagePlan.map((p) => ({ taskId: p.taskId, stageKeys: [...p.stageKeys] }))
    : [...recurringStageKeysByTask].map(([taskId, keys]) => ({ taskId, stageKeys: [...keys] }));
  for (const { taskId, stageKeys } of reconcile) {
    const params: string[] = [nowIso(), userId, taskId];
    let sql = `UPDATE reminder_occurrences
            SET status = 'skipped', last_error = 'recurring_stage_superseded', updated_at = ?
          WHERE user_id = ? AND target_type = 'recurring_task' AND status IN ('pending','failed')
            AND ${recurringTaskId('stage_key')} = ?`;
    // stageKeys 为空时不做 `NOT IN ()`（SQLite 会报错且语义应是「全部失效」）。
    if (stageKeys.length > 0) {
      sql += ` AND stage_key NOT IN (${stageKeys.map(() => '?').join(', ')})`;
      params.push(...stageKeys);
    }
    await db.prepare(sql).run(...params);
  }
  return inserted;
}

/**
 * 正式排期时间变化后，重算该事件**未处理**提醒的 due_at：
 *  - 只动 pending/failed，已 claimed/sent/skipped 的不回写（在途/已发以既有语义为准）；
 *  - 阶段键里的偏移不变，只替换基准时间（结束前 N 天/开始前 N 天）。
 */
export async function rescheduleEventOccurrences(
  db: AsyncDatabase,
  eventId: number,
  times: { startsAt: number | null; endsAt: number | null; startsConfidence: string; endsConfidence: string },
  now: number,
): Promise<number> {
  const rows = await db
    .prepare(
      `SELECT id, stage_key, status, last_error FROM reminder_occurrences
        WHERE target_type = 'event' AND target_id = ?
          AND (status IN ('pending','failed')
               OR (status = 'skipped' AND last_error IN ('start_confidence_not_exact','end_confidence_not_exact')))`,
    )
    .all<{ id: number; stage_key: string; status: string; last_error: string | null }>(eventId);
  let changed = 0;
  for (const row of rows) {
    const m = /:(\d+)([dhm])(?:@|$)/.exec(String(row.stage_key));
    if (!m) continue;
    const offsetMinutes = m[2] === 'd' ? Number(m[1]) * 1440 : m[2] === 'h' ? Number(m[1]) * 60 : Number(m[1]);
    const isStart = String(row.stage_key).includes(':start:');
    const base = isStart ? times.startsAt : times.endsAt;
    const confidence = isStart ? times.startsConfidence : times.endsConfidence;
    const eligible = base != null && confidence === 'exact';
    const skipReason = isStart ? 'start_confidence_not_exact' : 'end_confidence_not_exact';
    if (!eligible) {
      if (row.status === 'pending' || row.status === 'failed') {
        const res = await db
          .prepare(
            `UPDATE reminder_occurrences SET status='skipped', last_error=?, updated_at=?
              WHERE id=? AND status IN ('pending','failed')`,
          )
          .run(skipReason, toIso(now), Number(row.id));
        changed += Number(res.changes);
      }
      continue;
    }
    const dueAt = base - offsetMinutes * MINUTE_MS;
    if (row.status === 'skipped') {
      const res = await db
        .prepare(
          `UPDATE reminder_occurrences SET status='pending', last_error=NULL, due_at=?, updated_at=?
            WHERE id=? AND status='skipped' AND last_error=?`,
        )
        .run(toIso(dueAt), toIso(now), Number(row.id), skipReason);
      changed += Number(res.changes);
    } else {
      const res = await db
        .prepare(
          `UPDATE reminder_occurrences SET due_at=?, updated_at=?
            WHERE id=? AND status IN ('pending','failed')`,
        )
        .run(toIso(dueAt), toIso(now), Number(row.id));
      changed += Number(res.changes);
    }
  }
  return changed;
}

// ───────────────────────────── 领取 ─────────────────────────────

interface ClaimRow {
  id: number;
  target_type: string;
  target_id: number;
  stage_key: string;
  channel: string;
  due_at: string;
  priority: string;
  status: string;
  attempts: number;
  claim_token: string | null;
  claim_expires_at: string | null;
  event_title: string | null;
  starts_at: string | null;
  ends_at: string | null;
  event_tz: string | null;
  plan_name: string | null;
  expires_on: string | null;
  sub_tz: string | null;
}

/** 领取：条件更新（租约 120s），返回带 claimToken 的条目 + 目标行信息 + 渲染文案。 */
export async function claimDue(
  db: AsyncDatabase,
  input: {
    userId?: string; channel?: string; limit?: number; now: number;
    leaseSeconds?: number; recurringTitles?: Record<string, string>;
    /** 当前注册表里的周期任务 id；提供时不在名单的 recurring_task 提醒不得被领取。undefined = 不启用过滤。 */
    recurringTaskIds?: string[];
    /**
     * 当前周期有效 stage 清单（P2：已领取旧 stage 租约过期后不得绕过规则对账）。
     * 提供时：过期租约回收与候选查询都只承认 plan 中 (taskId, stageKey) 配对的行；
     * undefined = 不启用过滤（完全保持旧行为）。
     */
    recurringStagePlan?: ReadonlyArray<{ taskId: string; stageKeys: string[] }>;
  },
): Promise<Array<ReminderOccurrenceRow & { title: string; message: string }>> {
  const userId = input.userId ?? DEFAULT_USER_ID;
  const limit = Math.min(Math.max(input.limit ?? 10, 1), 50);
  const leaseSeconds = input.leaseSeconds ?? 120;
  const nowMs = input.now;
  const nowStr = toIso(nowMs);
  const claimToken = randomBytes(18).toString('base64url');
  const catchupEvent = toIso(nowMs - CATCHUP_EVENT_MS);
  const catchupSub = toIso(nowMs - CATCHUP_SUB_MS);
  const eventGrace = toIso(nowMs - EVENT_GRACE_MS);
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const channel = input.channel ?? null;
  const recurringCond = recurringTaskIdCondition(recurringTaskId('o.stage_key'), input.recurringTaskIds);
  const recurringStageCond = recurringStageCondition('o.stage_key', input.recurringStagePlan);

  return db.transaction(async (tx) => {
    // ① 目标永久失效：活动已完成/已领奖/已忽略/取消 → skipped（AGENTS §3.2 / PRD）。
    //    暂时失效（needs_review / stale）不落 skipped，只从候选排除。
    await tx
      .prepare(
        `UPDATE reminder_occurrences
            SET status='skipped', last_error='target_done_or_cancelled', updated_at=?
          WHERE user_id = ? AND status IN ('pending','failed') AND target_type = 'event'
            AND (
              EXISTS (SELECT 1 FROM event_progress p
                       WHERE p.event_id = reminder_occurrences.target_id
                         AND p.user_id = reminder_occurrences.user_id
                         AND p.status IN ('completed','reward_claimed','ignored'))
              OR EXISTS (SELECT 1 FROM events e
                          WHERE e.id = reminder_occurrences.target_id AND e.status = 'cancelled')
            )`,
      )
      .run(nowIso(), userId);

    // ② 月卡永久失效：旧版无周期键 / 周期不等于当前到期日 / 订阅已过期 → skipped。
    //    暂时失效（暂停/关闭提醒）不落 skipped，只从候选排除。
    await tx
      .prepare(
        `UPDATE reminder_occurrences
            SET status='skipped',
                last_error = CASE
                  WHEN stage_key NOT LIKE 'sub:%@%' THEN 'legacy_stage_key_no_cycle'
                  WHEN substr(stage_key, instr(stage_key, '@') + 1)
                       <> (SELECT expires_on FROM subscriptions s WHERE s.id = reminder_occurrences.target_id) THEN 'stale_cycle'
                  WHEN (SELECT expires_on FROM subscriptions s WHERE s.id = reminder_occurrences.target_id) < ? THEN 'subscription_expired'
                  ELSE 'target_invalid'
                END,
                updated_at = ?
          WHERE user_id = ? AND status IN ('pending','failed') AND target_type = 'subscription'
            AND EXISTS (SELECT 1 FROM subscriptions s WHERE s.id = reminder_occurrences.target_id)
            AND (
              stage_key NOT LIKE 'sub:%@%'
              OR substr(stage_key, instr(stage_key, '@') + 1)
                 <> (SELECT expires_on FROM subscriptions s WHERE s.id = reminder_occurrences.target_id)
              OR (SELECT expires_on FROM subscriptions s WHERE s.id = reminder_occurrences.target_id) < ?
            )`,
      )
      .run(today, nowIso(), userId, today);

    // ③a 周期任务：当前注册表里已不存在的任务（插件停用 / 任务被删）→ skipped，不得再被领取。
    //     仅在调用方提供 recurringTaskIds 时启用；undefined 保持旧行为。
    const unregisteredCond = recurringTaskIdCondition(
      recurringTaskId('reminder_occurrences.stage_key'), input.recurringTaskIds,
    );
    if (unregisteredCond) {
      await tx
        .prepare(
          `UPDATE reminder_occurrences
              SET status='skipped', last_error='recurring_task_unregistered', updated_at=?
            WHERE user_id = ? AND target_type = 'recurring_task' AND status IN ('pending','failed')
              AND NOT (${unregisteredCond.sql})`,
        )
        .run(toIso(nowMs), userId, ...unregisteredCond.params);
    }

    // ③ 周期任务：已完成当前周期 / 旧周期 / 超过补发窗口 → skipped。
    await tx
      .prepare(
        `UPDATE reminder_occurrences
            SET status='skipped',
                last_error = CASE WHEN due_at < ? THEN 'reminder_expired_catchup' ELSE 'target_done_or_stale_period' END,
                updated_at = ?
          WHERE user_id = ? AND target_type = 'recurring_task' AND status IN ('pending','failed')
            AND (
              due_at < ?
              OR EXISTS (
                SELECT 1 FROM recurring_task_completions c
                 WHERE c.user_id = reminder_occurrences.user_id
                   AND c.task_id = ${recurringTaskId('reminder_occurrences.stage_key')}
                   AND c.period_key = ${recurringPeriodKey('reminder_occurrences.stage_key')}
              )
            )`,
      )
      .run(catchupEvent, nowIso(), userId, catchupEvent);

    // ④ 过期租约的独立结算：目标已不可领取时不能让行永远停在 claimed，也不能当成功；
    //    记 uncertain 对账，并按「永久失效 skipped / 暂时失效 failed」落状态（ADR-007）。
    const expiredClaimed = await tx
      .prepare(
        `SELECT o.id, o.channel, o.attempts, o.target_type, o.stage_key, o.due_at,
                s.expires_on AS expires_on, s.status AS sub_status, s.remind_enabled,
                e.status AS ev_status, e.needs_review, e.is_stale, e.starts_at, e.ends_at, p.status AS prog
           FROM reminder_occurrences o
           LEFT JOIN subscriptions s ON o.target_type = 'subscription' AND s.id = o.target_id
           LEFT JOIN events e ON o.target_type = 'event' AND e.id = o.target_id
           LEFT JOIN event_progress p ON p.event_id = e.id AND p.user_id = o.user_id
          WHERE o.user_id = ? AND o.status = 'claimed' AND o.claim_expires_at <= ?
          ORDER BY o.id`,
      )
      .all<Record<string, unknown>>(userId, nowStr);
    for (const row of expiredClaimed) {
      const targetType = String(row.target_type);
      const stageKey = String(row.stage_key ?? '');
      const dueMs = isoToMs(row.due_at as string | null);
      let next: 'skipped' | 'failed' | null = null;
      let reason = '';
      if (targetType === 'subscription') {
        const cycle = stageKey.includes('@') ? stageKey.split('@').pop() ?? null : null;
        const expiresOn = row.expires_on == null ? null : String(row.expires_on).slice(0, 10);
        if (!cycle) { next = 'skipped'; reason = 'claim_expired_legacy_cycle'; }
        else if (expiresOn != null && expiresOn < today) { next = 'skipped'; reason = 'claim_expired_subscription_expired'; }
        else if (cycle !== expiresOn) { next = 'skipped'; reason = 'claim_expired_stale_cycle'; }
        else if (dueMs != null && dueMs < nowMs - CATCHUP_SUB_MS) { next = 'skipped'; reason = 'claim_expired_catchup'; }
        else if (String(row.sub_status) !== 'active' || Number(row.remind_enabled) === 0) {
          next = 'failed'; reason = 'claim_expired_while_inactive';
        }
      } else if (targetType === 'recurring_task') {
        // P2：当前有效 stage 之外的过期旧 stage（规则/提前量已变更）不得借租约过期绕过对账；
        // unregistered（任务已不在注册表）优先于 stage superseded，其后才是补发窗口。
        const claimedTaskId = /^rec:([^:]+):/.exec(stageKey)?.[1] ?? null;
        if (input.recurringTaskIds !== undefined
          && (claimedTaskId == null || !input.recurringTaskIds.includes(claimedTaskId))) {
          next = 'skipped'; reason = 'recurring_task_unregistered';
        } else if (input.recurringStagePlan !== undefined
          && !stageKeyInRecurringPlan(input.recurringStagePlan, stageKey)) {
          next = 'skipped'; reason = 'recurring_stage_superseded';
        } else if (dueMs != null && dueMs < nowMs - CATCHUP_EVENT_MS) {
          next = 'skipped'; reason = 'claim_expired_catchup';
        }
      } else {
        const prog = row.prog == null ? null : String(row.prog);
        const endsMs = isoToMs(row.ends_at as string | null);
        const startsMs = isoToMs(row.starts_at as string | null);
        if (prog != null && ['completed', 'reward_claimed', 'ignored'].includes(prog)) {
          next = 'skipped'; reason = 'claim_expired_target_done';
        } else if (String(row.ev_status) === 'cancelled') {
          next = 'skipped'; reason = 'claim_expired_cancelled';
        } else if (stageKey.startsWith('evt:end:') && endsMs != null && endsMs < nowMs - EVENT_GRACE_MS) {
          next = 'skipped'; reason = 'claim_expired_event_ended';
        } else if (stageKey.startsWith('evt:start:') && startsMs != null && startsMs < nowMs - EVENT_GRACE_MS) {
          next = 'skipped'; reason = 'claim_expired_event_started';
        } else if (dueMs != null && dueMs < nowMs - CATCHUP_EVENT_MS) {
          next = 'skipped'; reason = 'claim_expired_catchup';
        } else if (Number(row.needs_review) === 1 || Number(row.is_stale) === 1) {
          next = 'failed'; reason = 'claim_expired_while_invalid';
        }
      }
      if (!next) continue; // 仍有效：留给下方候选按租约过期重领，并记 uncertain
      await tx
        .prepare(
          `INSERT INTO notification_log (occurrence_id, channel, attempt_no, result, payload, attempted_at)
           VALUES (?, ?, ?, 'uncertain', ?, ?)`,
        )
        .run(Number(row.id), String(row.channel), Number(row.attempts ?? 0) + 1, JSON.stringify({ reason }), nowIso());
      await tx
        .prepare(
          `UPDATE reminder_occurrences
              SET status = ?, last_error = ?, claim_token = NULL, claim_expires_at = NULL, updated_at = ?
            WHERE id = ? AND status = 'claimed'`,
        )
        .run(next, reason, nowIso(), Number(row.id));
    }

    // ⑤ 领取时按**当前时间**复核活动：结束/开始已过宽限、置信度非 exact、超补发窗口 → skipped。
    await tx
      .prepare(
        `UPDATE reminder_occurrences
            SET status='skipped',
                last_error = CASE
                  WHEN stage_key LIKE 'evt:end:%' AND EXISTS (SELECT 1 FROM events e
                       WHERE e.id = reminder_occurrences.target_id AND (e.ends_at IS NULL OR e.ends_confidence <> 'exact')) THEN 'end_confidence_not_exact'
                  WHEN stage_key LIKE 'evt:start:%' AND EXISTS (SELECT 1 FROM events e
                       WHERE e.id = reminder_occurrences.target_id AND (e.starts_at IS NULL OR e.starts_confidence <> 'exact')) THEN 'start_confidence_not_exact'
                  WHEN stage_key LIKE 'evt:end:%' AND EXISTS (SELECT 1 FROM events e
                       WHERE e.id = reminder_occurrences.target_id AND e.ends_at IS NOT NULL AND e.ends_at < ?) THEN 'event_already_ended'
                  WHEN stage_key LIKE 'evt:start:%' AND EXISTS (SELECT 1 FROM events e
                       WHERE e.id = reminder_occurrences.target_id AND e.starts_at IS NOT NULL AND e.starts_at < ?) THEN 'event_already_started'
                  ELSE 'reminder_expired_catchup'
                END,
                updated_at = ?
          WHERE user_id = ? AND status IN ('pending','failed') AND target_type = 'event'
            AND (
              due_at < ?
              OR (stage_key LIKE 'evt:end:%' AND EXISTS (SELECT 1 FROM events e
                    WHERE e.id = reminder_occurrences.target_id AND (e.ends_at IS NULL OR e.ends_confidence <> 'exact')))
              OR (stage_key LIKE 'evt:start:%' AND EXISTS (SELECT 1 FROM events e
                    WHERE e.id = reminder_occurrences.target_id AND (e.starts_at IS NULL OR e.starts_confidence <> 'exact')))
              OR (stage_key LIKE 'evt:end:%' AND EXISTS (SELECT 1 FROM events e
                    WHERE e.id = reminder_occurrences.target_id AND e.ends_at IS NOT NULL AND e.ends_at < ?))
              OR (stage_key LIKE 'evt:start:%' AND EXISTS (SELECT 1 FROM events e
                    WHERE e.id = reminder_occurrences.target_id AND e.starts_at IS NOT NULL AND e.starts_at < ?))
            )`,
      )
      .run(eventGrace, eventGrace, nowIso(), userId, catchupEvent, eventGrace, eventGrace);

    // ⑥ 月卡提醒补发窗口 24h（到期日已过已在 ② 按 permanent 处理）。
    await tx
      .prepare(
        `UPDATE reminder_occurrences
            SET status='skipped', last_error='reminder_expired_catchup', updated_at=?
          WHERE user_id = ? AND status IN ('pending','failed') AND target_type = 'subscription'
            AND due_at < ?`,
      )
      .run(nowIso(), userId, catchupSub);

    // ⑦ 候选：未完成/未发送（含租约过期可重领的 claimed），目标仍有效，按到期排序。
    const idRows = await tx
      .prepare(
        `SELECT o.id, o.attempts, o.status
           FROM reminder_occurrences o
           LEFT JOIN events e ON o.target_type = 'event' AND e.id = o.target_id
           LEFT JOIN event_progress p ON p.event_id = e.id AND p.user_id = o.user_id
           LEFT JOIN subscriptions s ON o.target_type = 'subscription' AND s.id = o.target_id
          WHERE o.user_id = ? AND o.due_at <= ?
            AND (? IS NULL OR o.channel = ?)
            AND (o.status IN ('pending','failed') OR (o.status = 'claimed' AND o.claim_expires_at <= ?))
            AND (o.last_error IS NULL OR o.last_error <> 'superseded_by_renewal')
            AND (
              (o.target_type = 'event' AND e.id IS NOT NULL
                AND e.is_stale = 0 AND e.needs_review = 0 AND e.status <> 'cancelled'
                AND (p.status IS NULL OR p.status NOT IN ('completed','reward_claimed','ignored'))
                AND o.due_at >= ?
                AND (o.stage_key NOT LIKE 'evt:end:%' OR (e.ends_at IS NOT NULL AND e.ends_confidence = 'exact' AND e.ends_at >= ?))
                AND (o.stage_key NOT LIKE 'evt:start:%' OR (e.starts_at IS NOT NULL AND e.starts_confidence = 'exact' AND e.starts_at >= ?)))
              OR (o.target_type = 'subscription' AND s.id IS NOT NULL AND s.status = 'active' AND s.remind_enabled = 1
                AND o.stage_key LIKE 'sub:%@%'
                AND ${afterFirstAt('o.stage_key')} = s.expires_on
                AND o.due_at >= ?)
              OR (o.target_type = 'recurring_task'
                AND o.stage_key LIKE 'rec:%@%'
                AND CAST(${recurringNextReset('o.stage_key')} AS INTEGER) > ?
                AND o.due_at >= ?
                ${recurringCond ? `AND ${recurringCond.sql}` : ''}
                ${recurringStageCond ? `AND ${recurringStageCond.sql}` : ''}
                AND NOT EXISTS (
                  SELECT 1 FROM recurring_task_completions rc
                   WHERE rc.user_id = o.user_id
                     AND rc.task_id = ${recurringTaskId('o.stage_key')}
                     AND rc.period_key = ${recurringPeriodKey('o.stage_key')}
                ))
            )
          ORDER BY o.due_at, o.id LIMIT ?`,
      )
      .all<{ id: number; attempts: number; status: string }>(
        userId, nowStr, channel, channel, nowStr, catchupEvent, eventGrace, eventGrace, catchupSub, nowMs, catchupEvent,
        ...(recurringCond?.params ?? []), ...(recurringStageCond?.params ?? []), limit,
      );
    const ids = idRows.map((r) => Number(r.id));
    if (ids.length === 0) return [];
    // 租约过期仍未回执 → 记一条「投递状态不确定」供对账（ADR-007），下一轮可重发（at-least-once）。
    for (const row of idRows.filter((r) => r.status === 'claimed')) {
      await tx
        .prepare(
          `INSERT INTO notification_log (occurrence_id, channel, attempt_no, result, payload, attempted_at)
           SELECT id, channel, attempts + 1, 'uncertain', ?, ? FROM reminder_occurrences WHERE id = ?`,
        )
        .run(JSON.stringify({ reason: 'lease_expired_without_ack' }), nowIso(), Number(row.id));
    }
    const placeholders = ids.map(() => '?').join(',');
    await tx
      .prepare(
        `UPDATE reminder_occurrences
            SET status = 'claimed', claim_token = ?, claimed_at = ?, claim_expires_at = ?, updated_at = ?
          WHERE id IN (${placeholders})
            AND (status IN ('pending','failed') OR (status = 'claimed' AND claim_expires_at <= ?))`,
      )
      .run(claimToken, nowStr, toIso(nowMs + leaseSeconds * 1000), nowIso(), ...ids, nowStr);

    const rows = await tx
      .prepare(
        `SELECT o.id, o.target_type, o.target_id, o.stage_key, o.channel, o.due_at, o.priority, o.status,
                o.attempts, o.claim_token, o.claim_expires_at,
                e.title AS event_title, e.starts_at, e.ends_at, g1.timezone AS event_tz,
                s.plan_name, s.expires_on, g2.timezone AS sub_tz
           FROM reminder_occurrences o
           LEFT JOIN events e ON o.target_type = 'event' AND e.id = o.target_id
           LEFT JOIN game_servers g1 ON g1.id = e.game_server_id
           LEFT JOIN subscriptions s ON o.target_type = 'subscription' AND s.id = o.target_id
           LEFT JOIN game_servers g2 ON g2.id = s.game_server_id
          WHERE o.user_id = ? AND o.claim_token = ?`,
      )
      .all<ClaimRow>(userId, claimToken);
    const { renderOccurrence } = await import('@gacha-center/calendar-adapter');
    return rows.map((r) => {
      const targetType = String(r.target_type) as 'event' | 'subscription' | 'recurring_task';
      const stageKey = String(r.stage_key);
      const taskId = /^rec:([^:]+):/.exec(stageKey)?.[1] ?? null;
      const isRecurring = targetType === 'recurring_task';
      const dueAt = isoToMs(r.due_at) ?? 0;
      const priority = String(r.priority) as 'normal' | 'important';
      const rendered = renderOccurrence({
        targetType,
        stageKey,
        priority,
        targetId: Number(r.target_id),
        dueAt,
        eventTitle: isRecurring
          ? (input.recurringTitles?.[taskId ?? ''] ?? '周期任务')
          : (r.event_title == null ? null : String(r.event_title)),
        startsAt: isoToMs(r.starts_at),
        endsAt: isRecurring
          ? (Number(stageKey.split('@').pop() ?? '') || null)
          : isoToMs(r.ends_at),
        timezone: isRecurring
          ? 'Asia/Shanghai'
          : (r.event_tz == null ? (r.sub_tz == null ? null : String(r.sub_tz)) : String(r.event_tz)),
        planName: r.plan_name == null ? null : String(r.plan_name),
        expiresOn: r.expires_on == null ? null : String(r.expires_on).slice(0, 10),
      });
      return {
        id: Number(r.id),
        targetType,
        targetId: Number(r.target_id),
        stageKey,
        channel: String(r.channel),
        dueAt,
        priority,
        status: String(r.status),
        attempts: Number(r.attempts),
        claimToken: r.claim_token == null ? null : String(r.claim_token),
        claimExpiresAt: isoToMs(r.claim_expires_at),
        ...rendered,
      };
    });
  });
}

// ───────────────────────────── 只读 upcoming ─────────────────────────────

interface UpcomingDbRow {
  id: number;
  target_type: string;
  target_id: number;
  stage_key: string;
  channel: string;
  due_at: string;
  priority: string;
  status: string;
  event_title: string | null;
  starts_at: string | null;
  ends_at: string | null;
  event_tz: string | null;
  event_game_server_id: string | null;
  plan_name: string | null;
  expires_on: string | null;
  sub_tz: string | null;
  sub_game_server_id: string | null;
}

function upcomingTargetValidSql(recurringFilterSql: string, recurringStageSql = ''): string {
  return `(
  (o.target_type = 'event' AND e.id IS NOT NULL AND e.is_stale = 0 AND e.needs_review = 0
    AND e.status <> 'cancelled'
    AND (p.status IS NULL OR p.status NOT IN ('completed','reward_claimed','ignored'))
    AND o.due_at >= ?
    AND (o.stage_key NOT LIKE 'evt:end:%' OR (e.ends_at IS NOT NULL AND e.ends_confidence = 'exact' AND e.ends_at >= ?))
    AND (o.stage_key NOT LIKE 'evt:start:%' OR (e.starts_at IS NOT NULL AND e.starts_confidence = 'exact' AND e.starts_at >= ?)))
  OR (o.target_type = 'subscription' AND s.id IS NOT NULL AND s.status = 'active' AND s.remind_enabled = 1
    AND o.stage_key LIKE 'sub:%@%'
    AND ${afterFirstAt('o.stage_key')} = s.expires_on
    AND s.expires_on >= ?
    AND o.due_at >= ?)
  OR (o.target_type = 'recurring_task'
    AND o.stage_key LIKE 'rec:%@%'
    AND CAST(${recurringNextReset('o.stage_key')} AS INTEGER) > ?
    AND o.due_at >= ?
    ${recurringFilterSql}
    ${recurringStageSql}
    AND NOT EXISTS (
      SELECT 1 FROM recurring_task_completions rc
       WHERE rc.user_id = o.user_id
         AND rc.task_id = ${recurringTaskId('o.stage_key')}
         AND rc.period_key = ${recurringPeriodKey('o.stage_key')}
    ))
)`;
}

/**
 * 只读「应提醒事项」：不领取、不改租约，供 Agent 读取/去重。
 * 只返回 pending/failed 且目标仍有效的实例；claimed 表示已被其他消费者领取，不在此列。
 */
export async function listUpcomingReminders(
  db: AsyncDatabase,
  input: {
    userId?: string; channel?: string; windowHours?: number; offset?: number; limit?: number; now: number;
    recurringTitles?: Record<string, string>; recurringGames?: Record<string, string>;
    /** 当前注册表里的周期任务 id；提供时不在名单的 recurring_task 提醒不出现/不计数。undefined = 不启用过滤。 */
    recurringTaskIds?: string[];
    /** 当前周期有效 stage 清单；提供时不属于 plan 的 recurring_task 提醒不出现/不计数。undefined = 不启用过滤。 */
    recurringStagePlan?: ReadonlyArray<{ taskId: string; stageKeys: string[] }>;
  },
): Promise<UpcomingReminderRow[]> {
  const userId = input.userId ?? DEFAULT_USER_ID;
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
  const offset = Math.max(Number(input.offset ?? 0), 0);
  const windowHours = Math.min(Math.max(input.windowHours ?? 168, 1), 720);
  const nowMs = input.now;
  const horizon = toIso(nowMs + windowHours * HOUR_MS);
  const catchupEvent = toIso(nowMs - CATCHUP_EVENT_MS);
  const catchupSub = toIso(nowMs - CATCHUP_SUB_MS);
  const eventGrace = toIso(nowMs - EVENT_GRACE_MS);
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const channel = input.channel ?? null;
  const recurringCond = recurringTaskIdCondition(recurringTaskId('o.stage_key'), input.recurringTaskIds);
  const recurringFilterSql = recurringCond ? `AND ${recurringCond.sql}` : '';
  const recurringStageCond = recurringStageCondition('o.stage_key', input.recurringStagePlan);
  const recurringStageFilterSql = recurringStageCond ? `AND ${recurringStageCond.sql}` : '';

  const rows = await db
    .prepare(
      `SELECT o.id, o.target_type, o.target_id, o.stage_key, o.channel, o.due_at, o.priority, o.status,
              e.title AS event_title, e.starts_at, e.ends_at, g1.timezone AS event_tz,
              e.game_server_id AS event_game_server_id,
              s.plan_name, s.expires_on, g2.timezone AS sub_tz, s.game_server_id AS sub_game_server_id
         FROM reminder_occurrences o
         LEFT JOIN events e ON o.target_type = 'event' AND e.id = o.target_id
         LEFT JOIN game_servers g1 ON g1.id = e.game_server_id
         LEFT JOIN subscriptions s ON o.target_type = 'subscription' AND s.id = o.target_id
         LEFT JOIN game_servers g2 ON g2.id = s.game_server_id
         LEFT JOIN event_progress p ON o.target_type = 'event' AND p.event_id = e.id AND p.user_id = o.user_id
        WHERE o.user_id = ?
          AND o.status IN ('pending','failed')
          AND o.due_at <= ?
          AND (? IS NULL OR o.channel = ?)
          AND ${upcomingTargetValidSql(recurringFilterSql, recurringStageFilterSql)}
        ORDER BY o.due_at, o.id LIMIT ? OFFSET ?`,
    )
    .all<UpcomingDbRow>(
      userId, horizon, channel, channel,
      catchupEvent, eventGrace, eventGrace,
      today, catchupSub,
      nowMs, catchupEvent,
      ...(recurringCond?.params ?? []),
      ...(recurringStageCond?.params ?? []),
      limit, offset,
    );
  const { renderOccurrence } = await import('@gacha-center/calendar-adapter');
  return rows.map((r) => {
    const targetType = String(r.target_type) as 'event' | 'subscription' | 'recurring_task';
    const stageKey = String(r.stage_key);
    const taskId = /^rec:([^:]+):/.exec(stageKey)?.[1] ?? null;
    const isRecurring = targetType === 'recurring_task';
    const dueAt = isoToMs(r.due_at) ?? 0;
    const priority = String(r.priority) as 'normal' | 'important';
    const rendered = renderOccurrence({
      targetType,
      stageKey,
      priority,
      targetId: Number(r.target_id),
      dueAt,
      eventTitle: isRecurring
        ? (input.recurringTitles?.[taskId ?? ''] ?? '周期任务')
        : (r.event_title == null ? null : String(r.event_title)),
      startsAt: isoToMs(r.starts_at),
      endsAt: isRecurring ? (Number(stageKey.split('@').pop() ?? '') || null) : isoToMs(r.ends_at),
      timezone: r.event_tz == null ? (r.sub_tz == null ? null : String(r.sub_tz)) : String(r.event_tz),
      planName: r.plan_name == null ? null : String(r.plan_name),
      expiresOn: r.expires_on == null ? null : String(r.expires_on).slice(0, 10),
    });
    const gameServerId = targetType === 'event'
      ? (r.event_game_server_id == null ? null : String(r.event_game_server_id))
      : targetType === 'subscription'
        ? (r.sub_game_server_id == null ? null : String(r.sub_game_server_id))
        : (taskId == null ? null : (input.recurringGames?.[taskId] ?? null));
    return {
      occurrenceId: Number(r.id),
      targetType,
      targetId: Number(r.target_id),
      gameServerId,
      eventId: targetType === 'event' ? Number(r.target_id) : null,
      subscriptionId: targetType === 'subscription' ? Number(r.target_id) : null,
      taskId: isRecurring ? taskId : null,
      channel: String(r.channel),
      stageKey,
      status: String(r.status) as 'pending' | 'failed',
      priority,
      dueAt,
      title: rendered.title,
      message: rendered.message,
    };
  });
}

/** 与 listUpcomingReminders 相同过滤条件的总数（用于 total/hasMore；不领取、不改租约）。 */
export async function countUpcomingReminders(
  db: AsyncDatabase,
  input: {
    userId?: string; channel?: string; windowHours?: number; now: number;
    /** 同 listUpcomingReminders：undefined = 不启用过滤；[] = 排除全部 recurring_task。 */
    recurringTaskIds?: string[];
    /** 同 listUpcomingReminders（当前周期有效 stage 清单）。undefined = 不启用过滤。 */
    recurringStagePlan?: ReadonlyArray<{ taskId: string; stageKeys: string[] }>;
  },
): Promise<number> {
  const userId = input.userId ?? DEFAULT_USER_ID;
  const windowHours = Math.min(Math.max(input.windowHours ?? 168, 1), 720);
  const nowMs = input.now;
  const horizon = toIso(nowMs + windowHours * HOUR_MS);
  const catchupEvent = toIso(nowMs - CATCHUP_EVENT_MS);
  const catchupSub = toIso(nowMs - CATCHUP_SUB_MS);
  const eventGrace = toIso(nowMs - EVENT_GRACE_MS);
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const channel = input.channel ?? null;
  const recurringCond = recurringTaskIdCondition(recurringTaskId('o.stage_key'), input.recurringTaskIds);
  const recurringFilterSql = recurringCond ? `AND ${recurringCond.sql}` : '';
  const recurringStageCond = recurringStageCondition('o.stage_key', input.recurringStagePlan);
  const recurringStageFilterSql = recurringStageCond ? `AND ${recurringStageCond.sql}` : '';

  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n
         FROM reminder_occurrences o
         LEFT JOIN events e ON o.target_type = 'event' AND e.id = o.target_id
         LEFT JOIN game_servers g1 ON g1.id = e.game_server_id
         LEFT JOIN subscriptions s ON o.target_type = 'subscription' AND s.id = o.target_id
         LEFT JOIN game_servers g2 ON g2.id = s.game_server_id
         LEFT JOIN event_progress p ON o.target_type = 'event' AND p.event_id = e.id AND p.user_id = o.user_id
        WHERE o.user_id = ?
          AND o.status IN ('pending','failed')
          AND o.due_at <= ?
          AND (? IS NULL OR o.channel = ?)
          AND ${upcomingTargetValidSql(recurringFilterSql, recurringStageFilterSql)}`,
    )
    .get<{ n: number }>(
      userId, horizon, channel, channel,
      catchupEvent, eventGrace, eventGrace,
      today, catchupSub,
      nowMs, catchupEvent,
      ...(recurringCond?.params ?? []),
      ...(recurringStageCond?.params ?? []),
    );
  return Number(row?.n ?? 0);
}

// ───────────────────────────── 回执 ─────────────────────────────

/**
 * 回执：必须 claimToken 匹配 + status=claimed + 租约未过期；result=sent 必须带 providerMsgId
 * （AGENTS §5：只有带回 provider_msg_id 的 ack 才算成功）。状态机与 MariaDB 一致。
 */
export async function ackOccurrence(
  db: AsyncDatabase,
  input: {
    userId?: string; id: number; claimToken: string; result: 'sent' | 'failed' | 'skipped';
    providerMsgId?: string; error?: string; now: number;
  },
): Promise<AckOutcome> {
  if (input.result === 'sent' && !input.providerMsgId) {
    throw new Error('result=sent 必须提供 providerMsgId（AGENTS §5：没回执不算成功）');
  }
  const userId = input.userId ?? DEFAULT_USER_ID;
  const nowMs = input.now;
  const nowStr = toIso(nowMs);
  return db.transaction(async (tx) => {
    const row = await tx
      .prepare(
        `SELECT id, channel, status, claim_token, claim_expires_at, attempts
           FROM reminder_occurrences WHERE id = ? AND user_id = ?`,
      )
      .get<{ id: number; channel: string; status: string; claim_token: string | null; claim_expires_at: string | null; attempts: number }>(
        input.id, userId,
      );
    if (!row) return { kind: 'not_found' } as AckOutcome;
    if (String(row.status) !== 'claimed' || String(row.claim_token ?? '') !== input.claimToken) {
      return { kind: 'conflict', claimedUntil: isoToMs(row.claim_expires_at) } as AckOutcome;
    }
    const expiresAt = isoToMs(row.claim_expires_at);
    if (expiresAt != null && expiresAt <= nowMs) {
      return { kind: 'claim_expired', claimedUntil: expiresAt } as AckOutcome;
    }
    const attempts = Number(row.attempts ?? 0) + 1;
    const sentAtStr = input.result === 'sent' ? nowStr : null;
    await tx
      .prepare(
        `UPDATE reminder_occurrences
            SET status = ?, attempts = ?, sent_at = ?, last_error = ?, claim_token = NULL, updated_at = ?
          WHERE id = ? AND claim_token = ? AND status = 'claimed'`,
      )
      .run(
        input.result,
        attempts,
        sentAtStr,
        input.result === 'failed' ? (input.error ?? '投递失败') : null,
        nowIso(),
        input.id,
        input.claimToken,
      );
    await tx
      .prepare(
        `INSERT INTO notification_log (occurrence_id, channel, attempt_no, result, provider_msg_id, error, payload, attempted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        String(row.channel),
        attempts,
        input.result === 'sent' ? 'succeeded' : input.result,
        input.providerMsgId ?? null,
        input.error ?? null,
        JSON.stringify({ claimToken: input.claimToken, result: input.result }),
        nowIso(),
      );
    return { kind: 'ok', status: input.result, attempts, sentAt: sentAtStr ? nowMs : null } as AckOutcome;
  });
}

/** 积压：pending/failed 数量 + claimed 数量 + 最早 due。 */
export async function reminderBacklog(
  db: AsyncDatabase,
  userId = DEFAULT_USER_ID,
): Promise<{ pending: number; claimed: number; oldestDueAt: number | null }> {
  const row = await db
    .prepare(
      `SELECT
         SUM(CASE WHEN status IN ('pending','failed') THEN 1 ELSE 0 END) AS pending,
         SUM(CASE WHEN status = 'claimed' THEN 1 ELSE 0 END) AS claimed,
         MIN(CASE WHEN status IN ('pending','failed') THEN due_at END) AS oldest
       FROM reminder_occurrences WHERE user_id = ?`,
    )
    .get<{ pending: number | null; claimed: number | null; oldest: string | null }>(userId);
  return {
    pending: Number(row?.pending ?? 0),
    claimed: Number(row?.claimed ?? 0),
    oldestDueAt: isoToMs(row?.oldest),
  };
}
