import { Connection } from '../../../platform/storage/connection.ts';
import { PROFILES } from '../../../platform/storage/profiles.ts';
import { purgePortablePrivateSettings, purgePortableTrash } from './portable-trash.ts';
import type { PortableReferences } from './portable-chat-trash.ts';

/** Only ever open the private staging copy, never the recovery point itself. */
export function cleanPortableDatabase(
  path: string, removePrivateSettings: boolean, excludeTrash: boolean, live?: PortableReferences,
): Set<string> {
  const db = new Connection(path, { label: 'zip-portable', profile: PROFILES.plain });
  try {
    if (removePrivateSettings) purgePortablePrivateSettings(db);
    return excludeTrash ? purgePortableTrash(db, live) : new Set();
  } finally {
    db.close();
  }
}
