// 手动 sync 入口的接线回归：必须走统一插件采集执行入口（plugin-registry runtime），
// 不再直接组装 buildCatalog / bstar provider / record overrides。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

describe('scripts/sync-once wiring', () => {
  it('通过生产 buildPluginRuntime 装配目录与采集器（P9 外部插件包）', () => {
    const source = readFileSync(new URL('../sync-once.ts', import.meta.url), 'utf8');
    assert.match(source, /import \{[^}]*buildPluginRuntime[^}]*\} from '@gacha-center\/server\/plugin-runtime'/s);
    assert.match(source, /buildPluginRuntime\(\{ engine, now, transport \}\)/);
    assert.match(source, /process\.argv\.includes\('--check'\)/);
    assert.match(source, /runtime\.catalog/);
    assert.match(source, /entries: catalog/);
    assert.match(source, /customEntries: runtime\.customEntries/);
    assert.match(source, /recordOverrides: runtime\.recordOverrides/);
    assert.doesNotMatch(source, /buildCatalog/);
    assert.doesNotMatch(source, /createBstarProvider/);
    assert.doesNotMatch(source, /createSyncRecordOverrides/);
  });
});
