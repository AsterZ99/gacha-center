// 单镜像静态资源服务单测（node:test + fastify.inject + 临时 dist 目录）。
// 覆盖：SPA 回退 / index no-cache / assets 命中 immutable / 缺失资源 404 /
//       API 不被静态吞掉 / 目录穿越不越界 / HEAD。
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createApp } from '../src/app.ts';

const INDEX_HTML = '<!doctype html><html><body>INDEX_MARKER_123</body></html>';
const ASSET_JS = 'console.log("asset-marker");';

const root = mkdtempSync(join(tmpdir(), 'gc-static-'));
const distDir = join(root, 'dist');
let app;

// 未构建前端：只有 assets、没有 index.html 的目录
const bareRoot = mkdtempSync(join(tmpdir(), 'gc-static-bare-'));
const bareDist = join(bareRoot, 'dist');
let bareApp;

before(() => {
  mkdirSync(join(distDir, 'assets'), { recursive: true });
  writeFileSync(join(distDir, 'index.html'), INDEX_HTML);
  writeFileSync(join(distDir, 'assets', 'app-abc123.js'), ASSET_JS);
  // 放在 dist 之外的秘密文件：任何 `..` 穿越都不得读到它。
  writeFileSync(join(root, 'secret.txt'), 'TOPSECRET_SHOULD_NOT_LEAK');
  app = createApp({ staticDir: distDir });

  mkdirSync(join(bareDist, 'assets'), { recursive: true });
  writeFileSync(join(bareDist, 'assets', 'chunk-xyz.js'), ASSET_JS);
  bareApp = createApp({ staticDir: bareDist });
});

after(async () => {
  await app?.close();
  await bareApp?.close();
  rmSync(root, { recursive: true, force: true });
  rmSync(bareRoot, { recursive: true, force: true });
});

describe('静态资源服务（单镜像）', () => {
  it('GET / 返回 index.html 且 Cache-Control: no-cache', async () => {
    const res = await app.inject({ method: 'GET', url: '/' });
    assert.equal(res.statusCode, 200);
    assert.match(res.headers['content-type'], /text\/html/);
    assert.equal(res.headers['cache-control'], 'no-cache');
    assert.match(res.body, /INDEX_MARKER_123/);
  });

  it('GET /games/hsr（无扩展名、磁盘无文件）SPA 回退到 index.html', async () => {
    const res = await app.inject({ method: 'GET', url: '/games/hsr' });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['cache-control'], 'no-cache');
    assert.match(res.body, /INDEX_MARKER_123/);
  });

  it('GET /assets/app-abc123.js 命中真实文件且 immutable 长缓存', async () => {
    const res = await app.inject({ method: 'GET', url: '/assets/app-abc123.js' });
    assert.equal(res.statusCode, 200);
    assert.match(res.headers['content-type'], /javascript/);
    assert.equal(res.headers['cache-control'], 'public, max-age=31536000, immutable');
    assert.equal(res.body, ASSET_JS);
  });

  it('GET /assets/nope.js（有扩展名但不存在）→ 404，不回退成 index.html', async () => {
    const res = await app.inject({ method: 'GET', url: '/assets/nope.js' });
    assert.equal(res.statusCode, 404);
    assert.doesNotMatch(res.body, /INDEX_MARKER_123/);
  });

  it('GET /api/v1/capabilities 不被静态吞掉（返回真实 API JSON）', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/capabilities' });
    assert.equal(res.statusCode, 200);
    assert.match(res.headers['content-type'], /application\/json/);
    const body = res.json();
    assert.ok(typeof body.apiVersion === 'string');
    assert.doesNotMatch(res.body, /INDEX_MARKER_123/);
  });

  it('目录穿越 /../secret.txt 不越界（不泄露 dist 外文件）', async () => {
    const res = await app.inject({ method: 'GET', url: '/../secret.txt' });
    assert.doesNotMatch(res.body, /TOPSECRET_SHOULD_NOT_LEAK/);
    // 越界请求只能是 404 或回退到 index，绝不能是 secret 内容
    assert.ok(res.statusCode === 404 || res.body.includes('INDEX_MARKER_123'));

    // 直接尝试读系统文件同样不得成功
    const passwd = await app.inject({ method: 'GET', url: '/../etc/passwd' });
    assert.doesNotMatch(passwd.body, /root:x:/);
    assert.notEqual(passwd.statusCode, 500);
  });

  it('HEAD 可用：/ 与 /assets/app-abc123.js 返回 200 且无 body', async () => {
    const rootHead = await app.inject({ method: 'HEAD', url: '/' });
    assert.equal(rootHead.statusCode, 200);
    assert.match(rootHead.headers['content-type'], /text\/html/);
    assert.equal(rootHead.body, '');

    const assetHead = await app.inject({ method: 'HEAD', url: '/assets/app-abc123.js' });
    assert.equal(assetHead.statusCode, 200);
    assert.match(assetHead.headers['content-type'], /javascript/);
    assert.equal(assetHead.body, '');
  });
});

describe('index.html 缺失（未构建前端）', () => {
  it('/assets/* 真实文件仍可服务', async () => {
    const res = await bareApp.inject({ method: 'GET', url: '/assets/chunk-xyz.js' });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['cache-control'], 'public, max-age=31536000, immutable');
  });

  it('未知无扩展名路径不再回退 index（无 catch-all，行为同未启用静态）', async () => {
    const res = await bareApp.inject({ method: 'GET', url: '/games/hsr' });
    // 未注册静态兜底时，全局鉴权钩子对未匹配路径返回 401（与不启用静态的默认行为一致），
    // 关键是**不会**返回 200 index.html。
    assert.notEqual(res.statusCode, 200);
    assert.doesNotMatch(res.body, /INDEX_MARKER_123/);
  });

  it('API 路由照常工作', async () => {
    const res = await bareApp.inject({ method: 'GET', url: '/api/v1/capabilities' });
    assert.equal(res.statusCode, 200);
    assert.match(res.headers['content-type'], /application\/json/);
  });
});
