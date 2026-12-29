import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { classifyProbe, headersForTarget, manjuuSign, probeUrl } from '../probe-sources.ts';

describe('源探测分类', () => {
  it('2xx=ok，3xx=redirect，4xx/5xx=http_error', () => {
    assert.equal(classifyProbe(200), 'ok');
    assert.equal(classifyProbe(204), 'ok');
    assert.equal(classifyProbe(302), 'redirect');
    assert.equal(classifyProbe(403), 'http_error');
    assert.equal(classifyProbe(503), 'http_error');
  });
  it('已知边界：Bwiki 567=blocked，microCMS 401=requires_key', () => {
    assert.equal(classifyProbe(567, undefined, 'https://wiki.biligame.com/whmx/api.php'), 'blocked');
    assert.equal(classifyProbe(401, undefined, 'https://x.microcms.io/api/v1/news'), 'requires_key');
  });
  it('额外请求头只发给登记的主机，且拒绝扁平格式', () => {
    const env = {
      PROBE_EXTRA_HEADERS_JSON: JSON.stringify({
        'https://wiki.biligame.com': { Referer: 'https://wiki.biligame.com/' },
        'https://api.example.com': { Authorization: 'Bearer secret' },
      }),
      PROBE_MICROCMS_API_KEY: 'micro-key',
      PROBE_MICROCMS_ORIGIN: 'https://tenant-a.microcms.io',
    };
    assert.deepEqual(headersForTarget('https://wiki.biligame.com/x/api.php', env).headers, { Referer: 'https://wiki.biligame.com/' });
    assert.deepEqual(headersForTarget('https://api.example.com/v1/x', env).headers, { Authorization: 'Bearer secret' });
    assert.deepEqual(headersForTarget('http://api.example.com/v1/x', env).headers, {});
    assert.deepEqual(headersForTarget('https://api.example.com:8443/v1/x', env).headers, {});
    assert.deepEqual(headersForTarget('https://unrelated.example.net/x', env).headers, {});
    assert.deepEqual(headersForTarget('https://evil.example.net/?next=microcms.io', env).headers, {});
    assert.deepEqual(headersForTarget('https://tenant-a.microcms.io/api/v1/news', env).headers, { 'X-MICROCMS-API-KEY': 'micro-key' });
    assert.deepEqual(headersForTarget('https://tenant-b.microcms.io/api/v1/news', env).headers, {});
    assert.deepEqual(headersForTarget('http://tenant-a.microcms.io/api/v1/news', env).headers, {});
    const hostOnly = { PROBE_EXTRA_HEADERS_JSON: JSON.stringify({ 'api.example.com': { Authorization: 'Bearer secret' } }) };
    assert.deepEqual(headersForTarget('https://api.example.com/x', hostOnly).headers, {});
    const flat = { PROBE_EXTRA_HEADERS_JSON: JSON.stringify({ Authorization: 'Bearer secret' }) };
    assert.deepEqual(headersForTarget('https://api.example.com/x', flat).headers, {});
  });

  it('代理改写后按代理主机选头，Bwiki 专用头不发给代理', () => {
    const env = {
      PROBE_BWIKI_PROXY: 'https://proxy.example:8080/proxy?url={url}',
      PROBE_EXTRA_HEADERS_JSON: JSON.stringify({
        'https://wiki.biligame.com': { Referer: 'https://wiki.biligame.com/' },
        'https://proxy.example:8080': { Authorization: 'Bearer proxy-secret' },
      }),
    };
    const result = headersForTarget('https://wiki.biligame.com/api.php', env);
    assert.match(result.target, /^https:\/\/proxy\.example:8080\/proxy\?url=/);
    assert.deepEqual(result.headers, { Authorization: 'Bearer proxy-secret' });
  });

  it('重定向逐跳重算：首跳收到 HTTPS origin 凭证，下一跳不带', async () => {
    const originalFetch = globalThis.fetch;
    const calls = [];
    try {
      globalThis.fetch = async (url, init) => {
        calls.push({ url: String(url), headers: init?.headers ?? {} });
        if (calls.length === 1) {
          return { status: 302, headers: new Map([['location', 'http://other.example/next']]), body: { cancel: async () => {} }, url: String(url) };
        }
        return { status: 200, headers: new Map([['content-type', 'application/json']]), body: { cancel: async () => {} }, url: String(url) };
      };
      const env = { PROBE_EXTRA_HEADERS_JSON: JSON.stringify({ 'https://source.example': { 'X-Secret': 'must-not-forward' } }) };
      const result = await probeUrl('https://source.example/start', 2000, env);
      assert.equal(result.status, 'ok');
      assert.equal(calls[0].headers['X-Secret'], 'must-not-forward');
      assert.equal(calls[1].headers['X-Secret'], undefined);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('显式配置 HTTP origin 也不会发送通用凭证头', () => {
    const env = { PROBE_EXTRA_HEADERS_JSON: JSON.stringify({ 'http://source.example': { Authorization: 'Bearer plaintext' } }) };
    assert.deepEqual(headersForTarget('http://source.example/x', env).headers, {});
    assert.deepEqual(headersForTarget('https://source.example/x', env).headers, {});
  });

  it('microCMS key 跨租户/HTTPS 降级重定向逐跳不转发', async () => {
    const originalFetch = globalThis.fetch;
    const calls = [];
    try {
      for (const location of ['https://tenant-b.microcms.io/api/v1/news', 'http://tenant-a.microcms.io/api/v1/news']) {
        calls.length = 0;
        globalThis.fetch = async (url, init) => {
          calls.push({ url: String(url), headers: init?.headers ?? {} });
          if (calls.length === 1) {
            return { status: 302, headers: new Map([['location', location]]), body: { cancel: async () => {} }, url: String(url) };
          }
          return { status: 200, headers: new Map([['content-type', 'application/json']]), body: { cancel: async () => {} }, url: String(url) };
        };
        const env = {
          PROBE_MICROCMS_API_KEY: 'micro-key',
          PROBE_MICROCMS_ORIGIN: 'https://tenant-a.microcms.io',
        };
        const result = await probeUrl('https://tenant-a.microcms.io/api/v1/news', 2000, env);
        assert.equal(result.status, 'ok');
        assert.equal(calls[0].headers['X-MICROCMS-API-KEY'], 'micro-key');
        assert.equal(calls[1].headers['X-MICROCMS-API-KEY'], undefined);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('蛮啾签名按排序参数生成 MD5', () => {
    const url = 'https://api-grp.manjuu.com/announce/web/announcement/pagelatestlist?pageSize=5&page=1';
    assert.equal(manjuuSign(url, 1795672058440), '26287e86351ed3471ed9e4fe90184f73');
    assert.equal(manjuuSign(url, 1795672058440), manjuuSign('https://api-grp.manjuu.com/x?page=1&pageSize=5', 1795672058440));
  });

  it('超时/网络错误单独归类', () => {
    assert.equal(classifyProbe(0, 'The operation was aborted'), 'timeout');
    assert.equal(classifyProbe(0, 'request timed out'), 'timeout');
    assert.equal(classifyProbe(0, 'fetch failed'), 'network_error');
  });
});
