import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import tailwindcss from '@tailwindcss/vite';

// 开发代理：/api 与 /openapi.json 转发到本地 Fastify（默认 :8787），避免 CORS。
export default defineConfig({
  plugins: [vue(), tailwindcss()],
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  server: {
    port: 5173,
    host: '127.0.0.1',
    // 默认连本地 Fastify（:8787）；如果 8787 被其它进程占用，可 VITE_PROXY_TARGET=http://127.0.0.1:8790 覆盖
    proxy: {
      '/api': process.env.VITE_PROXY_TARGET ?? 'http://127.0.0.1:8787',
      '/health': process.env.VITE_PROXY_TARGET ?? 'http://127.0.0.1:8787',
      '/openapi.json': process.env.VITE_PROXY_TARGET ?? 'http://127.0.0.1:8787',
    },
  },
});
