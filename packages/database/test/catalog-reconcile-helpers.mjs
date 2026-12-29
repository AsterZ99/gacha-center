// 目录启用状态对账（P2）测试共用 helper —— 非 *.test.mjs，不被 gate-local 自动扫描。
// 供 `sqlite-catalog-reconcile.test.mjs` 与 `plugin-registry/test/p7-full-acceptance.test.mjs` 复用。

/** 停用测试用的子集区服：保留 3 个，其余 59 个（含 wuwa）应被置 enabled=false。 */
export const CATALOG_SUBSET_SERVER_IDS = ['genshin', 'hsr', 'zzz'];

export const serversOf = (games) => games.flatMap((g) => g.servers);
export const serverOf = (games, id) => serversOf(games).find((s) => s.id === id);
export const sourceCountOf = (games) => serversOf(games).reduce((n, s) => n + s.sources.length, 0);

/** 一条挂在 wuwa:event 上的「停用前历史事件」upsert（配合 store.commitEntry 使用）。 */
export function wuwaEventUpsert(sourceId, at) {
  const HOUR = 3600 * 1000;
  return {
    sourceId,
    sourceKey: 'wuwa:event',
    side: 'event',
    plan: {
      action: 'create',
      event: {
        gameServerId: 'wuwa', kind: 'event', title: '停用前的事件', titleNorm: '停用前的事件',
        startsAt: at, endsAt: at + 24 * HOUR, category: null,
        sourceKey: 'wuwa:event', sourceNamespace: null, noticeId: null, itemId: null, stableId: null,
        startsConfidence: 'exact', endsConfidence: 'exact', contentHash: 'sha-ch-wuwa',
        status: 'scheduled', needsReview: false, subtitle: null, rawTimeText: null, sourceTrust: 'official',
      },
      changes: [{ changeType: 'created', field: 'title', from: null, to: '停用前的事件' }],
    },
  };
}

/** 用真实 SqliteSyncStore 给 wuwa 落一条历史事件（commitEntry：create + created 审计 + run item + health）。 */
export async function seedWuwaEvent(store, wuwaEntry, sourceId, at) {
  const runId = await store.beginRun({ trigger: 'manual', startedAt: at, coreVersion: '0.14.1', serversTotal: 1 });
  await store.commitEntry({
    runId, entry: wuwaEntry, at,
    sides: [{ side: 'event', status: 'ok', itemsCount: 1, requestCount: 1, durationMs: 1, error: null, sourceId }],
    upserts: [wuwaEventUpsert(sourceId, at)],
    stale: [],
    health: [{ sourceId, status: 'ok', at }],
  });
  return runId;
}
