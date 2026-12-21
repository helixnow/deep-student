import type { SqlExecutor } from '../../../platform/storage/api.ts';

interface Header { id: string; sourceId: string | null; type: string; revision: string }

/** No note body, extracted text or blob is loaded by a version-only lookup. */
export function liveResourceHeader(conn: SqlExecutor, id: string): Header | null {
  return conn.get<Header>(`SELECT id, source_id AS sourceId, type, hash AS revision
    FROM resources WHERE id = ? AND deleted_at IS NULL`, [id]) ?? null;
}

/** File list nodes carry a content hash instead of a resource ID. Resolve the live placement. */
export function fileResourceIds(conn: SqlExecutor, ids: readonly string[]): Map<string, string> {
  if (!ids.length) return new Map();
  const rows = conn.all<{ id: string; resourceId: string }>(`
    SELECT id, resource_id AS resourceId FROM files WHERE deleted_at IS NULL AND resource_id IS NOT NULL
      AND id IN (SELECT value FROM json_each(?))`, [JSON.stringify(ids)]);
  return new Map(rows.map(r => [r.id, r.resourceId]));
}

export interface ResourceEvidence {
  resourceId: string;
  revision: string;
  indexState: string;
  textCoverage: 'disabled' | 'missing' | 'stale' | 'available';
  vectorCoverage: 'disabled' | 'missing' | 'stale' | 'unverified' | 'published';
}

interface IndexSnapshot {
  resourceId: string; revision: string; indexState: string; indexHash: string | null;
  textUnits: number; published: number; mismatches: number; disabled: number;
}

/** State of visible resources only. Unit presence cannot guarantee a search hit.
 * "published" reports SQLite's index state, not a live probe of the vector store. */
export function resourceEvidence(conn: SqlExecutor, ids: readonly string[]): Map<string, ResourceEvidence> {
  const out = new Map<string, ResourceEvidence>();
  if (!ids.length) return out;
  const rows = conn.all<IndexSnapshot>(`
    SELECT r.id AS resourceId, r.hash AS revision, COALESCE(r.index_state, 'unknown') AS indexState,
      r.index_hash AS indexHash, COUNT(NULLIF(u.text_content,'')) AS textUnits,
      SUM(CASE WHEN u.text_state = 'indexed' AND u.text_profile_id IS NOT NULL
        AND u.text_generation IS NOT NULL AND u.text_chunk_count > 0 THEN 1 ELSE 0 END) AS published,
      SUM(CASE WHEN r.type = 'note' AND u.text_content IS NOT NULL
        AND u.text_content IS NOT r.data THEN 1 ELSE 0 END) AS mismatches,
      SUM(CASE WHEN u.text_state = 'disabled' AND u.text_content IS NOT NULL THEN 1 ELSE 0 END) AS disabled
    FROM resources r LEFT JOIN vfs_index_units u ON u.resource_id = r.id
    WHERE r.id IN (SELECT value FROM json_each(?)) AND r.deleted_at IS NULL
    GROUP BY r.id`, [JSON.stringify([...new Set(ids)])]);
  for (const r of rows) {
    if (!r.revision) continue;
    const disabled = r.indexState === 'disabled' || r.disabled > 0;
    const stale = r.mismatches > 0 || (r.indexHash !== null && r.indexHash !== r.revision);
    out.set(r.resourceId, {
      resourceId: r.resourceId, revision: r.revision, indexState: r.indexState,
      textCoverage: disabled ? 'disabled' : !r.textUnits ? 'missing' : stale ? 'stale' : 'available',
      vectorCoverage: disabled ? 'disabled' : !r.textUnits ? 'missing' : stale ? 'stale'
        : r.indexState === 'indexed' && r.indexHash === r.revision && r.published === r.textUnits
          ? 'published' : 'unverified',
    });
  }
  return out;
}
