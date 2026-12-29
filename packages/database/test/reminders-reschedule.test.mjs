// 改期后未处理提醒的 due_at 重算：只动 pending/failed，按阶段偏移重算
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { rescheduleEventOccurrences } from '../src/repositories/reminders.ts';

describe('rescheduleEventOccurrences', () => {
  it('结束前 1d / 6h、开始前 24h 按新基准重算；claimed 不在查询范围', async () => {
    const updates = [];
    let selectSql = '';
    const conn = {
      query: async (sql, params) => {
        if (sql.startsWith('SELECT id, stage_key')) {
          selectSql = sql;
          return [[
            { id: 1, stage_key: 'evt:end:1d' },
            { id: 2, stage_key: 'evt:end:6h' },
            { id: 3, stage_key: 'evt:start:24h' },
          ], []];
        }
        if (sql.startsWith('UPDATE reminder_occurrences SET due_at')) {
          updates.push({ id: params[2], due: params[0].getTime() });
          return [{ affectedRows: 1 }, []];
        }
        throw new Error('unexpected SQL: ' + sql);
      },
    };
    const starts = Date.parse('2026-12-01T02:00:00Z');
    const ends = Date.parse('2026-12-10T11:59:00Z');
    const n = await rescheduleEventOccurrences(conn, 42, { startsAt: starts, endsAt: ends, startsConfidence: 'exact', endsConfidence: 'exact' }, Date.parse('2026-11-24T00:00:00Z'));
    assert.equal(n, 3);
    assert.match(selectSql, /status IN \('pending','failed'\)/);
    assert.deepEqual(updates, [
      { id: 1, due: ends - 1440 * 60_000 },
      { id: 2, due: ends - 360 * 60_000 },
      { id: 3, due: starts - 1440 * 60_000 },
    ]);
  });

  it('开始时间降为 inferred → 待处理开始提醒落 skipped，不再改 due', async () => {
    let expectSkip = null;
    const conn = { query: async (sql, params) => {
      if (sql.startsWith('SELECT')) return [[{ id: 4, stage_key: 'evt:start:24h', status: 'pending', last_error: null }], []];
      if (sql.startsWith('UPDATE reminder_occurrences SET status=\'skipped\'')) { expectSkip = params; return [{ affectedRows: 1 }, []]; }
      if (sql.startsWith('UPDATE reminder_occurrences SET due_at')) throw new Error('must not update due');
      throw new Error('unexpected');
    } };
    const n = await rescheduleEventOccurrences(conn, 4, { startsAt: 2000, endsAt: null, startsConfidence: 'inferred', endsConfidence: 'unknown' }, 0);
    assert.equal(n, 1);
    assert.equal(expectSkip[0], 'start_confidence_not_exact');
  });

  it('对应时间为空时跳过（不改旧 due）', async () => {
    let updates = 0;
    const conn = { query: async (sql) => {
      if (sql.startsWith('SELECT')) return [[{ id: 1, stage_key: 'evt:start:1d' }], []];
      if (sql.startsWith('UPDATE')) { updates += 1; return [{ affectedRows: 1 }, []]; }
      throw new Error('unexpected');
    } };
    assert.equal(await rescheduleEventOccurrences(conn, 1, { startsAt: null, endsAt: 1000, startsConfidence: 'unknown', endsConfidence: 'exact' }, 0), 0);
    assert.equal(updates, 0);
  });
});
