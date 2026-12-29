// 一次性整理旧指纹候选：默认 dry-run；--apply 仅改写无冲突的行，冲突只报告（人工合并）。
//
// 用法：
//   set -a; . ~/.../dev-db.env; set +a
//   GC_EXPECTED_DB_NAME=... node scripts/reconcile-candidate-hashes.ts [--apply]
import { openConnection, runPreflight, reconcileLegacyCandidateHashes } from '@gacha-center/database';

const expected = process.env.GC_EXPECTED_DB_NAME ?? process.env.GC_DEV_DB_NAME ?? '';
if (!expected) { console.error('缺少 GC_EXPECTED_DB_NAME / GC_DEV_DB_NAME'); process.exit(1); }
const conn = await openConnection('app');
try {
  await runPreflight(conn, expected);
  const res = await reconcileLegacyCandidateHashes(conn, process.argv.includes('--apply'));
  console.log(JSON.stringify({ expected, ...res }, null, 2));
  if (res.duplicates.length && !process.argv.includes('--apply')) console.log('存在冲突行；请人工合并后再 apply。');
} finally {
  await conn.end();
}
