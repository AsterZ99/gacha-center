// P9：插件包主题资源只读路由（public；不读取数据库）。
import type { FastifyInstance } from 'fastify';
import type { PluginAssetResolver } from '../plugin-assets.ts';

export interface PluginAssetRouteDeps {
  resolve: PluginAssetResolver;
}

export function registerPluginAssetRoutes(app: FastifyInstance, deps: PluginAssetRouteDeps): void {
  app.get('/api/v1/plugin-assets/:pluginId/*', { config: { public: true } }, async (request, reply) => {
    const params = request.params as { pluginId: string; '*': string };
    const asset = await deps.resolve(params.pluginId, params['*']);
    if (!asset) return reply.code(404).send({ error: 'asset_not_found', message: '插件资源不存在' });
    reply.header('Cache-Control', asset.localOverride ? 'private, no-cache' : 'public, max-age=3600');
    return reply.type(asset.contentType).send(asset.body);
  });
}
