// 存量升级 / 部分断源回归：用旧版数据库记录演练新版采集、对账、进度保留与提醒重物化。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAppBackend, sqlite } from '@gacha-center/database';
import {
  createCoreEngine, createNodeTransport, materializeReminders, normalizeTitle, syncAll,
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
  const official = { retcode: 0, data: { list: [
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
            endsAt: T('2026-12-23T03:59:00+08:00'), startsConfidence: 'unknown', endsConfidence: 'exact',
            sourceId: src, sourceTrust: 'community', needsReview: true, status: 'ended',
            rawTimeText: '4.7版本更新后 ~ 12-23 03:59',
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
    assert.equal(theater.startsAt, T('2026-11-11T11:00:00+08:00'), '缺开始时间与类型迁移同时发生时补齐时间');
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

  it('星铁官方锚点三阶段：正常 → 暂时失败（down/stale，不新增）→ 恢复（复用原 ID，无残留待核对）', async () => {
    const baseFetch = hsrFetch();
    let officialDown = false;
    const fetchImpl = (url) => {
      if (officialDown && String(url).includes('getContentList')) return Promise.reject(new Error('official-down'));
      return baseFetch(url);
    };
    const { runtime } = await buildPluginRuntime({ engine: realEngine, now: () => NOW_HSR, fetchImpl });
    const entry = runtime.catalog.find((item) => item.gameServerId === 'hsr');
    assert.ok(entry);
    const { result } = await withSeededBackend({
      entries: [entry],
      now: NOW_HSR,
      seed: async () => {},
    }, async ({ backend: api }) => {
      const store = api.createSyncStore();
      const runOnce = () => syncAll({
        engine: realEngine, store, entries: runtime.catalog.filter((item) => item.gameServerId === 'hsr'),
        targetIds: ['hsr'], enabledSourceKeys: ['hsr:event'],
        customEntries: runtime.customEntries, recordOverrides: runtime.recordOverrides,
        now: () => NOW_HSR, prepareEntry: async () => {}, trigger: 'manual', log: () => {},
      });
      const r1 = await runOnce();
      const rows1 = await api.listEvents({ gameServerIds: ['hsr'], includeNeedsReview: true, includeStale: true, limit: 100 });
      officialDown = true;
      const r2 = await runOnce();
      const rows2 = await api.listEvents({ gameServerIds: ['hsr'], includeNeedsReview: true, includeStale: true, limit: 100 });
      officialDown = false;
      const r3 = await runOnce();
      const rows3 = await api.listEvents({ gameServerIds: ['hsr'], includeNeedsReview: true, includeStale: true, limit: 100 });
      return { result: { r1, r2, r3, rows1, rows2, rows3 } };
    });
    const { r1, r2, r3, rows1, rows2, rows3 } = result;
    assert.equal(r1.status, 'ok');
    assert.equal(rows1.length, 3);
    const ids = rows1.map((row) => row.id).sort();
    assert.equal(r2.counts.down, 1, '官方锚点失败必须显式 down');
    assert.deepEqual(rows2.map((row) => row.id).sort(), ids, '失败轮不得新增待核对重复行');
    assert.ok(rows2.every((row) => row.stale === true), '失败轮旧记录保留并标 stale');
    assert.equal(r3.status, 'ok');
    assert.deepEqual(rows3.map((row) => row.id).sort(), ids, '恢复后复用原事件 ID');
    assert.ok(rows3.every((row) => row.stale === false && row.needsReview === false), '恢复后无残留待核对/stale');
  });

  it('跨年同名新活动：没有版本证据时不得合并进旧活动（保留旧行并新建新行）', async () => {
    const wiki = '<p>2026/12/31 10:00~</p><p>2027/01/07 03:59</p><p>「年度庆典」</p><p>常规活动</p>';
    const official = { retcode: 0, data: { list: [
      { sTitle: '4.8版本「来自胶卷的旅客」版本更新说明', sIntro: '', sContent: '■更新时间 2026/12/23 06:00开始，预计5个小时完成。' },
    ] } };
    const fetchImpl = (url) => {
      const u = String(url);
      if (u.includes('getContentList')) return Promise.resolve({ ok: true, json: async () => official });
      if (u.includes('wiki.biligame.com/sr')) return Promise.resolve({ ok: true, json: async () => ({ parse: { text: wiki } }) });
      throw new Error(`unexpected url ${u}`);
    };
    const { runtime } = await buildPluginRuntime({ engine: realEngine, now: () => NOW_HSR, fetchImpl });
    const entry = runtime.catalog.find((item) => item.gameServerId === 'hsr');
    assert.ok(entry);
    let oldId;
    const { rows } = await withSeededBackend({
      entries: [entry],
      now: NOW_HSR,
      seed: async ({ db, sourceIds }) => {
        oldId = insertEvent(db, {
          gameServerId: 'hsr', kind: 'event', externalKey: 'legacy-annual', title: '年度庆典',
          endsAt: T('2026-01-07T03:59:00+08:00'), startsConfidence: 'unknown', endsConfidence: 'exact',
          needsReview: true, sourceId: sourceIds.get('hsr:event'), sourceTrust: 'community',
          status: 'ended', rawTimeText: '2026-01-07 03:59',
        });
        const now = ISO(NOW_HSR);
        db.prepare(`INSERT INTO event_progress (user_id, event_id, status, completed_at, note, updated_at)
                    VALUES ('me', ?, 'completed', ?, 'old-annual', ?)`).run(oldId, now, now);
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
      return { rows: await api.listEvents({ gameServerIds: ['hsr'], includeNeedsReview: true, includeStale: true, limit: 100 }) };
    });
    assert.equal(rows.length, 2, '跨年同名新一期必须是独立事件');
    const old = rows.find((row) => row.id === oldId);
    const fresh = rows.find((row) => row.id !== oldId);
    assert.ok(old && fresh);
    assert.equal(old.startsAt, null, '旧行不得被新活动写入开始时间');
    assert.equal(old.endsAt, T('2026-01-07T03:59:00+08:00'));
    assert.equal(old.progress?.note, 'old-annual', '旧进度不得被新活动继承');
    assert.equal(fresh.startsAt, T('2026-12-31T10:00:00+08:00'));
    assert.equal(fresh.endsAt, T('2027-01-07T03:59:00+08:00'));
    assert.equal(fresh.needsReview, false);
  });

  it('碧蓝同名长窗口与较短重叠窗口：都保留并进入身份核对', async () => {
    const now = Date.parse('2026-12-25T12:00:00+08:00');
    const posts = [
      { id: '912', title: '2026维护公告（2026年12月24日10:00）', displayTime: '2026-12-24 10:00:00' },
      { id: '911', title: '2026维护公告（2026年11月24日10:00）', displayTime: '2026-11-24 10:00:00' },
    ];
    const details = {
      912: '司令部将于12月24日10:00~16:00进行改造建设。1.开启限时活动「世界巡游」，活动时间2026年12月24日00:00~2026年12月30日23:59；',
      911: '司令部将于11月24日10:00~16:00进行改造建设。4.开启限时活动「世界巡游」，活动时间2026年12月1日00:00~2027年1月31日23:59；',
    };
    const fetchImpl = (url) => {
      const u = String(url);
      if (u.includes('news/list')) return Promise.resolve({ ok: true, json: async () => ({ code: 0, data: posts }) });
      const id = u.split('/').pop();
      return Promise.resolve({ ok: true, json: async () => ({ code: 0, data: { ...posts.find((p) => p.id === id), content: details[id] } }) });
    };
    const { runtime } = await buildPluginRuntime({ engine: realEngine, now: () => now, fetchImpl });
    const entry = runtime.catalog.find((item) => item.gameServerId === 'hl');
    assert.ok(entry);
    const { rows } = await withSeededBackend({
      entries: [entry],
      now,
      seed: async () => {},
    }, async ({ backend: api }) => {
      const store = api.createSyncStore();
      await syncAll({
        engine: realEngine, store, entries: runtime.catalog.filter((item) => item.gameServerId === 'hl'),
        targetIds: ['hl'], enabledSourceKeys: ['hl:event'],
        customEntries: runtime.customEntries, recordOverrides: runtime.recordOverrides,
        now: () => now, prepareEntry: async () => {}, trigger: 'manual', log: () => {},
      });
      return { rows: await api.listEvents({ gameServerIds: ['hl'], includeNeedsReview: true, includeStale: true, limit: 100 }) };
    });
    assert.equal(rows.length, 2, '长档窗口与较短重叠窗口都必须保留，不能静默覆盖');
    assert.ok(rows.every((row) => row.needsReview === true), '窗口重叠但起止不同应进入身份核对');
    assert.deepEqual(rows.map((row) => row.endsAt).sort(), [
      Date.parse('2026-12-30T23:59:00+08:00'),
      Date.parse('2027-01-31T23:59:00+08:00'),
    ]);
  });

  it('人工确认后连续两轮同步保持确认：不重新标记待核对、不新增重复行', async () => {
    const now = Date.parse('2026-12-25T12:00:00+08:00');
    const posts = [
      { id: '932', title: '2026维护公告（2026年12月24日10:00）', displayTime: '2026-12-24 10:00:00' },
      { id: '931', title: '2026维护公告（2026年11月24日10:00）', displayTime: '2026-11-24 10:00:00' },
    ];
    const details = {
      932: '司令部将于12月24日10:00~16:00进行改造建设。1.开启限时活动「世界巡游」，活动时间2026年12月24日00:00~2026年12月30日23:59；',
      931: '司令部将于11月24日10:00~16:00进行改造建设。4.开启限时活动「世界巡游」，活动时间2026年12月1日00:00~2027年1月31日23:59；',
    };
    const fetchImpl = (url) => {
      const u = String(url);
      if (u.includes('news/list')) return Promise.resolve({ ok: true, json: async () => ({ code: 0, data: posts }) });
      const id = u.split('/').pop();
      return Promise.resolve({ ok: true, json: async () => ({ code: 0, data: { ...posts.find((p) => p.id === id), content: details[id] } }) });
    };
    const { runtime } = await buildPluginRuntime({ engine: realEngine, now: () => now, fetchImpl });
    const entry = runtime.catalog.find((item) => item.gameServerId === 'hl');
    assert.ok(entry);
    const { result } = await withSeededBackend({
      entries: [entry],
      now,
      seed: async () => {},
    }, async ({ backend: api }) => {
      const store = api.createSyncStore();
      const runOnce = () => syncAll({
        engine: realEngine, store, entries: runtime.catalog.filter((item) => item.gameServerId === 'hl'),
        targetIds: ['hl'], enabledSourceKeys: ['hl:event'],
        customEntries: runtime.customEntries, recordOverrides: runtime.recordOverrides,
        now: () => now, prepareEntry: async () => {}, trigger: 'manual', log: () => {},
      });
      const list = () => api.listEvents({ gameServerIds: ['hl'], includeNeedsReview: true, includeStale: true, limit: 100 });
      await runOnce();
      const rows1 = await list();
      assert.equal(rows1.length, 2);
      const longRow = rows1.find((row) => row.endsAt === Date.parse('2027-01-31T23:59:00+08:00'));
      assert.ok(longRow);
      const cand = await api.createEventCandidate({
        gameServerId: 'hl', kind: 'event', title: longRow.title, subtitle: longRow.subtitle,
        startsAt: longRow.startsAt, endsAt: longRow.endsAt,
        startsConfidence: longRow.startsConfidence, endsConfidence: longRow.endsConfidence,
        sourceUrl: 'https://example.test/hl-event', sourceLabel: '官网公告', sourceTrust: 'official',
        evidence: 'manual identity confirm', sourceKey: 'hl:event',
        sourceNamespace: null, sourceNoticeId: null, sourceItemId: null,
        targetEventId: longRow.id, createdByClient: 'test',
      });
      const confirmed = await api.reviewEventCandidate({
        id: cand.row.id, action: 'confirm', reviewer: 'ops', note: '确认身份', now,
        expectedTargetVersion: 1,
      });
      assert.equal(confirmed.kind, 'ok');
      const afterConfirm = await list();
      await runOnce();
      const afterSync2 = await list();
      await runOnce();
      const afterSync3 = await list();
      return { result: { longId: longRow.id, rows1, afterConfirm, afterSync2, afterSync3 } };
    });
    const { longId, rows1, afterConfirm, afterSync2, afterSync3 } = result;
    const ids = rows1.map((row) => row.id).sort();
    for (const [label, rows] of [['confirm', afterConfirm], ['sync2', afterSync2], ['sync3', afterSync3]]) {
      assert.equal(rows.length, 2, `${label}: 行数不得增加`);
      assert.deepEqual(rows.map((row) => row.id).sort(), ids, `${label}: 事件 ID 不得变化`);
      const long = rows.find((row) => row.id === longId);
      assert.equal(long.needsReview, false, `${label}: 人工确认结果必须持续有效`);
      const short = rows.find((row) => row.id !== longId);
      assert.equal(short.needsReview, true, `${label}: 未确认的歧义窗口仍保留待核对`);
    }
  });

  it('碧蓝缺少开始时刻（仅开始日期）仍保存排期并可物化结束提醒', async () => {
    const now = Date.parse('2026-12-25T12:00:00+08:00');
    const post = { id: '922', title: '2026维护公告（2026年12月24日10:00）', displayTime: '2026-12-24 10:00:00' };
    const content = '司令部将于12月24日10:00~16:00进行改造建设。1.开启限时活动「仅日期开始」，活动时间2026年12月24日~2027年1月7日23:59；';
    const fetchImpl = (url) => {
      const u = String(url);
      if (u.includes('news/list')) return Promise.resolve({ ok: true, json: async () => ({ code: 0, data: [post] }) });
      return Promise.resolve({ ok: true, json: async () => ({ code: 0, data: { ...post, content } }) });
    };
    const { runtime } = await buildPluginRuntime({ engine: realEngine, now: () => now, fetchImpl });
    const entry = runtime.catalog.find((item) => item.gameServerId === 'hl');
    assert.ok(entry);
    const { event, candidates } = await withSeededBackend({
      entries: [entry],
      now,
      seed: async () => {},
    }, async ({ backend: api }) => {
      await api.ensureDefaultRules();
      const store = api.createSyncStore();
      await syncAll({
        engine: realEngine, store, entries: runtime.catalog.filter((item) => item.gameServerId === 'hl'),
        targetIds: ['hl'], enabledSourceKeys: ['hl:event'],
        customEntries: runtime.customEntries, recordOverrides: runtime.recordOverrides,
        now: () => now, prepareEntry: async () => {}, trigger: 'manual', log: () => {},
      });
      const rows = await api.listEvents({ gameServerIds: ['hl'], includeNeedsReview: true, includeStale: true, limit: 100 });
      const row = rows.find((item) => item.title === '仅日期开始');
      const input = await api.loadMaterializeInput({ userId: 'me', now });
      return { event: row, candidates: materializeReminders({ ...input, now }) };
    });
    assert.ok(event);
    assert.equal(event.startsAt, Date.parse('2026-12-24T00:00:00+08:00'));
    assert.equal(event.startsConfidence, 'unknown');
    assert.equal(event.endsAt, Date.parse('2027-01-07T23:59:00+08:00'));
    assert.equal(event.endsConfidence, 'exact');
    assert.equal(event.needsReview, false);
    assert.ok(candidates.some((candidate) => candidate.targetType === 'event' && candidate.targetId === event.id && candidate.stageKey.startsWith('evt:end:')));
  });

  it('生产 transport 接线：历史公告 404（TransportError http_404）可跳过，当前侧仍 ok', async () => {
    const now = Date.parse('2026-12-31T14:00:00+08:00');
    const posts = [
      { id: '952', title: '2026维护公告（2026年12月24日10:00）', displayTime: '2026-12-24 10:00:00' },
      { id: '951', title: '2026维护公告（2026年12月16日10:00）', displayTime: '2026-12-16 10:00:00' },
    ];
    const jsonResponse = (value) => new Response(JSON.stringify(value), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
    const transport = createNodeTransport({
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes('news/list')) return jsonResponse({ code: 0, data: posts });
        if (u.endsWith('/952')) {
          return jsonResponse({ code: 0, data: { ...posts[0], content: '司令部将于12月24日10:00~16:00进行改造建设。1.开启限时活动「新活动」，活动时间2026年12月24日维护后~2027年1月7日维护；' } });
        }
        return new Response('not found', { status: 404 });
      },
      maxAttempts: 1,
      backoffMs: [],
      timeoutMs: 5_000,
      entryBudgetMs: 15_000,
      now: () => now,
    });
    const { runtime } = await buildPluginRuntime({ engine: realEngine, now: () => now, transport });
    const entry = runtime.catalog.find((item) => item.gameServerId === 'hl');
    assert.ok(entry);
    const { report, rows } = await withSeededBackend({
      entries: [entry],
      now,
      seed: async () => {},
    }, async ({ backend: api }) => {
      const store = api.createSyncStore();
      const report = await syncAll({
        engine: realEngine, store, entries: runtime.catalog.filter((item) => item.gameServerId === 'hl'),
        targetIds: ['hl'], enabledSourceKeys: ['hl:event'], transport,
        customEntries: runtime.customEntries, recordOverrides: runtime.recordOverrides,
        now: () => now, prepareEntry: async () => {}, trigger: 'manual', log: () => {},
      });
      return { report, rows: await api.listEvents({ gameServerIds: ['hl'], includeNeedsReview: true, includeStale: true, limit: 100 }) };
    });
    assert.equal(report.status, 'ok', '非最新历史公告 404 经生产 transport 也不得让整侧 down');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].title, '新活动');
    assert.equal(rows[0].stale, false);
  });
});
