import { CommandError } from '../../../kernel/api.ts';
import type { StorageService } from '../../../platform/storage/api.ts';
import type { BatchQuarantineResult, RecordConflictCounts } from '../api.ts';
import { countUnresolvedConflicts, discardAllQuarantine, discardQuarantine, quarantineRowId } from '../repository/conflicts.ts';
import { forEachSyncDatabase, openQuarantine, queryDatabases as databases } from '../repository/query-databases.ts';

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

export function countRecordConflicts(storage: StorageService): RecordConflictCounts {
  const result: RecordConflictCounts = { per_database: {}, total_groups: 0, total_rows: 0 };
  forEachSyncDatabase(storage, (db, name) => {
    const count = countUnresolvedConflicts(db, name);
    if (count.groups > 0) {
      result.per_database[name] = count;
      result.total_groups += count.groups;
      result.total_rows += count.rows;
    }
  });
  return result;
}

export function discardOne(storage: StorageService, databaseName: string, quarantineId: number | string): boolean {
  const name = databases.find(value => value === databaseName);
  if (!name) throw new CommandError(`未知数据库: ${databaseName}`);
  const db = openQuarantine(storage, name);
  if (!db) return false;
  try {
    try { return discardQuarantine(db, quarantineRowId(quarantineId)); }
    catch (error) { throw new CommandError(`丢弃隔离记录失败: ${message(error)}`); }
  } finally { storage.close(db); }
}

export function discardAll(storage: StorageService): BatchQuarantineResult {
  let success = 0;
  for (const name of databases) {
    const db = openQuarantine(storage, name);
    if (!db) continue;
    try {
      try { success += discardAllQuarantine(db); }
      catch (error) { throw new CommandError(`批量清除失败: ${message(error)}`); }
    } finally { storage.close(db); }
  }
  return { success, failed: 0, errors: [] };
}
