import type { SqlExecutor } from '../storage/api.ts';
import type { RenameOptions } from '../files/api.ts';

interface StoredTime {
  path: string;
  modified_ms: number;
  size_bytes: number;
  source_sha256: string;
  source_ns: string | null;
  copy_origin: 'new' | 'existing' | null;
  placeholder_ms: number | null;
}

/**
 * OPFS exposes the local write time and has no utimes. A delayed download must
 * not win a later conflict just because this Worker restarted. Keep the source
 * time in the device's existing sync_state database, outside portable backups.
 */
export function mobileSyncFileTimes(db: SqlExecutor) {
  db.exec(`CREATE TABLE IF NOT EXISTS mobile_file_times (
    path TEXT NOT NULL, modified_ms INTEGER NOT NULL, size_bytes INTEGER NOT NULL,
    source_sha256 TEXT NOT NULL, source_ns TEXT,
    copy_origin TEXT, placeholder_ms INTEGER,
    PRIMARY KEY (path, modified_ms, size_bytes, source_sha256)
  ) WITHOUT ROWID`);
  return {
    async restore(
      apply: (path: string, physicalMs: number, size: number, sha256: string, sourceNs: bigint) => boolean,
      recoverCopy: (row: StoredTime) => Promise<number | null>,
      path?: string,
    ): Promise<void> {
      // Removing the source can fail after committed() cleared copy_origin.
      // Reconcile every version of this destination, including committed rows.
      const rows = path === undefined ? db.all<StoredTime>('SELECT * FROM mobile_file_times')
        : db.all<StoredTime>('SELECT * FROM mobile_file_times WHERE path=?', [path]);
      for (const row of rows) {
        const source = row.source_ns === null ? null : BigInt(row.source_ns);
        if (source !== null && source <= 0n) throw new Error('Invalid source time in mobile sync metadata');
        const physical = row.copy_origin ? await recoverCopy(row) : row.modified_ms;
        // An untimed download only needs interrupted-copy recovery. Never
        // substitute a guessed cloud time for the actual physical file time.
        if (physical === null || source === null || !apply(row.path, physical, row.size_bytes, row.source_sha256, source)) {
          db.run('DELETE FROM mobile_file_times WHERE path=? AND modified_ms=? AND size_bytes=? AND source_sha256=?',
            [row.path, row.modified_ms, row.size_bytes, row.source_sha256]);
        } else if (row.copy_origin) {
          this.webViewCopy(row.path, row.modified_ms, row.size_bytes, row.source_sha256).committed(physical);
        }
      }
    },
    // WebView may reject move(). Register its fallback before creating an
    // empty target and bind the verified bytes to the copy's real mtime.
    webViewCopy(path: string, physicalMs: number, size: number, sha256: string, untimed = false): NonNullable<RenameOptions['webViewCopy']> {
      const match = ' WHERE path=? AND modified_ms=? AND size_bytes=? AND source_sha256=?';
      const key = [path, Math.trunc(physicalMs), size, sha256];
      return {
        begin(existing) {
          const origin = existing ? 'existing' : 'new';
          if (untimed) {
            db.run('INSERT OR REPLACE INTO mobile_file_times(path,modified_ms,size_bytes,source_sha256,copy_origin) VALUES (?,?,?,?,?)',
              [...key, origin]);
          } else db.run('UPDATE mobile_file_times SET copy_origin=?' + match, [origin, ...key]);
        },
        placeholder(ms) {
          db.run('UPDATE mobile_file_times SET placeholder_ms=?' + match, [Math.trunc(ms), ...key]);
        },
        committed(ms) {
          if (untimed) db.run('DELETE FROM mobile_file_times' + match, key);
          else db.run('UPDATE OR REPLACE mobile_file_times SET modified_ms=?, copy_origin=NULL, placeholder_ms=NULL' + match,
            [Math.trunc(ms), ...key]);
        },
      };
    },
    // FileSystemFileHandle.move preserves the file's physical modification
    // time. Register its destination first so a failed DB write prevents the
    // move. If the move fails, the previous version still has its own row.
    remember(path: string, physicalMs: number, size: number, sha256: string, sourceNs: bigint): void {
      db.run('INSERT OR REPLACE INTO mobile_file_times(path,modified_ms,size_bytes,source_sha256,source_ns) VALUES (?,?,?,?,?)',
        [path, Math.trunc(physicalMs), size, sha256, sourceNs.toString()]);
    },
  };
}
