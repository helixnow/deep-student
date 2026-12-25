/** commands_sync.rs:408-480,519-587,625-680. No retry-count abandonment. */
import { defineQuery, type SqlExecutor, type StorageService } from '../../../platform/storage/api.ts';
import { fs } from '../src/local-runtime.ts';
import { tableExists } from './sqlite-values.ts';
export type DeletionKind = 'blob' | 'asset' | 'workspace';
const keys = { blob: 'hash', asset: 'key', workspace: 'workspace_id' } as const;
export interface QueuedDeletion { id: string; path: string | null; size: bigint | null; deletedAt: string }
export const DELETION_BATCH_SIZE = 500;

/** Downloads must respect the entire local outbox, including later upload
 * batches. Never consume a row or mark it published on this read path. */
export function pendingDeletionKeys(storage: StorageService | undefined, kind: DeletionKind): string[] {
  const name = kind === 'workspace' ? 'chat_v2' : 'vfs';
  if (!storage || !fs.existsSync(storage.pathOf(name))) return [];
  const db = storage.database(name), table = `__${kind}_deletion_queue`;
  if (!tableExists(db, table)) return [];
  const filter = kind === 'workspace' && tableExists(db, 'workspace_index')
    ? ' WHERE NOT EXISTS (SELECT 1 FROM workspace_index i WHERE i.workspace_id=q.workspace_id AND i.deleted_at IS NULL)'
    : '';
  return db.all<{ id: string }>(`SELECT q.${keys[kind]} AS id FROM ${table} q${filter}`).map(row => row.id);
}

export function readDeletionQueue(db: SqlExecutor, kind: DeletionKind, eligible?: (row: QueuedDeletion) => boolean): QueuedDeletion[] {
  const table = `__${kind}_deletion_queue`;
  const exists = db.pluck<number>("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)", [table]);
  if (!exists) return [];
  const columns = kind === 'workspace' ? `${keys[kind]} AS id, deleted_at` : kind === 'blob' ? 'hash AS id, relative_path, size, deleted_at' : 'key AS id, size, deleted_at';
  // A full page of deferred keys must not hide the next eligible deletion.
  // Use one ordered cursor and stop as soon as the batch is full.
  // Readers need the local manifest to recognize a legacy plugin. Order
  // markers last before pagination, even if a sibling has more retries.
  // A standalone marker keeps its normal priority relative to other packages.
  const markers = kind === 'asset' ? `key IN (
    SELECT 'app_data/plugins/' || substr(path,1,instr(path,'/')) || 'manifest.json'
      FROM (SELECT substr(key,length('app_data/plugins/')+1) AS path FROM __asset_deletion_queue
            WHERE key GLOB 'app_data/plugins/*/*' AND key NOT GLOB 'app_data/plugins/*/manifest.json')
    ), ` : '';
  const sql = `SELECT ${columns} FROM ${table} ORDER BY ${markers}retry_count, deleted_at, id${eligible ? '' : ` LIMIT ${DELETION_BATCH_SIZE}`}`;
  const rows = db.iterate(defineQuery<[], Record<string, unknown>>(sql, { options: { safeIntegers: true } }), []);
  const result: QueuedDeletion[] = [];
  for (const row of rows) {
    if (typeof row.id !== 'string' || typeof row.deleted_at !== 'string') continue;
    if (kind === 'blob' && row.relative_path !== null && typeof row.relative_path !== 'string') continue;
    if (kind !== 'workspace' && row.size !== null && typeof row.size !== 'bigint') continue;
    const item = { id: row.id, path: kind === 'blob' ? row.relative_path as string | null : null,
      size: typeof row.size === 'bigint' && row.size >= 0n ? row.size : null, deletedAt: row.deleted_at };
    if (eligible && !eligible(item)) continue;
    result.push(item);
    if (result.length === DELETION_BATCH_SIZE) break;
  }
  return result;
}

/** Only called with the validated, flat legacy package name. Do not let a
 * new sibling queued during preflight get stranded behind its own marker. */
export function pendingPluginFiles(db: SqlExecutor, marker: string, eligible: (key: string) => boolean,
  sending?: ReadonlyMap<string, string>): boolean {
  if (!db.pluck("SELECT 1 FROM sqlite_master WHERE type='table' AND name='__asset_deletion_queue'")) return false;
  const prefix = marker.slice(0, -'manifest.json'.length);
  const rows = db.iterate(defineQuery<[string], { key: string; deleted_at: string }>(
    'SELECT key,deleted_at FROM __asset_deletion_queue WHERE key GLOB ?'), [prefix + '*']);
  for (const row of rows) {
    if (row.key !== marker && eligible(row.key) && sending?.get(row.key) !== row.deleted_at) return true;
  }
  return false;
}
export function finishDeletionQueue(db: SqlExecutor, kind: DeletionKind, rows: readonly QueuedDeletion[], success: boolean): void {
  const table = `__${kind}_deletion_queue`;
  for (const { id, deletedAt } of rows) {
    // A new deletion can replace this key while a provider PUT is in flight.
    const where = `WHERE ${keys[kind]}=?1 AND deleted_at=?2`;
    db.run(success ? `DELETE FROM ${table} ${where}`
      : `UPDATE ${table} SET retry_count=retry_count+1 ${where}`, [id, deletedAt]);
  }
}

/** Cancel in the same transaction as the queue removal. Its DELETE trigger
 * would otherwise mark an unpublished operation as successfully sent. */
export function cancelRetainedDeletions(db: SqlExecutor, kind: 'asset' | 'blob', rows: readonly QueuedDeletion[]): void {
  if (db.pluck<number>("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='__file_deletion_journal')")) {
    for (const { id, deletedAt } of rows) {
      db.run(`UPDATE __file_deletion_journal
          SET state='cancelled', cancelled_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'), last_error=NULL
        WHERE state='ready' AND target_kind=?3 AND entity_key=?1
          AND EXISTS(SELECT 1 FROM __${kind}_deletion_queue WHERE ${keys[kind]}=?1 AND deleted_at=?2)`, [id, deletedAt, kind]);
    }
  }
  finishDeletionQueue(db, kind, rows, true);
}
