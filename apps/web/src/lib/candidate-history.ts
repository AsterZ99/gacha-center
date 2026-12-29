// 候选历史筛选：状态 tab + 文本 + 时间范围（前端对已加载的最近 100 条过滤）。
import type { CandidateDto } from '@gacha-center/shared';

export type CandidateTab = 'pending' | 'accepted' | 'rejected' | 'all';

export const CANDIDATE_TABS: Array<{ value: CandidateTab; label: string }> = [
  { value: 'pending', label: '候选待审' },
  { value: 'accepted', label: '已确认' },
  { value: 'rejected', label: '已驳回' },
  { value: 'all', label: '全部' },
];

export function isCandidateTab(value: unknown): value is CandidateTab {
  return value === 'pending' || value === 'accepted' || value === 'rejected' || value === 'all';
}

export function candidateTabLabel(status: string): string {
  return CANDIDATE_TABS.find((t) => t.value === status)?.label ?? status;
}

export function candidateStatusLabel(status: CandidateDto['status']): string {
  return status === 'accepted' ? '已确认' : status === 'rejected' ? '已驳回' : '待审';
}

export interface HistoryComparisonRow {
  key: 'title' | 'start' | 'end' | 'startConfidence' | 'endConfidence' | 'status';
  label: string;
  original: string | null;
  formal: string | null;
}

/** 历史卡：原候选值 vs 当前正式排期；不计算“确认后值”。 */
export function historyRows(candidate: CandidateDto, target: CandidateDto['targetEvent']): HistoryComparisonRow[] {
  return [
    { key: 'title', label: '标题', original: candidate.title, formal: target?.title ?? null },
    { key: 'start', label: '开始', original: candidate.startsAt, formal: target?.startsAt ?? null },
    { key: 'end', label: '结束', original: candidate.endsAt, formal: target?.endsAt ?? null },
    { key: 'startConfidence', label: '开始可信度', original: candidate.startsConfidence, formal: target?.startsConfidence ?? null },
    { key: 'endConfidence', label: '结束可信度', original: candidate.endsConfidence, formal: target?.endsConfidence ?? null },
    { key: 'status', label: '当前状态', original: null, formal: target?.status ?? null },
  ];
}

export function filterCandidates(
  items: CandidateDto[],
  opts: { status: CandidateTab; query?: string; days?: number | null; now?: number },
): CandidateDto[] {
  const now = opts.now ?? Date.now();
  const query = (opts.query ?? '').trim().toLowerCase();
  const minMs = opts.days == null ? null : now - opts.days * 86_400_000;
  return items.filter((item) => {
    if (opts.status !== 'all' && item.status !== opts.status) return false;
    const haystack = [
      item.title, item.gameServerId, item.kind, item.sourceLabel, item.sourceKey,
      item.sourceNamespace, item.reviewNote, item.evidence,
    ].filter(Boolean).join(' ').toLowerCase();
    if (query && !haystack.includes(query)) return false;
    if (minMs != null) {
      const basis = Date.parse(item.reviewedAt ?? item.createdAt);
      if (!Number.isFinite(basis) || basis < minMs) return false;
    }
    return true;
  });
}
