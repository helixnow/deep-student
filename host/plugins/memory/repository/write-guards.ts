import type { DatabaseHandle, SqlExecutor } from '../../../platform/storage/api.ts';
import { defineQuery } from '../../../platform/storage/query.ts';
import { sha256HexSync } from '../../../platform/crypto/sync.ts';

export const digestFields = (fields: readonly unknown[]): string => sha256HexSync(JSON.stringify(fields));

const read = defineQuery<[string], { fingerprint: string }>(
  'SELECT fingerprint FROM memory_write_guards WHERE guard_key=?1', { name: 'memory.guard.read' });
const watch = defineQuery<[string]>(
  'INSERT OR IGNORE INTO memory_write_guards VALUES (?1, lower(hex(randomblob(16))), NULL)',
  { name: 'memory.guard.watch' });
const bind = defineQuery<[string, string, number]>(
  'INSERT OR IGNORE INTO memory_write_guards VALUES (?1, ?2, ?3)', { name: 'memory.guard.bind' });
const cleanup = defineQuery<[number]>(
  'DELETE FROM memory_write_guards WHERE expires_at IS NOT NULL AND expires_at < ?1',
  { name: 'memory.guard.sweep' });

const changed = defineQuery<[string, string], { found: number }>(
  `SELECT 1 AS found FROM memory_write_guards g
    WHERE g.guard_key IN (SELECT 'mutation:' || id FROM notes WHERE title=?1
      UNION ALL SELECT 'creation:' || id FROM notes WHERE ?2 != '0' AND title=?1
      UNION ALL SELECT 'mutation_lost')
      AND CAST(g.fingerprint AS INTEGER)>CAST(?2 AS INTEGER) LIMIT 1`,
  { name: 'memory.guard.changed' });

export function mutationEpoch(db: SqlExecutor): string {
  return readGuard(db, 'mutation_epoch');
}

/** A hard removal/rename loses the title binding. Fail closed for that window. */
export function changedSince(db: SqlExecutor, title: string, epoch: string): boolean {
  return !/^\d+$/.test(epoch) || db.get(changed, [title, epoch]) !== undefined;
}

export function hasFlushRevocation(db: SqlExecutor): boolean {
  return db.get(read, ['flush_revoked']) !== undefined;
}

export function readGuard(db: SqlExecutor, key: string): string {
  const value = db.get(read, [key])?.fingerprint;
  if (!value) throw new Error('CONFLICT(memory.fact.guard_missing): 记忆版本记录不可用');
  return value;
}

/** A deletion, restore or INSERT OR REPLACE drops the old watch in the database. */
export function watchNote(db: SqlExecutor, id: string): string {
  const key = 'note:' + id;
  const existing = db.get(read, [key]);
  if (existing !== undefined) return existing.fingerprint;
  db.run(watch, [key]);
  return readGuard(db, key);
}

/** Preserve the original request and precondition across failed attempts, without storing its text. */
export function bindRequest(db: SqlExecutor, kind: 'request' | 'before' | 'candidate', key: string,
  fingerprint: string, replay = false): void {
  const handle = kind + ':' + digestFields([key]);
  const now = Date.now();
  if (!replay) {
    db.run(cleanup, [now]);
    db.run(bind, [handle, fingerprint, now + 24 * 60 * 60 * 1000]);
  }
  if (db.get(read, [handle])?.fingerprint !== fingerprint) {
    throw new Error(kind === 'request'
      ? 'CONFLICT(memory.idempotency.payload_mismatch): 同一幂等键的请求、空间或授权已经变化'
      : 'CONFLICT(memory.fact.precondition): 原请求绑定的记忆已发生变化');
  }
}

const exact = defineQuery<[string, string], { id: string }>(
  `SELECT DISTINCT n.id FROM notes n CROSS JOIN folder_items fi ON fi.item_type='note' AND fi.item_id=n.id
   WHERE fi.folder_id=?1 AND n.title=?2 AND n.deleted_at IS NULL AND fi.deleted_at IS NULL
   ORDER BY n.id LIMIT 2`, { name: 'memory.guard.exact' });

/** Two matches suffice to reject an ambiguous title. Never expand scope to find a match. */
export function titleMatches(db: SqlExecutor, folderId: string, title: string): string[] {
  return db.all(exact, [folderId, title]).map(x => x.id);
}

export function spaceGuard(db: SqlExecutor, id: string | null | undefined): string | null {
  return id ? db.get(read, ['space:' + id])?.fingerprint ?? null : null;
}

const scopedRows = `FROM notes n JOIN folder_items fi ON fi.item_type='note' AND fi.item_id=n.id
   WHERE fi.folder_id IN (SELECT value FROM json_each(?1)) AND fi.deleted_at IS NULL AND n.deleted_at IS NULL`;
const armScope = defineQuery<[string]>(
  `INSERT OR IGNORE INTO memory_write_guards (guard_key, fingerprint)
   SELECT 'note:' || n.id, lower(hex(randomblob(16))) ${scopedRows}
     AND NOT EXISTS (SELECT 1 FROM memory_write_guards g WHERE g.guard_key = 'note:' || n.id)`,
  { name: 'memory.guard.armScope' });
type Header = { id: string; title: string; folder: string; resource: string; rev: string; token: string | null };
const selectHeader = `SELECT n.id, n.title, fi.folder_id folder, n.resource_id resource, n.updated_at rev,
  (SELECT fingerprint FROM memory_write_guards WHERE guard_key='note:' || n.id) token`;
const headers = defineQuery<[string], Header>(
  `${selectHeader} ${scopedRows} ORDER BY n.id, fi.folder_id`, { name: 'memory.guard.headers' });
// Drive a point lookup from idx_notes_title. A folder-first plan would rescan the whole folder per fact.
const lookup = defineQuery<[string, string], Header>(
  `${selectHeader} FROM notes n CROSS JOIN folder_items fi ON fi.item_type='note' AND fi.item_id=n.id
   WHERE n.title=?2 AND fi.folder_id IN (SELECT value FROM json_each(?1))
     AND fi.deleted_at IS NULL AND n.deleted_at IS NULL ORDER BY n.id, fi.folder_id`,
  { name: 'memory.guard.selectedTitle' });

/** Unknown targets before extraction. Read only headers, compare only the eventual title.
 * No transaction spans an await. No body is copied into the request manifest. */
export function captureTitles(db: DatabaseHandle, folders: string[],
  resolveFolder?: (folder: string | null) => string): (folder: string | null, title: string) => boolean {
  const scope = JSON.stringify(folders);
  const byTitle = new Map<string, Header[]>();
  db.transaction(tx => {
    tx.run(armScope, [scope]);
    for (const row of tx.all(headers, [scope])) {
      const list = byTitle.get(row.title) ?? [];
      list.push(row);
      byTitle.set(row.title, list);
    }
  }, { behavior: 'immediate' });
  return (folder, title) => {
    const id = resolveFolder?.(folder);
    const prior = byTitle.get(title) ?? [];
    const before = id === undefined ? prior : prior.filter(row => row.folder === id);
    const after = db.all(lookup, [id === undefined ? scope : JSON.stringify([id]), title]);
    return JSON.stringify(before) === JSON.stringify(after);
  };
}
