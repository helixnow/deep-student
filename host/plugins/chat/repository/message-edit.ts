/** The editor keeps the question ID and consumes a confirmed, ordered suffix.
 * Read both from one snapshot, without holding a SQL lock over provider I/O. */
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { isJsonObject, parseJsonLossless, stringifyJsonLossless } from '../../../platform/util/lossless-json.ts';
import type { ChatMessage, ContextSnapshot } from '../api.ts';
import { ChatV2Error } from '../src/error.ts';
import { databaseNow } from '../src/types.ts';
import type { BlockRow } from './blocks.ts';
import { getActiveCompaction } from './compactions.ts';
import { rowToMessage, type MessageRow } from './messages.ts';
import { liveRowSql, readableSessionSql } from './sessions.ts';
import { updateVariantColumns } from './variant-mutations.ts';

type EditBlock = BlockRow & { live: number; block_row: string; llm_content?: string | null; updated_at?: string | null };

function incomplete(): never {
  throw new ChatV2Error('Validation', 'This conversation is incomplete. Reopen it or edit in a new branch.');
}

function decode(row: MessageRow): ChatMessage {
  try {
    const meta = row.meta_json == null ? null : JSON.parse(row.meta_json);
    if (meta != null && (typeof meta !== 'object' || Array.isArray(meta))) incomplete();
    const ids: unknown = JSON.parse(row.block_ids_json);
    if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !id)) incomplete();
    const message = rowToMessage(row);
    const snapshot = message._meta?.contextSnapshot;
    if (snapshot != null && (typeof snapshot !== 'object' || Array.isArray(snapshot))) incomplete();
    for (const refs of [snapshot?.userRefs, snapshot?.retrievalRefs]) {
      if (refs != null && (!Array.isArray(refs) || refs.some(ref => !ref?.resourceId || typeof ref.resourceId !== 'string'
        || typeof ref.hash !== 'string' || !ref.typeId || typeof ref.typeId !== 'string'
        || (ref.displayName != null && typeof ref.displayName !== 'string')))) incomplete();
    }
    const paths = snapshot?.pathMap;
    if (paths != null && (typeof paths !== 'object' || Array.isArray(paths)
      || Object.values(paths).some(value => typeof value !== 'string'))) incomplete();
    return message;
  } catch { return incomplete(); }
}

function selection(db: SqlExecutor, sessionId: string, messageId: string) {
  const live = liveRowSql(db, 'm');
  const question = db.get<MessageRow & { message_row: string }>(`SELECT m.*, CAST(m.rowid AS TEXT) AS message_row,
      CAST(s.rowid AS TEXT) AS session_row, s.created_at AS session_created, s.mode, s.group_id
    FROM chat_v2_messages m JOIN chat_v2_sessions s ON s.id = m.session_id
    WHERE m.id = ? AND ${live} AND ${readableSessionSql(db)}`, [messageId]);
  if (!question) throw new ChatV2Error('MessageNotFound', messageId);
  if (question.role !== 'user') throw new ChatV2Error('Validation', 'Can only edit user messages');
  if (question.session_id !== sessionId) {
    throw new ChatV2Error('Validation', `Message ${messageId} does not belong to session ${sessionId}`);
  }
  const later = db.all<MessageRow>(`SELECT m.*, CAST(m.rowid AS TEXT) AS message_row
    FROM chat_v2_messages m WHERE m.session_id = ? AND ${live}
      AND (m.timestamp, m.rowid) > (SELECT timestamp, rowid FROM chat_v2_messages WHERE id = ?)
    ORDER BY m.timestamp, m.rowid`, [sessionId, messageId]);
  const ids = [messageId, ...later.map(row => row.id)];
  const blocks = db.all<EditBlock>(`SELECT b.*, CAST(b.rowid AS TEXT) AS block_row, ${liveRowSql(db, 'b')} AS live
    FROM chat_v2_blocks b WHERE b.message_id IN (SELECT value FROM json_each(?))
    ORDER BY b.message_id, b.block_index, b.rowid`, [JSON.stringify(ids)]);
  // A physical rewind would also cascade through already synced tombstones.
  if (blocks.some(block => !block.live)) incomplete();
  return { question, later, blocks };
}

export function readMessageEdit(db: SqlExecutor, sessionId: string, messageId: string, expected?: string[]) {
  const saved = selection(db, sessionId, messageId);
  const following = saved.later.map(row => row.id);
  if (expected && (expected.length !== following.length || expected.some((id, i) => id !== following[i]))) {
    throw new ChatV2Error('Validation', 'Later messages changed. Confirm the new selection before retrying.');
  }
  const message = decode(saved.question);
  const owned = new Map(saved.blocks.filter(b => b.message_id === messageId).map(b => [b.id, b]));
  // Imported questions may predate block lists. When present the list fixes
  // the editor's first text block, even if block_index was assigned differently.
  const ids = message.blockIds.length ? message.blockIds : [...owned.keys()];
  if (new Set(ids).size !== ids.length || ids.some(id => !owned.has(id))) incomplete();
  const content = ids.filter(id => owned.get(id)?.block_type === 'content');
  if (!content.length || content.length !== [...owned.values()].filter(b => b.block_type === 'content').length) incomplete();
  // SQLite can reuse the last rowid on DELETE + INSERT of an identical row.
  // Only consult the existing change log on databases that have one.
  const journal = db.pluck(`SELECT COUNT(*) = 4 FROM pragma_table_info('__change_log')
    WHERE name IN ('id', 'operation', 'record_id', 'table_name')`)
    ? db.pluck<string>('SELECT CAST(COALESCE(MAX(id), 0) AS TEXT) FROM __change_log') : undefined;
  return { message, following, content, saved, owned, journal };
}
export type MessageEdit = ReturnType<typeof readMessageEdit>;

/** Compare the stored rows, including rowids, raw attachment JSON and replay
 * columns. The normal IPC projection omits unknown fields and rounds numbers. */
function unchanged<T extends object>(before: T[], after: T[]): boolean {
  return before.length === after.length && before.every((row, i) =>
    (Object.keys(row) as (keyof T)[]).every(key => row[key] === after[i]![key]));
}

export function verifiedEditMessages(db: SqlExecutor, edit: MessageEdit): ChatMessage[] {
  const { sessionId, id } = edit.message;
  const current = selection(db, sessionId, id);
  if (!unchanged(edit.saved.later, current.later)) {
    throw new ChatV2Error('Validation', 'Later messages changed. Confirm the new selection before retrying.');
  }
  const replaced = edit.journal != null && db.pluck(`SELECT 1 FROM __change_log
    WHERE id > ? AND operation IN ('INSERT', 'DELETE') AND (
      (table_name = 'chat_v2_sessions' AND record_id = ?) OR
      (table_name = 'chat_v2_messages' AND record_id IN (SELECT value FROM json_each(?))) OR
      (table_name = 'chat_v2_blocks' AND record_id IN (SELECT value FROM json_each(?)))
    ) LIMIT 1`, [edit.journal, sessionId, JSON.stringify([id, ...edit.following]), JSON.stringify(current.blocks.map(b => b.id))]);
  if (replaced || !unchanged([edit.saved.question], [current.question]) || !unchanged(edit.saved.blocks, current.blocks)) {
    throw new ChatV2Error('Validation', 'The question or later messages changed. Reopen the conversation and confirm the edit.');
  }
  // Invalidation updates the earlier summary by ID. It may have moved or
  // been removed by sync independently of this session's compaction record.
  const summary = getActiveCompaction(db, sessionId);
  if (summary && db.pluck(`SELECT 1 FROM chat_v2_messages m JOIN chat_v2_blocks b ON b.message_id = m.id
    WHERE m.id = ? AND b.block_type = 'compaction_summary'
      AND (m.session_id <> ? OR NOT (${liveRowSql(db, 'm')}) OR NOT (${liveRowSql(db, 'b')})) LIMIT 1`,
  [summary.summaryMessageId, sessionId])) incomplete();
  return [edit.message, ...current.later.map(decode)];
}

/** Write every text fragment together. Keep block identities, tool payloads,
 * attachments and unrelated metadata intact, including on pre-replay schemas. */
export function saveMessageEdit(db: SqlExecutor, edit: MessageEdit, text: string,
  snapshot: ContextSnapshot | null | undefined, verifiedStaging: boolean) {
  const { message, content, saved } = edit;
  const sample = saved.blocks[0]!;
  const replay = 'llm_content' in sample ? ', llm_content = NULL' : '';
  const clock = 'updated_at' in sample ? ', updated_at = ?' : '';
  const result = db.run(`UPDATE chat_v2_blocks SET content = CASE WHEN id = ? THEN ? ELSE '' END${replay}${clock}
    WHERE message_id = ? AND block_type = 'content'`, [content[0]!, text, ...(clock ? [databaseNow()] : []), message.id]);
  if (result.changes !== content.length) throw new ChatV2Error('Database', 'Could not save the complete question. Please retry.');

  // Match the reader's last-key-wins semantics. SQLite json_set would
  // replace only the first occurrence in an import with duplicate keys.
  const original = saved.question;
  const canonical = message._meta?.canonicalContent;
  const patchMeta = snapshot !== undefined || canonical != null;
  let nextMeta = original.meta_json;
  if (patchMeta) {
    try {
      const meta = parseJsonLossless(original.meta_json ?? '{}') ?? {};
      if (!isJsonObject(meta)) incomplete();
      if (snapshot === null) delete meta.contextSnapshot;
      else if (snapshot !== undefined) meta.contextSnapshot = snapshot;
      if (canonical != null) {
        // Cached text, images and OCR belong to the previous input. Only
        // reuse uploads individually revalidated by restoreStagedPaths.
        const files = verifiedStaging && Array.isArray(canonical) ? canonical.filter(part =>
          part?.type === 'file_ref' && part.deepseek_file_id && part.resource_id && part.file_id
          && snapshot?.pathMap?.[`__staged_attachment__:${part.resource_id}:${part.file_id}`]) : [];
        meta.canonicalContent = [{ type: 'text', text }, ...files];
      }
      nextMeta = stringifyJsonLossless(meta);
    } catch { incomplete(); }
  }
  const ids = message.blockIds.length ? original.block_ids_json : JSON.stringify(content);
  if (!message.blockIds.length) updateVariantColumns(db, message.id, 'meta_json = ?, block_ids_json = ?', [nextMeta, ids]);
  else if (patchMeta) updateVariantColumns(db, message.id, 'meta_json = ?', [nextMeta]);

  // changes counts matched rows, even if a trigger undoes the write. Check
  // what a subsequent reader would see before the transaction can commit.
  const after = selection(db, message.sessionId, message.id);
  const actual = after.blocks.filter(b => b.block_type === 'content');
  if (after.later.length || after.question.message_row !== original.message_row
    || after.question.persistent_stable_id !== original.persistent_stable_id || after.question.timestamp !== original.timestamp
    || after.question.parent_id !== original.parent_id || after.question.supersedes !== original.supersedes
    || after.question.block_ids_json !== ids || after.question.meta_json !== nextMeta
    || after.question.attachments_json !== original.attachments_json || actual.length !== content.length
    || actual.some(b => edit.owned.get(b.id)?.block_row !== b.block_row || b.llm_content != null
      || b.content !== (b.id === content[0] ? text : ''))) {
    throw new ChatV2Error('Database', 'Could not save the complete edit. Please retry.');
  }
}
