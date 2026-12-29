// daily-digest 三态验收：有事项输出 / 成功空静默 / 关键源失败报错
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { collectDigest, DigestSourceError } from '../daily-digest.ts';

const DAY = 86_400_000;
const NOW = Date.parse('2026-11-24T00:00:00+08:00');
const iso = (ms) => new Date(ms).toISOString();

function payloads(overrides = {}) {
  return {
    events: {
      generatedAt: iso(NOW),
      items: [
        {
          id: 1, gameServerId: 'hsr', kind: 'event', title: '即将结束活动', subtitle: null, category: null,
          startsAt: iso(NOW - 2 * DAY), endsAt: iso(NOW + 2 * DAY), timezone: 'Asia/Shanghai',
          startsConfidence: 'exact', endsConfidence: 'exact', needsReview: false, status: 'active',
          remainingMinutes: 2880, rawTimeText: null, stale: false, progress: null, source: {},
        },
        {
          id: 2, gameServerId: 'hsr', kind: 'event', title: '即将开始活动', subtitle: null, category: null,
          startsAt: iso(NOW + 3 * DAY), endsAt: iso(NOW + 5 * DAY), timezone: 'Asia/Shanghai',
          startsConfidence: 'exact', endsConfidence: 'exact', needsReview: false, status: 'scheduled',
          remainingMinutes: 7200, rawTimeText: null, stale: false, progress: null, source: {},
        },
        {
          id: 3, gameServerId: 'hsr', kind: 'event', title: '窗口外活动', subtitle: null, category: null,
          startsAt: iso(NOW + 20 * DAY), endsAt: iso(NOW + 22 * DAY), timezone: 'Asia/Shanghai',
          startsConfidence: 'exact', endsConfidence: 'exact', needsReview: false, status: 'scheduled',
          remainingMinutes: 30000, rawTimeText: null, stale: false, progress: null, source: {},
        },
        {
          id: 5, gameServerId: 'hsr', kind: 'event', title: '待核对活动不应进简报', subtitle: null, category: null,
          startsAt: iso(NOW - DAY), endsAt: iso(NOW + DAY), timezone: 'Asia/Shanghai',
          startsConfidence: 'unknown', endsConfidence: 'exact', needsReview: true, status: 'active',
          remainingMinutes: 1440, rawTimeText: null, stale: false, progress: null, source: {},
        },
      ],
    },
    todos: {
      generatedAt: iso(NOW),
      items: [{
        id: 4, gameServerId: 'hsr', kind: 'event', title: '待办活动', subtitle: null, category: null,
        startsAt: iso(NOW - DAY), endsAt: iso(NOW + DAY), timezone: 'Asia/Shanghai',
        startsConfidence: 'exact', endsConfidence: 'exact', needsReview: false, status: 'active',
        remainingMinutes: 1440, rawTimeText: null, stale: false, source: {},
        progress: { status: 'in_progress', note: null },
      }],
    },
    subscriptions: {
      generatedAt: iso(NOW),
      items: [{
        id: 1, gameServerId: 'hsr', accountLabel: null, planName: '列车补给凭证', planType: 'monthly',
        startsOn: null, expiresOn: '2026-11-26', stackRule: 'stack', remindEnabled: true,
        remindDaysBefore: [7, 3, 1], channels: ['feishu'], status: 'active', daysRemaining: 2,
        nextReminderStage: null, note: null, createdAt: iso(NOW), updatedAt: iso(NOW),
      }],
    },
    alerts: {
      generatedAt: iso(NOW), threshold: 3,
      items: [{ kind: 'source_down', gameServerId: 'hsr', side: 'event', failStreak: 4, lastError: 'HTTP 503', lastCheckedAt: iso(NOW), severity: 'critical' }],
    },
    ...overrides,
  };
}

async function serve(handler) {
  const server = createServer(async (req, res) => {
    const body = await handler(req.url ?? '');
    if (body === null) { res.writeHead(500); res.end('down'); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return { server, base: `http://127.0.0.1:${port}` };
}

const opts = (base, over = {}) => ({
  base, token: 't', now: NOW, windowDays: 7, timezone: 'Asia/Shanghai', subscriptionWithinDays: 7, ...over,
});

function runCli(env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['scripts/daily-digest.ts'], {
      cwd: process.cwd(),
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('daily-digest', () => {
  after(() => { /* 每个测试自行关闭 server */ });

  it('有事项：按四类数据渲染简报', async () => {
    const data = payloads();
    const { server, base } = await serve((url) => {
      if (url.startsWith('/api/v1/events')) return data.events;
      if (url.startsWith('/api/v1/todos')) return data.todos;
      if (url.includes('/subscriptions')) return data.subscriptions;
      if (url.includes('/ops/alerts')) return data.alerts;
      return null;
    });
    try {
      const result = await collectDigest(opts(base));
      assert.equal(result.text.length > 0, true);
      assert.match(result.text, /即将结束/);
      assert.match(result.text, /即将结束活动/);
      assert.match(result.text, /即将开始活动/);
      assert.doesNotMatch(result.text, /窗口外活动/);
      assert.match(result.text, /待办活动/);
      assert.doesNotMatch(result.text, /待核对活动不应进简报/);
      assert.match(result.text, /列车补给凭证/);
      assert.match(result.text, /连续 4 轮失败/);
    } finally { server.close(); }
  });

  it('HTTP 200 但缺少 items：按来源报错，不能当作无事项静默', async () => {
    const empty = { generatedAt: iso(NOW), items: [] };
    const { server, base } = await serve((url) => {
      if (url.includes('/ops/alerts')) return { status: 'ok' };   // 契约不符
      return empty;
    });
    try {
      await assert.rejects(
        collectDigest(opts(base)),
        (e) => e instanceof DigestSourceError && e.source === 'source_alerts',
      );
      const cli = await runCli({ GACHA_API_BASE: base, GACHA_TOKEN: 't' });
      assert.equal(cli.code, 1);
      assert.equal(cli.stdout, '');
      assert.match(cli.stderr, /\[daily-digest\] source_alerts/);
    } finally { server.close(); }
  });

  it('长简报按段分配额度：紧急月卡/断源告警不被整体截断，并给出省略计数', async () => {
    const longEvents = Array.from({ length: 10 }, (_, i) => ({
      id: 100 + i, gameServerId: 'hsr', kind: 'event',
      title: `很长很长很长的即将结束活动标题第${i + 1}期·测试用·超过普通长度`, subtitle: null, category: null,
      startsAt: iso(NOW - DAY), endsAt: iso(NOW + DAY), timezone: 'Asia/Shanghai',
      startsConfidence: 'exact', endsConfidence: 'exact', needsReview: false, status: 'active',
      remainingMinutes: 1440, rawTimeText: null, stale: false, progress: null, source: {},
    }));
    const data = payloads({
      events: { generatedAt: iso(NOW), items: longEvents },
      todos: { generatedAt: iso(NOW), items: [] },
      alerts: { generatedAt: iso(NOW), threshold: 3, items: [
        { kind: 'source_down', gameServerId: 'hsr', side: 'event', failStreak: 7, lastError: 'HTTP 503 连续失败', lastCheckedAt: iso(NOW), severity: 'critical' },
      ] },
    });
    data.subscriptions.items[0].daysRemaining = 0;
    const { server, base } = await serve((url) => {
      if (url.startsWith('/api/v1/events')) return data.events;
      if (url.startsWith('/api/v1/todos')) return data.todos;
      if (url.includes('/subscriptions')) return data.subscriptions;
      if (url.includes('/ops/alerts')) return data.alerts;
      return null;
    });
    try {
      const result = await collectDigest(opts(base, { maxText: 1500 }));
      assert.ok(result.text.length <= 1500);
      assert.match(result.text, /列车补给凭证/);
      assert.match(result.text, /连续 7 轮失败/);
      assert.match(result.text, /另有 \d+ 条未展示/);
    } finally { server.close(); }
  });

  it('全部成功且无事项：静默（空文本），CLI 也静默 exit 0', async () => {
    const empty = { generatedAt: iso(NOW), items: [] };
    const { server, base } = await serve((url) => {
      if (url.includes('/ops/alerts')) return { ...empty, threshold: 3 };
      return empty;
    });
    try {
      const result = await collectDigest(opts(base));
      assert.equal(result.text, '');
      assert.deepEqual(result.sections, []);
      const cli = await runCli({ GACHA_API_BASE: base, GACHA_TOKEN: 't' });
      assert.equal(cli.code, 0);
      assert.equal(cli.stdout, '');
    } finally { server.close(); }
  });

  it('关键数据源失败：明确报错、不输出半份简报、CLI exit 1', async () => {
    const data = payloads();
    const { server, base } = await serve((url) => {
      if (url.startsWith('/api/v1/events')) return null;   // 500
      if (url.startsWith('/api/v1/todos')) return data.todos;
      if (url.includes('/subscriptions')) return data.subscriptions;
      if (url.includes('/ops/alerts')) return data.alerts;
      return null;
    });
    try {
      await assert.rejects(
        collectDigest(opts(base)),
        (e) => e instanceof DigestSourceError && e.source === 'events',
      );
      const cli = await runCli({ GACHA_API_BASE: base, GACHA_TOKEN: 't' });
      assert.equal(cli.code, 1);
      assert.equal(cli.stdout, '');
      assert.match(cli.stderr, /\[daily-digest\] events/);
    } finally { server.close(); }
  });
});
