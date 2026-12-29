// beginIdempotency 空读竞态（复审 6）：
// 插入失败后若读到「占位刚被释放」的空行，不得直接返回 fresh —— 必须重试 INSERT，
// 只有成功插入/原子接管者才能进入业务。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { beginIdempotency } from '../src/repositories/idempotency.ts';

const NOW = Date.parse('2026-11-24T10:00:00+08:00');
const HASH = 'a'.repeat(64);
const KEY = 'race-key';

/**
 * 受控 fake DbClient：脚本化 INSERT IGNORE / 读行 / completed 过期重占的行为。
 * beginIdempotency 只用到这三类 SQL。
 */
function fakeDb(handlers) {
  const state = { insertAttempts: 0, rows: new Map() };
  return {
    state,
    async query(sql, params) {
      const s = String(sql).trim();
      if (s.startsWith('INSERT IGNORE INTO idempotency_keys')) {
        state.insertAttempts += 1;
        const r = await handlers.insert(state.insertAttempts, params, state);
        if (r === 'inserted') {
          state.rows.set(params[0], { request_hash: params[1], status_code: 0, response_json: 'null', expires_at: params[2] });
        }
        return [{ affectedRows: r === 'inserted' ? 1 : 0 }];
      }
      if (s.includes('SELECT request_hash, status_code')) {
        const row = state.rows.get(params[0]);
        return [row ? [row] : []];
      }
      if (s.startsWith('UPDATE idempotency_keys')) {
        return [{ affectedRows: await handlers.reclaim(params, state) }];
      }
      throw new Error(`unexpected SQL: ${s.slice(0, 60)}`);
    },
  };
}

const expired = (statusCode) => ({ expires_at: new Date(NOW - 1) });

describe('beginIdempotency 占位竞态', () => {
  it('插入失败→读空行（占位被释放）→ 重试插入成功才 fresh（不得空读放行）', async () => {
    const db = fakeDb({
      insert: (attempt) => (attempt === 1 ? 'duplicate' : 'inserted'),
      reclaim: () => 0,
    });
    const begun = await beginIdempotency(db, { key: KEY, requestHash: HASH, now: NOW });
    assert.equal(begun.kind, 'fresh');
    assert.equal(db.state.insertAttempts, 2, '空读后必须重试 INSERT');
    assert.equal(db.state.rows.size, 1, 'fresh 必须对应库中真实占位');
  });

  it('持续空读（占位反复被释放）→ 4 次后保守 in_progress，绝不 fresh/执行', async () => {
    const db = fakeDb({ insert: () => 'duplicate', reclaim: () => 0 });
    const begun = await beginIdempotency(db, { key: KEY, requestHash: HASH, now: NOW });
    assert.equal(begun.kind, 'in_progress');
    assert.equal(db.state.insertAttempts, 4);
    assert.equal(db.state.rows.size, 0);
  });

  it('completed 过期：原子重占成功 → fresh', async () => {
    const db = fakeDb({ insert: () => 'duplicate', reclaim: () => 1 });
    db.state.rows.set(KEY, { request_hash: HASH, status_code: 201, response_json: '{"ok":1}', ...expired() });
    const begun = await beginIdempotency(db, { key: KEY, requestHash: HASH, now: NOW });
    assert.equal(begun.kind, 'fresh');
  });

  it('status=0 过期（可能已提交）→ unknown，绝不放行', async () => {
    const db = fakeDb({ insert: () => 'duplicate', reclaim: () => 1 });
    db.state.rows.set(KEY, { request_hash: HASH, status_code: 0, response_json: 'null', ...expired() });
    const begun = await beginIdempotency(db, { key: KEY, requestHash: HASH, now: NOW });
    assert.equal(begun.kind, 'unknown');
  });

  it('unknown 过期 → unknown（不重占）', async () => {
    const db = fakeDb({ insert: () => 'duplicate', reclaim: () => 1 });
    db.state.rows.set(KEY, { request_hash: HASH, status_code: -1, response_json: '{"error":"uncertain"}', ...expired() });
    const begun = await beginIdempotency(db, { key: KEY, requestHash: HASH, now: NOW });
    assert.equal(begun.kind, 'unknown');
  });
});
