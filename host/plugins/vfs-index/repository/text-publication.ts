import type { SqlExecutor } from '../../../platform/storage/api.ts';

export class SupersededTextIndex extends Error {
  constructor(resourceId: string) {
    super(`Text index input changed or was withdrawn for resource ${resourceId}`);
    this.name = 'SupersededTextIndex';
  }
}

/** No durable extra copy of user text. Capture the source before requesting
 * vectors, including the old generation (the new one is allocated later).
 * Older units can have a null content_hash, so compare their text as well. */
function textVersion(db: SqlExecutor, resourceId: string, unitId: string) {
  return db.get<{ stamp: string; content: string | null; hash: string }>(
    `SELECT r.hash, u.text_content AS content,
            json_array(r.created_at, r.updated_at, r.source_id, r.type, r.index_state,
                       u.created_at, u.updated_at, u.unit_index, u.text_source, u.content_hash,
                       u.text_generation, u.text_profile_id, u.text_state) AS stamp
     FROM vfs_index_units u JOIN resources r ON r.id = u.resource_id
     WHERE u.id = ?1 AND r.id = ?2 AND r.deleted_at IS NULL
       AND COALESCE(r.index_state, 'pending') <> 'disabled'
       AND u.text_state <> 'disabled'
       AND NOT EXISTS (SELECT 1 FROM notes n
           WHERE (n.id = r.source_id OR n.resource_id = r.id) AND n.deleted_at IS NOT NULL)`,
    [unitId, resourceId],
  );
}

export type TextPublicationCheck = (tx: SqlExecutor) => void;

export function freezeTextPublication(
  db: SqlExecutor, resourceId: string, unitId: string, expectedHash?: string,
): TextPublicationCheck {
  const original = textVersion(db, resourceId, unitId);
  if (!original || (expectedHash !== undefined && original.hash !== expectedHash)) {
    throw new SupersededTextIndex(resourceId);
  }
  return tx => {
    const current = textVersion(tx, resourceId, unitId);
    if (!current || original.hash !== current.hash
      || original.stamp !== current.stamp || original.content !== current.content) {
      throw new SupersededTextIndex(resourceId);
    }
  };
}

/** Cleanup and additional-page work can await after the primary commit. Never
 * label the subsequent resource revision as indexed with a previous hash. */
export function freezeTextResource(db: SqlExecutor, resourceId: string, hash: string): TextPublicationCheck {
  // OCR synchronization may legitimately start a text job in 'pending'.
  // Compare with the state captured after sync, not one fixed initial state.
  const read = (tx: SqlExecutor) => tx.pluck<string>(
    `SELECT json_array(r.created_at, r.updated_at, r.source_id, r.type, r.index_state)
     FROM resources r WHERE r.id = ?1 AND r.hash = ?2
       AND COALESCE(r.index_state, 'pending') <> 'disabled' AND r.deleted_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM notes n
           WHERE (n.id = r.source_id OR n.resource_id = r.id) AND n.deleted_at IS NOT NULL)`,
    [resourceId, hash],
  );
  const original = read(db);
  if (original === undefined) throw new SupersededTextIndex(resourceId);
  return tx => {
    if (read(tx) !== original) throw new SupersededTextIndex(resourceId);
  };
}
