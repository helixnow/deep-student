/** L11 table-owner handoff for note_repo.rs; L10 retains the surrounding transaction/order/logs. */
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { reconcileNoteExcerpts } from './study-spaces.ts';
import type { AnchorEdgeAnchorObject, AnchorEdgeWireInput, NoteOwnerWrites } from '../api.ts';
import { databaseResult } from './errors.ts';

const repairKeys = {
  identity: 'maintenance.note_link_identity_repair_done',
  blocks: 'maintenance.note_block_links_backfill_done',
} as const;

type QuotedLink = { url: string; label: string; blockId?: string };

// Only the two document-backed excerpt kinds written by the note editor.
// Retain the original destination (including alias, quote and geometry).
function excerptEdge(noteId: string, link: QuotedLink): AnchorEdgeWireInput | null {
  // Markdown escapes parentheses that the canonical semantic URI leaves literal.
  const url = link.url.replaceAll('%28', '(').replaceAll('%29', ')');
  const blockId = link.blockId ?? '';
  if (url.length > 2048 || new TextEncoder().encode(url).length > 2048 || url.includes('#')) return null;
  const match = /^ds-anchor:\/\/v1\/(pdf|media)\/([^/?]+)\?(.+)$/.exec(url);
  if (!match || match[2]!.includes('..')) return null;
  let id: string;
  try {
    id = decodeURIComponent(match[2]!);
    if (/\p{Cc}/u.test(decodeURIComponent(url))) return null;
  } catch {
    return null;
  }
  const args = new URLSearchParams(match[3]);
  const validId = (value: string) => value.trim() && value.length <= 256 &&
    !value.split(/[\\/]/).some(part => part === '.' || part === '..');
  if (!validId(id) || !validId(args.get('alias') ?? id)) return null;
  const integer = (key: string, max: number) => {
    const raw = args.get(key);
    return raw && /^\d+$/.test(raw) && Number(raw) <= max ? Number(raw) : null;
  };
  const target: AnchorEdgeAnchorObject = { kind: match[1]!, resourceId: id };
  if (target.kind === 'pdf') {
    target.page = integer('page', 100_000);
    if (!target.page) return null;
    if (args.has('rect')) {
      const parts = args.get('rect')!.split(',');
      if (parts.length !== 4 || parts.some(part => !part.trim() || !Number.isFinite(Number(part)))) return null;
      const [x, y, w, h] = parts.map(Number) as [number, number, number, number];
      if (x < 0 || y < 0 || w <= 0 || h <= 0 || x + w > 1.000001 || y + h > 1.000001) return null;
      target.rect = { x, y, w, h };
    }
  } else {
    target.startMs = integer('t', 7 * 86_400_000);
    if (target.startMs === null) return null;
    if (args.has('end')) {
      const end = integer('end', 7 * 86_400_000);
      if (end === null) return null;
      target.endMs = Math.max(target.startMs, end);
    }
  }
  return {
    sourceKind: 'note', sourceResourceId: noteId, sourceSubId: blockId,
    sourceAnchor: { kind: 'note', resourceId: noteId, blockId },
    sourceLabel: args.get('quote') || link.label,
    targetAnchor: target, targetAnchorUri: url,
  };
}

export class NoteOwnerWritesRepo implements NoteOwnerWrites {
  syncNoteExcerptsWithConn(conn: SqlExecutor, noteId: string, excerpts: readonly QuotedLink[]): void {
    const links = excerpts.map(link => excerptEdge(noteId, link)).filter(edge => edge !== null);
    databaseResult(() => reconcileNoteExcerpts(conn, noteId, links));
  }

  bindNoteSourceIdWithConn(conn: SqlExecutor, resourceId: string, noteId: string): void {
    databaseResult(() => {
      conn.run('UPDATE resources SET source_id = ?1 WHERE id = ?2', [noteId, resourceId]);
    });
  }

  purgeNoteResourceRowWithConn(conn: SqlExecutor, resourceId: string): number {
    return databaseResult(() => conn.run('DELETE FROM resources WHERE id = ?1', [resourceId]).changes);
  }

  softDeleteNoteMembershipsWithConn(conn: SqlExecutor, noteId: string,
    deletedAt: string, updatedAtMs: number | bigint): number {
    return databaseResult(() => conn.run(`UPDATE folder_items SET deleted_at = ?1, updated_at = ?2
      WHERE item_type = 'note' AND item_id = ?3 AND deleted_at IS NULL`,
    [deletedAt, updatedAtMs, noteId]).changes);
  }

  restoreLatestDeletedNoteMembershipWithConn(conn: SqlExecutor, noteId: string,
    updatedAtMs: number | bigint): number {
    return databaseResult(() => {
      const row = conn.get<{ id: string }>(`SELECT id FROM folder_items
        WHERE item_type = 'note' AND item_id = ?1 AND deleted_at IS NOT NULL
        ORDER BY COALESCE(updated_at, created_at) DESC, created_at DESC LIMIT 1`, [noteId]);
      if (row === undefined) return 0;
      return conn.run('UPDATE folder_items SET deleted_at = NULL, updated_at = ?1 WHERE id = ?2',
        [updatedAtMs, row.id]).changes;
    });
  }

  disableNoteUnitsWithConn(conn: SqlExecutor, resourceId: string): number {
    return databaseResult(() => conn.run(`UPDATE vfs_index_units
      SET text_state = 'disabled', mm_state = 'disabled' WHERE resource_id = ?1`, [resourceId]).changes);
  }

  reenableNoteUnitsWithConn(conn: SqlExecutor, resourceId: string): number {
    return databaseResult(() => conn.run(`UPDATE vfs_index_units
      SET
        text_state = CASE
          WHEN text_state = 'disabled' AND (text_required = 1 OR TRIM(COALESCE(text_content, '')) <> '') THEN 'pending'
          ELSE text_state
        END,
        mm_state = CASE
          WHEN mm_state = 'disabled' AND (mm_required = 1 OR TRIM(COALESCE(image_blob_hash, '')) <> '') THEN 'pending'
          ELSE mm_state
        END
      WHERE resource_id = ?1
        AND (
          (text_state = 'disabled' AND (text_required = 1 OR TRIM(COALESCE(text_content, '')) <> ''))
          OR (mm_state = 'disabled' AND (mm_required = 1 OR TRIM(COALESCE(image_blob_hash, '')) <> ''))
        )`, [resourceId]).changes);
  }

  markNoteLinksBackfillDoneWithConn(conn: SqlExecutor, updatedAtMs: number | bigint): void {
    databaseResult(() => {
      conn.run(`INSERT OR REPLACE INTO vfs_indexing_config (key, value, updated_at)
        VALUES ('maintenance.note_links_backfill_done', 'true', ?1)`, [updatedAtMs]);
    });
  }

  readResourceDataByIdWithConn(conn: SqlExecutor, resourceId: string): { hash: string; data: string } | null {
    return databaseResult(() => {
      try {
        const row = conn.get<{ hash: string; data: string | null }>(
          'SELECT hash, data FROM resources WHERE id = ?',
          [resourceId],
        );
        if (row === undefined) return null;
        return { hash: row.hash, data: row.data ?? '' };
      } catch (error) {
        if (error instanceof Error && /no such column:\s*hash/i.test(error.message)) {
          const row = conn.get<{ data: string | null }>(
            'SELECT data FROM resources WHERE id = ?',
            [resourceId],
          );
          if (row === undefined) return null;
          return { hash: '', data: row.data ?? '' };
        }
        throw error;
      }
    });
  }

  readResourceDataMapWithConn(conn: SqlExecutor, resourceIds: readonly string[]): Map<string, string> {
    return databaseResult(() => {
      const map = new Map<string, string>();
      const unique = [...new Set(resourceIds.filter((id) => id.length > 0))];
      if (unique.length === 0) return map;
      const BATCH = 100;
      for (let start = 0; start < unique.length; start += BATCH) {
        const chunk = unique.slice(start, start + BATCH);
        const placeholders = chunk.map(() => '?').join(', ');
        for (const row of conn.all<{ id: string; data: string | null }>(
          `SELECT id, data FROM resources WHERE id IN (${placeholders})`,
          chunk,
        )) {
          map.set(row.id, row.data ?? '');
        }
      }
      return map;
    });
  }

  findResourceIdsByDataLikeWithConn(conn: SqlExecutor, likePattern: string): Set<string> {
    return databaseResult(() => {
      const rows = conn.all<{ id: string }>(
        "SELECT id FROM resources WHERE COALESCE(data, '') LIKE ? ESCAPE '\\'",
        [likePattern],
      );
      return new Set(rows.map((row) => row.id));
    });
  }

  listNoteResourceIdsByNoteIdWithConn(conn: SqlExecutor, noteId: string): string[] {
    return databaseResult(() =>
      conn
        .all<{ id: string }>("SELECT id FROM resources WHERE source_id = ? AND source_table = 'notes'", [noteId])
        .map((row) => row.id),
    );
  }

  isNoteLinkIdentityRepairDoneWithConn(conn: SqlExecutor, scope: keyof typeof repairKeys = 'identity'): boolean {
    return databaseResult(() => conn.get<{ value: string }>(
      'SELECT value FROM vfs_indexing_config WHERE key = ?1', [repairKeys[scope]],
    )?.value === 'true');
  }

  markNoteLinkIdentityRepairDoneWithConn(conn: SqlExecutor, updatedAtMs: number,
    scope: keyof typeof repairKeys = 'identity'): void {
    databaseResult(() => {
      conn.run(`INSERT OR REPLACE INTO vfs_indexing_config (key, value, updated_at)
        VALUES (?1, 'true', ?2)`, [repairKeys[scope], updatedAtMs]);
    });
  }

  isNoteLinksBackfillDoneWithConn(conn: SqlExecutor): boolean {
    return databaseResult(() => {
      const row = conn.get<{ value: string }>(
        "SELECT value FROM vfs_indexing_config WHERE key = 'maintenance.note_links_backfill_done'",
      );
      return row?.value === 'true';
    });
  }
}
