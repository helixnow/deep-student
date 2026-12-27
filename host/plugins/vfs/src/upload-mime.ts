import { MEDIA_MIME } from '../../../platform/files/media-types.ts';
import { extname } from '../../../platform/util/path.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { VfsFile, VfsReposService } from '../../vfs-repos/api.ts';

export const UPLOAD_MIME: Readonly<Record<string, string>> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  bmp: 'image/bmp',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  heic: 'image/heic',
  heif: 'image/heif',
  pdf: 'application/pdf',
  ...MEDIA_MIME,
};

/** Recover missing browser metadata before validating size, type and content. */
export function resolveUploadMimeType(name: string, supplied: string): string {
  const type = supplied.trim().toLowerCase();
  if (type.startsWith('image/') || type === 'application/pdf') return type;
  if (type && type !== 'application/octet-stream' && type !== 'binary/octet-stream') return supplied;
  const ext = extname(name).slice(1).toLowerCase();
  return Object.hasOwn(UPLOAD_MIME, ext) ? UPLOAD_MIME[ext]! : supplied;
}

/** A differently named copy must not reclassify a file with a specific content type. */
export function repairReusedUploadMime(conn: SqlExecutor, repos: VfsReposService, file: VfsFile, mimeType: string): VfsFile {
  if (file.mimeType === mimeType || (!mimeType.startsWith('image/') && mimeType !== 'application/pdf')) return file;
  if (resolveUploadMimeType(file.fileName, file.mimeType ?? '') !== mimeType) return file;
  if (mimeType.startsWith('image/') && !['document', 'file', 'image'].includes(file.fileType)) return file;
  return repos.files.backfillUploadMime(conn, file, mimeType);
}
