// 候选核对的前端纯函数：确认后实际写入值、日历深链窗口。
// 与服务端 reviewEventCandidate 的字段语义保持一致：
//   · 改期：候选未提交的一侧沿用正式值，标题始终保留正式标题；
//   · 新建：确认后值即候选值；
//   · 状态由最终时间按当前时刻推导。
import type { CandidateDto } from '@gacha-center/shared';

type Target = NonNullable<CandidateDto['targetEvent']>;

export interface EffectiveRow {
  key: 'title' | 'start' | 'end' | 'startConfidence' | 'endConfidence' | 'status';
  label: string;
  official: string | null;
  effective: string;
  inherited: boolean;
  changed: boolean;
}

const parse = (iso: string | null): number | null => {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
};

export function effectiveStatus(startsAt: string | null, endsAt: string | null, now: number): string {
  const start = parse(startsAt);
  const end = parse(endsAt);
  if (end != null && end < now) return 'ended';
  if (start != null && start > now) return 'scheduled';
  return 'active';
}

export function effectiveReviewValues(candidate: CandidateDto, target: Target | null, now = Date.now()): {
  title: string;
  startsAt: string | null;
  endsAt: string | null;
  startsConfidence: string;
  endsConfidence: string;
  status: string;
  startInherited: boolean;
  endInherited: boolean;
  startConfidenceInherited: boolean;
  endConfidenceInherited: boolean;
} {
  const startInherited = target != null && candidate.startsAt == null;
  const endInherited = target != null && candidate.endsAt == null;
  const startsAt = startInherited ? target.startsAt : candidate.startsAt;
  const endsAt = endInherited ? target.endsAt : candidate.endsAt;
  return {
    title: target?.title ?? candidate.title,
    startsAt,
    endsAt,
    startsConfidence: startInherited ? target.startsConfidence : candidate.startsConfidence,
    endsConfidence: endInherited ? target.endsConfidence : candidate.endsConfidence,
    status: effectiveStatus(startsAt, endsAt, now),
    startInherited,
    endInherited,
    startConfidenceInherited: startInherited,
    endConfidenceInherited: endInherited,
  };
}

export function effectiveRows(candidate: CandidateDto, target: Target | null, now = Date.now()): EffectiveRow[] {
  const e = effectiveReviewValues(candidate, target, now);
  const sameMs = (a: string | null, b: string | null): boolean => {
    const am = parse(a); const bm = parse(b);
    return am === bm;
  };
  return [
    {
      key: 'title', label: '标题',
      official: target?.title ?? null,
      effective: e.title,
      inherited: false,
      changed: target != null && e.title !== target.title,
    },
    {
      key: 'start', label: '开始',
      official: target?.startsAt ?? null,
      effective: e.startsAt ?? '待定',
      inherited: e.startInherited,
      changed: target != null && !sameMs(e.startsAt, target.startsAt),
    },
    {
      key: 'end', label: '结束',
      official: target?.endsAt ?? null,
      effective: e.endsAt ?? '待定',
      inherited: e.endInherited,
      changed: target != null && !sameMs(e.endsAt, target.endsAt),
    },
    {
      key: 'startConfidence', label: '开始可信度',
      official: target?.startsConfidence ?? null,
      effective: e.startsConfidence,
      inherited: e.startConfidenceInherited,
      changed: target != null && e.startsConfidence !== target.startsConfidence,
    },
    {
      key: 'endConfidence', label: '结束可信度',
      official: target?.endsConfidence ?? null,
      effective: e.endsConfidence,
      inherited: e.endConfidenceInherited,
      changed: target != null && e.endsConfidence !== target.endsConfidence,
    },
    {
      key: 'status', label: '状态（确认后）',
      official: target?.status ?? null,
      effective: e.status,
      inherited: false,
      changed: target != null && e.status !== target.status,
    },
  ];
}

/** 日历深链：已知任一侧时间也补齐两端窗口；目标只有结束时也能定位（含 50 天前）。 */
export function candidateCalendarLink(candidate: CandidateDto): string {
  const target = candidate.targetEvent;
  if (!target) return '/calendar';
  const params = new URLSearchParams({ eventId: String(target.id) });
  const anchors = [target.startsAt, target.endsAt, candidate.startsAt, candidate.endsAt]
    .map(parse)
    .filter((v): v is number => v != null);
  if (anchors.length > 0) {
    const from = Math.min(...anchors) - 30 * 86_400_000;
    const to = Math.max(...anchors) + 30 * 86_400_000;
    params.set('from', new Date(from).toISOString());
    params.set('to', new Date(to).toISOString());
  }
  return `/calendar?${params.toString()}`;
}
