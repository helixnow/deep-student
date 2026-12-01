import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { compareLwwTimestamps, compareTimestamps, lwwTimestampMillis } from '../src/lww.ts';
import { ambiguousLegacyEditId, tableExists } from './sqlite-values.ts';

export interface DeletionFloor {
  hlc: string;
  dev: string;
}

/** Read deletion evidence for the supplied spellings without inferring a primary key. */
export function latestDeletionFloor(
  db: SqlExecutor, table: string, ids: readonly string[], unversionedFields = false,
): DeletionFloor | undefined {
  const where = `WHERE table_name=? AND record_id IN (${ids.map(() => '?').join(',')})`;
  const params = [table, ...ids];
  let latest: DeletionFloor | undefined;
  const sources = [
    ['__sync_delete_versions', 'changed_at', "''", ''],
    ['__sync_row_meta', 'floor_deleted_hlc', "coalesce(floor_deleted_dev,'')", ' AND floor_deleted_hlc IS NOT NULL'],
    ['__change_log', 'changed_at', "''", " AND upper(operation)='DELETE'"],
  ] as const;
  for (const [source, hlc, dev, filter] of sources) {
    if (!tableExists(db, source)) continue;
    // A synced journal entry may be an echo timestamped on receipt. When an
    // original deletion version exists, only pending local deletions can supersede it.
    const pending = source === '__change_log' && latest && !unversionedFields ? ' AND sync_version=0' : '';
    const rows = db.all<DeletionFloor>(`SELECT ${hlc} AS hlc, ${dev} AS dev FROM ${source} ${where}${filter}${pending}`, params);
    for (const row of rows) {
      if (!latest || compareLwwTimestamps(row.hlc, row.dev, '', latest.hlc, latest.dev, '') > 0) latest = row;
    }
  }
  return latest;
}

export function blockedByOpaqueLegacyDelete(
  db: SqlExecutor, table: string, id: string, changedAt: string, sourceChangedAt?: string,
): boolean {
  const legacy = ambiguousLegacyEditId(table, id);
  if (legacy === undefined) return false;
  const floor = latestDeletionFloor(db, table, [legacy], true);
  return floor !== undefined && (compareTimestamps(floor.hlc, changedAt) >= 0
    || (typeof sourceChangedAt === 'string' && lwwTimestampMillis(sourceChangedAt) !== null
      && compareTimestamps(floor.hlc, sourceChangedAt) >= 0));
}
