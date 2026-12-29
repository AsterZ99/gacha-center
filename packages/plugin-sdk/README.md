# @gacha-center/plugin-sdk

P8 游戏插件 SDK：只含契约类型与采集器接口，**不依赖核心源码**，可独立安装、开发和测试。

```bash
npm install ./plugin-sdk-0.1.0-phase1.tgz
```

```ts
import {
  definePluginModule,
  defineSideCollector,
  CORE_COLLECTOR,
  PLUGIN_CONTRACT_VERSION,
  type GamePlugin,
  type SideCollectorDefinition,
} from '@gacha-center/plugin-sdk';
```

- `GamePlugin` 声明：游戏 / 区服 / 来源 / 配置 / 周期任务 / 月卡 / 主题；
- `defineSideCollector({ id, gameServerId, side, collect })`：单侧独立采集器，`collect({ fetch, now })`
  返回纯 `CollectorItem[]`（加可选 `fail` / `stale`）；`id` 必须等于来源 `collector.ref`；
- 复用通用 core 采集器：来源写 `collector: CORE_COLLECTOR`，不需要 `collectors`；
- 一个插件模块用 `definePluginModule({ plugin, collectors? })` 导出。

本包导出 `lib/*.js` + `lib/*.d.ts`（由 `npm run build` 生成，`npm pack` 会自动构建）。
仓库内开发/测试可通过 `packages/plugin-registry` 的 `createSdkCollectorFactories` 把采集器接入
统一运行时；边界说明见仓库 `docs/plugin-sdk.md`。
