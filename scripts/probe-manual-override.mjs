// 验收探针：人工确认后的采集保护（仅隔离库使用）
// 用法：GC_DEV_DB_*（app）+ GC_EXPECTED_DB_NAME=... node scripts/probe-manual-override.mjs <eventId>
import { openConnection, runPreflight, MariaDbSyncStore } from '@gacha-center/database';
import { normalizeTitle, planUpsert } from '@gacha-center/calendar-adapter';

const expected = process.env.GC_EXPECTED_DB_NAME ?? process.env.GC_DEV_DB_NAME ?? '';
if (!expected) { console.error('缺少 GC_EXPECTED_DB_NAME'); process.exit(1); }
const id = Number(process.argv[2]);
if (!id) { console.error('用法: node scripts/probe-manual-override.mjs <eventId>'); process.exit(2); }
const conn = await openConnection('app');
try {
  await runPreflight(conn, expected);
  const [evRows] = await conn.query('SELECT id, game_server_id, kind, title, subtitle, category, status, source_id FROM events WHERE id=?', [id]);
  const ev = evRows[0];
  if (!ev) throw new Error('event not found');
  const [srvRows] = await conn.query('SELECT id, game_id, code, label, timezone, core_entry_id FROM game_servers WHERE id=?', [ev.game_server_id]);
  const srv = srvRows[0];
  const [gameRows] = await conn.query('SELECT name FROM games WHERE id=?', [srv.game_id]);
  const [srcRows] = await conn.query("SELECT id FROM sources WHERE game_server_id=? AND side='event' LIMIT 1", [ev.game_server_id]);
  const sourceId = srcRows[0]?.id;
  const confirmedStart = Date.parse('2026-12-02T10:00:00+08:00');
  const confirmedEnd = Date.parse('2026-12-06T03:59:00+08:00');
  const oldStart = Date.parse('2026-11-11T10:00:00+08:00');
  const oldEnd = Date.parse('2026-12-02T11:59:00+08:00');
  // 模拟旧状态未随改期更新：status=ended，看确认后的同步是否按最终时间推导为 scheduled
  await conn.query('UPDATE events SET starts_at=?, ends_at=?, starts_confidence=?, ends_confidence=?, status=?, manual_override=1, manual_override_note=?, updated_at=UTC_TIMESTAMP(3) WHERE id=?',
    [new Date(confirmedStart), new Date(confirmedEnd), 'inferred', 'exact', 'ended', 'probe', id]);
  const store = new MariaDbSyncStore(conn);
  const runId = await store.beginRun({ trigger: 'manual', startedAt: Date.now(), coreVersion: '0.14.1', serversTotal: 1 });
  const existing = await store.loadExisting(ev.game_server_id);
  const base = existing.find((e) => e.id === id);
  if (!base) throw new Error('event missing in loadExisting');
  const [countBefore] = await conn.query('SELECT COUNT(*) c FROM events WHERE game_server_id=?', [ev.game_server_id]);
  const incoming = (startsAt, endsAt, startsConfidence = 'exact', endsConfidence = 'exact') => ({
    gameServerId: base.gameServerId, kind: base.kind, title: base.title ?? ev.title,
    startsAt, endsAt, startsConfidence, endsConfidence,
    sourceKey: base.sourceKey ?? null, sourceNamespace: base.sourceNamespace ?? null,
    noticeId: base.noticeId ?? null, itemId: base.itemId ?? null,
    category: base.category ?? null, sourceTrust: 'official', rawTimeText: 'probe',
  });
  const commitWithPlan = async (plan) => store.commitEntry({
    runId, at: Date.now(),
    entry: { gameServerId: ev.game_server_id, gameId: srv.game_id, gameName: gameRows[0]?.name ?? '', serverLabel: srv.label,
      serverCode: srv.code, timezone: srv.timezone, coreEntryId: srv.core_entry_id ?? '', sources: [] },
    sides: [], stale: [], health: [],
    upserts: [{ sourceId, sourceKey: base.sourceKey ?? 'probe', side: 'event', plan }],
  });
  // 上游仍返回旧窗口：规划器必须认领回人工确认的事件（不得新建 needs_review）
  const oldPlan = planUpsert(existing, incoming(oldStart, oldEnd), { now: Date.now() });
  await commitWithPlan(oldPlan);
  const [afterOld] = await conn.query('SELECT starts_at, ends_at, status, manual_override, review_version FROM events WHERE id=?', [id]);
  const [countAfterOld] = await conn.query('SELECT COUNT(*) c FROM events WHERE game_server_id=?', [ev.game_server_id]);
  const kept = new Date(afterOld[0].starts_at).getTime() === confirmedStart && Number(afterOld[0].manual_override) === 1
    && Number(countAfterOld[0].c) === Number(countBefore[0].c);
  const [keptLogs] = await conn.query("SELECT COUNT(*) c FROM event_changes WHERE event_id=? AND change_type='manual_override_kept'", [id]);
  // 上游追平：规划器应给 update（即使内容相同），存储层清除覆盖
  const existing2 = await store.loadExisting(ev.game_server_id);
  const caughtPlan = planUpsert(existing2, incoming(confirmedStart, confirmedEnd, 'inferred', 'exact'), { now: Date.now() });
  await commitWithPlan(caughtPlan);
  const [afterNew] = await conn.query('SELECT starts_at, ends_at, status, manual_override, review_version FROM events WHERE id=?', [id]);
  const cleared = Number(afterNew[0].manual_override) === 0;
  const statusDerived = String(afterOld[0].status) === 'scheduled';
  const versionAfterOld = Number(afterOld[0].review_version);
  const [countAfterNew] = await conn.query('SELECT COUNT(*) c FROM events WHERE game_server_id=?', [ev.game_server_id]);
  // 再跑一轮相同内容：noop，不得递增 review_version（避免误报 target_changed）
  const existing3 = await store.loadExisting(ev.game_server_id);
  const noopPlan = planUpsert(existing3, incoming(confirmedStart, confirmedEnd, 'inferred', 'exact'), { now: Date.now() });
  await commitWithPlan(noopPlan);
  const [afterNoop] = await conn.query('SELECT review_version FROM events WHERE id=?', [id]);
  const versionStableOnNoop = Number(afterNoop[0].review_version) === Number(afterNew[0].review_version) && noopPlan.action === 'noop';
  await store.finishRun({ runId, status: 'ok', finishedAt: Date.now(), durationMs: 1, counts: { ok: 1, nomatch: 0, down: 0 }, errorSummary: null });
  console.log(JSON.stringify({ kept_on_old: kept, override_kept_logs: Number(keptLogs[0].c), cleared_when_caught_up: cleared,
    old_plan: oldPlan.action, old_plan_target: oldPlan.targetId,
    caught_plan: caughtPlan.action,
    status_derived_scheduled: statusDerived,
    review_version_after_old: versionAfterOld,
    noop_plan: noopPlan.action,
    review_version_stable_on_noop: versionStableOnNoop,
    events_count_before: Number(countBefore[0].c), events_count_after_old: Number(countAfterOld[0].c), events_count_after_new: Number(countAfterNew[0].c),
    after_old: { start: new Date(afterOld[0].starts_at).toISOString(), override: Number(afterOld[0].manual_override) },
    after_new: { start: new Date(afterNew[0].starts_at).toISOString(), status: String(afterNew[0].status), override: Number(afterNew[0].manual_override) } }, null, 2));
  if (!kept || !cleared) process.exitCode = 1;
} finally {
  await conn.end();
}
