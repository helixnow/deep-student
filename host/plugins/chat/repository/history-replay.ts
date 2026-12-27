/** Rust repo.rs:2000-2072: bounded history block/replay batches and legacy-column fallback. */
import { createHasherSync, sha256HexSync } from '../../../platform/crypto/sync.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { BLOCK_COLUMNS_QUALIFIED, rowToBlock, type BlockRow, type StoredBlock } from './blocks.ts';
import { isMissingReplayColumn, replayFromColumns, type BlockReplayData } from './block-replay.ts';
import { databaseOperation } from './errors.ts';
import { errorText, type ChatLogger } from '../src/logger.ts';
import { historyContentGapSql } from './messages.ts';
import { liveRowSql, readableSessionSql } from './sessions.ts';
import { getActiveCompaction, historyBoundaryId, type CompactionRecord } from './compactions.ts';

/** Old records have only a range and count. If the prefix has gaps, bind its
 * filtered summary to the missing IDs and the surviving input. An edit can keep
 * the same IDs. A remote deletion can arrive with an older clock. Neither a
 * timestamp nor a count proves which data the model saw.
 *
 * The first read precedes tail selection. Keep only per-row digests, never
 * payloads or a transaction across the model call. Reads of a known summary
 * stop at its boundary. Intact history needs no fingerprints or new metadata. */
export function historyDeletionSnapshot(db: SqlExecutor, sessionId: string, through?: string) {
  const live = liveRowSql(db, 'm');
  const liveBlock = liveRowSql(db, 'b');
  const range = through === undefined ? '' : ` AND (m.timestamp, m.rowid) <=
    (SELECT timestamp, rowid FROM chat_v2_messages WHERE session_id = ?1 AND id = ?2)`;
  const params = through === undefined ? [sessionId] : [sessionId, through];
  const firstGap = db.pluck<string>(`SELECT m.id FROM chat_v2_messages m
    WHERE m.session_id = ?1${range} AND (NOT (${live}) OR ${historyContentGapSql(db, 'all')})
    ORDER BY m.timestamp, m.rowid LIMIT 1`, params);
  if (firstGap === undefined) return () => null;
  // Match renderMessagesForPrompt's source fields. Leave out attachment bytes,
  // sidecars, clocks, and activity flags on previous summary artifacts.
  const rows = db.iterate<{ id: string; prompt: string; block: string }>(`SELECT m.id,
      CASE WHEN ${live} THEN json_array(m.id, m.role, m.block_ids_json,
        CASE WHEN json_valid(m.meta_json) THEN json_extract(m.meta_json, '$.canonicalContent') END,
        (SELECT json_group_array(json_array(json_extract(a.value, '$.name'), json_extract(a.value, '$.type'),
          json_extract(a.value, '$.mimeType'), json_extract(a.value, '$.size')))
          FROM json_each(CASE WHEN json_valid(m.attachments_json) THEN m.attachments_json ELSE '[]' END) a
          WHERE a.type = 'object')) ELSE json_array(m.id) END AS prompt,
      CASE WHEN ${live} AND ${liveBlock} AND b.block_type != 'compaction_summary'
        THEN json_array(b.id, b.block_type, b.content, b.tool_name, b.tool_input_json, b.tool_output_json, b.error)
        ELSE json_array(b.id) END AS block
    FROM chat_v2_messages m LEFT JOIN chat_v2_blocks b ON b.message_id = m.id
    WHERE m.session_id = ?1${range} ORDER BY m.timestamp, m.rowid, b.block_index, b.rowid`, params);
  const sources = new Map<string, string[]>();
  for (const row of rows) {
    if (!sources.has(row.id)) sources.set(row.id, [sha256HexSync(row.prompt)]);
    sources.get(row.id)!.push(sha256HexSync(row.block));
  }
  return (boundary: string, inclusive: boolean): string | null => {
    const hash = createHasherSync('SHA-256');
    let filtered = false;
    for (const [id, parts] of sources) {
      if (id === boundary && !inclusive) break;
      if (id === firstGap) filtered = true;
      for (const part of parts) hash.update(part);
      if (id === boundary) break;
    }
    return filtered ? hash.digestHex() : null;
  };
}

/** An opaque summary cannot be redacted after a sync deletion. Old summaries
 * have no deletion marker and remain valid only for an intact prefix. */
export function getActiveHistoryCompaction(db: SqlExecutor, sessionId: string, log: ChatLogger): CompactionRecord | null {
  const record = getActiveCompaction(db, sessionId, log);
  if (!record) return null;
  const boundary = historyBoundaryId(record);
  const live = liveRowSql(db, 'm');
  const summary = db.get<{ excluded: string | null }>(
    `SELECT CASE WHEN json_valid(b.tool_output_json)
        THEN json_extract(b.tool_output_json, '$.excludedHistoryDigest') END AS excluded
      FROM chat_v2_messages m JOIN chat_v2_blocks b ON b.message_id = m.id
      WHERE m.id = ?1 AND m.session_id = ?2 AND b.block_type = 'compaction_summary'
        AND ${live} AND ${liveRowSql(db, 'b')}
        AND EXISTS (SELECT 1 FROM chat_v2_sessions s WHERE s.id = ?2 AND ${readableSessionSql(db)})
        AND EXISTS (SELECT 1 FROM chat_v2_messages m WHERE m.id = ?3 AND m.session_id = ?2 AND ${live})
      ORDER BY b.block_index, b.rowid LIMIT 1`, [record.summaryMessageId, sessionId, boundary]);
  if (!summary) return null;
  const excluded = historyDeletionSnapshot(db, sessionId, boundary)(boundary, record.summaryMessageId === record.tailStartMessageId);
  return summary.excluded === excluded ? record : null;
}

export function getHistoryBlocksWithReplay(db: SqlExecutor, messageIds: readonly string[],
  log: ChatLogger): [Map<string, StoredBlock[]>, Map<string, BlockReplayData>] {
  return databaseOperation(() => {
    const blocks = new Map<string, StoredBlock[]>();
    const replay = new Map<string, BlockReplayData>();
    if (!messageIds.length) return [blocks, replay];
    const visible = `${liveRowSql(db, 'm')} AND ${readableSessionSql(db)}`;
    const liveBlock = liveRowSql(db, 'b');
    const gap = historyContentGapSql(db);
    let hasReplayColumns = true;
    for (let start = 0; start < messageIds.length; start += 400) {
      const chunk = messageIds.slice(start, start + 400);
      const sql = () => `WITH visible AS MATERIALIZED (
          SELECT m.id, ${gap} AS missing_content, m.timestamp,
            CASE WHEN json_valid(s.metadata_json) THEN
              CASE WHEN json_extract(s.metadata_json, '$.branchedFrom.sessionId') <> s.id
                THEN json_extract(s.metadata_json, '$.branchedFrom.branchedAt') END END AS branched_at
          FROM chat_v2_messages m JOIN chat_v2_sessions s ON s.id = m.session_id
          WHERE m.id IN (${chunk.map(() => '?').join(',')}) AND ${visible})
        SELECT ${BLOCK_COLUMNS_QUALIFIED}${hasReplayColumns ? `,
          CASE WHEN missing_content AND b.block_type = 'content' THEN NULL ELSE b.llm_content END AS llm_content,
          visible.timestamp, visible.branched_at, b.tool_call_id, CASE WHEN missing_content THEN NULL ELSE b.round_text END AS round_text` : ''}
        FROM visible JOIN chat_v2_blocks b ON b.message_id = visible.id
        WHERE ${liveBlock} ORDER BY b.message_id, b.block_index ASC, b.rowid ASC`;
      type Row = BlockRow & { timestamp: number; branched_at: unknown; llm_content: unknown; tool_call_id: unknown; round_text: unknown };
      let rows: Row[];
      try { rows = db.all<Row>(sql(), chunk); }
      catch (error) {
        if (!hasReplayColumns || !isMissingReplayColumn(error)) throw error;
        hasReplayColumns = false;
        rows = db.all<Row>(sql(), chunk);
      }
      for (const row of rows) {
        let block: StoredBlock;
        try { block = rowToBlock(row); }
        catch (error) {
          log.warn('[ChatV2Repo] Skipping malformed history block: ' + errorText(error));
          continue;
        }
        const sidecar = hasReplayColumns ? replayFromColumns(row) : null;
        if (sidecar !== null) {
          // A branch can remap IDs inside the receipt. Keep its exact authorized
          // bytes, including lossless numerals, only for the current history read.
          const branch = typeof row.branched_at === 'string' ? Date.parse(row.branched_at) : NaN;
          const copied = block.toolName != null && row.timestamp <= branch && row.ended_at != null
            && row.ended_at <= branch && sidecar.llmContent?.includes('tool-output/')
            && row.tool_output_json != null && block.toolOutput !== undefined;
          const data = copied ? { ...sidecar, copiedToolOutput: row.tool_output_json } : sidecar;
          replay.set(block.id, data);
        } else if (hasReplayColumns && block.toolName != null
          && [row.llm_content, row.tool_call_id, row.round_text].some(column => column != null)) {
          // Keep an unreadable tool record distinct from a missing legacy value.
          replay.set(block.id, { llmContent: '', toolCallId: null, roundText: null });
        }
        const list = blocks.get(block.messageId) ?? [];
        list.push(block); blocks.set(block.messageId, list);
      }
    }
    return [blocks, replay];
  });
}
