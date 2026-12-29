// 服务端启动入口的待办读接线：includeNeedsReview 必须同时进入列表与计数 SQL。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { todoReadDeps } from '../src/todo-read.ts';

describe('todoReadDeps', () => {
  it('includeNeedsReview=false 同时传给 listTodos 和 countTodos', async () => {
    const calls = [];
    const conn = {
      query: async (sql, params) => {
        calls.push({ sql, params });
        if (/COUNT\(\*\)/.test(sql)) return [[{ n: 1 }], []];
        return [[], []];
      },
    };
    const deps = todoReadDeps(conn);
    await deps.listTodos({ userId: 'me', includeNeedsReview: false, limit: 10 });
    await deps.countTodos({ userId: 'me', includeNeedsReview: false });
    assert.equal(calls.length, 2);
    for (const call of calls) assert.match(call.sql, /e\.needs_review = 0/);
  });

  it('未指定时不过滤，保持 API 兼容', async () => {
    const calls = [];
    const conn = { query: async (sql, params) => { calls.push({ sql, params }); return [[{ n: 0 }], []]; } };
    const deps = todoReadDeps(conn);
    await deps.listTodos({ userId: 'me', limit: 10 });
    await deps.countTodos({ userId: 'me' });
    for (const call of calls) assert.doesNotMatch(call.sql, /needs_review = 0/);
  });
});
