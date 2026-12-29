import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { listTodos } from '../src/repositories/progress.ts';

function fake() {
  const calls = [];
  const conn = {
    query: async (sql, params) => {
      calls.push({ sql, params });
      return [[], []];
    },
  };
  return { conn, calls };
}

describe('todos repo', () => {
  it('未来到期优先、刚结束次之、无结束最后，避免旧待办截断临期', async () => {
    const { conn, calls } = fake();
    await listTodos(conn, { limit: 200 });
    const { sql, params } = calls[0];
    assert.match(sql, /CASE WHEN e\.ends_at >= UTC_TIMESTAMP\(3\) THEN 0 ELSE 1 END/);
    assert.match(sql, /CASE WHEN e\.ends_at >= UTC_TIMESTAMP\(3\) THEN e\.ends_at END ASC/);
    assert.match(sql, /CASE WHEN e\.ends_at < UTC_TIMESTAMP\(3\) THEN e\.ends_at END DESC/);
    assert.ok(sql.indexOf('CASE WHEN e.ends_at >= UTC_TIMESTAMP') < sql.indexOf('LIMIT ?'));
    assert.match(sql, /e\.kind <> \?/);
    assert.equal(params.at(-2), 200);
    assert.equal(params.at(-1), 0);
  });

  it('limit 限制在 1..500', async () => {
    const a = fake(); await listTodos(a.conn, { limit: 0 });
    assert.equal(a.calls[0].params.at(-2), 1);
    assert.equal(a.calls[0].params.at(-1), 0);
    const b = fake(); await listTodos(b.conn, { limit: 5000 });
    assert.equal(b.calls[0].params.at(-2), 500);
    assert.equal(b.calls[0].params.at(-1), 0);
  });
});
