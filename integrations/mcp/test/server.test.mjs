// MCP 薄壳：initialize / tools.list / 读工具 / 候选提交 / 错误处理
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import http from 'node:http';
import { once } from 'node:events';

async function startApi(options = {}) {
  const calls = [];
  const sourceItems = options.sourceItems ?? [
    { sourceId: 's1', sourceKey: 'hsr:gacha', gameServerId: 'hsr', side: 'gacha', inSyncScope: true, lastStatus: 'down' },
    { sourceId: 's2', sourceKey: 'community-wiki', gameServerId: 'hsr', side: 'event', inSyncScope: false, lastStatus: 'down' },
  ];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
      calls.push({ method: req.method, url: req.url, body });
      res.setHeader('Content-Type', 'application/json');
      if (req.url.startsWith('/api/v1/events') && req.url.includes('from=bad')) {
        res.statusCode = 400; res.end(JSON.stringify({ error: 'validation_failed', message: '查询参数不合法', details: [{ path: ['from'], message: 'Invalid RFC3339', actual: 'bad' }, { path: ['from'], message: '/(?:\\d{4})-(?:\\d{2})/' }] }));
      } else if (req.url === '/health/detailed') {
        res.end(JSON.stringify({ generatedAt: '2026-11-24T08:00:00+08:00', sync: { lastRunAt: '2026-11-24T07:00:00+08:00', lastStatus: 'ok', lastOkAt: '2026-11-24T07:00:00+08:00', scheduler: { enabled: true, intervalMinutes: 20, startedAt: '2026-11-24T07:00:00+08:00', lastTickAt: '2026-11-24T08:00:00+08:00', syncing: false, syncStartedAt: null } }, counts: { events: 1, pendingReminders: 2 } }));
      } else if (req.url === '/api/v1/ops/sync-status') {
        res.end(JSON.stringify({ generatedAt: '2026-11-24T08:00:00+08:00', items: sourceItems }));
      } else if (req.url.startsWith('/api/v1/events')) res.end(JSON.stringify({ generatedAt: '2026-11-24T08:00:00+08:00', total: 2, hasMore: true, items: [{ id: 1, title: '卡池' + 'x'.repeat(5000), startsAt: null, endsAt: '2026-11-30T00:00:00+08:00', status: 'active', effectiveStatus: 'active', source: { label: '官方', url: 'https://example.com', trust: 'official' }, rawTimeText: '原文', progress: null }] }));
      else if (req.url.startsWith('/api/v1/reminders/upcoming')) res.end(JSON.stringify({ generatedAt: '2026-11-24T08:00:00+08:00', windowHours: 168, items: [] }));
      else if (req.url.startsWith('/api/v1/event-candidates') && req.method === 'POST') { res.statusCode = 201; res.end(JSON.stringify({ id: 1, status: 'pending' })); }
      else res.end(JSON.stringify({ items: [] }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, calls, port: server.address().port };
}

async function mcp(port, requests, extraEnv = {}) {
  const child = spawn(process.execPath, ['integrations/mcp/gacha-center-mcp.mjs'], {
    env: { ...process.env, GACHA_API_BASE: `http://127.0.0.1:${port}`, GACHA_TOKEN: ['test','token'].join('-'), ...extraEnv },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const lines = [];
  child.stdout.setEncoding('utf8');
  let buf = '';
  child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
  for (const r of requests) child.stdin.write(`${JSON.stringify(r)}\n`);
  await new Promise((resolve, reject) => { const t = setTimeout(resolve, 2000); child.on('close', () => { clearTimeout(t); resolve(); }); child.stdin.end(); });
  return { lines, stderr: child.stderr.read() ?? '' };
}

describe('gacha-center MCP', () => {
  it('initialize + tools/list 暴露读工具与候选提交', async () => {
    const { server, port } = await startApi();
    const { lines } = await mcp(port, [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }, { jsonrpc: '2.0', id: 2, method: 'tools/list' }]);
    server.close();
    assert.equal(lines[0].result.serverInfo.name, 'gacha-center');
    const names = lines.find((l) => l.id === 2).result.tools.map((t) => t.name);
    for (const n of ['list_upcoming_events', 'list_upcoming_reminders', 'list_subscriptions', 'list_todos', 'get_sync_health', 'list_source_alerts', 'list_games', 'list_event_candidates', 'submit_event_candidate']) assert.ok(names.includes(n), n);
    const eventsTool = lines.find((l) => l.id === 2).result.tools.find((t) => t.name === 'list_upcoming_events');
    assert.match(eventsTool.inputSchema.properties.from.description, /\+08:00|时区偏移/);
    assert.match(eventsTool.description, /total\/hasMore/);
    assert.equal(eventsTool.inputSchema.properties.limit.default, 30);
    const remindersTool = lines.find((l) => l.id === 2).result.tools.find((t) => t.name === 'list_upcoming_reminders');
    assert.equal(remindersTool.inputSchema.properties.limit.default, 20);
    const healthTool = lines.find((l) => l.id === 2).result.tools.find((t) => t.name === 'get_sync_health');
    assert.equal(healthTool.inputSchema.properties.includeItems.default, false);
    const candidateTool = lines.find((l) => l.id === 2).result.tools.find((t) => t.name === 'submit_event_candidate');
    assert.match(candidateTool.inputSchema.properties.startsConfidence.description, /exact|inferred/);
  });

  it('get_sync_health schema 预算随 GACHA_MCP_MAX_BYTES 变化', async () => {
    const { server, port } = await startApi();
    const { lines } = await mcp(port, [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }], { GACHA_MCP_MAX_BYTES: '10000' });
    server.close();
    const tool = lines[0].result.tools.find((t) => t.name === 'get_sync_health');
    assert.equal(tool.inputSchema.properties.maxBytes.maximum, 10000);
    assert.equal(tool.inputSchema.properties.maxBytes.default, 10000);
  });

  it('health 明细默认 inScope 优先：116 条夹具首屏包含全部 13 个范围内来源', async () => {
    const out = Array.from({ length: 103 }, (_, i) => ({
      sourceId: `out-${i}`, sourceKey: `old:${i}:event`, gameServerId: 'old', side: 'event',
      inSyncScope: false, lastStatus: 'down', padding: 'x'.repeat(2000),
    }));
    const inside = Array.from({ length: 13 }, (_, i) => ({
      sourceId: `in-${i}`, sourceKey: `live:${i}:gacha`, gameServerId: 'live', side: 'gacha',
      inSyncScope: true, lastStatus: 'ok',
    }));
    const { server, port } = await startApi({ sourceItems: [...out, ...inside] });
    const cursorSecret = 'test-cursor-secret';
    try {
      const { lines } = await mcp(port, [{
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'get_sync_health', arguments: { includeItems: true } },
      }]);
      const body = JSON.parse(lines[0].result.content[0].text);
      const first = body.items.slice(0, 13);
      assert.equal(first.every((i) => i.inSyncScope === true), true);
      assert.equal(body.items.filter((i) => i.inSyncScope === true).length, 13);

      // 模拟部署前 scope=all 的旧游标（指纹只有 {scope:'all'}），必须明确拒绝。
      // 显式给子进程注入同一测试密钥，避免依赖宿主是否配置 GACHA_MCP_CURSOR_SECRET。
      const oldFingerprint = createHash('sha256').update('{"scope":"all"}').digest('base64url');
      const oldBody = Buffer.from(JSON.stringify({ v: 1, tool: 'sync_health', offset: 0, f: oldFingerprint }), 'utf8').toString('base64url');
      const oldSig = createHmac('sha256', cursorSecret).update(oldBody).digest('base64url');
      const oldCursor = `${oldBody}.${oldSig}`;
      const old = await mcp(port, [{
        jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: { name: 'get_sync_health', arguments: { includeItems: true, scope: 'all', cursor: oldCursor } },
      }], { GACHA_MCP_CURSOR_SECRET: cursorSecret });
      assert.equal(old.lines[0].result.isError, true);
      assert.match(old.lines[0].result.content[0].text, /cursor 与当前过滤条件不匹配/);
    } finally {
      server.close();
    }
  });

  it('get_sync_health 默认返回摘要，includeItems 才返回逐源明细', async () => {
    const { server, port } = await startApi();
    const { lines } = await mcp(port, [
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_sync_health', arguments: {} } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_sync_health', arguments: { includeItems: true } } },
    ]);
    server.close();
    const a = JSON.parse(lines.find((l) => l.id === 1).result.content[0].text);
    const b = JSON.parse(lines.find((l) => l.id === 2).result.content[0].text);
    assert.equal(a.items, undefined);
    assert.equal(a.sync.scheduler.enabled, true);
    assert.equal(b.sourceSummary.inScope.down, 1);
    assert.equal(b.sourceSummary.outOfScope.down, 1);
    assert.equal(b.items.length, 2);
    assert.equal(b.items.find((i) => i.sourceKey === 'community-wiki').overdue, false);
  });

  it('未声明参数明确报错；get_sync_health 明细支持 scope/maxBytes/cursor', async () => {
    const { server, port } = await startApi();
    const { lines } = await mcp(port, [
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_sync_health', arguments: { foo: 1 } } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_sync_health', arguments: { includeItems: true, scope: 'inScope', maxBytes: 4096 } } },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_games', arguments: { bogus: 1 } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_sync_health', arguments: { includeItems: true, scope: 'wrong' } } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_sync_health', arguments: { includeItems: 'false' } } },
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'get_sync_health', arguments: { maxBytes: 1, cursor: 'bad' } } },
    ]);
    server.close();
    const byId = Object.fromEntries(lines.map((l) => [l.id, l]));
    assert.equal(byId[1].result.isError, true);
    assert.match(byId[1].result.content[0].text, /get_sync_health 不支持参数 foo/);
    assert.equal(byId[2].result.isError, false);
    const detail = JSON.parse(byId[2].result.content[0].text);
    assert.equal(detail.scope, 'inScope');
    assert.equal(detail.items.length, 1);
    assert.ok(Buffer.byteLength(byId[2].result.content[0].text) <= 4096);
    assert.equal(byId[3].result.isError, true);
    assert.match(byId[3].result.content[0].text, /list_games 不支持参数 bogus/);
    assert.equal(byId[4].result.isError, true);
    assert.match(byId[4].result.content[0].text, /scope 必须是/);
    assert.equal(byId[5].result.isError, true);
    assert.match(byId[5].result.content[0].text, /includeItems 必须是布尔值/);
    assert.equal(byId[6].result.isError, true);
    assert.match(byId[6].result.content[0].text, /摘要模式不支持参数 (maxBytes, cursor|cursor, maxBytes)/);
  });

  it('list_upcoming_events 支持 kinds/ends 窗口并默认 compact', async () => {
    const { server, calls, port } = await startApi();
    const { lines } = await mcp(port, [{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_upcoming_events', arguments: { kinds: ['gacha'], endsFrom: '2026-11-25T00:00:00+08:00', endsTo: '2026-12-06T00:00:00+08:00', limit: 1 } } }]);
    server.close();
    const result = JSON.parse(lines.find((l) => l.id === 1).result.content[0].text);
    const call = calls.find((c) => c.url.startsWith('/api/v1/events'));
    assert.match(call.url, /kind=gacha/);
    assert.match(call.url, /endsFrom=/);
    assert.equal(result.items[0].source, undefined);
    assert.equal(result.items[0].rawTimeText, undefined);
    assert.equal(result.items[0].status, undefined);
    assert.equal(result.items[0].effectiveStatus, 'active');
    assert.equal(result.items[0].sourceLabel, '官方');
  });

  it('cursor 绑定工具与筛选：同条件可续读，改筛选/跨工具/篡改都报错', async () => {
    const { server, port } = await startApi();
    try {
      const firstSession = await mcp(port, [
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_upcoming_events', arguments: { limit: 1 } } },
      ]);
      const first = JSON.parse(firstSession.lines.find((l) => l.id === 1).result.content[0].text);
      const cursor = first.nextCursor;
      assert.ok(cursor);
      const same = await mcp(port, [
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_upcoming_events', arguments: { limit: 1, cursor } } },
      ]);
      assert.equal(same.lines[0].result.isError, false);
      const [body, sig] = cursor.split('.');
      const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      payload.offset += 1;
      const tampered = `${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}.${sig}`;
      const changed = await mcp(port, [
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_upcoming_events', arguments: { limit: 1, cursor, kinds: ['event'] } } },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_todos', arguments: { cursor } } },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_upcoming_events', arguments: { limit: 1, cursor: tampered } } },
        { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_upcoming_events', arguments: { limit: 1, cursor: `${cursor}!` } } },
      ]);
      const byId = Object.fromEntries(changed.lines.map((l) => [l.id, l]));
      assert.equal(byId[1].result.isError, true);
      assert.match(byId[1].result.content[0].text, /cursor 与当前过滤条件不匹配/);
      assert.equal(byId[2].result.isError, true);
      assert.match(byId[2].result.content[0].text, /cursor 与当前工具不匹配/);
      assert.equal(byId[3].result.isError, true);
      assert.match(byId[3].result.content[0].text, /cursor 签名无效/);
      assert.equal(byId[4].result.isError, true);
      assert.match(byId[4].result.content[0].text, /cursor 非法/);
    } finally { server.close(); }
  });

  it('工具调用映射 REST 参数；候选提交 POST；未知工具 isError', async () => {
    const { server, calls, port } = await startApi();
    const { lines } = await mcp(port, [
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_upcoming_reminders', arguments: { windowHours: 24, channel: 'feishu' } } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'submit_event_candidate', arguments: { gameServerId: 'hsr', kind: 'event', title: 'x', startsAt: '2026-11-30T00:00:00+08:00', sourceUrl: 'https://example.com/a', sourceLabel: '社区', idempotencyKey: 'mcp-1' } } },
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'list_upcoming_events', arguments: { gameServerIds: ['nope'] } } },
      { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'list_upcoming_events', arguments: { kinds: [] } } },
      { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'list_upcoming_events', arguments: { gameServerIds: [] } } },
      { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'list_games', arguments: { gameServerId: 'nope' } } },
      { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'list_upcoming_events', arguments: { maxBytes: 4096 } } },
      { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'list_upcoming_events', arguments: { maxBytes: 250000.5 } } },
      { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'list_upcoming_events', arguments: { cursor: 'abc!' } } },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'no_such_tool', arguments: {} } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'list_upcoming_events', arguments: { from: 'bad' } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_todos', arguments: { statuses: ['completed'], limit: 5 } } },
    ]);
    server.close();
    const byId = Object.fromEntries(lines.map((l) => [l.id, l]));
    assert.equal(byId[1].result.isError, false);
    const reminderCall = calls.find((c) => c.url.startsWith('/api/v1/reminders/upcoming'));
    assert.ok(reminderCall, 'miss reminders call');
    assert.match(reminderCall.url, /windowHours=24/);
    assert.match(reminderCall.url, /channel=feishu/);
    const post = calls.find((c) => c.method === 'POST');
    assert.equal(post.body.idempotencyKey, undefined);
    assert.equal(post.body.gameServerId, 'hsr');
    assert.equal(byId[3].result.isError, true);
    assert.equal(byId[6].result.isError, true);
    assert.match(byId[6].result.content[0].text, /未知 gameServerId/);
    assert.match(byId[7].result.content[0].text, /kinds 不能为空数组/);
    assert.match(byId[8].result.content[0].text, /gameServerIds 不能为空数组/);
    assert.match(byId[9].result.content[0].text, /未知 gameServerId: nope/);
    assert.equal(byId[10].result.isError, true);
    assert.match(byId[10].result.content[0].text, /maxBytes/);
    assert.match(byId[11].result.content[0].text, /maxBytes 必须是/);
    assert.match(byId[12].result.content[0].text, /cursor 非法/);
    const invalid = byId[5].result.content?.[0]?.text ?? '';
    assert.match(invalid, /查询参数不合法|validation_failed/);
  });
});
