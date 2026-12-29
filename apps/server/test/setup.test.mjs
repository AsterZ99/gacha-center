// 首次设置服务 + 路由（真实 SQLite 临时库 + 临时 DATA_DIR；不连 MariaDB）。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAppBackend } from '@gacha-center/database';
import { setupCompleteResponseSchema, setupStatusResponseSchema } from '@gacha-center/shared';
import { SetupError, createSetupService } from '../src/setup.ts';
import { createApp } from '../src/app.ts';

async function tempDir() {
  return mkdtemp(join(tmpdir(), 'gc-setup-'));
}

async function openBackend(dir) {
  return openAppBackend({ DATA_DIR: dir, SQLITE_PATH: join(dir, 'gacha.sqlite') });
}

describe('首次设置：env 口令', () => {
  it('status/错口令/成功/二次调用/令牌可鉴权', async () => {
    const dir = await tempDir();
    const backend = await openBackend(dir);
    const SETUP_TOKEN = 'setup-token-1234567890';
    const app = createApp({ setup: createSetupService({ dataDir: dir, backend, env: { GC_SETUP_TOKEN: SETUP_TOKEN }, log: () => {} }) });
    try {
      // 初始：需要设置，口令就绪
      let res = await app.inject({ method: 'GET', url: '/api/v1/setup/status' });
      assert.equal(res.statusCode, 200);
      const status = setupStatusResponseSchema.parse(res.json());
      assert.equal(status.needsSetup, true);
      assert.equal(status.setupTokenReady, true);

      // 校验失败 → 400
      res = await app.inject({ method: 'POST', url: '/api/v1/setup/complete', payload: { setupToken: SETUP_TOKEN, clients: [] } });
      assert.equal(res.statusCode, 400);

      // 错口令 → 403 invalid_setup_token
      res = await app.inject({
        method: 'POST', url: '/api/v1/setup/complete',
        payload: { setupToken: 'wrong-token-000', clients: [{ name: 'web', scopes: ['read'] }] },
      });
      assert.equal(res.statusCode, 403);
      assert.equal(res.json().error, 'invalid_setup_token');

      // 成功：创建 2 个客户端，scopes 去重，返回明文 token
      res = await app.inject({
        method: 'POST', url: '/api/v1/setup/complete',
        payload: {
          setupToken: SETUP_TOKEN,
          clients: [
            { name: 'web', scopes: ['read', 'write', 'read'] },
            { name: 'agent', scopes: ['reminders'] },
          ],
        },
      });
      assert.equal(res.statusCode, 200);
      const body = setupCompleteResponseSchema.parse(res.json());
      assert.equal(body.completed, true);
      assert.equal(body.clients.length, 2);
      assert.deepEqual(body.clients[0].scopes, ['read', 'write'], 'scopes 去重');
      assert.equal(typeof body.clients[0].id, 'string');
      assert.ok(body.clients[0].token.length > 0);
      assert.ok(existsSync(join(dir, '.setup-complete')), '完成标记应写入');

      // 二次调用 → 409
      res = await app.inject({
        method: 'POST', url: '/api/v1/setup/complete',
        payload: { setupToken: SETUP_TOKEN, clients: [{ name: 'x', scopes: ['read'] }] },
      });
      assert.equal(res.statusCode, 409);
      assert.equal(res.json().error, 'setup_already_completed');

      // 完成后 status.needsSetup=false
      res = await app.inject({ method: 'GET', url: '/api/v1/setup/status' });
      assert.equal(setupStatusResponseSchema.parse(res.json()).needsSetup, false);

      // 返回的明文 token 能通过 findApiClientByTokenHash（= authVerify 的底层）
      const found = await backend.auth.findApiClientByTokenHash(backend.auth.hashToken(body.clients[0].token));
      assert.ok(found, 'token 应能查到客户端');
      assert.deepEqual(found.scopes, ['read', 'write']);
      assert.equal(await backend.auth.countApiClients(), 2);
    } finally {
      await app.close();
      await backend.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('首次设置：无 env 时自动生成一次性口令文件', () => {
  it('生成 mode 0600 的 setup-token，日志含口令；完成后删除该文件', async () => {
    const dir = await tempDir();
    const backend = await openBackend(dir);
    const logs = [];
    const app = createApp({ setup: createSetupService({ dataDir: dir, backend, env: {}, log: (m) => logs.push(m) }) });
    try {
      const res = await app.inject({ method: 'GET', url: '/api/v1/setup/status' });
      assert.equal(res.statusCode, 200);
      const status = setupStatusResponseSchema.parse(res.json());
      assert.equal(status.needsSetup, true);
      assert.equal(status.setupTokenReady, true);

      const tokenPath = join(dir, 'setup-token');
      assert.ok(existsSync(tokenPath), '应生成 setup-token 文件');
      const mode = statSync(tokenPath).mode & 0o777;
      assert.equal(mode, 0o600, 'setup-token 权限应为 0600');
      const token = (await readFile(tokenPath, 'utf8')).trim();
      assert.ok(token.length >= 8);
      assert.ok(logs.some((line) => line.includes(token)), '日志应打印一次性口令');

      const done = await app.inject({
        method: 'POST', url: '/api/v1/setup/complete',
        payload: { setupToken: token, clients: [{ name: 'web', scopes: ['read'] }] },
      });
      assert.equal(done.statusCode, 200);
      assert.ok(!existsSync(tokenPath), '完成后应删除 setup-token 文件');
      assert.ok(existsSync(join(dir, '.setup-complete')));
    } finally {
      await app.close();
      await backend.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('首次设置：并发与失败（问题 3）', () => {
  it('两个并发 complete → 恰一个成功返回令牌、另一个 409；最终客户端数 = 单批数量', async () => {
    const dir = await tempDir();
    const backend = await openBackend(dir);
    const SETUP_TOKEN = 'setup-token-1234567890';
    const app = createApp({ setup: createSetupService({ dataDir: dir, backend, env: { GC_SETUP_TOKEN: SETUP_TOKEN }, log: () => {} }) });
    try {
      const payload = (name, scopes) => ({
        setupToken: SETUP_TOKEN,
        clients: [{ name, scopes }, { name: `${name}-2`, scopes: ['reminders'] }],
      });
      const [resA, resB] = await Promise.all([
        app.inject({ method: 'POST', url: '/api/v1/setup/complete', payload: payload('web', ['read', 'write']) }),
        app.inject({ method: 'POST', url: '/api/v1/setup/complete', payload: payload('agent', ['read']) }),
      ]);
      const statuses = [resA.statusCode, resB.statusCode].sort();
      assert.deepEqual(statuses, [200, 409], `并发完成应一成一败，实际 ${statuses}`);
      const ok = resA.statusCode === 200 ? resA : resB;
      const conflict = resA.statusCode === 409 ? resA : resB;
      assert.equal(conflict.json().error, 'setup_already_completed');
      const body = setupCompleteResponseSchema.parse(ok.json());
      assert.equal(body.completed, true);
      assert.equal(body.clients.length, 2);
      // 最终客户端数 = 单批数量（不重复签发）
      assert.equal(await backend.auth.countApiClients(), 2, '并发只允许一批客户端入库');
      assert.ok(existsSync(join(dir, '.setup-complete')), '完成后应写标记');
      // 成功者返回的 token 全部可用；失败者没有返回 token（只拿到 409）
      for (const c of body.clients) {
        assert.ok(await backend.auth.findApiClientByTokenHash(backend.auth.hashToken(c.token)), '成功批次 token 可查');
      }
      // 之后再次调用 → 409
      const after = await app.inject({ method: 'POST', url: '/api/v1/setup/complete', payload: payload('x', ['read']) });
      assert.equal(after.statusCode, 409);
    } finally {
      await app.close();
      await backend.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('并发 complete 的另一个入口（服务层）：一个 resolve、一个 SetupError 409，且仅一批落库', async () => {
    const dir = await tempDir();
    const backend = await openBackend(dir);
    const SETUP_TOKEN = 'setup-token-1234567890';
    const service = createSetupService({ dataDir: dir, backend, env: { GC_SETUP_TOKEN: SETUP_TOKEN }, log: () => {} });
    try {
      const results = await Promise.allSettled([
        service.complete({ setupToken: SETUP_TOKEN, clients: [{ name: 'web', scopes: ['read'] }] }),
        service.complete({ setupToken: SETUP_TOKEN, clients: [{ name: 'agent', scopes: ['read'] }] }),
      ]);
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      assert.equal(fulfilled.length, 1, '应恰有一个成功');
      assert.equal(rejected.length, 1, '另一个应 409');
      const err = rejected[0].reason;
      assert.ok(err instanceof SetupError && err.statusCode === 409 && err.code === 'setup_already_completed');
      assert.equal(await backend.auth.countApiClients(), 1, '只落一批（1 个）客户端');
      assert.ok(existsSync(join(dir, '.setup-complete')));
      assert.ok(!existsSync(join(dir, 'setup-token')), '完成后一次性口令文件应删除（env 口令场景本不存在）');
    } finally {
      await backend.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('后端批量写入失败（真实 SQLite 原子批量中途唯一键冲突）→ 回滚 0 行、不写 .setup-complete；重试成功', async () => {
    const dir = await tempDir();
    const backend = await openBackend(dir);
    const SETUP_TOKEN = 'setup-token-1234567890';
    try {
      // 真实失败：SQLite 原子批量里两条客户端使用相同 token → 第二条 INSERT 触发 uq_client_token
      // 唯一键冲突 → 整批 ROLLBACK（0 行）。用真实内存 SQLite 复现该数据库失败并验证服务侧重试语义。
      const { openSqlite, migrateUpSqlite, toAsyncDatabase, createApiClientsAtomic } =
        await import('../../../packages/database/src/sqlite/index.ts');
      const mem = openSqlite(':memory:');
      migrateUpSqlite(mem);
      const memAdb = toAsyncDatabase(mem);
      try {
        await assert.rejects(
          () => createApiClientsAtomic(memAdb, [
            { name: 'web', scopes: ['read'] },
            { name: 'agent', scopes: ['read'], token: 'dup-token' },
            { name: 'ops', scopes: ['read'], token: 'dup-token' },
          ]),
          /UNIQUE constraint failed/i,
        );
        assert.equal(Number(mem.prepare('SELECT COUNT(*) AS n FROM api_clients').get().n), 0, '失败批次 0 行');
      } finally {
        mem.close();
      }

      // 服务层注入一次后端写入失败（第 1 次抛错，第 2 次调用真实后端）：失败不得写标记 / 不得留下客户端；
      // 重试成功并返回令牌。
      let attempts = 0;
      const flaky = {
        ...backend,
        auth: {
          ...backend.auth,
          createSetupClients: async (clients) => {
            attempts += 1;
            if (attempts === 1) throw new Error('simulated backend write failure');
            return backend.auth.createSetupClients(clients);
          },
        },
      };
      const service = createSetupService({ dataDir: dir, backend: flaky, env: { GC_SETUP_TOKEN: SETUP_TOKEN }, log: () => {} });
      await assert.rejects(
        () => service.complete({ setupToken: SETUP_TOKEN, clients: [{ name: 'web', scopes: ['read'] }] }),
        /simulated backend write failure/,
      );
      assert.equal(attempts, 1);
      assert.equal(await backend.auth.countApiClients(), 0, '失败不落任何客户端');
      assert.equal(existsSync(join(dir, '.setup-complete')), false, '失败不写完成标记');

      const retry = await service.complete({ setupToken: SETUP_TOKEN, clients: [{ name: 'web', scopes: ['read'] }] });
      assert.equal(retry.completed, true);
      assert.equal(retry.clients.length, 1);
      assert.equal(await backend.auth.countApiClients(), 1, '重试成功落 1 条');
      assert.ok(existsSync(join(dir, '.setup-complete')), '重试成功后写标记');
    } finally {
      await backend.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

});

describe('首次设置：提交后的文件操作失败只告警（复审）', () => {
  it('写 .setup-complete 失败（该路径是目录）：仍返回已签发明文 token，入口仍关闭（数据库已有客户端）', async () => {
    const dir = await tempDir();
    const backend = await openBackend(dir);
    // 预置同名目录：writeFile 必然 EISDIR 失败，与测试进程是否 root 无关（CI 中稳定）。
    await mkdir(join(dir, '.setup-complete'));
    const SETUP_TOKEN = 'setup-token-1234567890';
    const logs = [];
    const service = createSetupService({ dataDir: dir, backend, env: { GC_SETUP_TOKEN: SETUP_TOKEN }, log: (m) => logs.push(m) });
    try {
      const out = await service.complete({ setupToken: SETUP_TOKEN, clients: [{ name: 'web', scopes: ['read', 'write'] }] });
      assert.equal(out.completed, true, '写标记失败不得让已提交的首次设置报错');
      assert.equal(out.clients.length, 1);
      assert.ok(out.clients[0].token.length > 0, '仍应返回已签发的明文 token');
      assert.ok(await backend.auth.findApiClientByTokenHash(backend.auth.hashToken(out.clients[0].token)), '返回的 token 可鉴权');
      assert.equal(statSync(join(dir, '.setup-complete')).isDirectory(), true, '标记路径仍是目录（验证注入生效）');
      assert.equal(logs.some((l) => l.includes('警告') && l.includes('完成标记')), true, '应有告警日志');
      // 数据库里已有客户端 → 入口已关闭（needsSetup=false），再次 complete → 409（不会重复签发）
      assert.equal((await service.status()).needsSetup, false);
      await assert.rejects(
        () => service.complete({ setupToken: SETUP_TOKEN, clients: [{ name: 'x', scopes: ['read'] }] }),
        (e) => e instanceof SetupError && e.statusCode === 409,
      );
      assert.equal(await backend.auth.countApiClients(), 1);
    } finally {
      await backend.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('删一次性口令文件失败（setup-token 是目录）：只告警，仍返回 token', async () => {
    const dir = await tempDir();
    const backend = await openBackend(dir);
    const SETUP_TOKEN = 'setup-token-1234567890';
    const logs = [];
    await mkdir(join(dir, 'setup-token')); // 用目录占位，rm(force) 会 EISDIR 失败
    const service = createSetupService({ dataDir: dir, backend, env: { GC_SETUP_TOKEN: SETUP_TOKEN }, log: (m) => logs.push(m) });
    try {
      const out = await service.complete({ setupToken: SETUP_TOKEN, clients: [{ name: 'web', scopes: ['read'] }] });
      assert.equal(out.completed, true);
      assert.ok(out.clients[0].token.length > 0);
      assert.equal(logs.some((l) => l.includes('警告') && l.includes('一次性口令文件')), true, '应有清理失败告警');
    } finally {
      await backend.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('首次设置：并发 status 只生成一个一次性口令（复审）', () => {
  it('8 个并发 status：只创建一个口令文件、只打印一次，完整流程可用', async () => {
    const dir = await tempDir();
    const backend = await openBackend(dir);
    const logs = [];
    const service = createSetupService({ dataDir: dir, backend, env: {}, log: (m) => logs.push(m) });
    try {
      const list = await Promise.all(Array.from({ length: 8 }, () => service.status()));
      for (const s of list) {
        assert.equal(s.needsSetup, true);
        assert.equal(s.setupTokenReady, true);
      }
      const created = logs.filter((l) => l.includes('已生成一次性设置口令'));
      assert.equal(created.length, 1, `并发 status 只能打印一次口令，实际 ${created.length}`);
      const token = (await readFile(join(dir, 'setup-token'), 'utf8')).trim();
      assert.ok(token.length >= 8);
      assert.ok(created[0].includes(token), '打印口令应与磁盘一致');
      // 文件里只有这一个口令（不同请求不得互相覆盖）
      const done = await service.complete({ setupToken: token, clients: [{ name: 'web', scopes: ['read'] }] });
      assert.equal(done.completed, true);
    } finally {
      await backend.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('首次设置：遗留空口令文件可自愈（复审）', () => {
  it('预置空 setup-token：status 原子发布完整口令、只打印一次，complete 可用', async () => {
    const dir = await tempDir();
    const backend = await openBackend(dir);
    await writeFile(join(dir, 'setup-token'), '', 'utf8'); // 模拟旧版本「创建后未写完即退出」留下的空文件
    const logs = [];
    const service = createSetupService({ dataDir: dir, backend, env: {}, log: (m) => logs.push(m) });
    try {
      const s = await service.status();
      assert.equal(s.needsSetup, true);
      assert.equal(s.setupTokenReady, true, '空口令文件不应让首次设置无法继续');
      const token = (await readFile(join(dir, 'setup-token'), 'utf8')).trim();
      assert.ok(token.length >= 8, '空/损坏文件应被完整口令替换');
      assert.equal(logs.filter((l) => l.includes('已生成一次性设置口令')).length, 1);
      assert.ok(logs.some((l) => l.includes(token)), '打印口令应与磁盘一致');
      const done = await service.complete({ setupToken: token, clients: [{ name: 'web', scopes: ['read'] }] });
      assert.equal(done.completed, true);
    } finally {
      await backend.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
