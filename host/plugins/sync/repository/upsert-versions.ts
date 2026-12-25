import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { isJsonObject, type DbJson } from '../../../platform/util/lossless-json.ts';
import type { EngineChange } from '../src/change-payload.ts';
import { compareTimestamps, lwwTimestampMillis, lwwWriterId, timestampValueToLwwString } from '../src/lww.ts';
import { chatCreationTime, replayUpsertTime } from './apply-order.ts';
import { computeConflictDataHash } from './conflict-resolver.ts';
import { getRecordData, recordsSemanticallyEqualForSync } from './record-data.ts';
import { logicalRecordId, tableExists, tableHasColumn } from './sqlite-values.ts';

// Older chat schemas may only have the creation clock.
export function hasRowClock(db: SqlExecutor, table: string): boolean {
  return table === 'chat_v2_messages' || table === 'chat_v2_sessions' || table === 'chat_v2_attachments'
    || tableHasColumn(db, table, 'updated_at');
}

export function rowClock(table: string, data: DbJson): string | null {
  return isJsonObject(data) ? timestampValueToLwwString(data.updated_at) ?? chatCreationTime(table, data) : null;
}

/** The synced journal is pruned and cannot identify the publisher of a live
 * row. Keep only the current publication, bound to the actual SQLite value.
 * A subsequent local edit can retain both updated_at and device_id. */
export function forgetUpsertVersion(db: SqlExecutor, table: string, id: string): void {
  if (tableExists(db, '__sync_upsert_versions')) {
    db.run('DELETE FROM __sync_upsert_versions WHERE table_name=?1 AND record_id=?2', [table, logicalRecordId(table, id)]);
  }
}

export function rememberUpsertVersion(db: SqlExecutor, change: EngineChange, idColumn: string): void {
  const { table_name: table, record_id: id, data, source_seq: seq } = change;
  const source = lwwWriterId(null, change.source_device_id);
  const clock = replayUpsertTime(change);
  if (!source || !seq || !clock || lwwTimestampMillis(clock) === null) return forgetUpsertVersion(db, table, id);
  const live = getRecordData(db, table, id, idColumn);
  const actual = rowClock(table, live);
  if (!actual || compareTimestamps(actual, clock) !== 0
      || lwwWriterId(live, null) !== lwwWriterId(data, null) || !recordsSemanticallyEqualForSync(live, data, table)) {
    return forgetUpsertVersion(db, table, id);
  }
  storeUpsertVersion(db, { table, id, clock: actual, hash: computeConflictDataHash(live) }, source, seq);
}

export function storeUpsertVersion(
  db: SqlExecutor, row: { table: string; id: string; clock: string; hash: string }, source: string, seq: number | bigint,
): void {
  const { table, id, clock, hash } = row;
  // Decimal text preserves the entire unsigned shard range on SQLite.
  db.exec(`CREATE TABLE IF NOT EXISTS __sync_upsert_versions (
    table_name TEXT NOT NULL, record_id TEXT NOT NULL, updated_at TEXT NOT NULL,
    source_device_id TEXT NOT NULL, source_seq TEXT NOT NULL, data_hash TEXT NOT NULL,
    PRIMARY KEY (table_name, record_id)) WITHOUT ROWID`);
  db.run(`INSERT INTO __sync_upsert_versions(table_name, record_id, updated_at, source_device_id, source_seq, data_hash)
    VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(table_name, record_id) DO UPDATE SET
    updated_at=excluded.updated_at, source_device_id=excluded.source_device_id,
    source_seq=excluded.source_seq, data_hash=excluded.data_hash`,
  [table, logicalRecordId(table, id), clock, source, String(seq), hash]);
}

export function readUpsertVersion(db: SqlExecutor, change: EngineChange, live: DbJson, incomingTime: string) {
  if (!change.source_seq || !change.source_device_id || !isJsonObject(live)) return;
  const clock = rowClock(change.table_name, live);
  if (!clock || lwwTimestampMillis(clock) !== lwwTimestampMillis(incomingTime) || !tableExists(db, '__sync_upsert_versions')) return;
  const row = db.get<{ source_device_id: string; source_seq: string; data_hash: string }>(
    'SELECT source_device_id, source_seq, data_hash FROM __sync_upsert_versions WHERE table_name=?1 AND record_id=?2 AND updated_at=?3',
    [change.table_name, logicalRecordId(change.table_name, change.record_id), clock],
  );
  if (!row || row.data_hash !== computeConflictDataHash(live)) return;
  return { changedAt: clock, sourceDeviceId: row.source_device_id, sourceSeq: BigInt(row.source_seq),
    rowWriterId: lwwWriterId(live, null) };
}
