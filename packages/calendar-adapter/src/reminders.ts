// 提醒物化（ADR-007/009/013）—— **纯函数**：给定排期/订阅/规则/进度/时钟，算出应当存在的提醒实例。
//
// 关键约束：
//   · 结束提醒只对 `endsConfidence === 'exact'` 且非待核对/非 stale 的行生效（ADR-005/013）
//   · 开始提醒只对 `startsConfidence === 'exact'` 生效（inferred 不发开始提醒）
//   · 已完成/已领奖/已忽略 → 不再提醒（AGENTS §3.6）
//   · 月卡默认提前 7/3/1 天；活动默认 3 天/1 天/6 小时；高优先级（≤24h）标 important
//   · 同一 stage × channel 的唯一性由数据库唯一键保证（这里只负责给出候选）
import type { Side } from './sync-types.ts';

export type ReminderChannel = string;

export interface ReminderEventInput {
  id: number;
  gameServerId: string;
  kind: string;
  title: string;
  startsAt: number | null;
  endsAt: number | null;
  startsConfidence: string;
  endsConfidence: string;
  needsReview: boolean;
  isStale: boolean;
  status: string;
  /** 个人进度状态（not_started/in_progress/completed/reward_claimed/ignored） */
  progressStatus: string | null;
  timezone: string;
}

export interface ReminderSubscriptionInput {
  id: number;
  gameServerId: string;
  planName: string;
  expiresOn: string;          // YYYY-MM-DD（游戏本地日）
  status: string;             // active|expired|paused
  remindEnabled: boolean;
  remindDaysBefore: number[] | null;
  channels: string[] | null;
  timezone: string;
}

export interface ReminderRuleInput {
  kind: 'subscription_expiry' | 'event_end' | 'event_start' | 'maintenance' | 'code_expiry' | 'reward_deadline';
  offsetsMinutes: number[];
  channels: string[];
  minPriority: 'normal' | 'important';
  enabled: boolean;
}

export interface OccurrenceCandidate {
  targetType: 'event' | 'subscription' | 'recurring_task';
  targetId: number;
  stageKey: string;
  channel: string;
  dueAt: number;
  priority: 'normal' | 'important';
  title: string;
  message: string;
}

export interface MaterializeInput {
  events: ReminderEventInput[];
  subscriptions: ReminderSubscriptionInput[];
  rules: ReminderRuleInput[];
  now: number;
  /** 只物化该时间窗内的到期（默认 30 天）；更远的等下一轮 */
  horizonMs?: number;
  /** 用户级渠道默认值（user_preferences.active_channels） */
  defaultChannels?: string[];
}

const DEFAULT_CHANNELS = ['feishu'];
const TERMINAL = new Set(['completed', 'reward_claimed', 'ignored']);

/** 默认规则（需求 §5-E：月卡 7/3/1 天；活动 3 天/1 天 + 小时级；开始 24h）。 */
export const DEFAULT_RULES: ReminderRuleInput[] = [
  { kind: 'subscription_expiry', offsetsMinutes: [7 * 1440, 3 * 1440, 1 * 1440], channels: DEFAULT_CHANNELS, minPriority: 'normal', enabled: true },
  { kind: 'event_end', offsetsMinutes: [3 * 1440, 1 * 1440, 6 * 60], channels: DEFAULT_CHANNELS, minPriority: 'normal', enabled: true },
  { kind: 'event_start', offsetsMinutes: [1 * 1440], channels: DEFAULT_CHANNELS, minPriority: 'normal', enabled: true },
];

export function stageKeyOf(
  targetType: 'event' | 'subscription',
  kind: ReminderRuleInput['kind'],
  offsetMinutes: number,
  cycle?: string | null,
): string {
  const human = offsetTag(offsetMinutes);
  // 月卡：实例键必须带**到期周期**（ADR-009）。否则续费后新周期与旧周期 stage 相同，
  // DB 唯一键 (target, stage, channel) 会把新周期提醒 INSERT IGNORE 掉（审计：新周期 0 条）。
  if (targetType === 'subscription') return cycle ? `sub:${human}@${cycle}` : `sub:${human}`;
  const side: 'end' | 'start' = kind === 'event_start' ? 'start' : 'end';
  return `evt:${side}:${human}`;
}

/** 偏移 → stage_key 的短标签：整天 d、整小时 h、否则分钟 m（30 → 30m，不再出现 0.5h）。 */
function offsetTag(offsetMinutes: number): string {
  if (offsetMinutes % 1440 === 0) return `${offsetMinutes / 1440}d`;
  if (offsetMinutes % 60 === 0) return `${offsetMinutes / 60}h`;
  return `${offsetMinutes}m`;
}

/** 偏移 → 中文文案：整天 / 整小时 / 分钟。 */
function offsetText(offsetMinutes: number): string {
  if (offsetMinutes % 1440 === 0) return `${offsetMinutes / 1440} 天`;
  if (offsetMinutes % 60 === 0) return `${offsetMinutes / 60} 小时`;
  return `${offsetMinutes} 分钟`;
}

/** 偏移 → 优先级：≤24h 视为 important（F2：高优先级加小时级提醒）。 */
const priorityOf = (offsetMinutes: number): 'normal' | 'important' => (offsetMinutes <= 1440 ? 'important' : 'normal');

/**
 * IANA 时区的某天 00:00 对应 UTC 毫秒。
 * 不引第三方库：用 Intl 求该日该时区与 UTC 的偏移（对 DST 当天也正确到分钟级）。
 */
export function zonedMidnightUtc(dateOnly: string, timeZone: string): number {
  const [y, m, d] = dateOnly.split('-').map(Number);
  const asUtc = Date.UTC(y, (m ?? 1) - 1, d ?? 1, 0, 0, 0);
  // 先用「把 asUtc 当作本地时间」求该时区在那一刻的偏移
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(new Date(asUtc));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const localAsUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
  const offset = localAsUtc - asUtc;
  return asUtc - offset;
}

function formatLocal(ms: number, timeZone: string): string {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date(ms));
}

function dueWithin(now: number, dueAt: number, horizonMs: number): boolean {
  return dueAt > now - 24 * 3600 * 1000 && dueAt <= now + horizonMs;
}

/**
 * 计算本轮应存在的提醒实例（尚未落库）。同 stage×channel 的重复由 DB 唯一键吸收。
 */
export interface RecurringReminderTaskInput {
  id: string;
  title: string;
  currentResetAt: number;
  nextResetAt: number;
  completed: boolean;
  timezone?: string;
  /** 插件声明的提醒提前量（分钟）；空/缺省时回退全局 event_end 规则。 */
  reminderOffsetsMinutes?: number[];
}

/** 选取「周期任务提前量」所用的 event_end 规则（启用优先，否则内置默认）。 */
function recurringEventEndRule(rules: ReminderRuleInput[]): ReminderRuleInput {
  return rules.find((r) => r.kind === 'event_end' && r.enabled)
    ?? DEFAULT_RULES.find((r) => r.kind === 'event_end')!;
}

/** 任务实际生效的提前量：任务声明非空则用任务值，否则回退全局 event_end 规则的 offsets。 */
function recurringOffsetsFor(task: RecurringReminderTaskInput, rule: ReminderRuleInput): number[] {
  return task.reminderOffsetsMinutes && task.reminderOffsetsMinutes.length > 0
    ? task.reminderOffsetsMinutes
    : rule.offsetsMinutes;
}

/** 周期任务 stage_key（与物化/对账共用同一拼法，避免公式漂移）。 */
function recurringStageKeyOf(
  taskId: string,
  offsetMinutes: number,
  currentResetAt: number,
  nextResetAt: number,
): string {
  return `rec:${taskId}:${offsetTag(offsetMinutes)}@${currentResetAt}@${nextResetAt}`;
}

/** 一个周期任务当前周期内**全部**有效 stage（不按 due/horizon 过滤）。 */
export interface RecurringTaskStagePlan {
  taskId: string;
  stageKeys: string[];
}

/**
 * 列出每个周期任务当前周期内的**全部有效 stage_key**（不按 due/horizon 过滤）。
 *
 * 用途：`insertOccurrences` 的对账逻辑需要在「本轮零候选」时也能判断哪些旧 stage 已失效
 * （例如提前量从 30m 改成 3d 后，3d 的 due 早已超出补发窗口 → 物化零候选，但旧 30m 行必须被失效）。
 * 与 `materializeRecurringReminders` 复用同一 offsets 选择、offsetTag 与 stageKey 拼法。
 * 任务顺序与输入一致；同一任务内 stage 去重。
 */
export function planRecurringStageKeys(input: {
  tasks: RecurringReminderTaskInput[];
  rules: ReminderRuleInput[];
}): RecurringTaskStagePlan[] {
  const rule = recurringEventEndRule(input.rules);
  return input.tasks.map((task) => {
    const offsets = recurringOffsetsFor(task, rule);
    const seen = new Set<string>();
    const stageKeys: string[] = [];
    for (const offset of offsets) {
      const key = recurringStageKeyOf(task.id, offset, task.currentResetAt, task.nextResetAt);
      if (seen.has(key)) continue;
      seen.add(key);
      stageKeys.push(key);
    }
    return { taskId: task.id, stageKeys };
  });
}

/** 周期任务重置提醒：复用 event_end 的提前量，stage_key 带任务 id + 周期起点。 */
export function materializeRecurringReminders(input: {
  tasks: RecurringReminderTaskInput[];
  rules: ReminderRuleInput[];
  now: number;
  horizonMs?: number;
  defaultChannels?: string[];
}): OccurrenceCandidate[] {
  const now = input.now;
  const horizonMs = input.horizonMs ?? 30 * 24 * 3600 * 1000;
  const defaultChannels = input.defaultChannels?.length ? input.defaultChannels : DEFAULT_CHANNELS;
  const rule = recurringEventEndRule(input.rules);
  const channels = rule.channels.length ? rule.channels : defaultChannels;
  const out: OccurrenceCandidate[] = [];
  for (const task of input.tasks) {
    if (task.completed) continue;
    if (task.nextResetAt <= now) continue;
    const offsets = recurringOffsetsFor(task, rule);
    for (const offset of offsets) {
      const dueAt = task.nextResetAt - offset * 60_000;
      if (!dueWithin(now, dueAt, horizonMs)) continue;
      const stageKey = recurringStageKeyOf(task.id, offset, task.currentResetAt, task.nextResetAt);
      for (const channel of channels) {
        out.push({
          targetType: 'recurring_task', targetId: 0,
          stageKey, channel, dueAt,
          priority: priorityOf(offset),
          title: `${task.title} 即将重置`,
          message: `${task.title} 将于 ${task.nextResetAt} 重置（提前 ${offsetText(offset)}）。`,
        });
      }
    }
  }
  return out;
}

export function materializeReminders(input: MaterializeInput): OccurrenceCandidate[] {
  const { events, subscriptions, rules, now } = input;
  const horizonMs = input.horizonMs ?? 30 * 24 * 3600 * 1000;
  const defaultChannels = input.defaultChannels?.length ? input.defaultChannels : DEFAULT_CHANNELS;
  const ruleFor = (kind: ReminderRuleInput['kind']): ReminderRuleInput => {
    const fromDb = rules.filter((r) => r.kind === kind && r.enabled);
    if (fromDb.length) return fromDb[0];
    return DEFAULT_RULES.find((r) => r.kind === kind) ?? { kind, offsetsMinutes: [], channels: defaultChannels, minPriority: 'normal', enabled: false };
  };

  const out: OccurrenceCandidate[] = [];

  // 活动：结束提醒（只有 exact 才发，与查询/领取/改期规则一致；ADR-005）
  const endRule = ruleFor('event_end');
  const startRule = ruleFor('event_start');
  for (const event of events) {
    if (event.needsReview || event.isStale) continue;
    if (event.status === 'cancelled') continue;
    if (event.progressStatus && TERMINAL.has(event.progressStatus)) continue;

    if (event.endsAt != null && event.endsConfidence === 'exact') {
      for (const offset of endRule.offsetsMinutes) {
        const dueAt = event.endsAt - offset * 60_000;
        if (!dueWithin(now, dueAt, horizonMs)) continue;
        if (event.endsAt <= now) continue;
        const channels = endRule.channels.length ? endRule.channels : defaultChannels;
        for (const channel of channels) {
          out.push({
            targetType: 'event', targetId: event.id,
            stageKey: stageKeyOf('event', 'event_end', offset), channel, dueAt,
            priority: priorityOf(offset) === 'important' ? 'important' : endRule.minPriority,
            title: `${event.title} 即将结束`,
            message: `${event.title} 将于 ${formatLocal(event.endsAt, event.timezone)} 结束（提前 ${offsetText(offset)}）。`,
          });
        }
      }
    }

    // 活动：开始提醒（只有 exact 才发，ADR-005）
    if (event.startsAt != null && event.startsConfidence === 'exact' && event.startsAt > now) {
      for (const offset of startRule.offsetsMinutes) {
        const dueAt = event.startsAt - offset * 60_000;
        if (!dueWithin(now, dueAt, horizonMs)) continue;
        const channels = startRule.channels.length ? startRule.channels : defaultChannels;
        for (const channel of channels) {
          out.push({
            targetType: 'event', targetId: event.id,
            stageKey: stageKeyOf('event', 'event_start', offset), channel, dueAt,
            priority: priorityOf(offset),
            title: `${event.title} 即将开始`,
            message: `${event.title} 将于 ${formatLocal(event.startsAt, event.timezone)} 开始（提前 ${offset % 60 === 0 ? `${offset / 60} 小时` : `${offset} 分钟`}）。`,
          });
        }
      }
    }
  }

  // 月卡：到期提醒（默认 7/3/1 天；可按订阅覆盖天数/渠道）
  const subRule = ruleFor('subscription_expiry');
  for (const sub of subscriptions) {
    if (!sub.remindEnabled || sub.status !== 'active') continue;
    const expiryUtc = zonedMidnightUtc(sub.expiresOn, sub.timezone);
    const offsets = sub.remindDaysBefore?.length
      ? sub.remindDaysBefore.map((d) => d * 1440).sort((a, b) => b - a)
      : subRule.offsetsMinutes;
    const channels = sub.channels?.length ? sub.channels : (subRule.channels.length ? subRule.channels : defaultChannels);
    for (const offset of offsets) {
      // 到期日 00:00 本地 − 提前量；同日 09:00 更符合"早上提醒"的习惯
      const dueAt = expiryUtc - offset * 60_000 + 9 * 3600_000;
      // 月卡提醒不套用事件的 30 天上限：提前 7 天档在新到期日较远时也必须物化；
      // 只保留 24h 补发窗口（避免首次运行一次性轰炸历史档位）。
      if (dueAt <= now - 24 * 3600_000) continue;
      if (expiryUtc + 24 * 3600_000 <= now) continue;   // 已过期不补发
      for (const channel of channels) {
        out.push({
          targetType: 'subscription', targetId: sub.id,
          stageKey: stageKeyOf('subscription', 'subscription_expiry', offset, sub.expiresOn), channel, dueAt,
          priority: priorityOf(offset),
          title: `${sub.planName} 即将到期`,
          message: `${sub.planName} 将于 ${sub.expiresOn} 到期（剩 ${offset / 1440} 天），记得续费。`,
        });
      }
    }
  }

  return out;
}

export type { Side };

// ───────────────────────────── 领取时的文案渲染 ─────────────────────────────

export interface OccurrenceTargetView {
  targetType: 'event' | 'subscription' | 'recurring_task';
  stageKey: string;
  priority: 'normal' | 'important';
  targetId: number;
  dueAt: number;
  eventTitle?: string | null;
  startsAt?: number | null;
  endsAt?: number | null;
  timezone?: string | null;
  planName?: string | null;
  expiresOn?: string | null;
}

function offsetFromStage(stageKey: string): number {
  const m = /:(\d+)([dhm])(?:@|$)/.exec(stageKey);
  if (!m) return 0;
  if (m[2] === 'd') return Number(m[1]) * 1440;
  if (m[2] === 'h') return Number(m[1]) * 60;
  return Number(m[1]);
}

function humanOffset(offsetMinutes: number): string {
  return offsetText(offsetMinutes);
}

/** 从 occurrence + 目标行渲染标题/正文（服务端算好，客户端/Agent 不判断）。 */
export function renderOccurrence(view: OccurrenceTargetView): { title: string; message: string } {
  const offset = offsetFromStage(view.stageKey);
  if (view.targetType === 'recurring_task') {
    const taskId = /^rec:([^:]+):/.exec(view.stageKey)?.[1] ?? 'cycle';
    const title = String(view.eventTitle ?? taskId);
    const resetAt = Number(view.stageKey.split('@').pop() ?? view.endsAt ?? 0);
    return {
      title: `${title} 即将重置`,
      message: `${title} 将于 ${resetAt > 0 ? formatLocal(resetAt, view.timezone ?? 'Asia/Shanghai') : '待定'} 重置（提前 ${humanOffset(offset)}）。`,
    };
  }
  if (view.targetType === 'event') {
    const title = String(view.eventTitle ?? '活动');
    const tz = view.timezone ?? 'Asia/Shanghai';
    if (view.stageKey.includes(':start:')) {
      return {
        title: `${title} 即将开始`,
        message: `${title} 将于 ${view.startsAt == null ? '待定' : formatLocal(view.startsAt, tz)} 开始（提前 ${humanOffset(offset)}）。`,
      };
    }
    return {
      title: `${title} 即将结束`,
      message: `${title} 将于 ${view.endsAt == null ? '待定' : formatLocal(view.endsAt, tz)} 结束（提前 ${humanOffset(offset)}）。`,
    };
  }
  return {
    title: `${view.planName ?? '月卡'} 即将到期`,
    message: `${view.planName ?? '月卡'} 将于 ${view.expiresOn ?? '未知日期'} 到期（剩 ${Math.round(offset / 1440)} 天），记得续费。`,
  };
}
