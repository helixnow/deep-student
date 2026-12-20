import { createHasherSync } from '../../../platform/crypto/sync.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';

export function scopedResourceHash(salt: string, body: string): string {
  return createHasherSync('SHA-256').update(`${salt}:${body}`).digestHex();
}

export function availableNoteResourceHash(tx: SqlExecutor, noteId: string, resourceId: string, body: string): string {
  const inUse = (hash: string) => tx.pluck('SELECT EXISTS(SELECT 1 FROM resources WHERE hash = ?1 AND id <> ?2)', [hash, resourceId]);
  let hash = scopedResourceHash(noteId, body);
  if (inUse(hash)) hash = scopedResourceHash(resourceId, body);
  while (inUse(hash)) hash = scopedResourceHash(globalThis.crypto.randomUUID(), body);
  return hash;
}
