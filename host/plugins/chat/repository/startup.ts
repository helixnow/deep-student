/** Rust repo.rs:3428-3509. Independent statements deliberately have no encompassing transaction. */
import type { DatabaseHandle, SqlExecutor } from '../../../platform/storage/api.ts';
import { now } from '../../../platform/time/index.ts';
import type { ChatLogger } from '../src/logger.ts';
import { databaseNow } from '../src/types.ts';
import { databaseOperation } from './errors.ts';
import { liveRowSql, readableSessionSql } from './sessions.ts';
import { updateVariantColumns } from './variant-mutations.ts';

export const INTERRUPTED_BY_RESTART_ERROR = '应用已重启，这一轮回答被中断，可以重新提问';

/** For unowned legacy history only an unsent creation is evidence of local
 * work. A pending UPDATE can be a reader's selection, and acknowledged entries
 * can be archived. Rewriting downloaded JSON even without logging would send
 * that cancellation back with the next selection. */
function localStreamSql(db: SqlExecutor, alias: 'b' | 'm'): string {
  const table = alias === 'b' ? 'chat_v2_blocks' : 'chat_v2_messages';
  const owner = db.pluck("SELECT 1 FROM pragma_table_info(?1) WHERE name = 'device_id'", [table])
    ? `${alias}.device_id` : 'NULL';
  const unpublished = db.pluck("SELECT 1 FROM sqlite_master WHERE type='table' AND name='__change_log'")
    ? `${alias}.id IN (SELECT record_id FROM __change_log
        WHERE table_name = '${table}' AND sync_version = 0 AND operation = 'INSERT')` : '1';
  return `(CASE WHEN NULLIF(trim(${owner}), '') IS NULL THEN ${unpublished} ELSE ${owner} = ?1 END)`;
}

export function cleanupOrphanUserContentBlocks(db: SqlExecutor, log: Pick<ChatLogger, 'info'>): number {
  // The old builder saved one prompt repeatedly under fresh ids at index 0.
  // A synced block can precede its list update. Bind no owner so only unpublished
  // legacy inserts qualify: a DELETE here is also a hard delete on other devices.
  const count = databaseOperation(() => {
    const replay = db.pluck("SELECT 1 FROM pragma_table_info('chat_v2_blocks') WHERE name='llm_content'");
    return db.run(`WITH repeated AS (
      SELECT b.message_id, MAX(b.rowid) AS newest, json_extract(m.block_ids_json, '$[0]') AS declared
      FROM chat_v2_blocks b JOIN chat_v2_messages m ON b.message_id = m.id
      JOIN chat_v2_sessions s ON s.id = m.session_id
      WHERE m.role = 'user' AND b.block_type = 'content' AND m.variants_json IS NULL
        AND ${liveRowSql(db, 'm')} AND ${readableSessionSql(db)} AND ${localStreamSql(db, 'm')}
        AND CASE WHEN json_valid(m.block_ids_json) THEN
          json_array_length(m.block_ids_json) = 1 AND json_type(m.block_ids_json, '$[0]') = 'text' END
      GROUP BY b.message_id
      HAVING COUNT(*) > 1 AND COUNT(*) = COUNT(*) FILTER (WHERE b.block_index = 0
        AND b.variant_id IS NULL AND ${liveRowSql(db, 'b')} AND ${localStreamSql(db, 'b')})
    )
    DELETE FROM chat_v2_blocks WHERE rowid IN (
      SELECT b.rowid FROM repeated r JOIN chat_v2_blocks b ON b.message_id = r.message_id
      JOIN chat_v2_blocks last ON last.rowid = r.newest
      WHERE b.block_type = 'content' AND b.rowid < last.rowid AND b.status = last.status
        AND b.citations_json IS NULL AND b.tool_name IS NULL AND b.error IS NULL
        ${replay ? 'AND b.llm_content IS NULL AND b.tool_call_id IS NULL AND b.round_text IS NULL' : ''}
        AND NOT EXISTS (SELECT 1 FROM chat_v2_attachments a WHERE a.block_id = b.id)
        AND ((b.status = 'success' AND last.id = r.declared AND b.content = last.content)
          -- Interrupted saves could leave the index pointing at the previous write.
          OR (b.status = 'running' AND r.declared IN (b.id, last.id)
            AND b.started_at = last.started_at AND length(trim(last.content)) > 0))
    )`, [null]).changes;
  });
  if (count > 0) log.info(`[ChatV2::Repo] Cleaned up ${count} orphan user content blocks`);
  return count;
}

export function reconcileInterruptedBlocksOnStartup(db: SqlExecutor, log: Pick<ChatLogger, 'info'>, deviceId?: string): number {
  const millis = now().millis;
  const unfinished = `b.status IN ('running', 'pending') AND ${liveRowSql(db, 'b')} AND ${localStreamSql(db, 'b')}
    AND EXISTS (SELECT 1 FROM chat_v2_messages m JOIN chat_v2_sessions s ON s.id = m.session_id
      WHERE m.id = b.message_id AND ${liveRowSql(db, 'm')} AND ${readableSessionSql(db)})`;
  const clock = db.pluck("SELECT 1 FROM pragma_table_info('chat_v2_blocks') WHERE name = 'updated_at'");
  const stamp = clock ? ', updated_at = ?3' : '';
  const params = [deviceId ?? null, millis, ...(clock ? [databaseNow()] : [])];
  const finished = databaseOperation(() => db.run(`UPDATE chat_v2_blocks AS b
    SET status = 'success', ended_at = COALESCE(ended_at, first_chunk_at, started_at, ?2)${stamp}
    WHERE ${unfinished} AND block_type IN ('thinking', 'content')
      AND content IS NOT NULL AND length(trim(content)) > 0`, params).changes);
  const interrupted = databaseOperation(() => db.run(`UPDATE chat_v2_blocks AS b
    SET status = 'error', error = COALESCE(error, ?${params.length + 1}), ended_at = COALESCE(ended_at, ?2)${stamp}
    WHERE ${unfinished}`, [...params, INTERRUPTED_BY_RESTART_ERROR]).changes);
  const total = finished + interrupted;
  if (total > 0) log.info(`[ChatV2::Repo] Reconciled ${total} interrupted blocks on startup (${finished} finished, ${interrupted} marked interrupted)`);
  return total;
}

/** A pending skeleton can have no blocks at all. Protect the indexes from
 * concurrent changes and update just the unfinished statuses, preserving the
 * active selection, extension fields and large numeric literals. */
export function reconcileInterruptedVariantsOnStartup(db: DatabaseHandle, deviceId?: string): void {
  databaseOperation(() => db.transaction(tx => {
    const unfinished = tx.all<{ id: string; idx: number }>(`SELECT m.id, v.key AS idx
      FROM chat_v2_messages m JOIN chat_v2_sessions s ON s.id = m.session_id,
        json_each(CASE WHEN json_valid(m.variants_json) THEN m.variants_json END) AS v
      WHERE m.role = 'assistant' AND ${liveRowSql(tx, 'm')} AND ${readableSessionSql(tx)}
        AND typeof(v.key) = 'integer' AND v.type = 'object'
        AND json_extract(v.value, '$.status') IN ('pending', 'streaming')
        AND ${localStreamSql(tx, 'm')}`, [deviceId ?? null]);
    const edits = new Map<string, string[]>();
    for (const { id, idx } of unfinished) {
      if (!edits.has(id)) edits.set(id, []);
      edits.get(id)!.push(`$[${idx}].status`);
    }
    for (const [id, paths] of edits) {
      // json_set on older SQLite builds accepts at most 127 arguments.
      for (let i = 0; i < paths.length; i += 63) {
        const chunk = paths.slice(i, i + 63);
        updateVariantColumns(tx, id,
          `variants_json = json_set(variants_json, ${chunk.map(() => "?, 'cancelled'").join(', ')})`, chunk);
      }
    }
  }, { behavior: 'immediate' }));
}
