import { createHasherSync } from '../../../platform/crypto/sync.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';

export function availableNoteResourceHash(tx: SqlExecutor, noteId: string, resourceId: string, body: string): string {
  const hashFor = (salt: string) => createHasherSync('SHA-256').update(`${salt}:${body}`).digestHex();
  const inUse = (hash: string) => tx.pluck('SELECT EXISTS(SELECT 1 FROM resources WHERE hash = ?1 AND id <> ?2)', [hash, resourceId]);
  let hash = hashFor(noteId);
  if (inUse(hash)) hash = hashFor(resourceId);
  while (inUse(hash)) hash = hashFor(globalThis.crypto.randomUUID());
  return hash;
}
