import { Connection } from '../../../platform/storage/connection.ts';
import { PROFILES } from '../../../platform/storage/profiles.ts';

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function listSqliteColumns(conn: Connection, table: string): Set<string> {
  const cols = new Set<string>();
  const rows = conn.all<{ name?: unknown }>(`PRAGMA table_info(${quoteIdent(table)})`);
  for (const row of rows) {
    if (typeof row.name === 'string') cols.add(row.name);
  }
  return cols;
}

/**
 * Purges soft-deleted (`deleted_at IS NOT NULL`) rows from a staged portable SQLite copy,
 * then compacts FTS5 shadow indexes and checkpoints/vacuums the database file.
 */
export function purgeSoftDeletedRowsFromStagedDb(
  stagedDbPath: string,
  compactFts5: (conn: Connection) => void,
): void {
  const conn = new Connection(stagedDbPath, { label: 'zip-exclude-trash', profile: PROFILES.plain });
  try {
    const tables: Array<{ name: string; sql: string | null }> = [];
    const tableRows = conn.all<{ name?: unknown; sql?: unknown }>(
      `SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
    );
    for (const row of tableRows) {
      if (typeof row.name === 'string') {
        tables.push({ name: row.name, sql: typeof row.sql === 'string' ? row.sql : null });
      }
    }

    const columnsByTable = new Map<string, Set<string>>();
    for (const table of tables) {
      if (table.sql && /^CREATE\s+VIRTUAL\s+TABLE/i.test(table.sql)) continue;
      try {
        columnsByTable.set(table.name, listSqliteColumns(conn, table.name));
      } catch (_err) {
        continue;
      }
    }

    const hasDeletedAt = Array.from(columnsByTable.entries()).some(
      ([, cols]) => cols.has('deleted_at'),
    );
    if (!hasDeletedAt) return;

    conn.exec('PRAGMA foreign_keys = OFF;');
    conn.exec('BEGIN IMMEDIATE;');
    try {
      const hasChangeLog = columnsByTable.get('__change_log')?.has('id') === true;
      const maxChangeLogId = hasChangeLog
        ? (conn.pluck<number | bigint>('SELECT COALESCE(MAX(id), 0) FROM "__change_log"') ?? 0)
        : 0;

      const orphanResourceCandidates = new Set<string>();
      for (const [tableName, cols] of columnsByTable.entries()) {
        if (tableName === 'resources') continue;
        if (!cols.has('deleted_at') || !cols.has('resource_id')) continue;
        const q = quoteIdent(tableName);
        const rows = conn.all<{ resource_id?: unknown }>(
          `SELECT resource_id FROM ${q} WHERE deleted_at IS NOT NULL AND resource_id IS NOT NULL`,
        );
        for (const row of rows) {
          if (typeof row.resource_id === 'string' && row.resource_id.length > 0) {
            orphanResourceCandidates.add(row.resource_id);
          }
        }
      }

      const noteCols = columnsByTable.get('notes');
      if (noteCols?.has('deleted_at') && noteCols.has('id')) {
        for (const childTable of ['note_document_revisions', 'note_editor_lease_notes', 'review_plans', 'note_links']) {
          const childCols = columnsByTable.get(childTable);
          if (childCols?.has('note_id')) {
            conn.exec(
              `DELETE FROM ${quoteIdent(childTable)} WHERE note_id IN (SELECT id FROM "notes" WHERE deleted_at IS NOT NULL);`,
            );
          }
        }
      }

      for (const [tableName, cols] of columnsByTable.entries()) {
        if (!cols.has('deleted_at')) continue;
        conn.exec(`DELETE FROM ${quoteIdent(tableName)} WHERE deleted_at IS NOT NULL;`);
      }

      const resourcesCols = columnsByTable.get('resources');
      if (resourcesCols?.has('id') && orphanResourceCandidates.size > 0) {
        const stillReferenced = new Set<string>();
        for (const [tableName, cols] of columnsByTable.entries()) {
          if (tableName === 'resources' || !cols.has('resource_id')) continue;
          const rows = conn.all<{ resource_id?: unknown }>(
            `SELECT DISTINCT resource_id FROM ${quoteIdent(tableName)} WHERE resource_id IS NOT NULL`,
          );
          for (const row of rows) {
            if (typeof row.resource_id === 'string') stillReferenced.add(row.resource_id);
          }
        }
        for (const resId of orphanResourceCandidates) {
          if (!stillReferenced.has(resId)) {
            conn.run(`DELETE FROM "resources" WHERE id = ?`, [resId]);
          }
        }
      }

      if (hasChangeLog) {
        conn.run('DELETE FROM "__change_log" WHERE id > ?', [maxChangeLogId]);
      }

      conn.exec('COMMIT;');
    } catch (error) {
      try {
        conn.exec('ROLLBACK;');
      } catch (_rollbackErr) {
        void _rollbackErr;
      }
      throw error;
    }

    compactFts5(conn);
    conn.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    conn.exec('VACUUM;');
    conn.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } finally {
    conn.close();
  }
}
