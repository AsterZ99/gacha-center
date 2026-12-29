// SQLite 一致性备份 CLI（ADR-019：SQLite 提供一致性备份与恢复）。
//
// 用法：
//   node scripts/sqlite-backup.ts <目标文件>
// 源库：${SQLITE_PATH}（若设置），否则 ${DATA_DIR:-_local}/gacha.sqlite。
// 备份使用 node:sqlite 的 backup()，源库运行中也可得到一致的单文件快照。
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { sqlite } from '@gacha-center/database';

function resolveSource(): string {
  const explicit = process.env.SQLITE_PATH?.trim();
  if (explicit) return explicit;
  const dataDir = process.env.DATA_DIR?.trim() || join(process.cwd(), '_local');
  return join(dataDir, 'gacha.sqlite');
}

const dest = process.argv[2];
if (!dest) {
  console.error('[sqlite-backup] 缺少目标文件参数。用法：node scripts/sqlite-backup.ts <目标文件>');
  process.exit(2);
}

const source = resolveSource();
if (!existsSync(source)) {
  console.error(`[sqlite-backup] 源库不存在：${source}（先用 SQLITE_PATH / DATA_DIR 指定，或先启动一次服务自动建库）`);
  process.exit(1);
}

mkdirSync(dirname(dest), { recursive: true });
const db = sqlite.openSqlite(source, { readonly: true });
try {
  await sqlite.backupSqlite(db, dest);
} catch (error) {
  console.error(`[sqlite-backup] 备份失败：${(error as Error).message}`);
  process.exit(1);
} finally {
  try { db.close(); } catch { /* 已关闭 */ }
}

const check = sqlite.verifySqliteIntegrity(dest);
const size = statSync(dest).size;
if (!check.ok) {
  console.error(`[sqlite-backup] 备份文件完整性校验失败：${check.integrity}`);
  process.exit(1);
}
console.log(`[sqlite-backup] 备份完成：${source} → ${dest}（${size} 字节，integrity=${check.integrity}）`);
