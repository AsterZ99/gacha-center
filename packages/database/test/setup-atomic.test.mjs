// 首次设置原子批量创建（D4 复审问题 3）：真实 SQLite（:memory: + 真实迁移）上验证
// `createApiClientsAtomic` 的原子性、并发互斥、失败回滚与重试语义。
//   · 首次成功：整批写入并返回明文 token；
//   · 第二次（requireEmpty）→ completed=false，不写入任何行、不返回 token；
//   · 中途失败（重复 token 触发唯一键冲突）→ 整批回滚（0 行）、抛错、不返回 token；重试成功；
//   · 两个并发请求 → 恰一个 completed=true，另一个 completed=false；最终行数 = 单批数量；
//   · requireEmpty=false 可显式允许追加（但仍要求整批原子）。
// 不连任何 MariaDB。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { openSqlite, migrateUpSqlite, toAsyncDatabase } from '../src/sqlite/index.ts';
import { createApiClientsAtomic, listApiClients, hashToken } from '../src/sqlite/repositories/api-clients.ts';

function makeDb() {
  const db = openSqlite(':memory:');
  migrateUpSqlite(db);
  return { db, adb: toAsyncDatabase(db) };
}

const CLIENTS = [
  { name: 'web', scopes: ['read', 'write'] },
  { name: 'agent', scopes: ['reminders'] },
];

describe('sqlite createApiClientsAtomic', () => {
  it('首次成功：整批写入、返回 token；再次调用 completed=false 且不写入', async () => {
    const { db, adb } = makeDb();
    try {
      const first = await createApiClientsAtomic(adb, CLIENTS);
      assert.equal(first.completed, true);
      assert.equal(first.clients.length, 2);
      assert.deepEqual(first.clients.map((c) => c.client.name), ['web', 'agent']);
      assert.deepEqual(first.clients[0].client.scopes, ['read', 'write']);
      assert.ok(first.clients.every((c) => typeof c.token === 'string' && c.token.length > 0));
      assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM api_clients').get().n), 2);

      // 返回的明文 token 对应库中 sha256
      const stored = db.prepare('SELECT token_hash FROM api_clients WHERE id = ?').get(first.clients[0].client.id);
      assert.equal(stored.token_hash, hashToken(first.clients[0].token));

      const second = await createApiClientsAtomic(adb, [{ name: 'x', scopes: ['read'] }]);
      assert.equal(second.completed, false);
      assert.deepEqual(second.clients, []);
      assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM api_clients').get().n), 2, '二次调用不得写入');
    } finally {
      db.close();
    }
  });

  it('中途失败（重复 token 的唯一键冲突）→ 整批回滚：0 行、无返回 token；重试成功', async () => {
    const { db, adb } = makeDb();
    try {
      // 同批两条使用相同 token：第二条 INSERT 触发 uq_client_token 唯一键冲突
      await assert.rejects(
        () => createApiClientsAtomic(adb, [
          { name: 'web', scopes: ['read'] },
          { name: 'agent', scopes: ['read'], token: 'same-token' },
          { name: 'ops', scopes: ['write'], token: 'same-token' },
        ]),
        /UNIQUE constraint failed/i,
        '重复 token 应触发唯一键冲突',
      );
      assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM api_clients').get().n), 0, '失败批次必须整体回滚（0 行）');
      assert.deepEqual(await listApiClients(adb), []);

      // 重试（正常输入）→ 成功
      const retry = await createApiClientsAtomic(adb, CLIENTS);
      assert.equal(retry.completed, true);
      assert.equal(retry.clients.length, 2);
      assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM api_clients').get().n), 2);
    } finally {
      db.close();
    }
  });

  it('两个并发调用 → 恰一个 completed=true，另一个 completed=false；最终行数 = 单批数量', async () => {
    const { db, adb } = makeDb();
    try {
      const [r1, r2] = await Promise.all([
        createApiClientsAtomic(adb, CLIENTS),
        createApiClientsAtomic(adb, [{ name: 'other', scopes: ['read'] }]),
      ]);
      const completed = [r1, r2].filter((r) => r.completed);
      const rejected = [r1, r2].filter((r) => !r.completed);
      assert.equal(completed.length, 1, '并发只能有一个 completed=true');
      assert.equal(rejected.length, 1, '另一个必须 completed=false');
      assert.deepEqual(rejected[0].clients, [], '未成功者不得返回任何 token');
      assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM api_clients').get().n), 2, '最终客户端数 = 单批数量');
      assert.deepEqual((await listApiClients(adb)).map((c) => c.name), ['web', 'agent']);
    } finally {
      db.close();
    }
  });

  it('requireEmpty=false：显式允许追加，整批提交；仍保持原子', async () => {
    const { db, adb } = makeDb();
    try {
      await createApiClientsAtomic(adb, [{ name: 'web', scopes: ['read'] }]);
      const appended = await createApiClientsAtomic(adb, [{ name: 'agent', scopes: ['reminders'] }], { requireEmpty: false });
      assert.equal(appended.completed, true);
      assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM api_clients').get().n), 2);
    } finally {
      db.close();
    }
  });
});
