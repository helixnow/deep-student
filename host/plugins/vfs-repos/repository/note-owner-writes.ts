/** L11 table-owner handoff for note_repo.rs; L10 retains the surrounding transaction/order/logs. */
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { NoteOwnerWrites } from '../api.ts';
import { databaseResult } from './errors.ts';

const repairKeys = {
  identity: 'maintenance.note_link_identity_repair_done',
  blocks: 'maintenance.note_block_links_backfill_done',
} as const;

export class NoteOwnerWritesRepo implements NoteOwnerWrites {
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
