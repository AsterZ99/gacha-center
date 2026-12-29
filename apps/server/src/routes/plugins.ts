// 插件目录路由（P3）：GET /api/v1/plugins（scope read）。
//
// 平台据插件声明生成设置控件；本端点只读输出 games / servers / sources / config / theme /
// recurringTasks / monthlyCards。用户主题覆盖与来源开关保存在本机 localStorage，不写入本端点。
// 契约以 packages/shared/src/plugins.ts 的 zod schema 为唯一真源（AGENTS §5）。
import type { FastifyInstance } from 'fastify';
import { pluginsResponseSchema, type PluginsResponse } from '@gacha-center/shared';
import { requireScope } from '../auth.ts';

export interface PluginsRouteDeps {
  /** 返回已构建好的插件目录响应（启动时由默认注册表产出，避免每次请求重建）。 */
  plugins: () => Promise<PluginsResponse> | PluginsResponse;
}

export function registerPluginsRoutes(app: FastifyInstance, deps: PluginsRouteDeps): void {
  app.get('/api/v1/plugins', { preHandler: [requireScope('read')] }, async () => {
    return pluginsResponseSchema.parse(await deps.plugins());
  });
}
