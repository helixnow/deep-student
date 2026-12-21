import { CommandError } from '../../../kernel/api.ts';
import type { CoordinatedDatabaseName, DatabaseHandle, SqlExecutor, StorageService } from '../../../platform/storage/api.ts';
import { fs } from '../src/local-runtime.ts';
import { tableExists } from './sqlite-values.ts';

export const queryDatabases: readonly CoordinatedDatabaseName[] = ['vfs', 'llm_usage', 'chat_v2', 'mistakes'];

/** A database can be absent on first use. Never create it or mistake a failed probe for absence. */
function openExisting(storage: StorageService, name: CoordinatedDatabaseName) {
  const path = storage.pathOf(name);
  const migration = storage.startupMigrationReport?.()?.databases.find(item => item.id === name);
  // Mobile also checks the SQLite pool in existsSync. On disk, existsSync
  // alone cannot distinguish a missing file from a permission error.
  if (!fs.existsSync(path)) {
    try { fs.lstatSync(path); }
    catch (error) {
      if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'ENOENT') throw error;
      if (migration) throw new Error('启动迁移时已登记的数据库文件不可用');
      return;
    }
  }
  return { db: storage.openFile(path, { profile: 'plain', mustExist: true }), migrated: !!migration?.success && migration.toVersion > 0 };
}

function checkMigration(db: SqlExecutor, migrated: boolean): void {
  if (migrated && !db.get('SELECT 1 FROM refinery_schema_history LIMIT 1')) {
    throw new Error('已迁移数据库的迁移历史为空');
  }
}

/** Retry and discard must not create a replacement file or interpret a locked
 * queue as empty. The caller owns the returned handle for the whole operation. */
export function openQuarantine(storage: StorageService, name: CoordinatedDatabaseName): DatabaseHandle | undefined {
  let db: DatabaseHandle | undefined;
  try {
    const opened = openExisting(storage, name);
    if (!opened) return;
    db = opened.db;
    checkMigration(db, opened.migrated);
    if (tableExists(db, '__sync_quarantine')) {
      // An outstanding owner decision can hide a row from both operations.
      hasSyncTable(db, '__sync_conflicts');
      return db;
    }
  } catch (error) {
    if (db) storage.close(db);
    throw new CommandError(`打开数据库 ${name} 失败: ${error instanceof Error ? error.message : String(error)}`);
  }
  storage.close(db);
}

export function readSyncDatabase<T>(
  storage: StorageService, name: CoordinatedDatabaseName, read: (db: SqlExecutor) => T,
): T | undefined {
  const opened = openExisting(storage, name);
  if (!opened) return;
  const { db, migrated } = opened;
  try {
    // Schema, owners and row counts must describe the same SQLite snapshot.
    return db.transaction(tx => {
      checkMigration(tx, migrated);
      return read(tx);
    });
  } finally {
    storage.close(db);
  }
}

/** These aggregate commands have no wire representation for partial results. */
export function forEachSyncDatabase(
  storage: StorageService, read: (db: SqlExecutor, name: CoordinatedDatabaseName) => void,
): void {
  for (const name of queryDatabases) {
    try {
      readSyncDatabase(storage, name, db => read(db, name));
    } catch (error) {
      if (error instanceof CommandError) throw error;
      throw new CommandError(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** Older databases may predate the table. A completed migration makes it mandatory. */
export function hasSyncTable(db: SqlExecutor, table: '__sync_conflicts' | '__change_log'): boolean {
  if (tableExists(db, table)) return true;
  const migration = table === '__change_log' ? 'add_change_log' : 'sync_conflicts';
  if (tableExists(db, 'refinery_schema_history')
      && db.get('SELECT 1 FROM refinery_schema_history WHERE name = ?1 LIMIT 1', [migration])) {
    throw new Error(`缺少已迁移的同步表 ${table}`);
  }
  return false;
}
