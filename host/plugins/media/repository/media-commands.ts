/**
 * `dstu-media/src/media/{commands,pipeline}.rs` reads: media file rows, task
 * state. The `files.extracted_text` write goes through L11
 * `files.setMediaExtractedTextWithConn`.
 */
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { VfsReposService } from '../../vfs-repos/api.ts';

export interface MediaFileRow {
  id: string;
  file_name: string;
  mime_type: string;
  size: number;
  resource_id: string | null;
  blob_hash: string | null;
}

export interface MediaTaskRow {
  status: string | null;
  progress_json: string | null;
  error: string | null;
}

/** File keys from a task or a previous lookup must never be reinterpreted as resource IDs. */
export function loadMediaFileRow(conn: SqlExecutor, fileId: string): MediaFileRow | null {
  return conn.get<MediaFileRow>(
    `SELECT f.id, f.file_name, COALESCE(f.mime_type, '') AS mime_type,
            COALESCE(f.size, 0) AS size, f.resource_id, f.blob_hash
       FROM files f WHERE f.id = ?1 AND f.status = 'active' AND f.deleted_at IS NULL
        AND (f.resource_id IS NULL OR EXISTS (
          SELECT 1 FROM resources r WHERE r.id = f.resource_id AND r.deleted_at IS NULL
        ))`,
    [fileId],
  ) ?? null;
}

/** Resolve the caller's original key once, using the same source and alias rules as playback. */
export function resolveMediaFileRow(
  conn: SqlExecutor, repos: Pick<VfsReposService, 'attachments'>, id: string,
): MediaFileRow | null {
  const fileId = repos.attachments.resolveFileId(conn, id);
  return fileId === null ? null : loadMediaFileRow(conn, fileId);
}

/** `commands.rs::load_task_row`。 */
export function loadMediaTaskRow(conn: SqlExecutor, fileId: string): MediaTaskRow {
  return conn.get<MediaTaskRow>(
    'SELECT processing_status AS status, processing_progress AS progress_json, '
    + 'processing_error AS error FROM files WHERE id = ?1',
    [fileId],
  ) ?? { status: null, progress_json: null, error: null };
}
