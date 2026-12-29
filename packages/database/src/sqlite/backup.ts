// SQLite 一致性备份与恢复（ADR-019：SQLite 提供一致性备份与恢复）。
//
// 用 `node:sqlite` 的 `backup()`（对 sqlite3_backup_* 的封装）：源库在备份过程中仍可读写，
// 得到的备份是一致的单文件快照（不依赖 WAL / -shm 文件一起拷贝）。
//
// 约定：备份/恢复都应在「目标文件不被其它连接打开」时进行；恢复会覆盖目标文件现有内容。
import { backup as sqliteBackup, DatabaseSync } from 'node:sqlite';

export interface BackupVerification {
  ok: boolean;
  integrity: string;
}

/** 对已打开的库做一致性备份，写入 destPath（已存在则覆盖）。 */
export async function backupSqlite(srcDb: DatabaseSync, destPath: string): Promise<void> {
  await sqliteBackup(srcDb, destPath);
}

/** 校验一个 SQLite 文件的完整性（PRAGMA integrity_check）。 */
export function verifySqliteIntegrity(path: string): BackupVerification {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const row = db.prepare('PRAGMA integrity_check').get() as { integrity_check?: string } | undefined;
    const integrity = row?.integrity_check ?? 'unknown';
    return { ok: integrity === 'ok', integrity };
  } finally {
    db.close();
  }
}

/**
 * 从备份文件恢复到一个目标路径。先校验备份完整性，再覆盖写入目标。
 * 目标若被打开，调用方需先 close。
 */
export async function restoreSqlite(backupPath: string, destPath: string): Promise<void> {
  const check = verifySqliteIntegrity(backupPath);
  if (!check.ok) {
    throw new Error(`备份文件完整性校验失败：${check.integrity}`);
  }
  const src = new DatabaseSync(backupPath, { readOnly: true });
  try {
    await sqliteBackup(src, destPath);
  } finally {
    src.close();
  }
}
