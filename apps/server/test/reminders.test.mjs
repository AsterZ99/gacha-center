// 提醒路由测试（fastify.inject + 假仓库；不连库）
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  ackResponseSchema, dueResponseSchema, errorResponseSchema, reminderRulesResponseSchema,
} from '@gacha-center/shared';
import { createApp } from '../src/app.ts';

const NOW = Date.parse('2026-11-25T10:00:00+08:00');
const verifier = async (token) => {
  if (token === 'rem') return { clientId: 'rem', scopes: ['reminders', 'read'] };
  if (token === 'read') return { clientId: 'read', scopes: ['read'] };
  return null;
};
const headers = { authorization: 'Bearer rem' };

function makeApp(over = {}) {
  const calls = { claim: [], ack: [] };
  const app = createApp({
    now: () => NOW,
    authVerify: verifier,
    reminders: {
      listRules: async () => [{
        id: 1, kind: 'event_end', offsetsMinutes: [4320, 1440, 360], channels: ['feishu'],
        minPriority: 'normal', enabled: true, channelScope: [],
      }],
      claimDue: async (input) => {
        calls.claim.push(input);
        return [{
          id: 11, targetType: 'event', targetId: 3, stageKey: 'evt:end:1d', channel: 'feishu',
          dueAt: NOW - 60_000, priority: 'important', status: 'claimed', attempts: 1,
          claimToken: 'tok-1', claimExpiresAt: NOW + 120_000, title: '「位面分裂」即将结束',
          message: '「位面分裂」将于 2026-12-07 03:59 结束（提前 1 天）。',
        }];
      },
      ack: async (input) => {
        calls.ack.push(input);
        if (input.id === 404) return { kind: 'not_found' };
        if (input.claimToken === 'stale') return { kind: 'claim_expired', claimedUntil: NOW - 1000 };
        if (input.claimToken === 'other') return { kind: 'conflict', claimedUntil: NOW + 5000 };
        return { kind: 'ok', status: input.result, attempts: 2, sentAt: input.result === 'sent' ? NOW : null };
      },
      ...over,
    },
  });
  return { app, calls };
}

describe('GET /api/v1/reminder-rules', () => {
  it('返回规则 DTO，符合 schema；read scope 可读', async () => {
    const { app } = makeApp();
    const res = await app.inject({ method: 'GET', url: '/api/v1/reminder-rules', headers: { authorization: 'Bearer read' } });
    assert.equal(res.statusCode, 200);
    assert.equal(reminderRulesResponseSchema.parse(res.json()).items[0].kind, 'event_end');
    await app.close();
  });
});

describe('GET /api/v1/reminders/due', () => {
  it('领取：返回 claimToken + 渲染文案；channel/limit 透传；只给 reminders scope', async () => {
    const { app, calls } = makeApp();
    const res = await app.inject({ method: 'GET', url: '/api/v1/reminders/due?channel=feishu&limit=1', headers });
    assert.equal(res.statusCode, 200);
    const body = dueResponseSchema.parse(res.json());
    assert.equal(body.items.length, 1);
    assert.equal(body.items[0].claimToken, 'tok-1');
    assert.match(body.items[0].message, /结束/);
    assert.equal(calls.claim[0].channel, 'feishu');
    assert.equal(calls.claim[0].limit, 1);

    const forbidden = await app.inject({ method: 'GET', url: '/api/v1/reminders/due', headers: { authorization: 'Bearer read' } });
    assert.equal(forbidden.statusCode, 403);
    await app.close();
  });

  it('非法 limit → 400', async () => {
    const { app } = makeApp();
    const res = await app.inject({ method: 'GET', url: '/api/v1/reminders/due?limit=999', headers });
    assert.equal(res.statusCode, 400);
    errorResponseSchema.parse(res.json());
    await app.close();
  });
});

describe('POST /api/v1/reminders/:id/ack', () => {
  it('sent 必须带 providerMsgId → 否则 400（没回执不算成功）', async () => {
    const { app } = makeApp();
    const res = await app.inject({
      method: 'POST', url: '/api/v1/reminders/11/ack', headers,
      payload: { claimToken: 'tok-1', result: 'sent' },
    });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().error, 'validation_failed');
    await app.close();
  });

  it('sent + providerMsgId → 200；failed 可重试；冲突/过期/不存在分别 409/409/404', async () => {
    const { app } = makeApp();
    const ok = await app.inject({
      method: 'POST', url: '/api/v1/reminders/11/ack', headers,
      payload: { claimToken: 'tok-1', result: 'sent', providerMsgId: 'sim-msg-1' },
    });
    assert.equal(ok.statusCode, 200);
    const body = ackResponseSchema.parse(ok.json());
    assert.equal(body.status, 'sent');
    assert.match(body.sentAt, /\+08:00$/);

    const conflict = await app.inject({
      method: 'POST', url: '/api/v1/reminders/11/ack', headers,
      payload: { claimToken: 'other', result: 'sent', providerMsgId: 'x' },
    });
    assert.equal(conflict.statusCode, 409);
    assert.equal(conflict.json().error, 'claim_conflict');

    const expired = await app.inject({
      method: 'POST', url: '/api/v1/reminders/11/ack', headers,
      payload: { claimToken: 'stale', result: 'sent', providerMsgId: 'x' },
    });
    assert.equal(expired.statusCode, 409);
    assert.equal(expired.json().error, 'claim_expired');

    const missing = await app.inject({
      method: 'POST', url: '/api/v1/reminders/404/ack', headers,
      payload: { claimToken: 'tok-1', result: 'failed', error: 'boom' },
    });
    assert.equal(missing.statusCode, 404);
    await app.close();
  });
});

describe('服务端提醒接线（P2）', () => {
  const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');

  it('recurringTaskIds 传给 claimDue / upcoming / countUpcoming；materializeTask 带 reminderOffsetsMinutes', () => {
    assert.match(source, /const recurringTaskIds = recurringTasks\.map\(/);
    assert.match(source, /claimDue:.*recurringTaskIds/);
    assert.match(source, /upcoming:.*recurringTaskIds/);
    assert.match(source, /countUpcoming:.*recurringTaskIds/);
    assert.match(source, /reminderOffsetsMinutes: recurringReminderOffsets\.get\(item\.task\.id\)/);
  });
});
