// P8 边界守卫：插件 SDK 只依赖自身类型，不 import 核心实现；样板插件只 import SDK。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const FORBIDDEN = [
  '@gacha-center/calendar-adapter',
  '@gacha-center/database',
  '@gacha-center/plugin-registry',
  '@gacha-center/server',
  'node:child_process',
  'node:fs',
];

function readAll(dir) {
  return readdirSync(join(ROOT, dir)).filter((name) => name.endsWith('.ts')).map((name) => ({
    name, text: readFileSync(join(ROOT, dir, name), 'utf8'),
  }));
}

function importSpecs(text) {
  return [...text.matchAll(/(?:from\s+|import\s*\(\s*)['"]([^'"]+)['"]/g)].map((m) => m[1]);
}

describe('P8 插件 SDK 边界', () => {
  it('SDK 自身（src）不 import 核心实现 / node:fs / child_process', () => {
    for (const { name, text } of readAll('src')) {
      for (const spec of importSpecs(text)) {
        for (const forbidden of FORBIDDEN) {
          assert.equal(spec.includes(forbidden), false, `${name} 不应 import ${forbidden}`);
        }
      }
    }
  });

  it('样板插件（examples）只 import SDK 的相对入口，不 import 核心实现', () => {
    for (const { name, text } of readAll('examples')) {
      const imports = importSpecs(text);
      assert.ok(imports.length > 0, `${name} 应有 import`);
      for (const spec of imports) {
        for (const forbidden of FORBIDDEN) {
          assert.equal(spec.includes(forbidden), false, `${name} 不应 import ${forbidden}`);
        }
        assert.ok(spec.startsWith('../src/'), `${name} 只应 import SDK：${spec}`);
      }
    }
  });

  it('plugin-sdk 无任何 dependencies（纯类型/契约层）', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    assert.deepEqual(pkg.dependencies ?? {}, {});
    assert.deepEqual(pkg.devDependencies ?? {}, {});
  });

  it('SDK 导出契约版本 + 恒等定义 helper', async () => {
    const sdk = await import('../src/index.ts');
    assert.equal(sdk.PLUGIN_CONTRACT_VERSION, 1);
    assert.equal(typeof sdk.defineSideCollector, 'function');
    assert.equal(typeof sdk.definePluginModule, 'function');
    assert.equal(sdk.CORE_COLLECTOR_REF, 'gacha-calendar-core');
  });
});
