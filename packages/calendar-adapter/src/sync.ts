// syncAll —— 逐条目同步编排（T3 / B4）
//
// 一次同步 = 一个 sync_run；每个区服（entry）一次短事务 commitEntry。
// 关键保证（M1 验收 ②⑤⑦⑧ + ADR-006/011）：
//   · **逐条目** 25s 预算：transport.withEntry 包住该条目的整轮 refresh（请求/读体/退避共享预算）；
//   · **失败隔离**：整区服采集抛错 → 只把依赖整区服的启用侧标 down + stale（同区服单侧 override 照常成功），其它条目照常提交；
//   · **断源只标受影响"来源+侧"**：stale 更新按 source_id 精确落到该侧的行，其它来源不动；
//   · **恢复清 stale**：该侧本轮 ok → is_stale=0；
//   · **待核对不增行**：同一份输入重复同步时，planUpsert 复用已有 needs_review 行（noop）；
//   · **固定时钟**：now 可注入，测试与"重跑零变更"验收都用它。
//   · **请求计数按采集器归属**：单侧 override 的 attempts 增量 → 该侧 requestCount；
//     整区服采集器（一次请求服务多个启用侧）的 attempts 增量 → EntrySyncResult.sharedRequestCount，
//     由它服务的侧 requestCount 记 0（不重复计入逐源统计）。
import { planUpsert, type ExistingEvent, type UpsertPlan } from './upsert.ts';
import { buildCatalog, normalizeSide, sideStatusOf } from './normalize.ts';
import type {
  CatalogEntry, CoreEngine, CoreGameRecord, CoreRefreshResult, CustomEntryProvider, EntryCommit, EntrySyncResult, EntryUpsert, RecordOverride,
  HealthUpdate, SideOutcome, SideStatus, StaleUpdate, SyncReport, SyncStore,
} from './sync-types.ts';

export interface SyncTransport {
  stats?: { attempts?: number };
  withEntry?: <T>(fn: () => Promise<T>, meta?: { entryId?: string; budgetMs?: number }) => Promise<T>;
}

export interface SyncOptions {
  engine: CoreEngine;
  store: SyncStore;
  /** 固定测试时钟；默认 Date.now */
  now?: () => number;
  /** 只同步这些区服（core 条目 id）；缺省 = 目录里全部已配置来源的条目 */
  targetIds?: string[];
  trigger?: 'cron' | 'manual' | 'startup' | 'api';
  coreVersion?: string;
  transport?: SyncTransport;
  /** 逐条目隔离可见性（CLI 用 core 的 hidden/shown 实现）；测试可省略 */
  prepareEntry?: (gameServerId: string, allIds: string[]) => Promise<void>;
  log?: (message: string) => void;
  /** core 之外的自定义来源（如蓝色星原），与 core 条目一起参与同步。 */
  customEntries?: CustomEntryProvider[];
  /**
   * 在 core 结果上按区服覆盖某一侧（如 wuwa/event 结构变化），不新增区服。
   * 带 `side` 的 override 是**单侧独立采集**（`hl:gacha` / `wuwa:event`）：该侧被
   * `enabledSourceKeys` 停用时在发请求前跳过，不调用 `refresh`。
   */
  recordOverrides?: RecordOverride[];
  /**
   * 本轮启用的来源（`${gameServerId}:${side}`，即 `sourceKey`）。
   * undefined = 全部启用；提供时逐个来源过滤：不在集合内的来源本轮**不采集/不落库**，
   * 保留旧数据、不产生 upserts/stale/health，结果里以 `skipped` 呈现。
   * 对带 `side` 的 `recordOverrides` 同样生效：停用侧在发请求前跳过（不调用 override.refresh）。
   * 采集执行按启用来源分派：有同 side 的 `recordOverrides` 的启用侧由 override 单独采集；
   * 只有至少一个启用侧走整区服采集器（core `engine.refresh()` / `customEntries` provider）时才发起
   * 整区服抓取；启用侧全部有单侧 override 时不调用 core。
   */
  enabledSourceKeys?: readonly string[];
  /**
   * 提供时**替代**内部 `buildCatalog(games) + customEntries` 生成 entry 列表（仅用于目录 / 遍历）。
   * `customEntries` 仍用于 refresh 提供者；未提供时与现状完全一致。
   */
  entries?: CatalogEntry[];
}

const attemptsOf = (t: SyncTransport | undefined): number => Number(t?.stats?.attempts ?? 0);

function planNeedsReview(plan: UpsertPlan): boolean {
  return plan.action === 'create' ? plan.needsReview === true : false;
}

/** 同步编排主体。纯编排 + 注入存储，可完全离线测试。 */
export async function syncAll(opts: SyncOptions): Promise<SyncReport> {
  const now = opts.now ?? (() => Date.now());
  const startedAt = now();
  const log = opts.log ?? (() => {});

  if (opts.targetIds !== undefined && opts.targetIds.length === 0) {
    throw new Error('syncAll: targetIds 已提供但为空（未提供才表示全部）');
  }
  const customEntries: CustomEntryProvider[] = opts.customEntries ?? [];
  const customByServer = new Map(customEntries.map((e) => [e.entry.gameServerId, e]));
  // entry 列表：调用方显式传入（如以注册表目录为准）时直接使用，否则保持原口径。
  const baseEntries: CatalogEntry[] = opts.entries !== undefined
    ? [...opts.entries]
    : [...buildCatalog(await opts.engine.listGames()), ...customEntries.map((e) => e.entry)];
  const entries = baseEntries
    .filter((e) => opts.targetIds === undefined || opts.targetIds.includes(e.gameServerId));
  if (entries.length === 0) {
    throw new Error(`syncAll: 没有匹配的区服（targetIds=${(opts.targetIds ?? []).join(',') || '全部'}）`);
  }

  // 来源开关：undefined = 全部启用；否则只有集合内的 `${gameServerId}:${side}` 本轮采集。
  const enabledSourceKeys = opts.enabledSourceKeys === undefined ? undefined : new Set(opts.enabledSourceKeys);
  const sourceEnabled = (sourceKey: string): boolean => enabledSourceKeys === undefined || enabledSourceKeys.has(sourceKey);

  // 目录登记用**过滤前的全部目录**：ensureCatalog 还会按「本次目录」对账已入库目录的启用状态；
  // targetIds 只决定本轮采集范围，绝不能让 followed/SYNC_TARGET_IDS 的子集把范围外区服误停用。
  const sourceIds = await opts.store.ensureCatalog(baseEntries);
  const runId = await opts.store.beginRun({
    trigger: opts.trigger ?? 'manual',
    startedAt,
    coreVersion: opts.coreVersion ?? '0.14.1',
    serversTotal: entries.length,
  });

  const allIds = entries.map((e) => e.gameServerId);
  const results: EntrySyncResult[] = [];
  const counts = { ok: 0, nomatch: 0, down: 0 };
  const errors: Array<{ gameServerId: string; error: string }> = [];

  for (const entry of entries) {
    // 该条目所有来源本轮均被停用：不发起 refresh（也不准备 core 可见性），
    // 只提交一个仅含 skipped 侧的 commit —— 旧数据、stale、health 全部不动。
    const enabledSources = entry.sources.filter((s) => sourceEnabled(s.sourceKey));
    if (entry.sources.length > 0 && enabledSources.length === 0) {
      const at = now();
      const sides: SideOutcome[] = entry.sources.map((s) => ({
        side: s.side,
        status: 'skipped' as SideStatus,
        itemsCount: 0,
        requestCount: 0,
        durationMs: 0,
        error: null,
        sourceId: sourceIds.get(`${entry.gameServerId}:${s.side}`) ?? null,
      }));
      await opts.store.commitEntry({ runId, entry, at, sides, upserts: [], stale: [], health: [] });
      results.push({
        gameServerId: entry.gameServerId,
        status: 'skipped',
        sides: sides.map((s) => ({ side: s.side, status: s.status, itemsCount: s.itemsCount, requestCount: s.requestCount })),
      });
      log(`[sync] ${entry.gameServerId}: 全部来源停用 → 跳过（旧数据保持）`);
      continue;
    }
    await opts.prepareEntry?.(entry.gameServerId, allIds);
    const at = now();
    const t0 = now();
    const stats0 = attemptsOf(opts.transport);

    // 按「启用来源（side）」绑定采集器（不再「整区服 refresh 先行、单个 override 覆盖」）：
    //   · recordOverrides 中 gameServerId 相同且 side === source.side → 该侧由 override 单独采集
    //     （多个匹配按数组顺序依次应用）；被停用的 side 不进入 enabledSources，其 override 绝不调用；
    //   · 否则 → 整区服采集器：有 customEntries provider 用 provider.refresh()，
    //     否则用 engine.refresh() 的 games[entry.gameServerId]；
    //   · 无 `side` 的旧式 override 保持兼容：在整区服结果上应用。
    const overridesBySide = new Map<string, RecordOverride[]>();
    for (const source of enabledSources) {
      const matches = (opts.recordOverrides ?? []).filter(
        (r) => r.gameServerId === entry.gameServerId && r.side === source.side,
      );
      if (matches.length > 0) overridesBySide.set(source.side, matches);
    }
    const legacyOverrides = (opts.recordOverrides ?? []).filter(
      (r) => r.gameServerId === entry.gameServerId && r.side === undefined,
    );
    const needsWholeServer = enabledSources.some((s) => !overridesBySide.has(s.side));
    const custom = customByServer.get(entry.gameServerId);

    // 采集动作（取整区服 + 各单侧 override）包在同一个 withEntry 预算里；每侧失败互相隔离：
    // 整区服采集失败只影响依赖整区服的启用侧，override 抛错只影响它那一侧。
    const collect = async (): Promise<{
      wholeRec: CoreGameRecord | null;
      wholeError: string | null;
      sideRecs: Map<string, { rec: CoreGameRecord | null; error: string | null }>;
      /** 整区服采集器（core `engine.refresh()` / `customEntries` provider + 无 side 旧式 override）的 attempts 增量 */
      wholeAttempts: number;
      /** 各单侧 override 的 attempts 增量（同一 side 多个 override 按执行顺序合计） */
      sideAttempts: Map<string, number>;
    }> => {
      let wholeRec: CoreGameRecord | null = null;
      let wholeError: string | null = null;
      let wholeAttempts = 0;
      if (needsWholeServer) {
        const w0 = attemptsOf(opts.transport);
        try {
          const result: CoreGameRecord | CoreRefreshResult = custom
            ? await custom.refresh()
            : await opts.engine.refresh();
          const baseRec: CoreGameRecord | undefined = custom
            ? result as CoreGameRecord
            : (result as CoreRefreshResult).games[entry.gameServerId];
          if (!baseRec) throw new Error(`core 未返回区服 ${entry.gameServerId} 的结果`);
          let rec = baseRec;
          for (const override of legacyOverrides) rec = await override.refresh(rec, entry);
          wholeRec = rec;
        } catch (e) {
          wholeError = ((e as Error)?.message ?? String(e)).slice(0, 500);
        }
        wholeAttempts = attemptsOf(opts.transport) - w0;
      }
      const sideRecs = new Map<string, { rec: CoreGameRecord | null; error: string | null }>();
      const sideAttempts = new Map<string, number>();
      for (const [side, overrides] of overridesBySide) {
        const s0 = attemptsOf(opts.transport);
        // 单侧 override 不依赖整区服结果：拿不到整区服结果时用空记录骨架作 base。
        // 传浅拷贝，避免 override 就地改写影响同区服另一侧的整区服结果。
        let rec: CoreGameRecord = wholeRec
          ? { ...wholeRec, gacha: [...(wholeRec.gacha ?? [])], events: [...(wholeRec.events ?? [])] }
          : { gacha: [], events: [], gachaFail: null, eventFail: null };
        try {
          for (const override of overrides) rec = await override.refresh(rec, entry);
          sideRecs.set(side, { rec, error: null });
        } catch (e) {
          sideRecs.set(side, { rec: null, error: ((e as Error)?.message ?? String(e)).slice(0, 500) });
        }
        sideAttempts.set(side, attemptsOf(opts.transport) - s0);
      }
      return { wholeRec, wholeError, sideRecs, wholeAttempts, sideAttempts };
    };

    try {
      const collected = opts.transport?.withEntry
        ? await opts.transport.withEntry(collect, { entryId: entry.gameServerId })
        : await collect();
      const existing = await opts.store.loadExisting(entry.gameServerId);

      const sides: SideOutcome[] = [];
      const upserts: EntryUpsert[] = [];
      const stale: StaleUpdate[] = [];
      const health: HealthUpdate[] = [];
      // 同一批内也允许后续条目匹配到本批刚创建的行（用负数临时 id）
      const outstanding: ExistingEvent[] = [...existing];
      let tempId = -1;
      const collectorFailedSides = new Set<string>();

      for (const source of entry.sources) {
        const sourceId = sourceIds.get(`${entry.gameServerId}:${source.side}`) ?? null;
        if (!sourceId) throw new Error(`syncAll: 目录里缺少来源 ${entry.gameServerId}:${source.side}`);
        if (!sourceEnabled(source.sourceKey)) {
          // 来源被停用：该侧 skipped、itemsCount=0，不产生 upserts/stale/health，也不计入 counts。
          sides.push({
            side: source.side,
            status: 'skipped',
            itemsCount: 0,
            requestCount: 0,
            durationMs: 0,
            error: null,
            sourceId,
          });
          continue;
        }
        // 该侧用的记录：有 side override 用 override 的结果（只用于该侧）；否则用整区服结果。
        let rec: CoreGameRecord | null;
        let collectError: string | null = null;
        if (overridesBySide.has(source.side)) {
          const picked = collected.sideRecs.get(source.side);
          if (!picked) throw new Error(`syncAll: 缺少 ${entry.gameServerId}:${source.side} 的采集结果`);
          rec = picked.rec;
          collectError = picked.error;
        } else if (collected.wholeError !== null) {
          rec = null;
          collectError = collected.wholeError;
        } else {
          rec = collected.wholeRec;
        }
        if (collectError !== null) collectorFailedSides.add(source.side);
        const st = collectError !== null
          ? { status: 'down' as const, error: collectError }
          : sideStatusOf(rec as CoreGameRecord, source.side);
        const sideOut: SideOutcome = {
          side: source.side,
          status: st.status,
          itemsCount: 0,
          requestCount: 0,
          durationMs: 0,
          error: st.error,
          sourceId,
        };
        if (st.status === 'ok') {
          const items = normalizeSide(entry, rec as CoreGameRecord, source);
          sideOut.itemsCount = items.length;
          for (const incoming of items) {
            const plan = planUpsert(outstanding, incoming, { now: at, batch: items });
            if (plan.action === 'create') {
              const id = tempId--;
              outstanding.push({ ...plan.event, id, needsReview: plan.event.needsReview });
              if (plan.event.needsReview) log(`[sync] 待核对：${entry.gameServerId} ${source.side} ${incoming.title}`);
            } else if (plan.action === 'update') {
              const idx = outstanding.findIndex((e) => e.id === plan.targetId);
              if (idx >= 0) outstanding[idx] = { ...plan.event };
            }
            upserts.push({ sourceId, sourceKey: source.sourceKey, side: source.side, plan });
          }
          stale.push({ sourceId, isStale: false });
          health.push({ sourceId, status: 'ok', at });
          counts.ok++;
        } else if (st.status === 'down') {
          stale.push({ sourceId, isStale: true });
          health.push({ sourceId, status: 'down', at, error: st.error });
          counts.down++;
        } else {
          health.push({ sourceId, status: 'nomatch', at, error: st.error });
          counts.nomatch++;
        }
        // 单侧 override 的 attempts 增量归该侧；整区服采集器服务的侧记 0（见 sharedRequestCount）。
        sideOut.requestCount = collected.sideAttempts.get(source.side) ?? 0;
        sideOut.durationMs = now() - t0;
        sides.push(sideOut);
      }

      const commit: EntryCommit = {
        runId, entry, at, sides, upserts, stale, health,
        ...(collected.wholeAttempts > 0 ? { sharedRequestCount: collected.wholeAttempts } : {}),
      };
      await opts.store.commitEntry(commit);
      const enabledOut = sides.filter((s) => s.status !== 'skipped');
      const hasDown = enabledOut.some((s) => s.status === 'down');
      // 所有启用侧都是「采集器失败」（整区服失败 / override 抛错）→ failed；部分成功 → partial。
      const collectorFailedAll = enabledOut.length > 0 && enabledOut.every((s) => collectorFailedSides.has(s.side));
      const collectErrorText = sides.find((s) => collectorFailedSides.has(s.side))?.error ?? null;
      if (collectErrorText !== null) errors.push({ gameServerId: entry.gameServerId, error: collectErrorText });
      results.push({
        gameServerId: entry.gameServerId,
        status: collectorFailedAll ? 'failed' : (hasDown ? 'partial' : 'ok'),
        sides: sides.map((s) => ({ side: s.side, status: s.status, itemsCount: s.itemsCount, requestCount: s.requestCount })),
        ...(collected.wholeAttempts > 0 ? { sharedRequestCount: collected.wholeAttempts } : {}),
        ...(collectErrorText !== null ? { error: collectErrorText } : {}),
      });
      log(`[sync] ${entry.gameServerId}: ${sides.map((s) => `${s.side}=${s.status}(${s.itemsCount})`).join(' ')}`);
    } catch (e) {
      // 整个条目失败（预算耗尽 / 解析异常 / 存储异常）：**只对启用侧**按 down 处理、保留旧数据；
      // 停用侧保持 skipped，不计 down、不写 stale/health（其旧数据也不动）。
      const msg = (e as Error)?.message ?? String(e);
      const errorText = msg.slice(0, 500);
      // 兜底路径不把总 attempts 复制给每个启用侧：requestCount 全记 0，总增量记 sharedRequestCount。
      const totalAttempts = attemptsOf(opts.transport) - stats0;
      const sides: SideOutcome[] = entry.sources.map((s) => ({
        side: s.side,
        status: (sourceEnabled(s.sourceKey) ? 'down' : 'skipped') as SideStatus,
        itemsCount: 0,
        requestCount: 0,
        durationMs: sourceEnabled(s.sourceKey) ? now() - t0 : 0,
        error: sourceEnabled(s.sourceKey) ? errorText : null,
        sourceId: sourceIds.get(`${entry.gameServerId}:${s.side}`) ?? null,
      }));
      const enabledSourceIds = entry.sources
        .filter((s) => sourceEnabled(s.sourceKey))
        .map((s) => sourceIds.get(`${entry.gameServerId}:${s.side}`))
        .filter((id): id is string => !!id);
      const stale: StaleUpdate[] = enabledSourceIds
        .map((sourceId) => ({ sourceId, isStale: true }));
      const health: HealthUpdate[] = enabledSourceIds
        .map((sourceId) => ({ sourceId, status: 'down' as const, at, error: errorText }));
      counts.down += enabledSourceIds.length;
      errors.push({ gameServerId: entry.gameServerId, error: errorText });
      await opts.store.commitEntry({
        runId, entry, at, sides, upserts: [], stale, health,
        ...(totalAttempts > 0 ? { sharedRequestCount: totalAttempts } : {}),
      });
      results.push({
        gameServerId: entry.gameServerId,
        status: 'failed',
        sides: sides.map((s) => ({ side: s.side, status: s.status, itemsCount: 0, requestCount: s.requestCount })),
        ...(totalAttempts > 0 ? { sharedRequestCount: totalAttempts } : {}),
        error: errorText,
      });
      log(`[sync] ${entry.gameServerId}: 整条失败 → 启用侧 down（旧数据保留）：${errorText}`);
    }
  }

  const finishedAt = now();
  const status: SyncReport['status'] = counts.down === 0 ? 'ok' : (counts.ok > 0 ? 'partial' : 'failed');
  const report: SyncReport = {
    runId,
    status,
    startedAt,
    finishedAt,
    durationMs: finishedAt - startedAt,
    counts,
    entries: results,
  };
  await opts.store.finishRun({
    runId, status, finishedAt, durationMs: report.durationMs, counts, errorSummary: errors.length ? errors : null,
  });
  return report;
}

/** 汇总用：本轮新增/更新/待核对条数（CLI 输出与测试断言都读它）。 */
export function summarizePlans(upserts: EntryUpsert[]): { created: number; updated: number; noop: number; needsReview: number } {
  let created = 0, updated = 0, noop = 0, needsReview = 0;
  for (const u of upserts) {
    if (u.plan.action === 'create') { created++; if (planNeedsReview(u.plan)) needsReview++; }
    else if (u.plan.action === 'update') updated++;
    else noop++;
  }
  return { created, updated, noop, needsReview };
}

export type { CatalogEntry };
