/** commands_sync.rs:408-480,519-587,625-680. No retry-count abandonment. */
import { defineQuery, type SqlExecutor } from '../../../platform/storage/api.ts';
export type DeletionKind = 'blob' | 'asset' | 'workspace';
const keys = { blob: 'hash', asset: 'key', workspace: 'workspace_id' } as const;
export interface QueuedDeletion { id: string; path: string | null; size: bigint | null; deletedAt: string }
export function readDeletionQueue(db: SqlExecutor, kind: DeletionKind): QueuedDeletion[] {
  const table = `__${kind}_deletion_queue`;
  const exists = db.pluck<number>("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)", [table]);
  if (!exists) return [];
  const columns = kind === 'workspace' ? `${keys[kind]} AS id, deleted_at` : kind === 'blob' ? 'hash AS id, relative_path, size, deleted_at' : 'key AS id, size, deleted_at';
  const rows = db.all(defineQuery<[], Record<string, unknown>>(`SELECT ${columns} FROM ${table} ORDER BY retry_count ASC, deleted_at ASC LIMIT 500`, { options: { safeIntegers: true } }), []);
  const result: QueuedDeletion[] = [];
  for (const row of rows) {
    if (typeof row.id !== 'string' || typeof row.deleted_at !== 'string') continue;
    if (kind === 'blob' && row.relative_path !== null && typeof row.relative_path !== 'string') continue;
    if (kind !== 'workspace' && row.size !== null && typeof row.size !== 'bigint') continue;
    result.push({ id: row.id, path: kind === 'blob' ? row.relative_path as string | null : null,
      size: typeof row.size === 'bigint' && row.size >= 0n ? row.size : null, deletedAt: row.deleted_at });
  }
  return result;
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
