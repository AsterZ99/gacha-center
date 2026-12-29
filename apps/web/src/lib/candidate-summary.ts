// 候选卡首行“一句变化摘要”：先给结论，再展开来源与完整对照。
import type { CandidateDto } from '@gacha-center/shared';
import { effectiveRows } from './candidate-review.ts';

const fmt = (iso: string | null): string => {
  if (!iso) return '待定';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(d);
};

export interface CandidateSummary {
  text: string;
  tone: 'new' | 'change' | 'noop' | 'history';
}

export function candidateSummary(candidate: CandidateDto): CandidateSummary {
  if (candidate.status === 'accepted') {
    return { text: '已确认：正式排期已写入或更新。', tone: 'history' };
  }
  if (candidate.status === 'rejected') {
    return { text: '已驳回：正式排期未改动。', tone: 'history' };
  }
  const target = candidate.targetEvent;
  if (!target) {
    return {
      text: `新建「${candidate.title}」 · ${fmt(candidate.startsAt)} → ${fmt(candidate.endsAt)}`,
      tone: 'new',
    };
  }
  // 直接复用完整对照的 changed 行，摘要与表格判断保持同一口径。
  const STATUS_CN: Record<string, string> = {
    scheduled: '未开始', active: '进行中', ended: '已结束', cancelled: '已取消', postponed: '已延期', vanished: '已消失',
  };
  const changed = effectiveRows(candidate, target)
    .filter((row) => row.changed && row.key !== 'title');
  const changes = changed.map((row) => {
    if (row.key === 'start' || row.key === 'end') {
      const before = fmt(row.official);
      const after = fmt(row.effective === '待定' ? null : row.effective);
      return `${row.label} ${before} → ${after}`;
    }
    if (row.key === 'startConfidence' || row.key === 'endConfidence') return `${row.label}调整`;
    if (row.key === 'status') {
      return `状态 ${STATUS_CN[row.official ?? ''] ?? row.official ?? '—'} → ${STATUS_CN[row.effective] ?? row.effective}`;
    }
    return row.label;
  });
  if (changes.length === 0) {
    return {
      text: candidate.title !== target.title ? '确认后正式排期不变（候选标题仅作说明）。' : '确认后正式排期无字段变化。',
      tone: 'noop',
    };
  }
  const more = changes.length > 2 ? `等 ${changes.length} 项` : '';
  return { text: `确认后修改：${changes.slice(0, 2).join('；')}${more}`, tone: 'change' };
}
