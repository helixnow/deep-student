import type { DatabaseHandle, SqlExecutor } from '../../../platform/storage/api.ts';
import { defineQuery } from '../../../platform/storage/query.ts';
import { databaseOperation } from './errors.ts';
import { foldSearchText, shortTokens } from './search-text.ts';

type IndexWriter = Pick<SqlExecutor, 'all' | 'run' | 'exec'>;

// The durable dirty set is also the backfill cursor. Never turn an FTS rowid
// into a JS number, including when reading it back for a delete or update.
const BATCH_SIZE = 128;
const pending = defineQuery<void, { docid: bigint; content: string | null }>(`
  SELECT d.docid, b.content FROM chat_v2_search_docs d
  LEFT JOIN chat_v2_blocks b ON b.id = d.block_id AND b.deleted_at IS NULL
    AND b.block_type IN ('content', 'thinking')
  WHERE d.dirty = 1 ORDER BY d.docid LIMIT ${BATCH_SIZE}`, { options: { safeIntegers: true } });

export function indexSearchBatch(tx: IndexWriter): number {
  const rows = tx.all(pending);
  for (const { docid, content } of rows) {
    if (typeof content !== 'string' || !content) {
      tx.run('DELETE FROM chat_v2_search_docs WHERE docid = ?', [docid]);
      continue;
    }
    const text = foldSearchText(content);
    tx.run('INSERT OR REPLACE INTO chat_v2_content_fts(rowid, content) VALUES (?, ?)', [docid, text]);
    tx.run('INSERT INTO chat_v2_short_fts(rowid, pairs) VALUES (?, ?)', [docid, shortTokens(text)]);
    tx.run('UPDATE chat_v2_search_docs SET dirty = 0 WHERE docid = ?', [docid]);
  }
  return rows.length;
}

// Never hold a transaction across a yield. The synchronous query drains the
// final batch so edits between yields are visible to the same search.
export async function prepareSearchIndex(db: DatabaseHandle): Promise<void> {
  while (databaseOperation(() => db.pluck(
    'SELECT 1 FROM chat_v2_search_docs WHERE dirty = 1 LIMIT 1 OFFSET ?', [BATCH_SIZE]))) {
    databaseOperation(() => db.transaction(indexSearchBatch, { behavior: 'immediate' }));
    await new Promise(resolve => setTimeout(resolve, 0));
  }
}

// Session tools expose only a SqlExecutor. Use the host transaction when
// available, or isolate both index writes inside the caller's transaction.
export function updateSearchIndex(db: SqlExecutor & Partial<Pick<DatabaseHandle, 'transaction'>>): void {
  while (db.pluck('SELECT 1 FROM chat_v2_search_docs WHERE dirty = 1 LIMIT 1')) {
    if (db.transaction) {
      db.transaction(indexSearchBatch, { behavior: 'immediate' });
      continue;
    }
    db.exec('SAVEPOINT chat_search_batch');
    try {
      indexSearchBatch(db);
      db.exec('RELEASE chat_search_batch');
    } catch (error) {
      db.exec('ROLLBACK TO chat_search_batch; RELEASE chat_search_batch');
      throw error;
    }
  }
}

export function resetSearchIndex(tx: IndexWriter): number {
  tx.exec(`INSERT INTO chat_v2_content_fts(chat_v2_content_fts) VALUES('delete-all');
    INSERT INTO chat_v2_short_fts(chat_v2_short_fts) VALUES('delete-all');
    DELETE FROM chat_v2_search_docs;`);
  return tx.run(`INSERT INTO chat_v2_search_docs(block_id)
    SELECT id FROM chat_v2_blocks WHERE deleted_at IS NULL AND content IS NOT NULL
      AND content != '' AND block_type IN ('content', 'thinking')`).changes;
}

/** Rebuild inside the caller's transaction on an offline copy. Contentless
 * tables cannot use FTS5's rebuild command to purge historical segments. */
export function rebuildSessionSearchCopy(tx: IndexWriter): void {
  let remaining = resetSearchIndex(tx);
  while (remaining > 0) {
    const written = indexSearchBatch(tx);
    if (written === 0) throw new Error('Incomplete session search index');
    remaining -= written;
  }
}
