// 存量升级 / 部分断源回归：用旧版数据库记录演练新版采集、对账、进度保留与提醒重物化。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAppBackend, sqlite } from '@gacha-center/database';
import {
  createCoreEngine, materializeReminders, normalizeTitle, syncAll,
} from '@gacha-center/calendar-adapter';
import { buildPluginRuntime } from '../src/plugin-runtime.ts';

const T = (iso) => Date.parse(iso);
const ISO = (ms) => new Date(ms).toISOString();
const NOW_HSR = T('2026-12-31T14:00:00+08:00');
const NOW_BSTAR = T('2027-01-03T12:00:00+08:00');
const NOW_HL = T('2026-12-31T14:00:00+08:00');

const realEngine = createCoreEngine({
  transport: {}, storage: { get: async () => undefined, set: async () => {} }, now: () => NOW_HSR,
});

function insertEvent(db, o) {
  const now = ISO(o.now ?? o.firstSeen ?? NOW_HSR);
  const ts = (value) => (value == null ? null : ISO(value));
  const res = db.prepare(
    `INSERT INTO events
      (game_server_id, kind, external_key, title, title_norm, subtitle, category, starts_at, ends_at,
       starts_confidence, ends_confidence, status, raw_time_text, source_namespace, source_notice_id, source_item_id,
       needs_review, source_id, source_url, source_trust, content_hash, is_stale, manual_override, review_version,
       first_seen_at, last_seen_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,0,1,?,?,?)`,
  ).run(
    o.gameServerId, o.kind, o.externalKey, o.title, o.titleNorm ?? normalizeTitle(o.title), o.subtitle ?? null,
    o.category ?? null, ts(o.startsAt), ts(o.endsAt), o.startsConfidence ?? 'exact', o.endsConfidence ?? 'exact',
    o.status ?? 'active', o.rawTimeText ?? null, o.sourceNamespace ?? null, o.sourceNoticeId ?? null,
    o.sourceItemId ?? null, o.needsReview ? 1 : 0, o.sourceId, o.sourceUrl ?? null, o.sourceTrust ?? 'official',
    o.contentHash ?? `hash-${o.externalKey}`, now, now, now,
  );
  return Number(res.lastInsertRowid);
}

async function withSeededBackend({ entries, seed, now }, run) {
  const dataDir = mkdtempSync(join(tmpdir(), 'gc-legacy-upgrade-'));
  mkdirSync(dataDir, { recursive: true });
  const dbPath = join(dataDir, 'gacha.sqlite');
  let backend;
  try {
    const db = sqlite.openSqlite(dbPath);
    try {
      sqlite.migrateUpSqlite(db, { migrationsDir: sqlite.SQLITE_MIGRATIONS_DIR });
      const store = new sqlite.SqliteSyncStore(sqlite.toAsyncDatabase(db));
      const sourceIds = await store.ensureCatalog(entries);
      await seed({ db, sourceIds });
    } finally {
      db.close();
    }
    backend = await openAppBackend({ DATA_DIR: dataDir, GC_DB_BACKEND: 'sqlite' });
    return await run({ backend, dbPath, now });
  } finally {
    await backend?.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

function hsrFetch() {
  const wiki = `<p>4.8版本更新后~</p><p>2027/02/01 03:59</p><p>「巡星之礼」第二十八期</p><p>额外活动</p>
<p>4.8版本更新后~</p><p>2027/02/01 05:59</p><p>「列车贪吃派对（测试版）」</p><p>额外活动</p>
<p>4.7版本更新后~</p><p>2026/12/23 03:59</p><p>「剧场版绒绒号：欢闹厨房」</p><p>版本活动</p>`;
  const official = { data: { list: [
    { sTitle: '4.8版本「来自胶卷的旅客」版本更新说明', sIntro: '', sContent: '■更新时间 2026/12/23 06:00开始，预计5个小时完成。' },
    { sTitle: '4.7版本更新维护预告', sIntro: '', sContent: '▌更新时间 2026/11/11 06:00 开始，预计需要5个小时。' },
  ] } };
  return (url) => {
    const u = String(url);
    if (u.includes('getContentList')) return Promise.resolve({ ok: true, json: async () => official });
    if (u.includes('wiki.biligame.com/sr')) return Promise.resolve({ ok: true, json: async () => ({ parse: { text: wiki } }) });
    throw new Error(`unexpected HSR url ${u}`);
  };
}

function bstarFetch() {
  const row = { id: '100', title: '羁点观测「一刃入鞘」', type: '公告', startTime: 0 };
  const content = '<p>2026年12月17日更新后 - 2027年1月5日 03:59（UTC+8）</p>';
  return (url) => {
    const u = String(url);
    if (u.includes('pagelatestlist')) {
      return Promise.resolve({ ok: true, json: async () => ({ code: 0, data: { rows: u.includes('page=2') ? [] : [row] } }) });
    }
    if (u.includes('getdetail')) {
      return Promise.resolve({ ok: true, json: async () => ({ code: 0, data: { contentUrl: 'https://example.test/bstar-content' } }) });
    }
    if (u === 'https://example.test/bstar-content') return Promise.resolve({ ok: true, text: async () => content });
    if (u.includes('gagether.wiki')) return Promise.resolve({ ok: true, text: async () => '<html></html>' });
    throw new Error(`unexpected bstar url ${u}`);
  };
}

function hlPartialFailureFetch() {
  const posts = [
    { id: '802', title: '2026维护公告（2026年12月24日10:00）', displayTime: '2026-12-24 10:00:00' },
    { id: '801', title: '2026维护公告（2026年12月16日10:00）', displayTime: '2026-12-16 10:00:00' },
  ];
  const okDetail = { ...posts[0], content: '司令部将于12月24日10:00~16:00进行改造建设。1.开启限时活动「新活动」，活动时间2026年12月24日维护后~2027年1月7日维护；' };
  return (url) => {
    const u = String(url);
    if (u.includes('news/list')) return Promise.resolve({ ok: true, json: async () => ({ code: 0, data: posts }) });
    if (u.endsWith('/802')) return Promise.resolve({ ok: true, json: async () => ({ code: 0, data: okDetail }) });
    return Promise.resolve({ ok: false, status: 503, json: async () => ({}) });
  };
}

describe('存量升级与部分断源回归', () => {
  it('星铁存量：旧缺起点/错年/类型迁移原位对账，保留事件 ID 与进度，不产生重复', async () => {
    const { registry, runtime } = await buildPluginRuntime({ engine: realEngine, now: () => NOW_HSR, fetchImpl: hsrFetch() });
    const entry = runtime.catalog.find((item) => item.gameServerId === 'hsr');
    assert.ok(entry);
    let seededIds;
    const { rows } = await withSeededBackend({
      entries: [entry],
      now: NOW_HSR,
      seed: async ({ db, sourceIds }) => {
        const src = sourceIds.get('hsr:event');
        const ids = {
          xing: insertEvent(db, {
            gameServerId: 'hsr', kind: 'event', externalKey: 'legacy-xing', title: '「巡星之礼」第二十八期',
            endsAt: T('2027-02-01T03:59:00+08:00'), startsConfidence: 'unknown', endsConfidence: 'exact',
            needsReview: true, sourceId: src, sourceTrust: 'community', rawTimeText: '4.8版本更新后 ~ 02-01 03:59',
          }),
          train: insertEvent(db, {
            gameServerId: 'hsr', kind: 'event', externalKey: 'legacy-train', title: '「列车贪吃派对（测试版）」',
            endsAt: T('2026-02-01T05:59:00+08:00'), startsConfidence: 'unknown', endsConfidence: 'exact',
            needsReview: true, sourceId: src, sourceTrust: 'community', status: 'ended', rawTimeText: '4.8版本更新后 ~ 02-01 05:59',
          }),
          theater: insertEvent(db, {
            gameServerId: 'hsr', kind: 'event', externalKey: 'legacy-theater', title: '「剧场版绒绒号：欢闹厨房」',
            startsAt: T('2026-11-11T04:00:00+08:00'), endsAt: T('2026-12-23T03:59:00+08:00'),
            startsConfidence: 'exact', endsConfidence: 'exact', sourceId: src, sourceTrust: 'community',
            status: 'ended', rawTimeText: '11-11 04:00 ~ 12-23 03:59',
          }),
        };
        const now = ISO(NOW_HSR);
        db.prepare(
          `INSERT INTO event_progress (user_id, event_id, status, completed_at, note, updated_at)
           VALUES ('me', ?, 'completed', ?, 'legacy-progress', ?)`,
        ).run(ids.xing, now, now);
        seededIds = ids;
      },
    }, async ({ backend: api }) => {
      const store = api.createSyncStore();
      const report = await syncAll({
        engine: realEngine, store, entries: runtime.catalog.filter((item) => item.gameServerId === 'hsr'),
        targetIds: ['hsr'], enabledSourceKeys: ['hsr:event'],
        customEntries: runtime.customEntries, recordOverrides: runtime.recordOverrides,
        now: () => NOW_HSR, prepareEntry: async () => {}, trigger: 'manual', log: () => {},
      });
      assert.equal(report.status, 'ok');
      return { backend: api, rows: await api.listEvents({ gameServerIds: ['hsr'], includeNeedsReview: true, includeStale: true, limit: 100 }) };
    });

    assert.equal(rows.length, 3, '存量事件原位对账，不得新增重复行');
    const byTitle = new Map(rows.map((row) => [row.title, row]));
    const xing = byTitle.get('「巡星之礼」第二十八期');
    assert.equal(xing.id, seededIds.xing);
    assert.equal(xing.needsReview, false, '旧时间缺失待核对行，唯一对账后应转正');
    assert.equal(xing.startsAt, T('2026-12-23T11:00:00+08:00'));
    assert.equal(xing.startsConfidence, 'inferred');
    assert.equal(xing.progress?.status, 'completed', '个人完成进度必须保留');
    assert.equal(xing.progress?.note, 'legacy-progress');
    const train = byTitle.get('「列车贪吃派对（测试版）」');
    assert.equal(train.id, seededIds.train);
    assert.equal(train.endsAt, T('2027-02-01T05:59:00+08:00'), '错年结束时间应原位纠正');
    assert.equal(train.needsReview, false);
    const theater = byTitle.get('「剧场版绒绒号：欢闹厨房」');
    assert.equal(theater.id, seededIds.theater);
    assert.equal(theater.kind, 'version', '旧 event 行按唯一窗口迁移为 version');
    assert.equal(theater.needsReview, false);
    void registry;
  });

  it('蓝色星原存量：仅 endsConfidence 变化也更新并重算已跳过提醒，随后可物化结束提醒', async () => {
    const { runtime } = await buildPluginRuntime({ engine: realEngine, now: () => NOW_BSTAR, fetchImpl: bstarFetch() });
    const entry = runtime.catalog.find((item) => item.gameServerId === 'bstar-cn');
    assert.ok(entry);
    const endAt = T('2027-01-05T03:59:00+08:00');
    let eventId;
    let occurrenceId;
    const { backend } = await withSeededBackend({
      entries: [entry],
      now: NOW_BSTAR,
      seed: async ({ db, sourceIds }) => {
        const src = sourceIds.get('bstar-cn:gacha');
        eventId = insertEvent(db, {
          gameServerId: 'bstar-cn', kind: 'gacha', externalKey: 'legacy-bstar', title: '羁点观测「一刃入鞘」',
          endsAt: endAt, startsConfidence: 'unknown', endsConfidence: 'inferred', category: '公告',
          sourceId: src, sourceNamespace: 'manjuu-bstar-announcement', sourceNoticeId: '100', sourceItemId: 'window',
          sourceTrust: 'official', status: 'active',
        });
        const now = ISO(NOW_BSTAR);
        const res = db.prepare(
          `INSERT INTO reminder_occurrences
            (user_id, target_type, target_id, stage_key, channel, due_at, priority, status, attempts, last_error, created_at, updated_at)
           VALUES ('me','event',?,'evt:end:1d','feishu',?,'normal','skipped',0,'end_confidence_not_exact',?,?)`,
        ).run(eventId, ISO(endAt - 86_400_000), now, now);
        occurrenceId = Number(res.lastInsertRowid);
      },
    }, async ({ backend: api, dbPath: seededPath }) => {
      await api.ensureDefaultRules();
      const store = api.createSyncStore();
      const report = await syncAll({
        engine: realEngine, store, entries: runtime.catalog.filter((item) => item.gameServerId === 'bstar-cn'),
        targetIds: ['bstar-cn'], enabledSourceKeys: ['bstar-cn:gacha'],
        customEntries: runtime.customEntries, recordOverrides: runtime.recordOverrides,
        now: () => NOW_BSTAR, prepareEntry: async () => {}, trigger: 'manual', log: () => {},
      });
      assert.ok(['ok', 'partial'].includes(report.status));
      const rows = await api.listEvents({ gameServerIds: ['bstar-cn'], includeNeedsReview: true, includeStale: true, limit: 100 });
      const event = rows.find((row) => row.id === eventId);
      assert.ok(event);
      assert.equal(event.endsConfidence, 'exact', '仅置信度变化也必须落库');
      assert.equal(event.startsAt, null);
      assert.equal(event.endsAt, endAt);
      const input = await api.loadMaterializeInput({ userId: 'me', now: NOW_BSTAR });
      const candidates = materializeReminders({ ...input, now: NOW_BSTAR });
      const eventCandidates = candidates.filter((candidate) => candidate.targetType === 'event' && candidate.targetId === eventId);
      assert.ok(eventCandidates.length > 0, '置信度转 exact 后应能物化结束提醒');
      assert.ok(eventCandidates.every((candidate) => candidate.stageKey.startsWith('evt:end:')));
      await api.insertOccurrences('me', candidates);
      const upcoming = await api.listUpcomingReminders({ userId: 'me', now: NOW_BSTAR });
      assert.ok(upcoming.some((item) => item.targetId === eventId && String(item.stageKey).startsWith('evt:end:')));
      const raw = sqlite.openSqlite(seededPath);
      try {
        const occ = raw.prepare('SELECT status, last_error, due_at FROM reminder_occurrences WHERE id = ?').get(occurrenceId);
        assert.equal(occ.status, 'pending');
        assert.equal(occ.last_error, null);
        assert.equal(occ.due_at, ISO(endAt - 86_400_000));
      } finally {
        raw.close();
      }
      return { backend: api, occurrenceId, eventId };
    });
  });

  it('碧蓝活动部分公告 503：整侧 down、旧记录保留并标 stale，不伪装成功', async () => {
    const { runtime } = await buildPluginRuntime({ engine: realEngine, now: () => NOW_HL, fetchImpl: hlPartialFailureFetch() });
    const entry = runtime.catalog.find((item) => item.gameServerId === 'hl');
    assert.ok(entry);
    let eventId;
    const { row } = await withSeededBackend({
      entries: [entry],
      now: NOW_HL,
      seed: async ({ db, sourceIds }) => {
        const src = sourceIds.get('hl:event');
        eventId = insertEvent(db, {
          gameServerId: 'hl', kind: 'event', externalKey: 'legacy-hl', title: '旧活动',
          startsAt: T('2026-12-16T16:00:00+08:00'), endsAt: T('2027-01-07T10:00:00+08:00'),
          startsConfidence: 'inferred', endsConfidence: 'inferred', sourceId: src, sourceTrust: 'official',
          contentHash: 'legacy-hl-hash',
        });
      },
    }, async ({ backend: api }) => {
      const store = api.createSyncStore();
      const report = await syncAll({
        engine: realEngine, store, entries: runtime.catalog.filter((item) => item.gameServerId === 'hl'),
        targetIds: ['hl'], enabledSourceKeys: ['hl:event'],
        customEntries: runtime.customEntries, recordOverrides: runtime.recordOverrides,
        now: () => NOW_HL, prepareEntry: async () => {}, trigger: 'manual', log: () => {},
      });
      assert.equal(report.counts.down, 1, '部分详情失败必须计为来源 down');
      const rows = await api.listEvents({ gameServerIds: ['hl'], includeNeedsReview: true, includeStale: true, limit: 100 });
      const row = rows.find((item) => item.id === eventId);
      assert.ok(row, '旧记录必须保留');
      assert.equal(row.stale, true, '整侧 down 时旧记录必须标 stale');
      const health = await api.getHealthDetailed();
      assert.ok(health.counts.staleEvents >= 1);
      return { row };
    });
    assert.equal(row.title, '旧活动');
  });
});
