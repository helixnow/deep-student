import type { SqlExecutor } from '../../../../platform/storage/api.ts';
import { blobRow } from '../../repository/vfs-resolver-repository.ts';
import { readRootedFileBase64 } from '../runtime-roots.ts';
import type { VfsResolverLogger } from './model.ts';

/** Page paths come from synced previews. Use the same root checks for exam
 * and PDF pages, including legacy paths with Windows separators. */
export function readPageBase64(db: SqlExecutor, blobsDir: string, hash: string, logger: VfsResolverLogger): string | null {
  const path = blobRow(db, hash)?.relativePath;
  if (typeof path !== 'string' || !path || path.trim() !== path || /^(?:[a-z]:|[\\/])/i.test(path)) return null;
  try {
    return readRootedFileBase64(blobsDir, path.replaceAll('\\', '/'));
  } catch {
    logger.warn('[VfsResolver] Could not read VFS page image');
    return null;
  }
}
