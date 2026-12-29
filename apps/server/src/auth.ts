// 鉴权（ADR-007 / docs/api.md §5）：Authorization: Bearer <token>，scope 校验。
//
// · token 只存 sha256；明文只在创建时返回一次（scripts/token.ts）
// · 公开路由在 route config 里显式 `public: true`（/health、/openapi.json、capabilities）
// · scope 语义：read 读、write 写个人数据、reminders 领取/回执、admin 运维
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Scope } from '@gacha-center/shared';

export interface AuthContext {
  clientId: string;
  scopes: Scope[];
}

export type TokenVerifier = (token: string) => Promise<AuthContext | null>;

declare module 'fastify' {
  interface FastifyRequest {
    auth?: AuthContext;
  }
  interface FastifyContextConfig {
    public?: boolean;
  }
}

const unauthorized = (reply: FastifyReply, message: string) =>
  reply.code(401).send({ error: 'unauthorized', message });

/** 全局 onRequest 钩子：除 public 路由外一律要求 Bearer。 */
export function createAuthHook(verify: TokenVerifier) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (request.routeOptions?.config?.public) return;
    const header = request.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token) {
      await unauthorized(reply, '缺少 Bearer token');
      return;
    }
    let ctx: AuthContext | null = null;
    try {
      ctx = await verify(token);
    } catch {
      ctx = null;
    }
    if (!ctx) {
      await unauthorized(reply, 'token 无效或已禁用');
      return;
    }
    request.auth = ctx;
  };
}

/** 路由 preHandler：要求某个 scope（admin 视为拥有全部）。 */
export function requireScope(scope: Scope) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const scopes = request.auth?.scopes ?? [];
    if (!scopes.includes(scope) && !scopes.includes('admin')) {
      await reply.code(403).send({ error: 'forbidden', message: `缺少 scope: ${scope}` });
    }
  };
}