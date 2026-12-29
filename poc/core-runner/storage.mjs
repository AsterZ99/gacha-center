// Gacha Center Phase 0 PoC — core 的 storage 适配器（JSON 文件 + 内存）
//
// core 契约：storage.get(key) / storage.set(key, value)（value 是 JSON 字符串或标量）
// 键名见 core 的 CONFIG_KEYS：order / hidden / shown / removed / customEntries / customUrls /
// customEventUrls / gameColors / lastData / lastRefresh / lastSource / lastVersion /
// sourceHealth / healthCheckedAt ...
//
// PoC 里刻意用最笨的整文件 JSON 落盘：只证明"core 能在 Node 里带缓存跑两轮"，
// 正式实现会换成 MariaDB（见报告 §5）。写盘用原子 rename，避免半截文件。

import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

export function createFileStorage(filePath) {
  /** @type {Record<string, unknown>} */
  let cache = {};
  let loaded = false;
  let dirty = false;

  async function load() {
    if (loaded) return;
    loaded = true;
    try {
      cache = JSON.parse(await readFile(filePath, 'utf8'));
    } catch {
      cache = {};
    }
  }

  async function flush() {
    if (!dirty) return;
    dirty = false;
    await mkdir(dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp`;
    await writeFile(tmp, JSON.stringify(cache, null, 2), 'utf8');
    await rename(tmp, filePath);
  }

  return {
    async get(key) {
      await load();
      return cache[key];
    },
    async set(key, value) {
      await load();
      cache[key] = value;
      dirty = true;
      await flush();
    },
    /** PoC 专用：直接读全部键（core 不用它） */
    async dump() {
      await load();
      return { ...cache };
    },
  };
}
