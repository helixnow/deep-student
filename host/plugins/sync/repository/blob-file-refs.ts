/** mod.rs:12593-12652: local references veto file-level tombstones. Read-only. */
import { dirname, join } from '../../../platform/util/path.ts';
import { collectBlobField, VFS_BLOB_FIELDS } from '../../backup/api.ts';
import { quoteIdentifier, tableColumnNames } from './sqlite-values.ts';
import { liveBlobReferences } from './apply-refcounts.ts';
import type { StorageService, DatabaseHandle, SqlExecutor } from '../../../platform/storage/api.ts';

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
export function referencedBlobHashes(db: SqlExecutor, hashes: readonly string[]): Set<string> {
  const referenced = new Set<string>();
  for (let offset = 0; offset < hashes.length; offset += 999) {
    const chunk = hashes.slice(offset, offset + 999);
    const rows = db.all<{ hash: string }>(
      `SELECT hash FROM blobs WHERE ref_count > 0 AND hash IN (${chunk.map(() => '?').join(',')})`,
      chunk,
    );
    for (const row of rows) referenced.add(row.hash);
  }
  const missing = hashes.filter(hash => !referenced.has(hash));
  for (const hash of liveBlobReferences(db, missing)) referenced.add(hash);
  return referenced;
}

export function blobHashesWithLocalRefs(storage: StorageService, blobsDir: string, hashes: Iterable<string>): Set<string> {
  const path = join(dirname(blobsDir), 'databases/vfs.db');
  const all = [...hashes];
  if (all.length === 0) return new Set();
  // Use the registered handle for OPFS, where re-opening a live database can
  // contend with the worker's exclusive access handle.
  let reader: DatabaseHandle | undefined;
  try {
    const db = storage.pathOf('vfs') === path
      ? storage.database('vfs')
      : (reader = storage.openFile(path, { profile: { readonly: true }, mustExist: true }));
    return referencedBlobHashes(db, all);
  } catch (error) {
    throw new Error(`无法核实本地附件引用，已停止处理删除记录: ${message(error)}`, { cause: error });
  } finally {
    if (reader) storage.close(reader);
  }
}

/** Only exclude files known to be in trash. Older libraries can contain loose
 * blobs without a catalog entry, and their contents must remain recoverable. */
export function trashOnlyBlobHashes(
  db: SqlExecutor,
  publishing: readonly { table_name: string; record_id: string }[] = [],
): Set<string> {
  const sources = { ...VFS_BLOB_FIELDS, vfs_index_units: ['image_blob_hash'] };
  const owners = Object.entries(sources).flatMap(([table, candidates]) => {
    const columns = new Set(tableColumnNames(db, table));
    const fields = candidates.filter(field => columns.has(field));
    return fields.length ? [{ table, fields, columns }] : [];
  });
  const excluded = new Set<string>();
  const retained = new Set<string>();
  // Ordinary incrementals may publish a recycle-bin row. A fresh snapshot
  // does not, and an unrelated later sync must not leak its raw attachment.
  const sending = new Map<string, Set<string>>();
  for (const { table_name, record_id } of publishing) {
    if (!Object.hasOwn(sources, table_name)) continue;
    const ids = sending.get(table_name) ?? new Set<string>();
    ids.add(record_id);
    sending.set(table_name, ids);
  }
  for (const deleted of [true, false]) {
    if (!deleted && !excluded.size) return excluded;
    for (const { table, fields, columns } of owners) {
      if (deleted && !columns.has('deleted_at')) continue;
      const ids = deleted && columns.has('id') ? sending.get(table) : undefined;
      const select = (ids ? ['id', ...fields] : fields).map(quoteIdentifier).join(',');
      const filters: string[] = [];
      if (columns.has('deleted_at')) filters.push(deleted ? 'deleted_at IS NOT NULL' : 'deleted_at IS NULL');
      if (table === 'qbank_import_jobs' && columns.has('status')) {
        filters.push("status IN ('ready','needs_review','partial')");
      }
      const where = filters.length ? ' WHERE ' + filters.join(' AND ') : '';
      for (const row of db.iterate<Record<string, unknown>>(`SELECT ${select} FROM ${quoteIdentifier(table)}${where}`)) {
        const refs = deleted && !ids?.has(String(row.id)) ? excluded : retained;
        for (const field of fields) {
          if (!collectBlobField(row[field], field, refs)) {
            throw new Error(`无法核实附件引用：${table}.${field}`);
          }
        }
      }
    }
  }
  for (const hash of retained) excluded.delete(hash);
  return excluded;
}
