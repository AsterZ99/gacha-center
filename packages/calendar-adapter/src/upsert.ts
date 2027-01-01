// 排期身份与写入决策（ADR-004 / ADR-005 的实现基线，纯函数、可离线单测）
//
// ADR-004 身份优先级：
//   1) 稳定四元组 = 区服 + 来源命名空间 + 稳定公告 ID + 活动子项 ID
//      —— 公告 ID **单独**不够（同一公告常含多期卡池/多个活动）
//   2) 无稳定 ID：仅在「同源 + 同区服 + 同类型 + 同标题 + 窗口重叠 + 候选唯一」全部成立时自动匹配
//   3) 其余（时间缺失 / 窗口不重叠 / 多候选）→ 保留旧记录，新项进「待核对 needs_review」
//   明确禁止：按"起始日相差 N 天"合并；仅凭同名把旧行标 superseded
//
// ADR-005 时间可信度**分侧**：
//   starts_confidence / ends_confidence ∈ {exact, inferred, unknown}
//   · inferred 的开始 → 不发开始提醒
//   · unknown 的结束 → 不发结束提醒
//   · starts 缺失但 ends 为 exact/inferred → **允许**结束前提醒
//
// 为什么这是纯函数：身份判定是全项目最容易出数据事故的地方，必须可穷举测试。

import { createHash } from 'node:crypto';

export const CONFIDENCE = ['exact', 'inferred', 'unknown'] as const;

/** 时间可信度（分侧记录：starts / ends 各自独立）。 */
export type Confidence = (typeof CONFIDENCE)[number];

/** 一条排期的状态（库里的行可能已被标 cancelled）。 */
export type EventStatus = 'active' | 'scheduled' | 'ended' | 'cancelled';

/** 变更类型（写进 changes 日志的枚举值）。 */
export type ChangeType =
  | 'created'
  | 'rescheduled'
  | 'postponed'
  | 'confidence_changed'
  | 'restored'
  | 'identity_preserved'
  | 'kind_migrated'
  | 'review_resolved'
  | 'source_failed';

/** 单条变更记录（append-only）。 */
export interface ChangeRecord {
  changeType: ChangeType;
  field: string;
  from: unknown;
  to: unknown;
  note?: string | null;
  eventId?: number;
  detectedAt?: number;
}

/** 上游归一后的新排期；身份字段可缺，缺则走 ADR-004 ② 的严格匹配。 */
export interface IncomingEvent {
  gameServerId: string;
  kind: string;
  title: string;
  startsAt?: number | null;
  endsAt?: number | null;
  category?: string | null;
  /** 稳定身份四元组（可缺） */
  sourceNamespace?: string | null;
  noticeId?: string | null;
  itemId?: string | null;
  /** 同源判定用（= sources.source_key） */
  sourceKey?: string | null;
  /** 展示用：卡池副标题 / 活动分类 / 原文时间文本 / 来源可信度（落库需要，不参与身份判定） */
  subtitle?: string | null;
  rawTimeText?: string | null;
  sourceTrust?: string | null;
  /** 未给则按时间是否齐全推导 */
  startsConfidence?: Confidence;
  endsConfidence?: Confidence;
}

/** 内容哈希的输入子集（只取会影响“是否算同一条内容”的字段）。 */
export interface ContentHashInput {
  title?: string | null;
  startsAt?: number | null;
  endsAt?: number | null;
  category?: string | null;
}

export interface StableIdInput {
  gameServerId: string;
  sourceNamespace?: string | null;
  noticeId?: string | null;
  itemId?: string | null;
}

export interface FallbackKeyInput {
  gameServerId: string;
  kind: string;
  title?: string | null;
  startsAt?: number | null;
  /** 来源键：身份四元组的一部分；不同来源不得共用外部键。 */
  sourceKey?: string | null;
  /** 结束日期桶：开始时间缺失时，仅靠 startBucket 无法区分相隔的新一期（复审反例：两期均无开始、相隔 30 天）。 */
  endsAt?: number | null;
  /** 稳定身份（三件套齐备时）：同一公告的不同子项必须落到不同外部键。 */
  stableId?: string | null;
}

/** 计算好、待落库的一行（plan.event）。 */
export interface PlannedEvent {
  gameServerId: string;
  kind: string;
  title: string;
  titleNorm: string;
  startsAt: number | null;
  endsAt: number | null;
  category: string | null;
  sourceKey: string | null;
  sourceNamespace: string | null;
  noticeId: string | null;
  itemId: string | null;
  stableId: string | null;
  startsConfidence: Confidence;
  endsConfidence: Confidence;
  contentHash: string;
  status: EventStatus;
  needsReview: boolean;
  subtitle: string | null;
  rawTimeText: string | null;
  sourceTrust: string;
  /** 当前窗口的外部键（人工确认改期后仍用原键认领旧记录） */
  externalKey?: string;
}

/** 库里已有的一行（只列出决策会读到的字段；id 由存储层给）。 */
export interface ExistingEvent {
  id: number;
  gameServerId: string;
  kind: string;
  title?: string | null;
  titleNorm?: string;
  startsAt?: number | null;
  endsAt?: number | null;
  category?: string | null;
  sourceKey?: string | null;
  sourceNamespace?: string | null;
  noticeId?: string | null;
  itemId?: string | null;
  stableId?: string | null;
  startsConfidence?: Confidence;
  endsConfidence?: Confidence;
  rawTimeText?: string | null;
  contentHash?: string;
  status?: EventStatus;
  needsReview?: boolean;
  /** 旧外部键（人工确认改期后仍保留原上游键，用于认领自身旧记录） */
  externalKey?: string | null;
  /** 人工确认后的时间覆盖标记（同步不得用上游旧值覆盖） */
  manualOverride?: boolean;
}

export type PlanAction = 'create' | 'update' | 'noop';

export interface CreatePlan {
  action: 'create';
  event: PlannedEvent;
  changes: ChangeRecord[];
  needsReview?: boolean;
}

export interface UpdatePlan {
  action: 'update';
  targetId: number;
  event: PlannedEvent & { id: number };
  changes: ChangeRecord[];
}

export interface NoopPlan {
  action: 'noop';
  targetId: number;
  changes: ChangeRecord[];
}

export type UpsertPlan = CreatePlan | UpdatePlan | NoopPlan;

export interface SourceFailurePlan {
  action: 'mark_stale';
  eventIds: number[];
  changes: ChangeRecord[];
}

/** 提醒资格判定只依赖这些字段（不要求完整行）。 */
export interface ReminderEvent {
  startsAt?: number | null;
  startsConfidence?: Confidence;
  endsAt?: number | null;
  endsConfidence?: Confidence;
  status?: EventStatus;
  needsReview?: boolean;
  isStale?: boolean | number;
}

// ───────────────────────────── 基础工具 ─────────────────────────────

export function normalizeTitle(s: unknown): string {
  return String(s ?? '')
    .normalize('NFKC')
    .replace(/[「」『』【】\[\]（）()《》〈〉"'"'、,，。．.·•\s]/g, '')
    .toLowerCase()
    .slice(0, 180);
}

export const startBucket = (ts: number | null | undefined): string => (ts == null ? 'na' : new Date(Number(ts)).toISOString().slice(0, 10));
/** 结束日期桶（UTC 日）。用于在开始时间缺失时区分不同档期，同时保证同一档期重复同步键稳定。 */
export const endBucket = (ts: number | null | undefined): string => (ts == null ? 'na' : new Date(Number(ts)).toISOString().slice(0, 10));

export function contentHashOf({ title, startsAt, endsAt, category }: ContentHashInput): string {
  return createHash('sha1')
    .update([title ?? '', startsAt ?? '', endsAt ?? '', category ?? ''].join('|'))
    .digest('hex');
}

/** 稳定身份：只有命名空间 + 公告 ID + 子项 ID **三者齐备**才算稳定。 */
export function stableIdOf({ gameServerId, sourceNamespace, noticeId, itemId }: StableIdInput): string | null {
  if (!sourceNamespace || !noticeId || !itemId) return null;
  return createHash('sha1')
    .update([gameServerId, sourceNamespace, noticeId, itemId].join('|'))
    .digest('hex');
}

/** 无稳定 ID 时的兜底键（仅用于日志/去重辅助，**不可**当身份主键）。 */
const timeToken = (ts: number | null | undefined): string => {
  if (ts == null) return 'na';
  const n = Number(ts);
  return Number.isFinite(n) ? new Date(n).toISOString() : 'na';
};

export function fallbackKeyOf({
  gameServerId, kind, title, startsAt, endsAt, sourceKey, stableId,
}: FallbackKeyInput): string {
  // 时间用**精确时刻**而不是日期桶：同日不同窗口、同一天内改截止时间、相隔的新一期都必须得到不同外部键，
  // 否则 DB 撞键兜底会把无法确认身份的新记录并进旧行（复审反例：同日两窗口只剩一行、待核对复用旧进度）。
  // 来源键 + stableId 也是身份的一部分：不同来源/同一公告不同子项不得共用外部键。
  const parts = [
    gameServerId, kind, normalizeTitle(title),
    timeToken(startsAt), timeToken(endsAt), sourceKey ?? '', stableId ?? '',
  ];
  return createHash('sha1').update(parts.join('|')).digest('hex');
}

/** 两个时间窗是否重叠（任一侧缺失 → 视为"无法判断"，返回 null）。 */
export function windowsOverlap(
  aStart: number | null | undefined,
  aEnd: number | null | undefined,
  bStart: number | null | undefined,
  bEnd: number | null | undefined,
): boolean | null {
  if (aStart == null || aEnd == null || bStart == null || bEnd == null) return null;
  return Number(aStart) < Number(bEnd) && Number(bStart) < Number(aEnd);
}

export function statusOf(
  { startsAt, endsAt }: { startsAt?: number | null; endsAt?: number | null },
  now: number,
): EventStatus {
  if (endsAt != null && Number(endsAt) < now) return 'ended';
  if (startsAt != null && Number(startsAt) > now) return 'scheduled';
  return 'active';
}

/** 派生"此刻的有效状态"：库里 status 只在写入时算，时间流逝后会过时；cancelled 例外（人工结论，不按时间覆盖）。 */
function effectiveStatus(e: ExistingEvent, now: number): EventStatus {
  if (e.status === 'cancelled') return 'cancelled';
  if (e.startsAt == null && e.endsAt == null) return e.status ?? 'active';
  return statusOf({ startsAt: e.startsAt, endsAt: e.endsAt }, now);
}

function inflate(e: ExistingEvent, now: number): ExistingEvent & { titleNorm: string } {
  return {
    ...e,
    status: effectiveStatus(e, now),
    titleNorm: e.titleNorm ?? normalizeTitle(e.title),
  };
}


/** 更新既有行时保留其「待核对」状态：只有人工确认/驳回才能改（ADR-011）。 */
function preserveReview<T extends { needsReview: boolean }>(merged: T, hit: ExistingEvent): T {
  return hit.needsReview ? { ...merged, needsReview: true } : merged;
}

/** 内容哈希不含置信度：比较“内容是否相同”时必须同时看分侧置信度（仅置信度变化也要更新并重排提醒）。 */
function sameConfidence(existing: ExistingEvent, row: { startsConfidence: Confidence; endsConfidence: Confidence }): boolean {
  return (existing.startsConfidence ?? 'unknown') === row.startsConfidence
    && (existing.endsConfidence ?? 'unknown') === row.endsConfidence;
}

function sameContent(existing: ExistingEvent, row: PlannedEvent): boolean {
  return existing.contentHash === row.contentHash && sameConfidence(existing, row);
}

/** 结束时刻在同一月日时分秒（忽略年份）：用于受控对账旧解析器写错的跨年/年份。 */
function sameMonthDayTime(a: number, b: number): boolean {
  const da = new Date(a);
  const db = new Date(b);
  return da.getUTCMonth() === db.getUTCMonth()
    && da.getUTCDate() === db.getUTCDate()
    && da.getUTCHours() === db.getUTCHours()
    && da.getUTCMinutes() === db.getUTCMinutes()
    && da.getUTCSeconds() === db.getUTCSeconds();
}

/**
 * 双向「长短窗口严格包含」：一端开始不晚于、结束不早于另一端，且至少一个端点不同。
 * 共享端点（同起点不同终点 / 同终点不同起点）同样是无法确认是否同一期，两个方向都必须进入身份核对。
 */
function windowsCrossContain(
  a: { startsAt?: number | null; endsAt?: number | null },
  b: { startsAt?: number | null; endsAt?: number | null },
): boolean {
  if (a.startsAt == null || a.endsAt == null || b.startsAt == null || b.endsAt == null) return false;
  const aContainsB = a.startsAt <= b.startsAt && a.endsAt >= b.endsAt
    && (a.startsAt < b.startsAt || a.endsAt > b.endsAt);
  const bContainsA = b.startsAt <= a.startsAt && b.endsAt >= a.endsAt
    && (b.startsAt < a.startsAt || b.endsAt > a.endsAt);
  return aContainsB || bContainsA;
}

/** 原始时间文本里的版本标签（如「4.8版本更新后」）；只有两侧一致时才允许纠正旧解析器缺失的年份。 */
function versionTagOf(raw: string | null | undefined): string | null {
  const m = /(\d+\.\d+)\s*版本更新后/.exec(String(raw ?? ''));
  return m ? m[1] : null;
}

/** 同批多个同源同名、窗口重叠但起止不同的条目：无法确认是否同一期 → 进入身份核对。 */
function hasAmbiguousOverlapInBatch(row: PlannedEvent, batch: readonly IncomingEvent[], titleNorm: string): boolean {
  if (row.stableId || row.startsAt == null || row.endsAt == null) return false;
  return batch.some((other) => {
    if (other.gameServerId !== row.gameServerId || other.kind !== row.kind) return false;
    if ((other.sourceKey ?? null) !== (row.sourceKey ?? null)) return false;
    if (normalizeTitle(other.title) !== titleNorm) return false;
    const os = other.startsAt ?? null;
    const oe = other.endsAt ?? null;
    // 完全相同窗口 = 同一期的重复，不按“重叠歧义”处理；其余重叠（含同起点不同终点）均需核对。
    if (os == null || oe == null || (os === row.startsAt && oe === row.endsAt)) return false;
    return windowsOverlap(os, oe, row.startsAt, row.endsAt) === true;
  });
}

// ───────────────────────────── 写入决策 ─────────────────────────────

/**
 * 计算一条 incoming 该怎么落库。**不写库、不改入参**。
 *
 * @param existing 该 (gameServer, kind) 下已有行（含 ended/cancelled/needs_review）
 * @param incoming 上游归一后的新排期（身份字段可缺，缺则走严格匹配）
 * @param opts.now 计算 status 用的时刻（测试可注入）
 */
export function planUpsert(
  existing: ExistingEvent[],
  incoming: IncomingEvent,
  { now = Date.now(), batch = [incoming] }: { now?: number; batch?: IncomingEvent[] } = {},
): UpsertPlan {
  const titleNorm = normalizeTitle(incoming.title);
  const stableId = stableIdOf(incoming);
  const row: PlannedEvent = {
    gameServerId: incoming.gameServerId,
    kind: incoming.kind,
    title: incoming.title,
    titleNorm,
    startsAt: incoming.startsAt ?? null,
    endsAt: incoming.endsAt ?? null,
    category: incoming.category ?? null,
    sourceKey: incoming.sourceKey ?? null,
    sourceNamespace: incoming.sourceNamespace ?? null,
    noticeId: incoming.noticeId ?? null,
    itemId: incoming.itemId ?? null,
    stableId,
    startsConfidence: incoming.startsConfidence
      ?? (incoming.startsAt == null ? 'unknown' : 'exact'),
    endsConfidence: incoming.endsConfidence
      ?? (incoming.endsAt == null ? 'unknown' : 'exact'),
    contentHash: contentHashOf(incoming),
    status: statusOf(incoming, now),
    needsReview: false,
    subtitle: incoming.subtitle ?? null,
    rawTimeText: incoming.rawTimeText ?? null,
    sourceTrust: incoming.sourceTrust ?? 'official',
    externalKey: fallbackKeyOf({
      gameServerId: incoming.gameServerId, kind: incoming.kind, title: incoming.title,
      startsAt: incoming.startsAt ?? null, endsAt: incoming.endsAt ?? null,
      sourceKey: incoming.sourceKey ?? null, stableId,
    }),
  };

  // ① 稳定 ID 命中（与时间无关：改期保留 id 与个人进度）
  if (stableId) {
    const hit = existing.find((e) => e.stableId === stableId);
    if (!hit) {
      // 旧解析器入库时没有稳定身份：同一来源/标题/事由窗口的唯一旧行 → 原位补 ID，
      // 保留事件 id、个人进度和提醒历史；不做"删旧建新"。
      const legacyHits = existing.filter((e) => !e.stableId
        && e.gameServerId === row.gameServerId && e.kind === row.kind
        && (e.sourceKey ?? null) === (row.sourceKey ?? null)
        && normalizeTitle(e.title ?? '') === titleNorm
        && (e.startsAt ?? null) === (row.startsAt ?? null)
        && (e.endsAt ?? null) === (row.endsAt ?? null));
      if (legacyHits.length > 1) {
        return {
          action: 'create',
          event: { ...row, needsReview: true },
          changes: [{ changeType: 'created', field: '*', from: null, to: row.contentHash, note: `身份待核对：${legacyHits.length} 条旧行匹配同一公告` }],
          needsReview: true,
        };
      }
      if (legacyHits.length === 1) {
        const legacy = legacyHits[0];
        // 同批多份公告可能共享同一来源/标题/窗口（只有公告 ID 不同）：旧行只能认领给唯一公告。
        const distinctStableIds = new Set(batch
          .filter((candidate) => candidate.gameServerId === row.gameServerId
            && candidate.kind === row.kind
            && (candidate.sourceKey ?? null) === (row.sourceKey ?? null)
            && normalizeTitle(candidate.title) === titleNorm
            && (candidate.startsAt ?? null) === (row.startsAt ?? null)
            && (candidate.endsAt ?? null) === (row.endsAt ?? null)
            && stableIdOf(candidate) != null)
          .map((candidate) => stableIdOf(candidate)!));
        if (distinctStableIds.size > 1) {
          return {
            action: 'create',
            event: { ...row, needsReview: true },
            changes: [{ changeType: 'created', field: '*', from: null, to: row.contentHash, note: '身份待核对：同批多份公告争用同一旧行' }],
            needsReview: true,
          };
        }
        const changes = diffOf(inflate(legacy, now), row);
        changes.push({ changeType: 'identity_preserved', field: 'stableId', from: null, to: stableId });
        return { action: 'update', targetId: legacy.id, event: preserveReview(mergeIdentity(row, legacy), legacy), changes };
      }
      return { action: 'create', event: row, changes: [{ changeType: 'created', field: '*', from: null, to: row.contentHash }] };
    }
    if (sameContent(hit, row) && hit.status === row.status) {
      // 人工覆盖行：上游已追平也要走 update，让 sync-store 解除 manual_override。
      if (hit.manualOverride) {
        return { action: 'update', targetId: hit.id, event: preserveReview(mergeIdentity(row, hit), hit), changes: [] };
      }
      return { action: 'noop', targetId: hit.id, changes: [] };
    }
    return { action: 'update', targetId: hit.id, event: preserveReview(mergeIdentity(row, hit), hit), changes: diffOf(inflate(hit, now), row) };
  }

  // ①b 人工确认过的旧外部键：即使窗口已不重叠，也认领回同一事件（避免旧窗口重新插入 needs_review）。
  //    仅限 manualOverride 行，不影响 ADR-004 对同名新一期/不明确匹配的保护。
  if (row.externalKey) {
    const manualHits = existing.filter((e) => e.manualOverride === true && e.externalKey === row.externalKey && e.kind === row.kind);
    if (manualHits.length === 1) {
      const hit = manualHits[0];
      const changes = sameContent(hit, row) && hit.status === row.status ? [] : diffOf(inflate(hit, now), row);
      return { action: 'update', targetId: hit.id, event: preserveReview(mergeIdentity(row, hit), hit), changes };
    }
  }

  // ①c 存量事件受控对账（无稳定 ID 来源，如星铁 BWiki）：
  //   · 旧行缺开始时间且为「待核对」（HSR「版本更新后」），或
  //   · 旧行类型与新分类不同（旧 core `event` → 新解析器 `version`）；
  //   · 同来源 + 同标题 + 结束窗口一致（允许旧跨年错误：月日时分秒相同），且同批只有这一条 incoming。
  //   只有唯一候选才原位修复并保留事件 ID/个人进度；匹配不唯一则维持原审核/新建逻辑。
  const batchAmbiguous = hasAmbiguousOverlapInBatch(row, batch, titleNorm);
  if (row.stableId == null && row.sourceKey != null && row.startsAt != null && row.endsAt != null) {
    const incomingFamily = batch.filter((candidate) => candidate.gameServerId === row.gameServerId
      && (candidate.sourceKey ?? null) === row.sourceKey
      && normalizeTitle(candidate.title) === titleNorm);
    const normalMatchExists = existing.some((e) => e.gameServerId === row.gameServerId
      && e.kind === row.kind
      && (e.sourceKey ?? null) === row.sourceKey
      && normalizeTitle(e.title ?? '') === titleNorm
      && windowsOverlap(e.startsAt, e.endsAt, row.startsAt, row.endsAt) === true);
    if (incomingFamily.length === 1 && !normalMatchExists && !batchAmbiguous) {
      const candidates = existing.filter((e) => {
        if (e.gameServerId !== row.gameServerId || e.stableId) return false;
        if ((e.sourceKey ?? null) !== row.sourceKey) return false;
        if (normalizeTitle(e.title ?? '') !== titleNorm) return false;
        if (e.endsAt == null) return false;
        const endExact = e.endsAt === row.endsAt;
        const versionEvidence = versionTagOf(e.rawTimeText) != null
          && versionTagOf(e.rawTimeText) === versionTagOf(row.rawTimeText);
        // 年份纠错只允许在两侧原始时间文本带同一版本标签（如 4.8版本更新后）时生效；
        // 不能仅凭「月日时分秒相同」把跨年同名新一期合并进旧活动。
        const endMatches = endExact || (versionEvidence && sameMonthDayTime(e.endsAt, row.endsAt!));
        if (!endMatches) return false;
        const kindChanged = e.kind !== row.kind;
        const missingStartNeedsReview = e.startsAt == null && e.needsReview === true;
        if (!kindChanged && !missingStartNeedsReview) return false;
        if (e.startsAt != null && windowsOverlap(e.startsAt, e.endsAt, row.startsAt, row.endsAt) !== true) return false;
        return true;
      });
      if (candidates.length === 1) {
        const legacy = candidates[0];
        const changes = diffOf(inflate(legacy, now), row);
        // 只有「原缺开始时间的待核对」在非类型迁移的场景下才自动转正；
        // 类型迁移不无条件清除审核状态（原有身份歧义仍需人工核对）。
        // 原审核原因是「缺开始时间」且本次补齐：同 kind 直接清；类型迁移同时发生时
        // 还需两侧 raw 带同一版本标签作为可验证身份证据。原身份歧义且时间完整则保留审核。
        const clearReview = legacy.needsReview === true
          && legacy.startsAt == null
          && (legacy.kind === row.kind
            || (versionTagOf(legacy.rawTimeText) != null && versionTagOf(legacy.rawTimeText) === versionTagOf(row.rawTimeText)));
        if (clearReview) {
          changes.push({
            changeType: 'review_resolved', field: 'needsReview', from: true, to: false,
            note: '存量事件按唯一来源/标题/结束窗口对账，保留原事件 ID 与进度',
          });
        }
        return {
          action: 'update',
          targetId: legacy.id,
          event: { ...mergeIdentity(row, legacy), needsReview: legacy.needsReview === true ? !clearReview : false },
          changes,
        };
      }
    }
  }

  // ② 无稳定 ID：严格匹配
  //    2026-11-23 复核补强：**来源缺失不得自动匹配**（原实现"任一 sourceKey 为空即通过"会导致跨来源误合并）
  const titleOnly = existing.map((e) => inflate(e, now)).filter((e) => e.titleNorm === titleNorm && e.kind === row.kind);
  const sourceComparable = row.sourceKey != null;
  const sameTitle: Array<ExistingEvent & { titleNorm: string }> = sourceComparable
    ? titleOnly.filter((e) => e.sourceKey != null && e.sourceKey === row.sourceKey)
    : [];

  const overlapping = sameTitle.filter((e) => windowsOverlap(e.startsAt, e.endsAt, row.startsAt, row.endsAt) === true);
  const timeMissing = row.startsAt == null || row.endsAt == null;
  const exactWindowHits = !timeMissing
    ? sameTitle.filter((e) => e.startsAt === row.startsAt && e.endsAt === row.endsAt)
    : [];
  // 同窗口多条存量行时：只有身份唯一可确认才复用，不能按数据库 ID 任意选。
  //  - 精确命中仅 1 条 → 唯一候选；
  //  - 多条命中但存在 >1 个不同稳定 ID（多个正式身份）→ 歧义，不自动更新；
  //  - 否则仅当人工覆盖唯一（manualHits===1），或唯一非待核对行（重复待核对行附着）时复用；
  const distinctStableIds = new Set(exactWindowHits.map((e) => e.stableId).filter((id): id is string => id != null));
  const manualHits = exactWindowHits.filter((e) => e.manualOverride === true);
  const nonReviewHits = exactWindowHits.filter((e) => e.needsReview === false);
  let exactHit: (typeof exactWindowHits)[number] | null = null;
  if (exactWindowHits.length === 1) {
    exactHit = exactWindowHits[0];
  } else if (distinctStableIds.size <= 1) {
    if (manualHits.length === 1) exactHit = manualHits[0];
    else if (manualHits.length === 0 && nonReviewHits.length === 1) exactHit = nonReviewHits[0];
  }
  const containmentHits = overlapping.filter((e) => windowsCrossContain(e, row));

  // ② a. 唯一候选且窗口重叠 → 自动匹配（改期/时间补录），**保留旧身份的 ID 字段**
  //     - 精确同窗口（含人工确认过的行/重复存量行中的已确认行）优先于批次重叠歧义；
  //     - 非精确匹配仍要求 batchAmbiguous=false，且两个方向的长短窗口交叉包含都进入核对。
  const autoHit = !timeMissing && exactHit
    ? exactHit
    : (!timeMissing && !batchAmbiguous && overlapping.length === 1 && containmentHits.length === 0 ? overlapping[0] : null);
  if (autoHit) {
    const hit = autoHit;
    if (sameContent(hit, row) && hit.status === row.status) {
      // 人工覆盖行：即便窗口/内容已追平，也要 update 以便清除 manual_override。
      if (hit.manualOverride) {
        return { action: 'update', targetId: hit.id, event: preserveReview(mergeIdentity(row, hit), hit), changes: [] };
      }
      return { action: 'noop', targetId: hit.id, changes: [] };
    }
    const changes = diffOf(hit, row);
    if (hit.stableId && !row.stableId) {
      // 上游临时缺 ID：只更新内容，**不得清空已知身份**
      changes.push({ changeType: 'identity_preserved', field: 'stableId', from: hit.stableId, to: hit.stableId });
    }
    return { action: 'update', targetId: hit.id, event: preserveReview(mergeIdentity(row, hit), hit), changes };
  }

  // ② a-2. 待核对幂等（ADR-011）：若已存在内容完全相同的待核对行，直接复用。
  //   多候选 / 时间缺失这类输入无法建立身份，重复同步必须 noop，否则每次同步都新增一行。
  const pendingPool = (sourceComparable ? sameTitle : titleOnly).filter((e) => e.needsReview === true);
  const pendingTwin = pendingPool.find((e) => e.contentHash === row.contentHash && sameConfidence(e, row)
    && (windowsOverlap(e.startsAt, e.endsAt, row.startsAt, row.endsAt) !== false));
  if (pendingTwin) {
    return { action: 'noop', targetId: pendingTwin.id, changes: [] };
  }

  // ② a-3. 待核对行**兜底键去重**：只有时间完全一致（外部键等价）时才原地更新内容；
  //   时间有任何变化（同日改截止/相隔的新一期）→ 无法确认身份 → 独立新建待核对行，旧行与进度保留。
  if (timeMissing) {
    const pendingSameBucket = (sourceComparable ? sameTitle : titleOnly)
      .filter((e) => e.needsReview === true
        && (e.sourceKey ?? null) === (row.sourceKey ?? null)
        && (e.startsAt ?? null) === (row.startsAt ?? null)
        && (e.endsAt ?? null) === (row.endsAt ?? null));
    if (pendingSameBucket.length === 1) {
      const hit = pendingSameBucket[0];
      if (sameContent(hit, row) && hit.status === row.status) {
        return { action: 'noop', targetId: hit.id, changes: [] };
      }
      return { action: 'update', targetId: hit.id, event: preserveReview(mergeIdentity(row, hit), hit), changes: diffOf(hit, row) };
    }
  }

  // ② b. 多候选 / 时间缺失 / 同名且旧行**仍未结束** / 来源缺失且有同名行 → 新建并进待核对
  //     旧行已 ended 且窗口不重叠 = 明确的新一期/复刻 → 正常新建，不算待核对。
  const stillActiveSameTitle = sameTitle.some((e) => e.status !== 'ended');
  const ambiguous = timeMissing                                  // 时间缺失：无法建立身份（ADR-004 ③）
    || overlapping.length > 1
    || batchAmbiguous
    || containmentHits.length > 0
    || (overlapping.length === 0 && stillActiveSameTitle)
    || (!sourceComparable && titleOnly.length > 0);   // 来源缺失：无法核对身份 → 待核对
  return {
    action: 'create',
    event: { ...row, needsReview: ambiguous },
    changes: [{
      changeType: 'created',
      field: '*', from: null, to: row.contentHash,
      note: ambiguous ? `身份待核对：候选 ${overlapping.length} 个；时间缺失=${timeMissing}` : null,
    }],
    needsReview: ambiguous,
  };
}

/**
 * 更新时合并身份：**上游临时缺 ID 不得清空已知身份**（2026-11-23 复核要求）。
 * 只补空，不覆盖旧值 —— 身份一旦建立就只允许"更完整"，不允许退化。
 */
function mergeIdentity(row: PlannedEvent, hit: ExistingEvent): PlannedEvent & { id: number } {
  return {
    ...row,
    id: hit.id,
    sourceKey: row.sourceKey ?? hit.sourceKey ?? null,
    sourceNamespace: row.sourceNamespace ?? hit.sourceNamespace ?? null,
    noticeId: row.noticeId ?? hit.noticeId ?? null,
    itemId: row.itemId ?? hit.itemId ?? null,
    stableId: row.stableId ?? hit.stableId ?? null,
  };
}

function diffOf(prev: ExistingEvent & { titleNorm: string }, next: PlannedEvent): ChangeRecord[] {
  const changes: ChangeRecord[] = [];
  if (prev.startsAt !== next.startsAt) {
    changes.push({ changeType: 'rescheduled', field: 'startsAt', from: prev.startsAt, to: next.startsAt });
  }
  if (prev.endsAt !== next.endsAt) {
    const postponed = prev.endsAt != null && next.endsAt != null && next.endsAt > prev.endsAt;
    changes.push({ changeType: postponed ? 'postponed' : 'rescheduled', field: 'endsAt', from: prev.endsAt, to: next.endsAt });
  }
  if (prev.title !== next.title) changes.push({ changeType: 'rescheduled', field: 'title', from: prev.title, to: next.title });
  if ((prev.kind ?? '') !== next.kind) {
    changes.push({ changeType: 'kind_migrated', field: 'kind', from: prev.kind ?? null, to: next.kind });
  }
  if (prev.startsConfidence !== next.startsConfidence) {
    changes.push({ changeType: 'confidence_changed', field: 'startsConfidence', from: prev.startsConfidence, to: next.startsConfidence });
  }
  if (prev.endsConfidence !== next.endsConfidence) {
    changes.push({ changeType: 'confidence_changed', field: 'endsConfidence', from: prev.endsConfidence, to: next.endsConfidence });
  }
  if (prev.status === 'ended' && next.status === 'active') {
    changes.push({ changeType: 'restored', field: 'status', from: 'ended', to: 'active' });
  }
  return changes;
}

/**
 * 一侧抓取失败：**保留内容、只标 stale**（ADR-004 第 3 条 / 需求 §11-9）。
 */
export function planSourceFailure(
  existing: ExistingEvent[],
  { gameServerId, kind, now = Date.now() }: { gameServerId: string; kind: string; now?: number },
): SourceFailurePlan {
  const affected = existing.filter((e) => e.gameServerId === gameServerId && e.kind === kind);
  return {
    action: 'mark_stale',
    eventIds: affected.map((e) => e.id),
    changes: affected.map((e): ChangeRecord => ({ changeType: 'source_failed', field: 'isStale', from: 0, to: 1, eventId: e.id, detectedAt: now })),
  };
}

// ───────────────────────────── 提醒资格（ADR-005） ─────────────────────────────

const DONE = new Set(['completed', 'reward_claimed', 'ignored']);

function baseEligible(event: ReminderEvent, progressStatus: string | null | undefined, now: number): boolean {
  if (progressStatus && DONE.has(progressStatus)) return false;
  if (event.status === 'cancelled' || event.status === 'ended') return false;
  if (event.needsReview) return false;              // 待核对：不参与提醒
  if (event.isStale) return false;                  // 本轮未刷新：时间可能已变，宁可少提醒
  return true;
}

/** 结束前提醒：需要**明确的或可推算的**结束时间；unknown 不行。 */
export function canEndRemind(event: ReminderEvent, progressStatus: string | null | undefined, now: number = Date.now()): boolean {
  if (!baseEligible(event, progressStatus, now)) return false;
  if (event.endsAt == null) return false;
  if (event.endsConfidence === 'unknown') return false;
  return Number(event.endsAt) > now;
}

/** 开始前提醒：只有 `exact` 的开始时间才可以（`inferred` 不触发）。 */
export function canStartRemind(event: ReminderEvent, progressStatus: string | null | undefined, now: number = Date.now()): boolean {
  if (!baseEligible(event, progressStatus, now)) return false;
  if (event.startsAt == null) return false;
  if (event.startsConfidence !== 'exact') return false;
  return Number(event.startsAt) > now;
}

/** 兼容旧调用：任一侧可提醒即 true。 */
export function isRemindable(event: ReminderEvent, progressStatus: string | null | undefined, now: number = Date.now()): boolean {
  return canEndRemind(event, progressStatus, now) || canStartRemind(event, progressStatus, now);
}
