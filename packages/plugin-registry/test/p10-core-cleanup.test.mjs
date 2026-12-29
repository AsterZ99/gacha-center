// P10 核心清理验收：旧 first-party / game-plugins / compat 实现与核心 public 重复素材已删除，
// 生产仍由 createOfficialRegistry + 50 个官方插件包驱动。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const REG_SRC = join(REPO_ROOT, 'packages', 'plugin-registry', 'src');
const read = (rel) => readFileSync(join(REPO_ROOT, rel), 'utf8');

describe('P10 核心清理：旧实现与重复素材已删除', () => {
  it('旧源码 / 素材目录不存在', () => {
    for (const rel of [
      'packages/plugin-registry/src/first-party',
      'packages/plugin-registry/src/game-plugins.ts',
      'packages/plugin-registry/src/compat.ts',
      'apps/web/public/game-icons',
      'apps/web/public/game-themes',
    ]) {
      assert.equal(existsSync(join(REPO_ROOT, rel)), false, `应已删除：${rel}`);
    }
  });

  it('plugin-registry/src/index.ts 不再导出 first-party / game-plugins / compat 旧实现', () => {
    const index = readFileSync(join(REG_SRC, 'index.ts'), 'utf8');
    assert.doesNotMatch(index, /first-party/);
    assert.doesNotMatch(index, /game-plugins/);
    assert.doesNotMatch(index, /compat\.ts/);
    assert.doesNotMatch(index, /createFirstPartyRegistry|createCoreCompatPlugin|createCoreGamePlugins|pluginFromEntries/);
    // 生产仍用的模块仍导出。
    for (const mod of ['./official-registry.ts', './collector-refs.ts', './collection-runtime.ts', './sdk-collectors.ts', './recurring-rules.ts']) {
      assert.match(index, new RegExp(mod.replace(/[.]/g, '\\.')), `index.ts 应仍导出 ${mod}`);
    }
  });

  it('生产 plugin-runtime.ts 走 createOfficialRegistry + buildPluginRuntime，不含旧入口', () => {
    const runtime = read('apps/server/src/plugin-runtime.ts');
    assert.match(runtime, /createOfficialRegistry/);
    assert.match(runtime, /export async function buildPluginRuntime/);
    assert.doesNotMatch(runtime, /createFirstPartyRegistry/);
    assert.doesNotMatch(runtime, /game-plugins/);
    assert.doesNotMatch(runtime, /first-party/);
    assert.doesNotMatch(runtime, /createCoreGamePlugins/);
    // 生产入口 index.ts / sync-once 通过 buildPluginRuntime 装配。
    assert.match(read('apps/server/src/index.ts'), /buildPluginRuntime/);
    assert.match(read('scripts/sync-once.ts'), /buildPluginRuntime/);
  });

  it('collection-runtime 默认工厂只剩 core，不再内置 bstar/hl/wuwa 适配实现', () => {
    const source = read('packages/plugin-registry/src/collection-runtime.ts');
    assert.doesNotMatch(source, /createBstarProvider/);
    assert.doesNotMatch(source, /createWuwaEventOverride/);
    assert.doesNotMatch(source, /createHlGachaOverride/);
    const match = source.match(/export const DEFAULT_COLLECTOR_FACTORIES[\s\S]*?\n\};/);
    assert.ok(match, '应能定位 DEFAULT_COLLECTOR_FACTORIES 声明');
    assert.match(match[0], /CORE_COLLECTOR_REF/);
    assert.doesNotMatch(match[0], /custom-bstar|wuwa-event-override|hl-gacha-override/);
  });

  it('collector-refs.ts 保留生产采集器 ref 常量', () => {
    const refs = read('packages/plugin-registry/src/collector-refs.ts');
    for (const ref of ['CORE_COLLECTOR_REF', 'BSTAR_COLLECTOR_REF', 'WUWA_EVENT_COLLECTOR_REF', 'HL_GACHA_COLLECTOR_REF']) {
      assert.match(refs, new RegExp(ref), `应保留 ${ref}`);
    }
  });
});
