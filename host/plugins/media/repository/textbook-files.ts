/**
 * VFS `files`/`blobs` reads used by `src/cmd/textbooks.rs::vfs_get_file_blob_path`
 * and embedded note image resolution. Delegates all table SQL to the L11 `vfs-repos` owner.
 */
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import {
  lookupVfsImageAsset, readBlobRelativePath, readFileBlobHash,
} from '../../vfs-repos/api.ts';

/** `SELECT blob_hash FROM files WHERE id = ?1`; returns null on missing row or SQL NULL. */
export function fileBlobHash(conn: SqlExecutor, id: string): string | null {
  return readFileBlobHash(conn, id);
}

/** `VfsBlobRepo::get_blob_with_conn` relative_path lookup; returns null on missing row. */
export function blobRelativePath(conn: SqlExecutor, hash: string): string | null {
  return readBlobRelativePath(conn, hash);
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
  const resolved = lookupVfsImageAsset(conn, idOrResourceId);
  if (resolved === null) return null;
  return {
    fileId: resolved.fileId,
    fileName: resolved.fileName,
    fileType: resolved.fileType,
    mimeType: resolved.mimeType,
    blobRelativePath: resolved.blobRelativePath,
    blobMimeType: resolved.blobMimeType,
    inlineData: resolved.inlineData,
  };
}
