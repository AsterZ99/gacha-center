// API DTO 映射：数据库行（epoch ms + IANA tz）→ docs/api.md §3.1 的契约形状
import { formatRfc3339, type Confidence, type EventDto, type EventKind, type EventStatus, type ProgressStatus, type SourceTrust } from '@gacha-center/shared';
import type { EventListRow } from '@gacha-center/database';

export function toEventDto(row: EventListRow, nowMs: number): EventDto {
  const remainingMinutes = row.endsAt != null && row.endsAt > nowMs
    ? Math.floor((row.endsAt - nowMs) / 60_000)
    : null;
  const stored = row.status as EventStatus;
  const effectiveStatus: EventStatus = stored === 'cancelled' || stored === 'postponed' || stored === 'vanished'
    ? stored
    : row.endsAt != null && row.endsAt <= nowMs
      ? 'ended'
      : row.startsAt != null && row.startsAt > nowMs
        ? 'scheduled'
        : row.startsAt != null
          ? 'active'
          : stored;
  return {
    id: row.id,
    gameServerId: row.gameServerId,
    kind: row.kind as EventKind,
    title: row.title,
    subtitle: row.subtitle,
    category: row.category,
    startsAt: row.startsAt == null ? null : formatRfc3339(new Date(row.startsAt), row.timezone),
    endsAt: row.endsAt == null ? null : formatRfc3339(new Date(row.endsAt), row.timezone),
    timezone: row.timezone,
    startsConfidence: row.startsConfidence as Confidence,
    endsConfidence: row.endsConfidence as Confidence,
    needsReview: row.needsReview,
    status: stored,
    effectiveStatus,
    remainingMinutes,
    rawTimeText: row.rawTimeText,
    stale: row.stale,
    progress: row.progress == null ? null : {
      eventId: row.progress.eventId,
      status: row.progress.status as ProgressStatus,
      completedAt: row.progress.completedAt == null ? null : formatRfc3339(new Date(row.progress.completedAt), row.timezone),
      rewardClaimedAt: row.progress.rewardClaimedAt == null ? null : formatRfc3339(new Date(row.progress.rewardClaimedAt), row.timezone),
      note: row.progress.note,
      updatedAt: formatRfc3339(new Date(row.progress.updatedAt), row.timezone),
    },
    source: {
      label: row.sourceLabel,
      url: row.sourceUrl,
      trust: row.sourceTrust as SourceTrust,
    },
  };
}