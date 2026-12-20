import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { isJsonObject, parseJsonLossless, stringifyJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import type { RestoredSyncRecord } from '../api.ts';
import { newBatchId, REASON_RESTORED_SOURCE } from '../src/history.ts';
import { ensureConflictTable } from './conflict-resolver.ts';
import { ensureHistoryTable } from './history.ts';
import { isAmbiguousLegacyCompositeRecordId, logicalSyncRecordKey, tableExists, tableHasColumn, tableInfo } from './sqlite-values.ts';

// The archive has no business-table target. Older clients which do not
// understand the reason must not be able to replay it as a live snapshot.
const ARCHIVE = '__restored_source';
export const RESTORED_PENDING = 'restored_pending';
const restoredKeys = `SELECT table_name,record_id,CASE WHEN json_valid(data_json) THEN json_extract(data_json,'$.operation') END AS operation,0 AS sync_version
  FROM __sync_conflicts WHERE resolution='${RESTORED_PENDING}'`;

/** Used only to compare incoming edits. This is intentionally never an upload source. */
export function localReviewChanges(db: SqlExecutor) {
  return tableHasColumn(db, '__sync_conflicts', 'resolution')
    ? `(SELECT table_name,record_id,operation,sync_version FROM __change_log WHERE sync_version=0 UNION ALL ${restoredKeys})`
    : '__change_log';
}

export function restoredLocalKeys(db: SqlExecutor) {
  return new Set(db.all<{ table_name: string; record_id: string; operation: string | null }>(restoredKeys)
    .filter(row => row.operation !== 'DELETE' || !isAmbiguousLegacyCompositeRecordId(row.table_name, row.record_id))
    .map(row => logicalSyncRecordKey(row.table_name, row.record_id)));
}

export function forgetRestoredKey(db: SqlExecutor, table: string, id: string) {
  db.run('DELETE FROM __sync_conflicts WHERE resolution=?1 AND table_name=?2 AND record_id=?3', [RESTORED_PENDING, table, id]);
}

/** Run inside the restore transaction, before any baseline UPDATE triggers.
 * Keep the local key, never the source device's publication queue. The
 * current business row is read at conflict time, even after a local edit. */
export function retainRestoreEvidence(db: SqlExecutor): void {
  const hasChanges = tableHasColumn(db, '__change_log', 'sync_version') &&
    db.get('SELECT 1 FROM __change_log WHERE sync_version=0 LIMIT 1');
  const hasConflicts = tableExists(db, '__sync_conflicts');
  const history = tableExists(db, '__sync_record_history');
  const quarantine = tableExists(db, '__sync_quarantine') &&
    db.get('SELECT 1 FROM __sync_quarantine LIMIT 1');
  const v5 = tableExists(db, '__sync_quarantine_records') &&
    db.get('SELECT 1 FROM __sync_quarantine_records LIMIT 1');
  const held = tableExists(db, '__sync_v5_unconfirmed_head_records') &&
    db.get('SELECT 1 FROM __sync_v5_unconfirmed_head_records LIMIT 1');
  if (hasChanges || hasConflicts || held) ensureConflictTable(db);
  if (hasChanges) {
    db.run(`DELETE FROM __sync_conflicts WHERE resolution=?1 AND EXISTS (
      SELECT 1 FROM __change_log l WHERE l.sync_version=0 AND l.table_name=__sync_conflicts.table_name
        AND l.record_id=__sync_conflicts.record_id)`, [RESTORED_PENDING]);
    db.run(`INSERT INTO __sync_conflicts(table_name,record_id,side,data_json,resolved_at,resolution)
      SELECT table_name,record_id,'local',json_object('operation',operation,'changed_at',changed_at),
        datetime('now'),?1 FROM __change_log WHERE id IN (
          SELECT MAX(id) FROM __change_log WHERE sync_version=0 GROUP BY table_name,record_id)`, [RESTORED_PENDING]);
  }
  if (held) {
    // The old publisher and its state DB are absent. Keep the key for
    // comparison without continuing its lock against the recipient's repo.
    db.run(`INSERT INTO __sync_conflicts(table_name,record_id,side,data_json,resolved_at,resolution)
      SELECT DISTINCT k.t,k.r,'local','{}',datetime('now'),?1 FROM (
        SELECT substr(record_key,1,instr(record_key,char(31))-1) AS t,
          substr(record_key,instr(record_key,char(31))+1) AS r
        FROM __sync_v5_unconfirmed_head_records WHERE instr(record_key,char(31))>1
      ) k WHERE k.r<>'' AND NOT EXISTS (
        SELECT 1 FROM __sync_conflicts p WHERE p.table_name=k.t AND p.record_id=k.r AND p.resolution=?1)`, [RESTORED_PENDING]);
    db.run('DELETE FROM __sync_v5_unconfirmed_head_records');
  }
  const priorConflicts = hasConflicts && db.get(
    'SELECT 1 FROM __sync_conflicts WHERE resolution IS NOT ?1 LIMIT 1', [RESTORED_PENDING]);
  if (!history && !quarantine && !v5 && !priorConflicts) return;
  ensureHistoryTable(db);
  if (history) {
    db.run(`UPDATE __sync_record_history SET reason=?1,table_name=?2,record_id=CAST(id AS TEXT),
      data_json=json_object('source','history','table_name',table_name,'record_id',record_id,
        'reason',reason,'side',NULL,'source_device_id',NULL,'created_at',created_at,'data_json',data_json)
      WHERE reason IS NOT ?1`, [REASON_RESTORED_SOURCE, ARCHIVE]);
  }
  const batch = newBatchId();
  const insert = `INSERT INTO __sync_record_history(batch_id,reason,table_name,record_id,existed,data_json)
    SELECT ?1, ?2, ?3,`;
  const args = [batch, REASON_RESTORED_SOURCE, ARCHIVE];
  if (priorConflicts) {
    // A blocked local edit can already have an acknowledged log entry.
    db.run(`INSERT INTO __sync_conflicts(table_name,record_id,side,data_json,resolved_at,resolution)
      SELECT c.table_name,c.record_id,'local',json_object('changed_at',MAX(c.detected_at)),datetime('now'),?1
      FROM __sync_conflicts c WHERE c.side='local' AND c.resolved_at IS NULL AND NOT EXISTS (
        SELECT 1 FROM __sync_conflicts p WHERE p.resolution=?1 AND p.table_name=c.table_name AND p.record_id=c.record_id)
      GROUP BY c.table_name,c.record_id`, [RESTORED_PENDING]);
    db.run(`${insert} 'conflict:' || id,1,json_object(
      'source','conflict','table_name',table_name,'record_id',record_id,
      'reason',COALESCE(resolution,CASE WHEN resolved_at IS NULL THEN 'unresolved' ELSE 'resolved' END),
      'side',side,'source_device_id',CASE WHEN json_valid(data_json) THEN json_extract(data_json,'$.device_id') END,
      'created_at',detected_at,'data_json',data_json)
      FROM __sync_conflicts WHERE resolution IS NOT ?4`, [...args, RESTORED_PENDING]);
    db.run('DELETE FROM __sync_conflicts WHERE resolution IS NOT ?1', [RESTORED_PENDING]);
  }
  if (quarantine) {
    const columns = new Set(tableInfo(db, '__sync_quarantine').map(col => col.name));
    const column = (name: string, fallback = 'NULL') => columns.has(name) ? name : fallback;
    db.run(`${insert} 'quarantine:' || id,1,json_object(
      'source','quarantine','table_name',table_name,'record_id',record_id,
      'reason',${column('error', "'quarantine'")},'side','cloud','source_device_id',${column('source_device_id')},
      'created_at',${column('first_seen', "datetime('now')")},'data_json',${column('payload_json')})
      FROM __sync_quarantine`, args);
    db.run('DELETE FROM __sync_quarantine');
  }
  if (v5) {
    db.run(`${insert} 'v5:' || json_array(device,incarnation,seq),1,json_object(
      'source','quarantine','table_name',COALESCE(NULLIF(json_extract(change,'$.table_name'),''),'__sync_quarantine_records'),
      'record_id',COALESCE(NULLIF(json_extract(change,'$.record_id'),''),seq),'reason','v5_quarantine',
      'side','cloud','source_device_id',device,'created_at',COALESCE(NULLIF(json_extract(change,'$.changed_at'),''),datetime('now')),
      'data_json',payload)
      FROM (SELECT *,CASE WHEN json_valid(payload) THEN CASE WHEN json_valid(json_extract(payload,'$.change'))
        THEN json_extract(payload,'$.change') END END AS change FROM __sync_quarantine_records)`, args);
    db.run('DELETE FROM __sync_quarantine_records');
  }
}

export function listRestoredSourceRows(
  db: SqlExecutor, batchId: string, offset: number, limit: number,
): RestoredSyncRecord[] {
  if (!tableExists(db, '__sync_record_history')) return [];
  const text = (value: DbJson | undefined) =>
    value == null ? null : typeof value === 'string' ? value : stringifyJsonLossless(value);
  return db.all<{ record_id: string; data_json: string | null; created_at: string }>(
    `SELECT record_id,data_json,created_at FROM __sync_record_history WHERE batch_id=?1 AND reason=?2 AND table_name=?3
      ORDER BY id LIMIT ?4 OFFSET ?5`, [batchId, REASON_RESTORED_SOURCE, ARCHIVE, limit, offset],
  ).map((row): RestoredSyncRecord => {
    let item: DbJson = null;
    try { if (row.data_json) item = parseJsonLossless(row.data_json); } catch { item = null; }
    if (!isJsonObject(item) || (item.source !== 'history' && item.source !== 'conflict' && item.source !== 'quarantine')) {
      return { source: 'history', table_name: ARCHIVE, reason: REASON_RESTORED_SOURCE,
        record_id: row.record_id, side: null, source_device_id: null, created_at: row.created_at, data_json: row.data_json };
    }
    return {
      source: item.source, table_name: text(item.table_name) || ARCHIVE, record_id: text(item.record_id) || row.record_id,
      reason: text(item.reason) || item.source, side: text(item.side), source_device_id: text(item.source_device_id),
      created_at: text(item.created_at) || row.created_at, data_json: text(item.data_json),
    };
  });
}
