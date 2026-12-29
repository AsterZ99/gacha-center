// P8：SDK 作为独立包交付 —— npm pack 后安装到仓库外目录，导入并执行真实采集器代码。
// 覆盖：产物为编译后的 JS + .d.ts；Node 在 node_modules 中加载不依赖仓库 TS 源码。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SDK_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');

describe('P8 SDK 独立包交付（仓库外安装/导入/执行）', () => {
  it('exports 指向编译产物 lib/*.js + .d.ts', () => {
    const pkg = JSON.parse(readFileSync(join(SDK_DIR, 'package.json'), 'utf8'));
    assert.equal(pkg.exports['.'].import, './lib/index.js');
    assert.equal(pkg.exports['.'].types, './lib/index.d.ts');
    for (const file of ['index.js', 'index.d.ts', 'contract.js', 'contract.d.ts', 'collector.js', 'collector.d.ts']) {
      assert.equal(existsSync(join(SDK_DIR, 'lib', file)), true, `缺少构建产物 lib/${file}`);
    }
    assert.equal(pkg.files.includes('lib'), true);
  });

  it('npm pack → 安装到仓库外独立目录 → import 并执行采集器（不触网）', () => {
    const temp = mkdtempSync(join(tmpdir(), 'gc-sdk-ext-'));
    try {
      // 1) 打包（使用仓库已提交的 lib；CI/act 环境不依赖本地 TypeScript 平台包）
      execFileSync('npm', ['pack', '--pack-destination', temp, '--ignore-scripts', '--loglevel=error'], {
        cwd: SDK_DIR, stdio: 'pipe', env: process.env,
      });
      const tgz = readdirSync(temp).find((name) => name.endsWith('.tgz'));
      assert.ok(tgz, 'npm pack 未产生 tgz');
      // 2) 在仓库外的临时项目安装该 tgz
      writeFileSync(join(temp, 'package.json'), JSON.stringify({ name: 'sdk-ext-smoke', private: true, type: 'module' }));
      execFileSync('npm', ['install', '--no-package-lock', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error', join(temp, tgz)], {
        cwd: temp, stdio: 'pipe', env: process.env,
      });
      assert.equal(existsSync(join(temp, 'node_modules', '@gacha-center', 'plugin-sdk', 'lib', 'index.js')), true);
      // 3) 独立脚本 import 包并运行一个 SDK 采集器（fake fetch / now）
      writeFileSync(join(temp, 'run.mjs'), `
import { PLUGIN_CONTRACT_VERSION, CORE_COLLECTOR_REF, defineSideCollector, definePluginModule } from '@gacha-center/plugin-sdk';
import { CORE_COLLECTOR } from '@gacha-center/plugin-sdk/collector';
const collector = defineSideCollector({
  id: 'external-event', gameServerId: 'external', side: 'event',
  collect: async ({ now }) => ({ items: [{ title: 'external-ok', startTs: now(), tz: 'Asia/Shanghai' }] }),
});
const mod = definePluginModule({
  plugin: {
    id: 'external', contractVersion: PLUGIN_CONTRACT_VERSION,
    games: [{ id: 'external', title: 'External' }],
    servers: [{ id: 'external', gameId: 'external', regionLabel: '国服', timezone: 'Asia/Shanghai' }],
    sources: [{ id: 'external:event', serverId: 'external', kind: 'official', trust: 'official', label: '官方', collector: { kind: 'custom', ref: 'external-event' } }],
  },
  collectors: [collector],
});
const result = await collector.collect({ fetch: async () => { throw new Error('no network'); }, now: () => 1700000000000 });
console.log(JSON.stringify({ version: PLUGIN_CONTRACT_VERSION, coreRef: CORE_COLLECTOR_REF, coreKind: CORE_COLLECTOR.kind, ids: mod.collectors.map((c) => c.id), title: result.items[0].title, ts: result.items[0].startTs }));
`);
      const out = execFileSync(process.execPath, ['run.mjs'], { cwd: temp, encoding: 'utf8' });
      const parsed = JSON.parse(out.trim().split('\n').pop());
      assert.deepEqual(parsed, {
        version: 1, coreRef: 'gacha-calendar-core', coreKind: 'core', ids: ['external-event'], title: 'external-ok', ts: 1700000000000,
      });
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
});
