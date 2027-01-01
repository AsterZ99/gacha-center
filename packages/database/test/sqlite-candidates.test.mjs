// SQLite 候选仓库契约（真实 SQLite + migrateUpSqlite）：
// 创建/列表/计数/详情、同身份去重、旧指纹复用、待核对（identity_required）、
// 确认/驳回、review_version 版本冲突。语义对齐 MariaDB src/repositories/candidates.ts。
//
// 迁移子集：0001（games/game_servers/sources/events）+ 0002/0003（events 人工覆盖/审核版本）
// + 0030（event_candidates）+ 0032（event_changes，确认时写审计）。不依赖并行代理的 0020 段。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqlite, toAsyncDatabase, toIso, nowIso } from '../src/sqlite/connection.ts';
import { migrateUpSqlite, SQLITE_MIGRATIONS_DIR } from '../src/sqlite/migrate.ts';
import {
  CandidateWriteAmbiguousError,
  candidateContentHash,
  legacyCandidateContentHash,
  createEventCandidate,
  listEventCandidates,
  countEventCandidates,
  getEventCandidate,
  reviewEventCandidate,
} from '../src/sqlite/repositories/candidates.ts';

const BASE = Date.parse('2026-11-30T02:00:00.000Z');
const HOUR = 3600 * 1000;
const CANDIDATE_VERSIONS = ['0001', '0002', '0003', '0030', '0032', '0041'];

function migrateSubset(db, versions) {
  const dir = mkdtempSync(join(tmpdir(), 'gc-sqlite-cand-'));
  try {
    for (const file of readdirSync(SQLITE_MIGRATIONS_DIR)) {
      if (versions.includes(file.slice(0, 4))) {
        copyFileSync(join(SQLITE_MIGRATIONS_DIR, file), join(dir, file));
      }
    }
    migrateUpSqlite(db, { migrationsDir: dir });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeDb() {
  const db = openSqlite(':memory:');
  migrateSubset(db, CANDIDATE_VERSIONS);
  const now = nowIso();
  db.prepare('INSERT INTO games (id,name,created_at,updated_at) VALUES (?,?,?,?)').run('hsr', '崩坏：星穹铁道', now, now);
  db.prepare('INSERT INTO game_servers (id,game_id,code,label,timezone,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
    .run('hsr-cn', 'hsr', 'cn', '国服', 'Asia/Shanghai', now, now);
  return { db, adb: toAsyncDatabase(db) };
}

let eventSeq = 0;
function insertEvent(db, o = {}) {
  const now = nowIso();
  const r = db.prepare(
    `INSERT INTO events
      (game_server_id, kind, external_key, title, title_norm, starts_at, ends_at,
       starts_confidence, ends_confidence, status, needs_review, source_trust,
       source_namespace, source_notice_id, source_item_id,
       content_hash, is_stale, manual_override, review_version, first_seen_at, last_seen_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    o.gameServerId ?? 'hsr-cn', o.kind ?? 'event', o.externalKey ?? `ek-${++eventSeq}`,
    o.title ?? '标题', o.titleNorm ?? '标题',
    o.startsAt != null ? toIso(o.startsAt) : null, o.endsAt != null ? toIso(o.endsAt) : null,
    'exact', 'exact', o.status ?? 'scheduled', o.needsReview ? 1 : 0, 'official',
    o.sourceNamespace ?? null, o.sourceNoticeId ?? null, o.sourceItemId ?? null,
    o.contentHash ?? `h-${++eventSeq}`, 0, o.manualOverride ? 1 : 0, o.reviewVersion ?? 1, now, now, now,
  );
  return Number(r.lastInsertRowid);
}

const input = {
  gameServerId: 'hsr-cn', kind: 'event', title: '  候选活动 ', subtitle: null,
  startsAt: BASE, endsAt: BASE + 48 * HOUR,
  startsConfidence: 'exact', endsConfidence: 'exact',
  sourceUrl: 'https://example.com/post', sourceLabel: '社区 Wiki', sourceTrust: 'community',
  evidence: 'evidence', sourceKey: null, sourceNamespace: null, sourceNoticeId: null, sourceItemId: null,
  targetEventId: null, createdByClient: 'mcp',
};

describe('sqlite event candidates repo', () => {
  it('contentHash：标题归一 + 含 targetEventId', () => {
    const a = candidateContentHash({ ...input, targetEventId: 1 });
    assert.equal(a, candidateContentHash({ ...input, targetEventId: 1, title: '候选活动' }));
    assert.notEqual(a, candidateContentHash({ ...input, targetEventId: 2 }));
    assert.notEqual(a, candidateContentHash({ ...input, targetEventId: 1, sourceUrl: 'https://example.com/x' }));
    // 旧指纹不含 targetEventId：与新旧关系一致（同目标时 legacy != current）
    assert.notEqual(legacyCandidateContentHash(input), a);
  });

  it('创建 → 读回；同内容复投 created=false 且复用同 id；列表/计数/详情', async () => {
    const { adb } = makeDb();
    const first = await createEventCandidate(adb, input);
    assert.equal(first.created, true);
    assert.equal(first.row.gameServerId, 'hsr-cn');
    assert.equal(first.row.title, '  候选活动 ');
    assert.equal(first.row.startsAt, BASE);
    assert.equal(first.row.status, 'pending');

    const again = await createEventCandidate(adb, input);
    assert.equal(again.created, false);
    assert.equal(again.row.id, first.row.id);

    assert.equal(await countEventCandidates(adb), 1);
    assert.equal(await countEventCandidates(adb, { status: 'pending' }), 1);
    assert.equal(await countEventCandidates(adb, { status: 'accepted' }), 0);

    const list = await listEventCandidates(adb, { status: 'pending' });
    assert.equal(list.length, 1);
    assert.equal(list[0].id, first.row.id);

    const detail = await getEventCandidate(adb, first.row.id);
    assert.equal(detail.id, first.row.id);
    assert.equal(detail.evidence, 'evidence');
  });

  it('同内容不同目标事件 → 两条；同目标复投 → 复用', async () => {
    const { db, adb } = makeDb();
    const e1 = insertEvent(db, { title: 'A' });
    const e2 = insertEvent(db, { title: 'B' });
    const t1 = await createEventCandidate(adb, { ...input, targetEventId: e1 });
    const t2 = await createEventCandidate(adb, { ...input, targetEventId: e2 });
    assert.equal(t1.created, true);
    assert.equal(t2.created, true);
    assert.notEqual(t1.row.id, t2.row.id);
    assert.equal(t2.row.targetEventId, e2);
    const t1again = await createEventCandidate(adb, { ...input, targetEventId: e1 });
    assert.equal(t1again.created, false);
    assert.equal(t1again.row.id, t1.row.id);
    assert.equal(await countEventCandidates(adb), 2);
  });

  it('旧指纹同目标 → 原子改写为新指纹并复用', async () => {
    const { db, adb } = makeDb();
    const eventId = insertEvent(db, { title: 'C' });
    const legacy = legacyCandidateContentHash(input);
    const now = nowIso();
    db.prepare(
      `INSERT INTO event_candidates
        (game_server_id,kind,title,subtitle,starts_at,ends_at,starts_confidence,ends_confidence,
         source_url,source_label,source_trust,evidence,status,target_event_id,created_by_client,
         content_hash,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run('hsr-cn', 'event', input.title, null, toIso(input.startsAt), toIso(input.endsAt), 'exact', 'exact',
      input.sourceUrl, input.sourceLabel, input.sourceTrust, null, 'pending', eventId, 'mcp', legacy, now, now);

    const res = await createEventCandidate(adb, { ...input, targetEventId: eventId });
    assert.equal(res.created, false);
    assert.equal(res.row.contentHash, candidateContentHash({ ...input, targetEventId: eventId }));
    assert.equal(await countEventCandidates(adb), 1);
  });

  it('区服不存在 / 目标不存在 / 区服类型不匹配 → 可纠正错误', async () => {
    const { db, adb } = makeDb();
    assert.equal((await createEventCandidate(adb, { ...input, gameServerId: 'nope' })).serverNotFound, true);
    assert.equal((await createEventCandidate(adb, { ...input, targetEventId: 999 })).targetNotFound, true);
    const otherServer = insertEvent(db, { gameServerId: 'hsr-cn', kind: 'gacha', title: 'D' });
    assert.equal((await createEventCandidate(adb, { ...input, targetEventId: otherServer })).targetMismatch, true);
  });

  it('驳回：pending → rejected；再次驳回返回 conflict', async () => {
    const { adb } = makeDb();
    const created = await createEventCandidate(adb, input);
    const r = await reviewEventCandidate(adb, {
      id: created.row.id, action: 'reject', reviewer: 'ops', note: '证据不足', now: BASE + HOUR,
    });
    assert.equal(r.kind, 'ok');
    assert.equal(r.candidate.status, 'rejected');
    assert.equal(r.candidate.reviewedBy, 'ops');
    assert.equal(r.candidate.reviewNote, '证据不足');
    const again = await reviewEventCandidate(adb, {
      id: created.row.id, action: 'reject', reviewer: 'ops', now: BASE + 2 * HOUR,
    });
    assert.equal(again.kind, 'conflict');
    assert.equal(again.status, 'rejected');
  });

  it('确认已有目标：需要 expectedTargetVersion，版本不符 → target_changed；相符 → 更新事件 + 版本 +1 + manual_override + 清除待核对', async () => {
    const { db, adb } = makeDb();
    const eventId = insertEvent(db, { title: '改期活动', startsAt: BASE, endsAt: BASE + 2 * HOUR, needsReview: true });
    const cand = await createEventCandidate(adb, { ...input, targetEventId: eventId, title: '改期活动' });

    const noVer = await reviewEventCandidate(adb, {
      id: cand.row.id, action: 'confirm', reviewer: 'ops', now: BASE + HOUR, expectedTargetVersion: null,
    });
    assert.equal(noVer.kind, 'version_required');

    const stale = await reviewEventCandidate(adb, {
      id: cand.row.id, action: 'confirm', reviewer: 'ops', now: BASE + HOUR, expectedTargetVersion: 99,
    });
    assert.equal(stale.kind, 'target_changed');
    assert.equal(stale.currentUpdatedAt, 1);

    const ok = await reviewEventCandidate(adb, {
      id: cand.row.id, action: 'confirm', reviewer: 'ops', note: '确认', now: BASE + HOUR, expectedTargetVersion: 1,
    });
    assert.equal(ok.kind, 'ok');
    assert.equal(ok.candidate.status, 'accepted');
    assert.equal(ok.event.id, eventId);
    assert.equal(ok.event.version, 2);
    assert.equal(ok.event.startsAt, BASE);
    assert.equal(ok.event.endsAt, BASE + 48 * HOUR);

    const row = db.prepare('SELECT manual_override, review_version, status, needs_review FROM events WHERE id = ?').get(eventId);
    assert.equal(Number(row.manual_override), 1);
    assert.equal(Number(row.review_version), 2);
    assert.equal(Number(row.needs_review), 0, '人工确认后必须转正，否则仍被默认列表过滤且不能提醒');
  });

  it('新活动确认：无可靠身份 → identity_required（保持 pending，待核对）', async () => {
    const { adb } = makeDb();
    // 无稳定三件套且时间缺失 → 必须进待核对，不创建
    const created = await createEventCandidate(adb, {
      ...input, startsAt: null, endsAt: null, title: '维护后开启',
    });
    const r = await reviewEventCandidate(adb, {
      id: created.row.id, action: 'confirm', reviewer: 'ops', now: BASE,
    });
    assert.equal(r.kind, 'identity_required');
    const still = await getEventCandidate(adb, created.row.id);
    assert.equal(still.status, 'pending');
  });

  it('目标事件 event→version 迁移后，既有 event 候选仍可确认（不再 target_mismatch）', async () => {
    const { db, adb } = makeDb();
    const eventId = insertEvent(db, { kind: 'event', title: '迁移活动', startsAt: BASE, endsAt: BASE + 2 * HOUR });
    const cand = await createEventCandidate(adb, { ...input, targetEventId: eventId, title: '迁移活动' });
    db.prepare("UPDATE events SET kind = 'version' WHERE id = ?").run(eventId);
    const r = await reviewEventCandidate(adb, {
      id: cand.row.id, action: 'confirm', reviewer: 'ops', note: '类型迁移后确认', now: BASE + HOUR, expectedTargetVersion: 1,
    });
    assert.equal(r.kind, 'ok');
    assert.equal(r.event.id, eventId);
    const row = db.prepare('SELECT kind, needs_review FROM events WHERE id = ?').get(eventId);
    assert.equal(row.kind, 'version');
    assert.equal(Number(row.needs_review), 0);
  });

  it('类型迁移：旧 event 无目标候选命中已迁移 version 事件；迁移后新提交旧类型定向候选也可创建', async () => {
    const { db, adb } = makeDb();
    const eventId = insertEvent(db, {
      kind: 'event', title: '迁移活动', startsAt: BASE, endsAt: BASE + 2 * HOUR,
      sourceNamespace: 'official', sourceNoticeId: 'n-1', sourceItemId: 'i-1',
    });
    db.prepare("UPDATE events SET kind = 'version' WHERE id = ?").run(eventId);
    const created = await createEventCandidate(adb, {
      ...input, title: '迁移活动', targetEventId: null,
      sourceKey: 'hsr:event', sourceNamespace: 'official', sourceNoticeId: 'n-1', sourceItemId: 'i-1',
    });
    const r = await reviewEventCandidate(adb, {
      id: created.row.id, action: 'confirm', reviewer: 'ops', now: BASE + HOUR,
    });
    assert.equal(r.kind, 'matched_existing', '无目标旧类型候选不得重复创建正式事件');
    assert.equal(r.eventId, eventId);
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM events').get().n), 1);
    const directed = await createEventCandidate(adb, {
      ...input, kind: 'event', title: '迁移活动', targetEventId: eventId,
    });
    assert.equal(directed.targetMismatch, undefined, '迁移后旧类型定向候选仍应可提交');
    assert.ok(directed.row?.id);
  });

  it('新活动确认：稳定身份唯一 → 创建正式事件（needs_review=0）+ created 审计 + 候选 accepted', async () => {
    const { db, adb } = makeDb();
    const created = await createEventCandidate(adb, {
      ...input, title: '新活动', sourceNamespace: 'official', sourceNoticeId: 'n-1', sourceItemId: 'i-1',
    });
    const r = await reviewEventCandidate(adb, {
      id: created.row.id, action: 'confirm', reviewer: 'ops', now: BASE,
    });
    assert.equal(r.kind, 'ok');
    assert.equal(r.candidate.status, 'accepted');
    assert.equal(r.event.title, '新活动');
    const ev = db.prepare('SELECT needs_review, manual_override, review_version, source_namespace FROM events WHERE id = ?')
      .get(r.event.id);
    assert.equal(Number(ev.needs_review), 0);
    assert.equal(Number(ev.manual_override), 1);
    assert.equal(ev.source_namespace, 'official');
    const change = db.prepare("SELECT change_type FROM event_changes WHERE event_id = ? AND change_type = 'created'").get(r.event.id);
    assert.ok(change, '应写入 created 审计');
  });

  it('新活动确认：身份命中唯一正式行 → matched_existing（不重复建）', async () => {
    const { db, adb } = makeDb();
    // 先造一条带稳定身份的正式事件
    insertEvent(db, {
      title: '已有活动', startsAt: BASE, endsAt: BASE + 48 * HOUR,
    });
    db.prepare("UPDATE events SET source_namespace='official', source_notice_id='n-2', source_item_id='i-2'").run();
    const created = await createEventCandidate(adb, {
      ...input, title: '已有活动', sourceNamespace: 'official', sourceNoticeId: 'n-2', sourceItemId: 'i-2',
    });
    const before = db.prepare('SELECT COUNT(*) AS n FROM events').get();
    const r = await reviewEventCandidate(adb, {
      id: created.row.id, action: 'confirm', reviewer: 'ops', now: BASE,
    });
    assert.equal(r.kind, 'matched_existing');
    const after = db.prepare('SELECT COUNT(*) AS n FROM events').get();
    assert.equal(Number(after.n), Number(before.n));
  });
});
