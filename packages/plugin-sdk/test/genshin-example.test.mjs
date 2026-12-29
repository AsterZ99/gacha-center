// P8 样板：原神 —— 复用通用 core 采集器（零自定义采集代码）。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { genshinPluginModule } from '../examples/genshin-plugin.ts';
import { CORE_COLLECTOR_REF } from '../src/index.ts';

describe('P8 原神通用采集器样板', () => {
  it('manifest 是 genshin 插件，所有 source 都声明 core 通用采集器 ref', () => {
    const plugin = genshinPluginModule.plugin;
    assert.equal(plugin.id, 'genshin');
    assert.equal(plugin.servers.length, 1);
    assert.equal(plugin.servers[0].id, 'genshin');
    assert.ok(plugin.sources.length >= 1);
    assert.ok(plugin.sources.every((s) => s.collector?.kind === 'core' && s.collector.ref === CORE_COLLECTOR_REF));
  });

  it('不提供任何 collectors —— 通用采集器由核心统一执行', () => {
    assert.equal(genshinPluginModule.collectors, undefined);
    assert.equal(genshinPluginModule.plugin.collector, undefined);
  });
});
