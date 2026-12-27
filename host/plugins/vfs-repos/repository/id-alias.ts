import { logWarn } from './logger.ts';
import { StorageError, type SqlExecutor } from '../../../platform/storage/api.ts';
import { VfsRepositoryError } from '../types/common.ts';
import type { IdAliasRepository } from '../api.ts';

function aliasReadError(context: string, cause: unknown): Error {
  if (cause instanceof VfsRepositoryError) return cause;
  const message = `${context}: ${cause instanceof Error ? cause.message : String(cause)}`;
  return cause instanceof StorageError
    ? new VfsRepositoryError('VFS_STORAGE', message, undefined, cause)
    : new Error(message, { cause });
}

export function tableExists(conn: SqlExecutor, tableName: string): boolean {
  try {
    return Boolean(conn.pluck<number>("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)", [tableName]));
  } catch (error) {
    throw aliasReadError('检查快照表是否存在失败', error);
  }
}

export function resolveAliasWithLookup(tableName: string, recordId: string, lookup: (id: string) => string | null): string {
  let current = recordId;
  const seen = new Set<string>();
  for (;;) {
    if (seen.has(current)) {
      logWarn(`[sync] ID 别名存在循环，降级使用原始 record_id: ${tableName}.${recordId}`);
      return recordId;
    }
    seen.add(current);
    const next = lookup(current);
    if (next === null) return current;
    current = next;
  }
}

export function resolvePersistedIdAlias(conn: SqlExecutor, tableName: string, recordId: string): string {
  return resolveStoredAlias(conn, tableName, recordId);
}

// A synchronized alias can outlive a later local import. Stop at the first
// local row, including a tombstone, and let the caller decide visibility.
export function resolveFileAlias(conn: SqlExecutor, table: 'files' | 'resources', id: string): string {
  return resolveStoredAlias(conn, table, id, table);
}

function resolveStoredAlias(conn: SqlExecutor, tableName: string, recordId: string, localTable?: 'files' | 'resources'): string {
  if (!tableExists(conn, '__sync_id_aliases')) return recordId;
  const localGuard = localTable ? ` AND NOT EXISTS (SELECT 1 FROM ${localTable} WHERE id = ?2)` : '';
  const query = 'SELECT canonical_id FROM __sync_id_aliases WHERE table_name = ?1 AND remote_id = ?2' + localGuard;
  return resolveAliasWithLookup(tableName, recordId, current => {
    try {
      const next = conn.pluck<string>(query, [tableName, current]) ?? null;
      // A deleted row still owns its key, even midway through a chain.
      if (next && localTable && wasRecordDeleted(conn, localTable, current)) return null;
      return next;
    } catch (error) {
      throw aliasReadError('读取 ID 别名失败', error);
    }
  });
}

export const idAliasRepository: IdAliasRepository = { tableExists, resolveAliasWithLookup, resolvePersistedIdAlias, resolveFileAlias };

// Legacy links to an upload can have an empty placeholder instead of a
// file descriptor. A populated list records a selection of files. Losing
// one of them must never turn its file key into a different resource.
export function isUploadLink(conn: SqlExecutor, id: string, table: string | null): boolean {
  if (table !== null && table !== 'files') return false;
  const raw = conn.pluck<string | null>(`SELECT CASE
    WHEN external_hash IS NOT NULL THEN ''
    WHEN data IS NULL THEN NULL
    WHEN storage_mode = 'inline' AND length(CAST(data AS BLOB)) <= 65536 THEN data
    ELSE '' END FROM resources WHERE id = ?1`, [id]);
  if (raw === null) return table === null;
  if (!raw) return false;
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object') return false;
    if (Array.isArray(value)) {
      return !value.length || (value.length === 1 && value[0] !== null &&
        typeof value[0] === 'object' && !Array.isArray(value[0]) && !Object.keys(value[0]).length);
    }
    const entries = Object.entries(value);
    return entries.length === 1 && entries.some(([key, items]) =>
      (key === 'refs' || key === 'references') && Array.isArray(items) && !items.length);
  } catch {
    return false;
  }
}

export function wasRecordDeleted(conn: SqlExecutor, table: 'files' | 'resources', key: string): boolean {
  const params = [table, key];
  if (tableExists(conn, '__sync_delete_versions') && conn.pluck(
    'SELECT 1 FROM __sync_delete_versions WHERE table_name = ?1 AND record_id = ?2 LIMIT 1', params)) return true;
  if (tableExists(conn, '__change_log') && conn.pluck(
    "SELECT 1 FROM __change_log WHERE table_name = ?1 AND record_id = ?2 AND operation = 'DELETE' LIMIT 1", params)) return true;
  // Restoring a backup moves pending changes out of the publication queue.
  // Only a retained local delete is a tombstone.
  if (!conn.pluck(`SELECT 1 FROM pragma_table_info('__sync_conflicts') WHERE name = 'resolution'`)) return false;
  return !!conn.pluck(`SELECT 1 FROM __sync_conflicts
    WHERE table_name = ?1 AND record_id = ?2 AND side = 'local' AND resolution = 'restored_pending'
      AND CASE WHEN json_valid(data_json) THEN json_extract(data_json, '$.operation') END = 'DELETE'
    LIMIT 1`, params);
}

// Only ambiguous legacy placeholders can become upload links after change
// history expires. Preserve descriptors, external content and explicit owners.
export function detachPurgedFileLinks(conn: SqlExecutor, fileId: string): void {
  if (!fileId.startsWith('res_')) return;
  let after = '';
  for (;;) {
    const links: { id: string; source_table: string | null }[] = conn.all(`SELECT id, source_table FROM resources
      WHERE source_id = ?1 AND id > ?2 AND (source_table = 'files' OR source_table IS NULL)
        AND external_hash IS NULL AND type IN ('file', 'image', 'textbook')
        AND NOT EXISTS (SELECT 1 FROM files f WHERE f.resource_id = resources.id)
      ORDER BY id LIMIT 64`, [fileId, after]);
    for (const link of links) {
      after = link.id;
      if (isUploadLink(conn, link.id, link.source_table)) {
        conn.run('UPDATE resources SET source_id = NULL WHERE id = ?1 AND source_id = ?2', [link.id, fileId]);
      }
    }
    if (links.length < 64) return;
  }
}
