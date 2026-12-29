// InMemorySyncStore —— SyncStore 的内存实现。
//
// 用途：
//   · 离线单测（固定时钟 + 故障注入，覆盖 M1 ②③④⑤⑦⑧ 的身份/幂等/stale 语义）；
//   · 开发期 dry-run（不想连库时也能跑一遍编排）。
// 语义与 MariaDbSyncStore 对齐：一次 commitEntry 是原子的，行号自增，变更记录 append-only。
import { fallbackKeyOf, type ExistingEvent, type PlannedEvent } from './upsert.ts';
import type {
  CatalogEntry, EntryCommit, RunFinish, RunStart, SyncStore,
} from './sync-types.ts';

export interface MemoryEventRow {
  id: number;
  gameServerId: string;
  kind: string;
  externalKey: string;
  title: string;
  titleNorm: string;
  subtitle: string | null;
  category: string | null;
  startsAt: number | null;
  endsAt: number | null;
  startsConfidence: string;
  endsConfidence: string;
  status: string;
  rawTimeText: string | null;
  sourceKey: string | null;
  sourceNamespace: string | null;
  noticeId: string | null;
  itemId: string | null;
  sourceId: string | null;
  sourceTrust: string;
  contentHash: string;
  needsReview: boolean;
  isStale: boolean;
  firstSeenAt: number;
  lastSeenAt: number;
  updatedAt: number;
}

export interface MemoryChange {
  eventId: number;
  changeType: string;
  field: string;
  from: unknown;
  to: unknown;
  note: string | null;
  detectedAt: number;
}

export class InMemorySyncStore implements SyncStore {
  runs = new Map<number, RunStart & { status: string; finishedAt?: number; counts?: RunFinish['counts'] }>();
  runItems: Array<{ runId: number; gameServerId: string; side: string; status: string; itemsCount: number; requestCount: number; durationMs: number; error: string | null }> = [];
  events: MemoryEventRow[] = [];
  changes: MemoryChange[] = [];
  health = new Map<string, { status: string; at: number; failStreak: number; nomatchStreak: number; lastOkAt: number | null; error: string | null }>();
  /** 个人进度：eventId → status（模拟 event_progress，验收 ③④ 用） */
  progress = new Map<number, string>();
  catalog = new Map<string, { entry: CatalogEntry; sources: Map<string, string> }>();

  private nextRunId = 1;
  private nextEventId = 1;

  async beginRun(input: RunStart): Promise<number> {
    const id = this.nextRunId++;
    this.runs.set(id, { ...input, status: 'running' });
    return id;
  }

  async finishRun(input: RunFinish): Promise<void> {
    const run = this.runs.get(input.runId);
    if (run) Object.assign(run, { status: input.status, finishedAt: input.finishedAt, counts: input.counts, durationMs: input.durationMs });
  }

  async ensureCatalog(entries: CatalogEntry[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const entry of entries) {
      const sources = new Map<string, string>();
      for (const src of entry.sources) {
        const sourceId = `src:${entry.gameServerId}:${src.side}`;
        sources.set(src.side, sourceId);
        out.set(`${entry.gameServerId}:${src.side}`, sourceId);
      }
      this.catalog.set(entry.gameServerId, { entry, sources });
      for (const sourceId of sources.values()) {
        if (!this.health.has(sourceId)) {
          this.health.set(sourceId, { status: 'unknown', at: 0, failStreak: 0, nomatchStreak: 0, lastOkAt: null, error: null });
        }
      }
    }
    return out;
  }

  async loadExisting(gameServerId: string): Promise<ExistingEvent[]> {
    return this.events
      .filter((e) => e.gameServerId === gameServerId)
      .map((e) => ({
        id: e.id,
        gameServerId: e.gameServerId,
        kind: e.kind,
        title: e.title,
        titleNorm: e.titleNorm,
        startsAt: e.startsAt,
        endsAt: e.endsAt,
        category: e.category,
        sourceKey: e.sourceKey,
        sourceNamespace: e.sourceNamespace,
        noticeId: e.noticeId,
        itemId: e.itemId,
        startsConfidence: e.startsConfidence as ExistingEvent['startsConfidence'],
        endsConfidence: e.endsConfidence as ExistingEvent['endsConfidence'],
        contentHash: e.contentHash,
        status: e.status as ExistingEvent['status'],
        needsReview: e.needsReview,
      }));
  }

  async commitEntry(commit: EntryCommit): Promise<void> {
    const tempToReal = new Map<number, number>();
    for (const u of commit.upserts) {
      const plan = u.plan;
      if (plan.action === 'create') {
        const id = this.nextEventId++;
        const row = this.rowOf(plan.event, u.sourceId, commit.at);
        this.events.push({ ...row, id, isStale: false });
        tempToReal.set(-(tempToReal.size + 1), id);
        for (const c of plan.changes) {
          this.changes.push({ eventId: id, changeType: c.changeType, field: c.field, from: c.from, to: c.to, note: c.note ?? null, detectedAt: commit.at });
        }
      } else if (plan.action === 'update') {
        const target = tempToReal.get(plan.targetId) ?? plan.targetId;
        const idx = this.events.findIndex((e) => e.id === target);
        if (idx < 0) throw new Error(`InMemorySyncStore: update 目标 ${plan.targetId} 不存在`);
        const current = this.events[idx];
        this.events[idx] = {
          ...current,
          ...this.rowOf(plan.event, u.sourceId, commit.at),
          id: current.id,
          firstSeenAt: current.firstSeenAt,
          isStale: current.isStale,
        };
        for (const c of plan.changes) {
          this.changes.push({ eventId: current.id, changeType: c.changeType, field: c.field, from: c.from, to: c.to, note: c.note ?? null, detectedAt: commit.at });
        }
      } else {
        const target = tempToReal.get(plan.targetId) ?? plan.targetId;
        const row = this.events.find((e) => e.id === target);
        if (row) { row.lastSeenAt = commit.at; row.updatedAt = commit.at; }
      }
    }
    // 断源 / 恢复：只动受影响 source 的行（M1 ⑤⑧）
    for (const s of commit.stale) {
      for (const row of this.events) {
        if (row.sourceId !== s.sourceId) continue;
        if (s.isStale && !row.isStale) {
          this.changes.push({ eventId: row.id, changeType: 'source_failed', field: 'isStale', from: false, to: true, note: null, detectedAt: commit.at });
        } else if (!s.isStale && row.isStale) {
          this.changes.push({ eventId: row.id, changeType: 'restored', field: 'isStale', from: true, to: false, note: null, detectedAt: commit.at });
        }
        row.isStale = s.isStale;
        row.updatedAt = commit.at;
      }
    }
    for (const side of commit.sides) {
      this.runItems.push({
        runId: commit.runId, gameServerId: commit.entry.gameServerId, side: side.side, status: side.status,
        itemsCount: side.itemsCount, requestCount: side.requestCount, durationMs: side.durationMs, error: side.error,
      });
    }
    for (const h of commit.health) {
      const cur = this.health.get(h.sourceId) ?? { status: 'unknown', at: 0, failStreak: 0, nomatchStreak: 0, lastOkAt: null, error: null };
      if (h.status === 'down') cur.failStreak += 1;
      else cur.failStreak = 0;
      if (h.status === 'nomatch') cur.nomatchStreak += 1;
      else if (h.status === 'ok') cur.nomatchStreak = 0;
      if (h.status === 'ok') cur.lastOkAt = h.at;
      this.health.set(h.sourceId, { ...cur, status: h.status, at: h.at, error: h.error ?? null });
    }
  }

  private rowOf(event: PlannedEvent, sourceId: string, at: number): Omit<MemoryEventRow, 'id' | 'isStale'> {
    return {
      gameServerId: event.gameServerId,
      kind: event.kind,
      externalKey: fallbackKeyOf({
        gameServerId: event.gameServerId, kind: event.kind, title: event.title,
        startsAt: event.startsAt, endsAt: event.endsAt, sourceKey: event.sourceKey, stableId: event.stableId,
      }),
      title: event.title,
      titleNorm: event.titleNorm,
      subtitle: event.subtitle,
      category: event.category,
      startsAt: event.startsAt,
      endsAt: event.endsAt,
      startsConfidence: event.startsConfidence,
      endsConfidence: event.endsConfidence,
      status: event.status,
      rawTimeText: event.rawTimeText,
      sourceKey: event.sourceKey,
      sourceNamespace: event.sourceNamespace,
      noticeId: event.noticeId,
      itemId: event.itemId,
      sourceId,
      sourceTrust: event.sourceTrust,
      contentHash: event.contentHash,
      needsReview: event.needsReview,
      firstSeenAt: at,
      lastSeenAt: at,
      updatedAt: at,
    };
  }

  /** 测试辅助：模拟用户把某条排期标记为已完成（个人进度在另一张表，同步永远不碰它）。 */
  setProgress(eventId: number, status: string): void {
    this.progress.set(eventId, status);
  }

  rowsOf(gameServerId?: string): MemoryEventRow[] {
    return gameServerId ? this.events.filter((e) => e.gameServerId === gameServerId) : this.events;
  }

  changesOf(eventId?: number): MemoryChange[] {
    return eventId == null ? this.changes : this.changes.filter((c) => c.eventId === eventId);
  }
}

export type { ExistingEvent };