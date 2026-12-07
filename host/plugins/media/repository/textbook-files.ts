/**
 * VFS `files`/`blobs` reads used by `src/cmd/textbooks.rs::vfs_get_file_blob_path`.
 * SQL stays in the lane repository as required by the host boundary rules.
 */
import type { SqlExecutor } from '../../../platform/storage/api.ts';

/** `SELECT blob_hash FROM files WHERE id = ?1`；无行与 NULL 都返回 null。 */
export function fileBlobHash(conn: SqlExecutor, id: string): string | null {
  return conn.pluck<string | null>('SELECT blob_hash FROM files WHERE id = ?1', [id]) ?? null;
}

/** `VfsBlobRepo::get_blob_with_conn` 的 relative_path 读取；无行返回 null。 */
export function blobRelativePath(conn: SqlExecutor, hash: string): string | null {
  return conn.pluck<string>('SELECT relative_path FROM blobs WHERE hash = ?1', [hash]) ?? null;
}

export interface VfsImageLookupRecord {
  readonly fileId: string;
  readonly fileName: string;
  readonly fileType: string;
  readonly mimeType: string | null;
  readonly blobRelativePath: string | null;
  readonly blobMimeType: string | null;
  readonly inlineData: string | null;
}

/**
 * Read-only lookup for `vfs://<fileId>` embedded note images (`files` + `blobs` + optional inline `resources`).
 * Matches by `files.id` first, then `files.resource_id`, ignoring soft-deleted rows.
 */
export function resolveVfsImageLookup(conn: SqlExecutor, idOrResourceId: string): VfsImageLookupRecord | null {
  const row = conn.get<{
    id: string;
    resource_id: string | null;
    blob_hash: string | null;
    compressed_blob_hash: string | null;
    file_name: string;
    file_type: string;
    mime_type: string | null;
  }>(
    `SELECT id, resource_id, blob_hash, compressed_blob_hash, file_name, "type" AS file_type, mime_type
       FROM files
      WHERE (id = ?1 OR resource_id = ?1) AND deleted_at IS NULL
      ORDER BY CASE WHEN id = ?1 THEN 0 ELSE 1 END
      LIMIT 1`,
    [idOrResourceId],
  );
  if (row === undefined) return null;

  const candidateHashes = [row.blob_hash, row.compressed_blob_hash].filter(
    (hash): hash is string => typeof hash === 'string' && hash.length > 0,
  );
  let resolvedRelativePath: string | null = null;
  let resolvedBlobMime: string | null = null;
  for (const hash of candidateHashes) {
    const blobRow = conn.get<{ relative_path: string; mime_type: string | null }>(
      'SELECT relative_path, mime_type FROM blobs WHERE hash = ?1',
      [hash],
    );
    if (blobRow !== undefined && typeof blobRow.relative_path === 'string' && blobRow.relative_path.length > 0) {
      resolvedRelativePath = blobRow.relative_path;
      resolvedBlobMime = typeof blobRow.mime_type === 'string' ? blobRow.mime_type : null;
      break;
    }
  }

  let inlineData: string | null = null;
  if (resolvedRelativePath === null && typeof row.resource_id === 'string' && row.resource_id.length > 0) {
    const resRow = conn.get<{ data: string | null }>(
      'SELECT data FROM resources WHERE id = ?1',
      [row.resource_id],
    );
    if (typeof resRow?.data === 'string' && resRow.data.length > 0) {
      inlineData = resRow.data;
    }
  }

  return {
    fileId: row.id,
    fileName: row.file_name,
    fileType: row.file_type,
    mimeType: row.mime_type,
    blobRelativePath: resolvedRelativePath,
    blobMimeType: resolvedBlobMime,
    inlineData,
  };
}
