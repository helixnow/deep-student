import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { storageLog } from '../logging.ts';

const LOG_TARGET = 'dstu_storage::data_space';

/** Only an already selected database may roll back in place. */
export type DatabaseCheck = 'presence' | 'readonly' | 'activate' | { previewDir: string };

function quickCheck(file: string, readonly: boolean): boolean {
  const connection = new Database(file, { readonly, fileMustExist: true });
  try {
    const result = String(connection.prepare('PRAGMA quick_check(1)').pluck().get());
    if (result.toLowerCase() === 'ok') return true;
    storageLog(LOG_TARGET, 'warn', `[DataSpace] 核心数据库完整性检查失败 ${file}: ${result}`);
    return false;
  } finally {
    connection.close();
  }
}

// SQLite must write to roll back a hot journal. A preview must leave both
// originals intact: the recovery manifest still has to move them together.
function previewRollback(file: string, dir: string): boolean {
  const work = fs.mkdtempSync(path.join(dir, '.sqlite-check-'));
  try {
    const copy = path.join(work, path.basename(file));
    fs.copyFileSync(file, copy, fs.constants.COPYFILE_FICLONE);
    fs.copyFileSync(file + '-journal', copy + '-journal', fs.constants.COPYFILE_FICLONE);
    return quickCheck(copy, false);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/** data_space.rs:678 `is_valid_sqlite_database`. */
export function checkSqliteDatabase(file: string, policy: DatabaseCheck): boolean {
  try {
    // SQLite treats a zero-byte file as a new database, even for quick_check.
    const meta = fs.lstatSync(file);
    if (!meta.isFile() || meta.size === 0) return false;
    if (policy === 'presence') return true;
    try { return quickCheck(file, true); }
    catch (error) {
      if (policy === 'readonly' || !(error instanceof Database.SqliteError) || error.code !== 'SQLITE_READONLY_ROLLBACK') throw error;
      if (!fs.lstatSync(file + '-journal').isFile() || fs.lstatSync(file + '-wal', { throwIfNoEntry: false })) return false;
      return policy === 'activate' ? quickCheck(file, false) : previewRollback(file, policy.previewDir);
    }
  } catch (error) {
    storageLog(LOG_TARGET, 'warn', `[DataSpace] 核心数据库完整性检查无法完成 ${file}: ${String(error)}`);
    return false;
  }
}
