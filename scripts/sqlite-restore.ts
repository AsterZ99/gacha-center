// SQLite 恢复 CLI（ADR-019）：从一致性备份恢复目标库。
//
// 用法：
//   node scripts/sqlite-restore.ts <备份文件> [--force]
// 目标库：${SQLITE_PATH}（若设置），否则 ${DATA_DIR:-_local}/gacha.sqlite。
// 安全约束：先校验备份完整性；目标库已存在且非空时拒绝覆盖（除非 --force），并保留 <目标>.bak 副本。
import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { sqlite } from '@gacha-center/database';

function resolveDest(): string {
  const explicit = process.env.SQLITE_PATH?.trim();
  if (explicit) return explicit;
  const dataDir = process.env.DATA_DIR?.trim() || join(process.cwd(), '_local');
  return join(dataDir, 'gacha.sqlite');
}

const backupPath = process.argv[2];
const force = process.argv.includes('--force');
if (!backupPath) {
  console.error('[sqlite-restore] 缺少备份文件参数。用法：node scripts/sqlite-restore.ts <备份文件> [--force]');
  process.exit(2);
}
if (!existsSync(backupPath)) {
  console.error(`[sqlite-restore] 备份文件不存在：${backupPath}`);
  process.exit(1);
}

const check = sqlite.verifySqliteIntegrity(backupPath);
if (!check.ok) {
  console.error(`[sqlite-restore] 备份文件完整性校验失败：${check.integrity}；拒绝恢复`);
  process.exit(1);
}

const dest = resolveDest();
const destExists = existsSync(dest);
if (destExists && statSync(dest).size > 0) {
  if (!force) {
    console.error(`[sqlite-restore] 目标库已存在且非空：${dest}`);
    console.error('[sqlite-restore] 拒绝覆盖（避免误删数据）。确认要覆盖请加 --force（会先保留 .bak 副本）。');
    process.exit(1);
  }
  const bak = `${dest}.bak`;
  copyFileSync(dest, bak);
  console.log(`[sqlite-restore] 已保留现有目标副本：${bak}`);
}

mkdirSync(dirname(dest), { recursive: true });
try {
  await sqlite.restoreSqlite(backupPath, dest);
} catch (error) {
  console.error(`[sqlite-restore] 恢复失败：${(error as Error).message}`);
  process.exit(1);
}
console.log(`[sqlite-restore] 恢复完成：${backupPath} → ${dest}（integrity=${check.integrity}）`);
