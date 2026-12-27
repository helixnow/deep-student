/** L10 N5 / L10-V2-01: exact L11-owned writes formerly embedded in Rust note_repo.rs. */
import type { SqlExecutor } from '../../../platform/storage/api.ts';

/**
 * All methods use the caller's connection, without beginning/releasing a transaction.
 * The notes owner keeps reference checks, index cleanup, snapshots, logs and their original order.
 * SQLite failures retain VFS_STORAGE / `Database error: …` semantics.
 */
export interface NoteOwnerWrites {
  /** Reconcile only Markdown excerpt backlinks in the caller's note transaction. */
  syncNoteExcerptsWithConn(conn: SqlExecutor, noteId: string,
    excerpts: readonly { url: string; label: string; blockId?: string }[]): void;
  /** note_repo.rs:538: source_id only, no source_table/updated_at/ref_count change. */
  bindNoteSourceIdWithConn(conn: SqlExecutor, resourceId: string, noteId: string): void;
  /** :837/:1878: delete one resource row only; no reference scan or cleanup. */
  purgeNoteResourceRowWithConn(conn: SqlExecutor, resourceId: string): number;
  /** :2383: soft-delete active note memberships only, using the supplied timestamps verbatim. */
  softDeleteNoteMembershipsWithConn(conn: SqlExecutor, noteId: string,
    deletedAt: string, updatedAtMs: number | bigint): number;
  /**
   * :1618-1637: select latest deleted note membership by COALESCE(updated_at,created_at) DESC,
   * created_at DESC, then restore that id only. No matching row → 0.
   */
  restoreLatestDeletedNoteMembershipWithConn(conn: SqlExecutor, noteId: string,
    updatedAtMs: number | bigint): number;
  /** :2397: set text_state/mm_state='disabled' only, no error/required/updated_at change. */
  disableNoteUnitsWithConn(conn: SqlExecutor, resourceId: string): number;
  /** Re-enable disabled note units back to 'pending' when required or content is non-empty, preserving metadata/timestamps. */
  reenableNoteUnitsWithConn?(conn: SqlExecutor, resourceId: string): number;
  /**
   * :3111-3118: INSERT OR REPLACE the fixed maintenance.note_links_backfill_done='true' key.
   * Call only after every rebuild batch succeeds. This does not broaden setConfig's whitelist.
   */
  markNoteLinksBackfillDoneWithConn(conn: SqlExecutor, updatedAtMs: number | bigint): void;
  readResourceDataByIdWithConn(conn: SqlExecutor, resourceId: string): { hash: string; data: string } | null;
  readResourceDataMapWithConn(conn: SqlExecutor, resourceIds: readonly string[]): Map<string, string>;
  findResourceIdsByDataLikeWithConn(conn: SqlExecutor, likePattern: string): Set<string>;
  listNoteResourceIdsByNoteIdWithConn(conn: SqlExecutor, noteId: string): string[];
  isNoteLinksBackfillDoneWithConn(conn: SqlExecutor): boolean;
  /** Existing indexes can have title-bound IDs or missing block references. Repair each once per database. */
  isNoteLinkIdentityRepairDoneWithConn(conn: SqlExecutor, scope?: 'identity' | 'blocks'): boolean;
  markNoteLinkIdentityRepairDoneWithConn(conn: SqlExecutor, updatedAtMs: number, scope?: 'identity' | 'blocks'): void;
}
