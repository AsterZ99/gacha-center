// Agent 候选仓库：指纹（含目标）、旧指纹兼容、目标校验、写入不明、列表
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  CandidateWriteAmbiguousError, candidateContentHash, createEventCandidate,
  legacyCandidateContentHash, listEventCandidates, reviewEventCandidate,
} from '../src/repositories/candidates.ts';

const input = {
  gameServerId: 'hsr', kind: 'event', title: '  候选活动 ', subtitle: null,
  startsAt: Date.parse('2026-11-30T10:00:00+08:00'), endsAt: Date.parse('2026-12-05T03:59:00+08:00'),
  startsConfidence: 'exact', endsConfidence: 'exact',
  sourceUrl: 'https://example.com/post', sourceLabel: '社区 Wiki', sourceTrust: 'community',
  evidence: 'evidence', sourceKey: null, sourceNamespace: null, sourceNoticeId: null, sourceItemId: null,
  targetEventId: null, createdByClient: 'mcp',
};

function row(overrides = {}) {
  return {
    id: 1, game_server_id: 'hsr', kind: 'event', title: '候选活动', subtitle: null,
    starts_at: new Date(input.startsAt), ends_at: new Date(input.endsAt),
    starts_confidence: 'exact', ends_confidence: 'exact', source_url: input.sourceUrl,
    source_label: '社区 Wiki', source_trust: 'community', evidence: 'evidence',
    source_key: null, source_namespace: null, source_notice_id: null, source_item_id: null, status: 'pending',
    target_event_id: null, review_note: null, reviewed_by: null, reviewed_at: null,
    created_by_client: 'mcp', content_hash: candidateContentHash(input),
    created_at: new Date(), updated_at: new Date(), ...overrides,
  };
}

const isCurrentHash = (sql) => sql.startsWith('SELECT c.id') && sql.includes('c.content_hash = ?');
const isLegacy = (sql) => sql.startsWith('SELECT c.id') && sql.includes('c.target_event_id = ?');
const isById = (sql) => sql.startsWith('SELECT c.id') && sql.includes('c.id = ?');
const isServer = (sql) => sql.startsWith('SELECT 1 FROM game_servers');
const isTarget = (sql) => sql.startsWith('SELECT game_server_id, kind FROM events');

describe('event candidates repo', () => {
  it('contentHash 对标题归一、含 targetEventId', () => {
    const a = candidateContentHash({ ...input, targetEventId: 1 });
    assert.equal(a, candidateContentHash({ ...input, targetEventId: 1, title: '候选活动' }));
    assert.notEqual(a, candidateContentHash({ ...input, targetEventId: 2 }));
    assert.notEqual(a, candidateContentHash({ ...input, targetEventId: 1, sourceUrl: 'https://example.com/x' }));
  });

  it('创建：读回 + 第二次同内容 1062 返回已有行 created=false', async () => {
    let inserted = false;
    const stored = row();
    let insertSql = '';
    const conn = { query: async (sql) => {
      if (isServer(sql)) return [[{ 1: 1 }], []];
      if (isLegacy(sql)) return [[], []];
      if (isCurrentHash(sql)) return inserted ? [[stored], []] : [[], []];
      if (sql.startsWith('INSERT INTO event_candidates')) {
        insertSql = sql;
        if (inserted) { const e = new Error('dup'); e.errno = 1062; throw e; }
        inserted = true; return [{ insertId: 1 }, []];
      }
      if (isById(sql)) return [[stored], []];
      throw new Error('unexpected SQL: ' + sql);
    } };
    let r = await createEventCandidate(conn, input);
    assert.equal(r.created, true);
    assert.match(insertSql, /created_at, updated_at/);
    assert.match(insertSql, /UTC_TIMESTAMP\(3\)/);
    assert.equal(r.row.id, 1);
    r = await createEventCandidate(conn, input);
    assert.equal(r.created, false);
    assert.equal(r.row.id, 1);
  });

  it('旧指纹同目标 → 改写指纹并复用；不同目标不合并', async () => {
    const oldHash = legacyCandidateContentHash(input);
    const newHash = candidateContentHash({ ...input, targetEventId: 5 });
    const legacyRow = row({ id: 7, target_event_id: 5, content_hash: oldHash });
    let updated = null;
    const conn = { query: async (sql, params) => {
      if (isServer(sql)) return [[{ 1: 1 }], []];
      if (isTarget(sql)) return [[{ game_server_id: 'hsr', kind: 'event' }], []];
      if (isLegacy(sql)) return [[legacyRow], []];
      if (isCurrentHash(sql)) return [[], []];
      if (sql.startsWith('UPDATE event_candidates SET content_hash')) { updated = params; return [{ affectedRows: 1 }, []]; }
      if (isById(sql)) return [[{ ...legacyRow, content_hash: newHash }], []];
      throw new Error('unexpected SQL: ' + sql);
    } };
    const res = await createEventCandidate(conn, { ...input, targetEventId: 5 });
    assert.equal(res.created, false);
    assert.equal(res.row.id, 7);
    assert.deepEqual(updated, [newHash, 7, oldHash]);
  });

  it('targetEventId 不存在/区服类型不匹配 → 可纠正错误', async () => {
    const make = (targetRow) => ({ query: async (sql) => {
      if (isServer(sql)) return [[{ 1: 1 }], []];
      if (isTarget(sql)) return [targetRow ? [targetRow] : [], []];
      throw new Error('unexpected');
    } });
    assert.equal((await createEventCandidate(make(null), { ...input, targetEventId: 99 })).targetNotFound, true);
    assert.equal((await createEventCandidate(make({ game_server_id: 'genshin', kind: 'event' }), { ...input, targetEventId: 99 })).targetMismatch, true);
  });

  it('写入/回读异常 → CandidateWriteAmbiguousError', async () => {
    let insertSql = '';
    const conn = { query: async (sql) => {
      if (isServer(sql)) return [[{ 1: 1 }], []];
      if (isLegacy(sql)) return [[], []];
      if (isCurrentHash(sql)) return [[], []];
      if (sql.startsWith('INSERT INTO event_candidates')) return [{ insertId: 1 }, []];
      if (isById(sql)) throw new Error('readback down');
      throw new Error('unexpected');
    } };
    await assert.rejects(createEventCandidate(conn, input), (e) => e instanceof CandidateWriteAmbiguousError);
  });

  it('同内容两个目标 → 两条；同目标复投 → 复用', async () => {
    const rows = []; let nextId = 1;
    const conn = { query: async (sql, params) => {
      if (isServer(sql)) return [[{ 1: 1 }], []];
      if (isTarget(sql)) return params[0] === 1 || params[0] === 2 ? [[{ game_server_id: 'hsr', kind: 'event' }], []] : [[], []];
      if (isLegacy(sql)) return [[], []];
      if (isCurrentHash(sql)) return [rows.filter((r) => r.content_hash === params[0]).slice(0, 1), []];
      if (sql.startsWith('INSERT INTO event_candidates')) {
        const target = params[16]; const hash = params[18];
        const rec = row({ id: nextId, target_event_id: target, content_hash: hash });
        rows.push(rec); nextId += 1; return [{ insertId: rec.id }, []];
      }
      if (isById(sql)) return [[rows.find((r) => r.id === params[0])], []];
      throw new Error('unexpected SQL: ' + sql);
    } };
    const t1 = await createEventCandidate(conn, { ...input, targetEventId: 1 });
    const t2 = await createEventCandidate(conn, { ...input, targetEventId: 2 });
    const t1again = await createEventCandidate(conn, { ...input, targetEventId: 1 });
    assert.equal(t1.created, true);
    assert.equal(t2.created, true);
    assert.notEqual(t1.row.id, t2.row.id);
    assert.equal(t2.row.targetEventId, 2);
    assert.equal(t1again.created, false);
    assert.equal(t1again.row.id, t1.row.id);
    assert.equal(rows.length, 2);
  });

  it('区服不存在 → serverNotFound；列表 status/limit 透传', async () => {
    const noServer = { query: async (sql) => { if (isServer(sql)) return [[], []]; throw new Error('unexpected'); } };
    assert.equal((await createEventCandidate(noServer, input)).serverNotFound, true);
    let captured = null;
    const conn = { query: async (sql, params) => {
      if (isServer(sql)) return [[{ 1: 1 }], []];
      captured = { sql, params }; return [[row()], []];
    } };
    const list = await listEventCandidates(conn, { status: 'pending', limit: 10 });
    assert.equal(list.length, 1);
    assert.match(captured.sql, /c\.status = \?/);
    assert.deepEqual(captured.params, ['pending', 10]);
  });

  it('MariaDB 确认已有目标：UPDATE events 必须同时写 needs_review=0 并保留目标 ID', async () => {
    const BASE = Date.parse('2026-11-30T02:00:00.000Z');
    const HOUR = 3600 * 1000;
    let eventUpdate = null;
    let candidateAccepted = false;
    const candidateBase = {
      id: 11, game_server_id: 'hsr', kind: 'event', title: '改期活动', subtitle: null,
      starts_at: new Date(BASE), ends_at: new Date(BASE + 48 * HOUR),
      starts_confidence: 'exact', ends_confidence: 'exact',
      source_url: 'https://example.com/post', source_label: '社区 Wiki', source_trust: 'community',
      evidence: 'evidence', source_key: null, source_namespace: null, source_notice_id: null, source_item_id: null,
      status: 'pending', target_event_id: 42, review_note: null, reviewed_by: null, reviewed_at: null,
      created_by_client: 'mcp', content_hash: 'h', created_at: new Date(BASE), updated_at: new Date(BASE),
      t_target_id: 42, t_title: '改期活动', t_starts_at: new Date(BASE), t_ends_at: new Date(BASE + 2 * HOUR),
      t_starts_confidence: 'exact', t_ends_confidence: 'exact', t_status: 'scheduled',
      t_external_key: 'ek', t_updated_at: new Date(BASE), t_review_version: 1,
    };
    const eventRow = {
      id: 42, game_server_id: 'hsr', kind: 'event', title: '改期活动',
      starts_at: new Date(BASE), ends_at: new Date(BASE + 2 * HOUR),
      starts_confidence: 'exact', ends_confidence: 'exact', status: 'scheduled',
      external_key: 'ek', category: null, content_hash: 'old', updated_at: new Date(BASE), review_version: 1,
    };
    const conn = {
      beginTransaction: async () => {},
      commit: async () => {},
      rollback: async () => {},
      query: async (sql, params) => {
        if (sql.includes('FROM event_candidates c') && sql.includes('FOR UPDATE')) return [[candidateBase], []];
        if (sql.includes('FROM events WHERE id = ? FOR UPDATE')) return [[eventRow], []];
        if (sql.startsWith('UPDATE events')) {
          eventUpdate = { sql, params };
          return [{ affectedRows: 1 }, []];
        }
        if (sql.includes('FROM reminder_occurrences')) return [[], []];
        if (sql.startsWith('INSERT INTO event_changes')) return [{ affectedRows: 1 }, []];
        if (sql.startsWith("UPDATE event_candidates SET status='accepted'")) {
          candidateAccepted = true;
          return [{ affectedRows: 1 }, []];
        }
        if (sql.includes('FROM event_candidates c')) {
          return [[{ ...candidateBase, status: 'accepted', reviewed_by: 'ops', reviewed_at: new Date(BASE + HOUR) }], []];
        }
        if (sql.includes('FROM events WHERE id=?')) {
          return [[{ ...eventRow, starts_at: new Date(BASE), ends_at: new Date(BASE + 48 * HOUR), status: 'scheduled', updated_at: new Date(BASE + HOUR), review_version: 2 }], []];
        }
        throw new Error(`unexpected SQL: ${sql}`);
      },
    };
    const r = await reviewEventCandidate(conn, {
      id: 11, action: 'confirm', reviewer: 'ops', note: '确认', now: BASE + HOUR, expectedTargetVersion: 1,
    });
    assert.equal(r.kind, 'ok');
    assert.equal(r.event.id, 42);
    assert.equal(candidateAccepted, true);
    assert.ok(eventUpdate, '必须执行 UPDATE events');
    assert.match(eventUpdate.sql, /needs_review=0/);
    assert.match(eventUpdate.sql, /manual_override=1/);
    assert.equal(eventUpdate.params.at(-1), 42, '必须更新原目标事件 ID，保留其个人进度');
  });
});
