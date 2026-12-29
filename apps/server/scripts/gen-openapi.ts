// 生成 apps/server/openapi.json（CI 会重跑并与仓库比对，diff 即契约变更）
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildOpenApi } from '../src/openapi.ts';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, '..', 'openapi.json');
await mkdir(dirname(out), { recursive: true });
await writeFile(out, JSON.stringify(buildOpenApi(), null, 2) + '\n', 'utf8');
console.log(`[openapi] 已生成：${out}`);