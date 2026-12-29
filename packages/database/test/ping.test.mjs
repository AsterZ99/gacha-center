// 就绪探测必须有界（复审反例：DB 网络断连时 /health/ready 不得挂死）
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { pingDb } from '../src/repositories/ops.ts';

function fakePool(conn) {
  return { getConnection: async () => conn };
}

describe('pingDb', () => {
  it('查询一直不返回 → 在超时内返回 false，并销毁池连接（不耗尽连接池）', async () => {
    let destroyed = 0;
    const conn = {
      query: () => new Promise(() => {}),
      destroy: () => { destroyed += 1; },
      release: () => {},
    };
    const started = Date.now();
    const ok = await pingDb(fakePool(conn), 120);
    const elapsed = Date.now() - started;
    assert.equal(ok, false);
    assert.ok(elapsed < 1000, `耗时 ${elapsed}ms 应 <1000ms`);
    assert.equal(destroyed, 1, '超时必须销毁连接');
  });

  it('正常返回 → true 并归还连接', async () => {
    let released = 0;
    const conn = {
      query: async () => [[{ ok: 1 }], []],
      destroy: () => {},
      release: () => { released += 1; },
    };
    const ok = await pingDb(fakePool(conn), 500);
    assert.equal(ok, true);
    assert.equal(released, 1);
  });

  it('查询抛错 → false', async () => {
    const conn = { query: async () => { throw new Error('ECONNRESET'); }, destroy: () => {}, release: () => {} };
    assert.equal(await pingDb(fakePool(conn), 500), false);
  });
  it('取连接超时后迟到的连接会归还，不泄漏（复审反例）', async () => {
    let resolveConn;
    let released = 0;
    const conn = {
      query: async () => [[{ ok: 1 }]],
      destroy: () => {},
      release: () => { released += 1; },
    };
    const pool = { getConnection: () => new Promise((resolve) => { resolveConn = resolve; }) };
    const started = Date.now();
    const ok = await pingDb(pool, 80);
    assert.equal(ok, false);
    assert.ok(Date.now() - started < 1000);
    resolveConn(conn);                       // 超时后才拿到连接
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(released, 1, '迟到连接必须 release（否则池被占满）');
  });

  it('连接池 limit=1：取连接超时后，归还后普通查询仍可执行', async () => {
    // 最小连接池：available 为 false 时 getConnection 排队，release 时唤醒
    let available = true;
    let waiter = null;
    const makeConn = () => ({
      query: async () => [[{ ok: 1 }]],
      release() { available = true; if (waiter) { const w = waiter; waiter = null; w(makeConn()); } },
      destroy() { available = true; if (waiter) { const w = waiter; waiter = null; w(makeConn()); } },
    });
    const pool = {
      getConnection: () => new Promise((resolve) => {
        if (available) { available = false; resolve(makeConn()); }
        else waiter = resolve;
      }),
    };
    // 先占住唯一连接（模拟并发请求）
    const held = await pool.getConnection();
    available = false;
    assert.equal(await pingDb(pool, 80), false);   // 排队超时
    held.release();                                // 归还原连接 → 唤醒迟到的探针
    await new Promise((r) => setTimeout(r, 100));  // 迟到连接应被 pingDb release
    const conn = await Promise.race([pool.getConnection(), new Promise((r) => setTimeout(() => r(null), 500))]);
    assert.ok(conn, '普通查询取连接不应超时');
    assert.deepEqual(await conn.query('SELECT 1'), [[{ ok: 1 }]]);
    conn.release();
  });
});
