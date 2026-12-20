import { fs } from './local-runtime.ts';
import { sanitizeAssetKey } from './asset-filenames.ts';
import type { SyncContext } from './dependencies.ts';

/** Query after applying records. A remote note or revision may have introduced
 * another reference to an attachment since the transfer started. */
export function retainedNoteAssetKeys(ctx: SyncContext): ReadonlySet<string> {
  const keys = new Set<string>();
  if (!fs.existsSync(ctx.storage.pathOf('vfs'))) return keys;
  const db = ctx.storage.database('vfs');
  for (const relative of ctx.notes.revisions.retainedAssetPaths(db)) {
    const key = sanitizeAssetKey(`active/${relative}`);
    if (key?.startsWith('active/notes_assets/')) keys.add(key);
  }
  return keys;
}
