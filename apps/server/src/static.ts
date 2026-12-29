// 单镜像静态资源服务（D1）：Fastify 同源提供「构建后的 Vue 静态页 + 现有 API」。
//
// 设计要点：
// · 不引入 @fastify/static（不改 package.json），仅用 node:fs 手写，保持零新增依赖。
// · 只处理 GET/HEAD；/api、/health、/openapi.json、/docs 前缀一律交回现有路由（不拦截）。
// · /assets/* 与磁盘上真实存在的文件按扩展名给 content-type；/assets/* 长缓存 immutable。
// · SPA 回退：GET 且路径无扩展名、磁盘无对应文件 → 返回 index.html（no-cache）。
// · 有扩展名但文件不存在 → 404（不回退成 index.html）。
// · 防目录穿越：解析后必须仍在 distDir 内，越界一律 404。
// · index.html 不存在（未构建前端）时：只保留 /assets/* 静态文件服务，**不注册 catch-all 兜底**
//   （未知路径仍走 Fastify 默认 404，API 行为完全不变），并 console 提示。
import { createReadStream, statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

export interface RegisterStaticOptions {
  /** 构建后的前端产物目录（含 index.html 与 assets/） */
  distDir: string;
}

/** 这些前缀属于现有 API/文档路由，静态层一律放行，不拦截。 */
const PASS_PREFIXES = ['/api', '/health', '/openapi.json', '/docs'];

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.xml': 'application/xml; charset=utf-8',
  '.wasm': 'application/wasm',
};

const ASSET_CACHE = 'public, max-age=31536000, immutable';
const HTML_CACHE = 'no-cache';

function mimeFor(file: string): string {
  return MIME_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream';
}

function isPassThrough(pathname: string): boolean {
  return PASS_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(prefix));
}

type Resolved =
  | { kind: 'file'; file: string }
  | { kind: 'outside' }
  | { kind: 'missing' };

/** 把 URL 路径解析为 distDir 内的真实文件；越界返回 outside，磁盘无该文件返回 missing。 */
async function resolveFile(distDir: string, pathname: string): Promise<Resolved> {
  if (pathname.includes('\0')) return { kind: 'outside' };
  const relative = pathname.startsWith('/') ? pathname.slice(1) : pathname;
  const candidate = resolve(distDir, relative);
  // 防目录穿越：candidate 必须等于 distDir 或位于其下。
  if (candidate !== distDir && !candidate.startsWith(distDir + sep)) return { kind: 'outside' };
  try {
    const info = await stat(candidate);
    if (info.isFile()) return { kind: 'file', file: candidate };
  } catch {
    // 不存在 / 不可读，按缺失处理
  }
  return { kind: 'missing' };
}

/** URL 取路径名（去 query/hash）并解码；解码失败返回 null。 */
function pathnameOf(request: FastifyRequest): string | null {
  const raw = request.raw?.url ?? request.url ?? '/';
  const pathPart = (raw.split('?')[0] ?? '').split('#')[0] ?? '';
  try {
    return decodeURIComponent(pathPart || '/');
  } catch {
    return null;
  }
}

/** 发送真实文件：/assets/* 长缓存 immutable；入口 HTML no-cache。 */
function sendFile(reply: FastifyReply, file: string, pathname: string): unknown {
  reply.type(mimeFor(file));
  if (pathname.startsWith('/assets/')) reply.header('Cache-Control', ASSET_CACHE);
  else if (extname(file).toLowerCase() === '.html') reply.header('Cache-Control', HTML_CACHE);
  return reply.send(createReadStream(file));
}

/**
 * 注册静态资源服务。同步注册（index.html 是否存在用同步探测），
 * 以便 createApp 保持同步签名、不影响所有旧调用方。
 */
export function registerStatic(app: FastifyInstance, opts: RegisterStaticOptions): void {
  const distDir = resolve(opts.distDir);
  const indexPath = join(distDir, 'index.html');

  let hasIndex = false;
  try {
    hasIndex = statSync(indexPath).isFile();
  } catch {
    hasIndex = false;
  }

  const config = { public: true } as const;

  // 完整模式：真实文件 + SPA 回退（仅在有 index.html 时注册）。
  const fullHandler = async (request: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
    const pathname = pathnameOf(request);
    if (pathname == null) return reply.callNotFound();

    // 放行给现有路由（这些前缀的正常命中不会走到这里，未知路径交给默认 404）。
    if (isPassThrough(pathname)) return reply.callNotFound();

    const resolved = await resolveFile(distDir, pathname);

    if (resolved.kind === 'outside') {
      // 目录穿越：绝不回退成 index，直接 404。
      return reply.callNotFound();
    }
    if (resolved.kind === 'file') {
      return sendFile(reply, resolved.file, pathname);
    }

    // missing：路径无扩展名 → SPA 回退；有扩展名 → 404（不回退成 index.html）。
    if (extname(pathname) === '') {
      reply.type('text/html; charset=utf-8').header('Cache-Control', HTML_CACHE);
      return reply.send(createReadStream(indexPath));
    }
    return reply.callNotFound();
  };

  if (hasIndex) {
    // 同时注册 '/' 与 '/*'：根路径与任意子路径都进入静态处理（GET 自动派生 HEAD）。
    app.get('/', { config }, fullHandler);
    app.get('/*', { config }, fullHandler);
    return;
  }

  // 未构建前端：只保留 /assets/* 静态文件服务，不注册 catch-all（未知路径 → 默认 404，API 行为不变）。
  console.warn(`[static] 未找到 ${indexPath}；仅提供 /assets/* 静态文件服务（未构建前端？不注册 SPA 回退）`);
  const assetsHandler = async (request: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
    const pathname = pathnameOf(request);
    if (pathname == null || !pathname.startsWith('/assets/')) return reply.callNotFound();
    const resolved = await resolveFile(distDir, pathname);
    if (resolved.kind !== 'file') return reply.callNotFound();
    return sendFile(reply, resolved.file, pathname);
  };
  app.get('/assets/*', { config }, assetsHandler);
}
