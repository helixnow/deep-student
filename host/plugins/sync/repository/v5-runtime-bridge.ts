import { defineQuery, type DatabaseHandle, type SqlExecutor } from '../../../platform/storage/api.ts';
import { stringifyJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import { logicalRecordId, syncMetadataRecordIds, tableExists } from './sqlite-values.ts';
import { readV5RowMeta, writeV5RowMeta } from './v5-row-metadata.ts';
import { compareLwwTimestamps } from '../src/lww.ts';
import type { EngineChange } from '../src/change-payload.ts';
import { ensureV5SyncTables } from './v5-vaults.ts';

export interface V5ColumnVersionRow {
  col_hlc: string;
  col_dev: string;
  value_hash: string;
}

export function readV5ColumnVersion(
  db: SqlExecutor,
  databaseName: string,
  tableName: string,
  recordId: string,
  colName: string,
): V5ColumnVersionRow | undefined {
  const ids = syncMetadataRecordIds(tableName, recordId);
  const rows = db.all<V5ColumnVersionRow>(`SELECT col_hlc,col_dev,value_hash FROM __sync_v5_column_versions
    WHERE database_name=? AND table_name=? AND col_name=? AND record_id IN (${ids.map(() => '?').join(',')})`,
  [databaseName, tableName, colName, ...ids]);
  let latest: V5ColumnVersionRow | undefined;
  for (const row of rows) {
    if (!latest || compareLwwTimestamps(row.col_hlc, row.col_dev, '', latest.col_hlc, latest.col_dev, '') > 0) latest = row;
  }
  return latest;
}

export function listV5UnknownFieldRecordIds(db: SqlExecutor, tableName: string): Array<{ record_id: string }> {
  const rows = db.all<{ record_id: string }>('SELECT record_id FROM __sync_unknown_fields WHERE table_name=?', [tableName]);
  return [...new Set(rows.map(row => logicalRecordId(tableName, row.record_id)))].map(record_id => ({ record_id }));
}

export { readV5RowMeta as getV5RowMetaRow };

export function updateV5RowMetaVersions(
  db: SqlExecutor,
  colVersionsJson: string,
  tableName: string,
  recordId: string,
): void {
  const meta = readV5RowMeta(db, tableName, recordId);
  if (meta) writeV5RowMeta(db, tableName, recordId, { ...meta, col_versions_json: colVersionsJson });
}

export function upsertV5ColumnVersion(
  db: SqlExecutor,
  databaseName: string,
  tableName: string,
  recordId: string,
  colName: string,
  hlc: string,
  valHash: string,
  dev: string,
): void {
  db.run(
    `INSERT INTO __sync_v5_column_versions VALUES(?,?,?,?,?,?,?) ON CONFLICT(database_name,table_name,record_id,col_name)
      DO UPDATE SET col_hlc=excluded.col_hlc,value_hash=excluded.value_hash,col_dev=excluded.col_dev`,
    [databaseName, tableName, recordId, colName, hlc, valHash, dev],
  );
}

export function deleteV5ColumnVersion(
  db: SqlExecutor,
  databaseName: string,
  tableName: string,
  recordId: string,
  colName: string,
): void {
  const ids = syncMetadataRecordIds(tableName, recordId);
  db.run(`DELETE FROM __sync_v5_column_versions WHERE database_name=? AND table_name=? AND col_name=?
    AND record_id IN (${ids.map(() => '?').join(',')})`, [databaseName, tableName, colName, ...ids]);
}

export function listV5ColumnVersionNames(
  db: SqlExecutor,
  databaseName: string,
  tableName: string,
  recordId: string,
): Array<{ col_name: string }> {
  const ids = syncMetadataRecordIds(tableName, recordId);
  return db.all<{ col_name: string }>(`SELECT DISTINCT col_name FROM __sync_v5_column_versions
    WHERE database_name=? AND table_name=? AND record_id IN (${ids.map(() => '?').join(',')})`,
  [databaseName, tableName, ...ids]);
}

export function upsertV5RowMeta(
  db: SqlExecutor,
  tableName: string,
  recordId: string,
  floor: string | null,
  floorDev: string | null,
  colVersionsJson: string,
): void {
  writeV5RowMeta(db, tableName, recordId, {
    floor_deleted_hlc: floor, floor_deleted_dev: floorDev, col_versions_json: colVersionsJson,
  });
}

export function ensureV5RuntimeStateDb(
  db: DatabaseHandle,
  repoId: string,
  deviceId: string,
  defaultIncarnation: string,
  zeroHlc: string,
  decodeBoundChange: (payloadJson: string) => EngineChange,
): {
  state: { incarnation: string; seq: string; hlc: string };
  receipts: Array<{ device: string; incarnation: string; seq: string }>;
} {
  db.exec(`CREATE TABLE IF NOT EXISTS __sync_v5_runtime_state(repo TEXT NOT NULL, device TEXT NOT NULL, incarnation TEXT NOT NULL, seq TEXT NOT NULL, hlc TEXT NOT NULL, PRIMARY KEY(repo,device));
    CREATE TABLE IF NOT EXISTS __sync_v5_runtime_ops(repo TEXT NOT NULL, device TEXT NOT NULL, incarnation TEXT NOT NULL, seq TEXT NOT NULL, payload TEXT NOT NULL, published INTEGER NOT NULL, local_captured INTEGER NOT NULL DEFAULT 0, previous_local_hash BLOB, previous_local_hlc TEXT, head_attempted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(repo,device,incarnation,seq));
    CREATE TABLE IF NOT EXISTS __sync_v5_oversize_quarantine(repo TEXT NOT NULL, device TEXT NOT NULL, db_name TEXT NOT NULL, log_id INTEGER NOT NULL, table_name TEXT NOT NULL, record_id TEXT NOT NULL, operation TEXT NOT NULL, byte_len INTEGER NOT NULL, PRIMARY KEY(repo,device,db_name,log_id,table_name,record_id,operation));
    CREATE TABLE IF NOT EXISTS __sync_v5_runtime_receipts(repo TEXT NOT NULL, device TEXT NOT NULL, incarnation TEXT NOT NULL, seq TEXT NOT NULL, PRIMARY KEY(repo,device,incarnation,seq));
    CREATE TABLE IF NOT EXISTS __sync_v5_pending_gc(repo TEXT NOT NULL, obj_key TEXT NOT NULL, PRIMARY KEY(repo,obj_key));
    CREATE TABLE IF NOT EXISTS __sync_v5_change_log_bindings_v2(repo TEXT NOT NULL, device TEXT NOT NULL, database_name TEXT NOT NULL, change_log_id TEXT NOT NULL, table_name TEXT NOT NULL, record_id TEXT NOT NULL, operation TEXT NOT NULL, incarnation TEXT NOT NULL, seq TEXT NOT NULL, changed_at TEXT, PRIMARY KEY(repo,device,database_name,change_log_id,table_name,record_id,operation));
    CREATE INDEX IF NOT EXISTS __sync_v5_journal_lookup ON __sync_v5_change_log_bindings_v2(repo,database_name,change_log_id);
    CREATE INDEX IF NOT EXISTS __sync_v5_journal_op_lookup ON __sync_v5_change_log_bindings_v2(repo,device,incarnation,seq);`);
  const outboxColumns = db.all<{ name: string }>('PRAGMA table_info(__sync_v5_runtime_ops)');
  if (!outboxColumns.some(col => col.name === 'local_captured')) {
    db.exec('ALTER TABLE __sync_v5_runtime_ops ADD COLUMN local_captured INTEGER NOT NULL DEFAULT 0');
  }
  if (!outboxColumns.some(col => col.name === 'previous_local_hash')) {
    db.exec('ALTER TABLE __sync_v5_runtime_ops ADD COLUMN previous_local_hash BLOB');
  }
  if (!outboxColumns.some(col => col.name === 'head_attempted')) {
    db.exec('ALTER TABLE __sync_v5_runtime_ops ADD COLUMN head_attempted INTEGER NOT NULL DEFAULT 0');
  }
  db.exec('CREATE INDEX IF NOT EXISTS __sync_v5_pending_ops ON __sync_v5_runtime_ops(repo,head_attempted,device,incarnation) WHERE published=0');
  if (!outboxColumns.some(col => col.name === 'previous_local_hlc')) {
    db.exec('ALTER TABLE __sync_v5_runtime_ops ADD COLUMN previous_local_hlc TEXT');
  }
  if (!db.all<{ name: string }>('PRAGMA table_info(__sync_v5_change_log_bindings_v2)').some(col => col.name === 'changed_at')) {
    db.exec('ALTER TABLE __sync_v5_change_log_bindings_v2 ADD COLUMN changed_at TEXT');
  }
  for (const table of ['__sync_v5_unconfirmed_heads', '__sync_v5_head_intents']) {
    if (!tableExists(db, table)) continue;
    db.transaction(tx => {
      for (const row of tx.all<{ repo: string; device: string; commit_json: string }>(
        `SELECT repo,device,commit_json FROM ${table}`,
      )) {
        const { ops } = JSON.parse(row.commit_json) as { ops: V5HeadOp[] };
        for (const op of ops) markV5OpHeadAttempted(tx, row.repo, { ...op, deviceId: row.device });
      }
      tx.run(`DELETE FROM ${table}`);
    }, { behavior: 'immediate' });
  }
  if (tableExists(db, '__sync_v5_change_log_bindings')) {
    db.transaction(tx => {
      for (const row of tx.all<{ repo: string; device: string; database_name: string; change_log_id: string; incarnation: string; seq: string; payload: string }>(
        `SELECT b.*,o.payload FROM __sync_v5_change_log_bindings b JOIN __sync_v5_runtime_ops o
         ON o.repo=b.repo AND o.device=b.device AND o.incarnation=b.incarnation AND o.seq=b.seq`)) {
        const change = decodeBoundChange(row.payload);
        tx.run('INSERT OR IGNORE INTO __sync_v5_change_log_bindings_v2 VALUES(?,?,?,?,?,?,?,?,?,NULL)', [
          row.repo,
          row.device,
          row.database_name,
          row.change_log_id,
          change.table_name,
          change.record_id,
          change.operation,
          row.incarnation,
          row.seq,
        ]);
      }
      tx.run('DELETE FROM __sync_v5_change_log_bindings');
    });
  }
  db.run('INSERT OR IGNORE INTO __sync_v5_runtime_state(repo,device,incarnation,seq,hlc) VALUES(?,?,?,?,?)', [repoId, deviceId, defaultIncarnation, '0', zeroHlc]);
  const state = db.one<{ incarnation: string; seq: string; hlc: string }>(
    'SELECT * FROM __sync_v5_runtime_state WHERE repo=? AND device=?',
    [repoId, deviceId],
  );
  return { state, receipts: listV5RuntimeReceipts(db, repoId) };
}

export function listV5RuntimeReceipts(db: SqlExecutor, repoId: string): { device: string; incarnation: string; seq: string }[] {
  return db.all<{ device: string; incarnation: string; seq: string }>(
    'SELECT * FROM __sync_v5_runtime_receipts WHERE repo=?',
    [repoId],
  );
}

export function ensureV5TargetDatabaseTables(target: SqlExecutor): void {
  ensureV5SyncTables(target);
  target.exec(`CREATE TABLE IF NOT EXISTS __sync_v5_column_versions(
    database_name TEXT NOT NULL, table_name TEXT NOT NULL, record_id TEXT NOT NULL,
    col_name TEXT NOT NULL, col_hlc TEXT NOT NULL, value_hash TEXT NOT NULL, col_dev TEXT NOT NULL,
    PRIMARY KEY(database_name,table_name,record_id,col_name));`);
  target.exec(`CREATE TABLE IF NOT EXISTS __sync_quarantine_records(
    device TEXT NOT NULL, incarnation TEXT NOT NULL, seq TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY(device,incarnation,seq));`);
}

export function insertV5RuntimeReceipt(
  tx: SqlExecutor,
  repoId: string,
  deviceId: string,
  incarnationId: string,
  seqStr: string,
): void {
  tx.run('INSERT OR IGNORE INTO __sync_v5_runtime_receipts VALUES(?,?,?,?)', [repoId, deviceId, incarnationId, seqStr]);
}

export function insertV5QuarantineRecord(
  tx: SqlExecutor,
  deviceId: string,
  incarnationId: string,
  seqStr: string,
  payload: string,
): void {
  tx.run('INSERT OR IGNORE INTO __sync_quarantine_records VALUES(?,?,?,?)', [deviceId, incarnationId, seqStr, payload]);
}

export function deleteV5QuarantineRecord(
  tx: SqlExecutor,
  deviceId: string,
  incarnationId: string,
  seqStr: string,
): void {
  tx.run('DELETE FROM __sync_quarantine_records WHERE device=? AND incarnation=? AND seq=?', [deviceId, incarnationId, seqStr]);
}

export function listV5QuarantinePayloads(db: SqlExecutor): Array<{ payload: string }> {
  return db.all<{ payload: string }>(`SELECT q.payload FROM __sync_quarantine_records q
    WHERE NOT EXISTS (SELECT 1 FROM __sync_applied_ops a
      WHERE a.source_device_id = q.device AND a.incarnation_id = q.incarnation
        AND a.source_seq = CAST(q.seq AS INTEGER) AND a.op_ordinal = 0 AND a.materialization_state = 'quarantined')
    ORDER BY length(q.seq), q.seq`);
}

export function listV5UnknownFieldTables(db: SqlExecutor): Array<{ table_name: string }> {
  return db.all<{ table_name: string }>('SELECT DISTINCT table_name FROM __sync_unknown_fields');
}

export function updateV5RuntimeHlc(tx: SqlExecutor, hlc: string, repoId: string, deviceId: string): void {
  tx.run('UPDATE __sync_v5_runtime_state SET hlc=? WHERE repo=? AND device=?', [hlc, repoId, deviceId]);
}

export function readV5RuntimeHlc(db: SqlExecutor, repoId: string, deviceId: string): string {
  return db.one<{ hlc: string }>('SELECT hlc FROM __sync_v5_runtime_state WHERE repo=? AND device=?', [repoId, deviceId]).hlc;
}

export interface V5HeadOp {
  deviceId: string;
  incarnationId: string;
  seq: string;
}

export function markV5OpHeadAttempted(tx: SqlExecutor, repo: string, op: V5HeadOp): void {
  tx.run(`UPDATE __sync_v5_runtime_ops SET head_attempted=1
    WHERE repo=? AND device=? AND incarnation=? AND seq=? AND published=0`,
  [repo, op.deviceId, op.incarnationId, op.seq]);
}

export function listV5PendingGcKeys(db: SqlExecutor, repoId: string): Array<{ obj_key: string }> {
  return db.all<{ obj_key: string }>('SELECT obj_key FROM __sync_v5_pending_gc WHERE repo=?', [repoId]);
}

export function deleteV5PendingGcKey(db: SqlExecutor, repoId: string, objKey: string): void {
  db.run('DELETE FROM __sync_v5_pending_gc WHERE repo=? AND obj_key=?', [repoId, objKey]);
}

export function insertV5PendingGcKey(db: SqlExecutor, repoId: string, objKey: string): void {
  db.run('INSERT OR IGNORE INTO __sync_v5_pending_gc VALUES(?,?)', [repoId, objKey]);
}

export function readV5RuntimeSeq(tx: SqlExecutor, repoId: string, deviceId: string): bigint {
  return BigInt(tx.one<{ seq: string }>('SELECT seq FROM __sync_v5_runtime_state WHERE repo=? AND device=?', [repoId, deviceId]).seq);
}

export interface V5JournalBinding extends V5HeadOp {
  bindingId: string;
  table_name: string;
  record_id: string;
  operation: string;
  changed_at: string | null;
  published: number;
  local_captured: number;
  head_attempted: number;
  op_payload: string;
  dependent_payload: string | null;
}

export function listV5JournalBindings(
  db: SqlExecutor, repo: string, database: string, logId: number | bigint,
): V5JournalBinding[] {
  return db.all(`SELECT CAST(b.rowid AS TEXT) AS bindingId, b.table_name, b.record_id, b.operation, b.changed_at,
      b.device AS deviceId, b.incarnation AS incarnationId, b.seq, o.published, o.local_captured, o.head_attempted, o.payload AS op_payload,
      CASE WHEN b.table_name IN ('note_document_formats','note_document_revisions','note_learning_relations')
        THEN o.payload END AS dependent_payload
    FROM __sync_v5_change_log_bindings_v2 b
    JOIN __sync_v5_runtime_ops o ON o.repo=b.repo AND o.device=b.device AND o.incarnation=b.incarnation AND o.seq=b.seq
    WHERE b.repo=? AND b.database_name=? AND b.change_log_id=?`, [repo, database, String(logId)]);
}

export function retireV5JournalBinding(db: SqlExecutor, binding: V5JournalBinding): void {
  db.run('DELETE FROM __sync_v5_change_log_bindings_v2 WHERE rowid=?', [BigInt(binding.bindingId)]);
}

export function getV5ChangeLogBinding(
  db: SqlExecutor, repo: string, device: string, incarnation: string, seq: string,
): { database_name: string; change_log_id: string; table_name: string; record_id: string; operation: string; changed_at: string | null } | undefined {
  return db.get(`SELECT database_name, change_log_id, table_name, record_id, operation, changed_at
    FROM __sync_v5_change_log_bindings_v2 WHERE repo=? AND device=? AND incarnation=? AND seq=?`, [repo, device, incarnation, seq]);
}

export function recordV5OversizeQuarantine(
  tx: SqlExecutor,
  key: readonly [string, string, string, string | number | bigint, string, string, string],
  byteLen: number,
): boolean {
  const existing = tx.pluck<number | bigint>(
    'SELECT byte_len FROM __sync_v5_oversize_quarantine WHERE repo=? AND device=? AND db_name=? AND log_id=? AND table_name=? AND record_id=? AND operation=?',
    [...key],
  );
  if (Number(existing) !== byteLen) {
    tx.run('INSERT OR REPLACE INTO __sync_v5_oversize_quarantine VALUES(?,?,?,?,?,?,?,?)', [...key, byteLen]);
  }
  return existing === undefined;
}

export function insertV5RuntimeOp(
  tx: SqlExecutor,
  repoId: string,
  deviceId: string,
  incarnationId: string,
  seqStr: string,
  payload: string,
): void {
  tx.run(
    'INSERT INTO __sync_v5_runtime_ops(repo,device,incarnation,seq,payload,published,local_captured) VALUES(?,?,?,?,?,0,0)',
    [repoId, deviceId, incarnationId, seqStr, payload],
  );
}

export function insertV5ChangeLogBinding(
  tx: SqlExecutor,
  repoId: string,
  deviceId: string,
  dbName: string,
  changeLogId: string,
  tableName: string,
  recordId: string,
  operation: string,
  incarnationId: string,
  seqStr: string,
  changedAt: string | null = null,
): void {
  tx.run('INSERT INTO __sync_v5_change_log_bindings_v2 VALUES(?,?,?,?,?,?,?,?,?,?)', [
    repoId,
    deviceId,
    dbName,
    changeLogId,
    tableName,
    recordId,
    operation,
    incarnationId,
    seqStr,
    changedAt,
  ]);
}

export function updateV5RuntimeSeqAndHlc(
  tx: SqlExecutor,
  seqStr: string,
  hlc: string,
  repoId: string,
  deviceId: string,
): void {
  tx.run('UPDATE __sync_v5_runtime_state SET seq=?, hlc=? WHERE repo=? AND device=?', [seqStr, hlc, repoId, deviceId]);
}

export function listV5PendingLocalCaptureOps(
  db: SqlExecutor,
  repoId: string,
  deviceId: string,
): Array<{ payload: string; previous_local_hash: Uint8Array | null; previous_local_hlc: string | null; head_attempted: number }> {
  return db.all(
    'SELECT payload,previous_local_hash,previous_local_hlc,head_attempted FROM __sync_v5_runtime_ops WHERE repo=? AND device=? AND local_captured=0 ORDER BY length(seq),seq',
    [repoId, deviceId],
  );
}

export function listV5CapturedLocalOps(db: SqlExecutor, repoId: string, deviceId: string): Array<{ payload: string }> {
  return db.all<{ payload: string }>(
    'SELECT payload FROM __sync_v5_runtime_ops WHERE repo=? AND device=? AND local_captured=1',
    [repoId, deviceId],
  );
}

export function markV5OpLocalCaptured(
  db: SqlExecutor,
  repoId: string,
  deviceId: string,
  incarnationId: string,
  seqStr: string,
): void {
  db.run(
    'UPDATE __sync_v5_runtime_ops SET local_captured=1,previous_local_hash=NULL,previous_local_hlc=NULL WHERE repo=? AND device=? AND incarnation=? AND seq=?',
    [repoId, deviceId, incarnationId, seqStr],
  );
}

export function listV5PendingChangeLogRows(
  db: SqlExecutor, table?: string,
): Array<V5JournalEntry & { id: bigint }> {
  return db.all(defineQuery<readonly string[], V5JournalEntry & { id: bigint }>(
    'SELECT * FROM __change_log WHERE sync_version=0' + (table === undefined ? '' : ' AND table_name=?') + ' ORDER BY id ASC',
    { options: { safeIntegers: true } }),
    table === undefined ? [] : [table],
  );
}

export interface V5JournalEntry {
  table_name: string;
  record_id: string;
  operation: string;
  changed_at: string;
  sync_version: number | bigint;
}

export function getV5JournalEntry(db: SqlExecutor, id: number | bigint, table?: string): V5JournalEntry | undefined {
  if (!tableExists(db, '__change_log')) return undefined;
  const query = 'SELECT table_name, record_id, operation, changed_at, sync_version FROM __change_log WHERE id=?1';
  return table === undefined ? db.get(query, [id]) : db.get(`${query} AND table_name=?2`, [id, table]);
}

export function listLaterV5JournalRecordIds(db: SqlExecutor, id: number | bigint, table: string): string[] {
  return db.all<{ record_id: string }>('SELECT DISTINCT record_id FROM __change_log WHERE id>?1 AND table_name=?2', [BigInt(id), table])
    .map(row => row.record_id);
}

export function markV5JournalEntrySynced(tx: SqlExecutor, id: bigint, journal: V5JournalEntry): void {
  tx.run(`UPDATE __change_log SET sync_version=? WHERE id=? AND sync_version=0
    AND table_name=? AND record_id=? AND UPPER(operation)=? AND changed_at=?`,
  [Math.floor(Date.now() / 1000), id, journal.table_name, journal.record_id, journal.operation.toUpperCase(), journal.changed_at]);
}

export function isolateV5OversizeOutboxOps(
  db: DatabaseHandle,
  repoId: string,
  deviceId: string,
  incarnationId: string,
  maxPlaintextBytes: number,
  decodeChange: (payload: string) => EngineChange,
  attemptedOnly: boolean,
): Array<{ change: EngineChange; newlyIsolated: boolean; changedAt: string | null }> {
  return db.transaction(tx => {
    const rows = tx.all<{ incarnation: string; seq: string; payload: string; published: number; head_attempted: number; byte_len: number }>(
      `SELECT incarnation,seq,payload,published,head_attempted,length(CAST(payload AS BLOB)) AS byte_len FROM __sync_v5_runtime_ops
       WHERE repo=? AND device=? AND incarnation=? AND (head_attempted=1 OR ?=0)
       AND (published=-1 OR (published=0 AND length(CAST(payload AS BLOB))>?))`,
      [repoId, deviceId, incarnationId, Number(attemptedOnly), maxPlaintextBytes],
    );
    return rows.map(row => {
      const input = decodeChange(row.payload);
      const binding = getV5ChangeLogBinding(tx, repoId, deviceId, row.incarnation, row.seq);
      const change = {
        ...input,
        database_name: binding?.database_name ?? input.database_name ?? 'vfs',
        change_log_id: binding ? BigInt(binding.change_log_id) : input.change_log_id,
        table_name: binding?.table_name ?? input.table_name,
        record_id: binding?.record_id ?? input.record_id,
      };
      const recorded = recordV5OversizeQuarantine(tx,
        [repoId, deviceId, change.database_name, change.change_log_id ?? -1, change.table_name, change.record_id,
          binding?.operation ?? change.operation], row.byte_len);
      if (row.published === 0 || row.head_attempted) tx.run(
        'UPDATE __sync_v5_runtime_ops SET published=-1,head_attempted=0 WHERE repo=? AND device=? AND incarnation=? AND seq=?',
        [repoId, deviceId, row.incarnation, row.seq],
      );
      return { change, changedAt: binding?.changed_at ?? null, newlyIsolated: recorded || row.published === 0 };
    });
  }, { behavior: 'immediate' });
}

export interface V5UnpublishedOp extends V5HeadOp {
  payload: string;
  head_attempted: number;
}

export function pendingV5Payloads(db: SqlExecutor, repo: string) {
  return db.iterate<{ payload: string }>(
    'SELECT payload FROM __sync_v5_runtime_ops WHERE repo=? AND published=0', [repo]);
}

export function listV5UnpublishedOps(db: SqlExecutor, repo: string, device?: string, attemptedOnly = false): V5UnpublishedOp[] {
  return db.all(`SELECT device AS deviceId,incarnation AS incarnationId,seq,payload,head_attempted FROM __sync_v5_runtime_ops
    WHERE repo=? AND published=0 AND (? IS NULL OR device=?) AND (?=0 OR head_attempted=1)
    ORDER BY device,incarnation,length(seq),seq`, [repo, device ?? null, device ?? null, Number(attemptedOnly)]);
}

export function updateV5UnpublishedOpPayload(
  db: SqlExecutor, repo: string, device: string, incarnation: string, seq: string, payload: string, previousHash: Uint8Array, previousHlc: string | null,
): void {
  db.run(`UPDATE __sync_v5_runtime_ops SET payload=?, local_captured=0, previous_local_hash=?, previous_local_hlc=?
    WHERE repo=? AND device=? AND incarnation=? AND seq=? AND published=0 AND head_attempted=0`,
  [payload, previousHash, previousHlc, repo, device, incarnation, seq]);
}

export function markV5OpPublished(
  tx: SqlExecutor,
  repoId: string,
  deviceId: string,
  incarnationId: string,
  seqStr: string,
): void {
  tx.run(
    'UPDATE __sync_v5_runtime_ops SET published=1,head_attempted=0 WHERE repo=? AND device=? AND incarnation=? AND seq=?',
    [repoId, deviceId, incarnationId, seqStr],
  );
}
