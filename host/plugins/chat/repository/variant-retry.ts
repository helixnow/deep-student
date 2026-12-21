/** Read the exact turn to replay. Keep sync tombstones out of user content and
 * patch only the reserved versions in oversized or forward-compatible history. */
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { rustTrim } from '../../../platform/util/portable.ts';
import type { ChatMessage } from '../api.ts';
import { ChatV2Error } from '../src/error.ts';
import type { BlockRow } from './blocks.ts';
import { MESSAGE_COLUMNS, rowToMessage, type MessageRow } from './messages.ts';
import { liveRowSql } from './sessions.ts';
import { loadVariantMutation, updateVariantColumns } from './variant-mutations.ts';

/** The history reader can skip unreadable rows and default missing block lists
 * to []. A retry must not interpret a corrupt list as permission to replay
 * every attached block, or report a parser exception as a handler panic. */
function decodeRetryMessage(row: MessageRow): ChatMessage {
  const invalid = () => new ChatV2Error('Validation', 'This turn has invalid message data. Reopen the conversation or choose another reply.');
  try {
    const meta = row.meta_json ? JSON.parse(row.meta_json) : null;
    if ((meta == null || (typeof meta === 'object' && !Array.isArray(meta)))
      && Array.isArray(JSON.parse(row.block_ids_json))) return rowToMessage(row);
  } catch { throw invalid(); }
  throw invalid();
}

export function readRetryReply(db: SqlExecutor, sessionId: string, messageId: string, batch: boolean) {
  const row = db.get<MessageRow>(`SELECT ${MESSAGE_COLUMNS} FROM chat_v2_messages WHERE id = ?1`, [messageId]);
  if (!row) throw new ChatV2Error('MessageNotFound', messageId);
  if (row.session_id !== sessionId) {
    throw new ChatV2Error('Validation',
      `Permission denied: cannot retry ${batch ? 'variants' : 'variant'} for message in another session`);
  }
  if (row.role !== 'assistant') throw new ChatV2Error('Validation', 'Can only retry variants on assistant messages');
  // Check session and message visibility, version shape and unique ids before decoding the model settings.
  const stored = loadVariantMutation(db, sessionId, messageId, 'retry');
  return { message: decodeRetryMessage(row), stored };
}

export function emptyRetryQuestion(mode: 'variant' | 'wholeMessage') {
  return mode === 'wholeMessage' ? new ChatV2Error('Other', 'Message has no content blocks')
    : new ChatV2Error('Validation', 'Original user message has no content');
}

export function readRetryQuestion(db: SqlExecutor, reply: ChatMessage, mode: 'variant' | 'wholeMessage' = 'variant') {
  const missing = () => mode === 'wholeMessage' ? new ChatV2Error('Other', 'No preceding user message found')
    : new ChatV2Error('Validation', 'Cannot find original user message for retry');
  const columns = `${MESSAGE_COLUMNS}, ${liveRowSql(db, 'm')} AS live`;
  type QuestionRow = MessageRow & { live: number };
  // Branches also use parent_id for assistant lineage. Only a user parent
  // directly identifies the prompt. Never follow a reference across sessions.
  const parent = reply.parentId == null ? undefined : db.get<QuestionRow>(
    `SELECT ${columns} FROM chat_v2_messages m WHERE m.session_id = ?1 AND m.id = ?2`,
    [reply.sessionId, reply.parentId]);
  if (reply.parentId != null && !parent) {
    if (mode === 'wholeMessage') throw missing();
    throw new ChatV2Error('Validation', 'The original question is unavailable. Reopen the conversation.');
  }
  // Locate the original turn BEFORE checking visibility. Skipping a tombstone
  // here could silently submit the previous turn's question to the model.
  const row = parent?.role === 'user' ? parent : db.get<QuestionRow>(`SELECT ${columns}
    FROM chat_v2_messages m WHERE m.session_id = ?1 AND m.role = 'user'
      AND (m.timestamp, m.rowid) < (SELECT timestamp, rowid FROM chat_v2_messages WHERE id = ?2)
    ORDER BY m.timestamp DESC, m.rowid DESC LIMIT 1`, [reply.sessionId, reply.id]);
  if (!row || (!row.live && mode === 'wholeMessage')) throw missing();
  if (!row.live) throw new ChatV2Error('Validation', 'The original question was deleted. Reopen the conversation.');
  const message = decodeRetryMessage(row);
  const blocks = db.all<Pick<BlockRow, 'id' | 'block_type' | 'content'>>(`SELECT b.id, b.block_type, b.content
    FROM chat_v2_blocks b WHERE b.message_id = ?1 AND ${liveRowSql(db, 'b')}
    ORDER BY b.block_index, b.rowid`, [message.id]);
  const available = new Set(blocks.map(block => block.id));
  if (message.blockIds.some(id => !available.has(id))) {
    if (mode === 'wholeMessage') throw emptyRetryQuestion(mode);
    throw new ChatV2Error('Validation', 'The original question is incomplete. Reopen the conversation and try again.');
  }
  const refs = new Set(message.blockIds);
  const questionBlocks = blocks.filter(b => b.block_type === 'content' && (!refs.size || refs.has(b.id)));
  const content = questionBlocks.map(b => b.content).join('');
  // A normal attachment-only send persists an empty content block. Only
  // user-supplied inputs can qualify for the async check before reservation.
  if (!rustTrim(content)) {
    if (!message._meta?.contextSnapshot?.userRefs?.length && !message.attachments?.length) throw emptyRetryQuestion(mode);
    if (blocks.length && !questionBlocks.length) throw emptyRetryQuestion(mode);
    // Old imports can omit the block index. Don't mistake a deleted question
    // for one of those imports merely because attachment metadata survived.
    if (!refs.size && db.pluck(`SELECT 1 FROM chat_v2_blocks b WHERE b.message_id = ?1
      AND b.block_type = 'content' AND NOT (${liveRowSql(db, 'b')}) LIMIT 1`, [message.id])) {
      throw emptyRetryQuestion(mode);
    }
  }
  return { message, content };
}

/** A second device can finish a partial answer without changing its block ids. */
export { checkpointBlocks as readRetryBlocks } from './blocks.ts';

export interface RetryPatch { index: number; modelId: string; replaceConfig: boolean }

/** One UPDATE for a normal batch. Bound json_set arguments for older SQLite
 * builds (127 arguments) even on long imported version histories. */
export function reserveRetryVariants(db: SqlExecutor, messageId: string, patches: RetryPatch[], blockIds: string[],
  deviceId?: string): void {
  for (let offset = 0; offset < patches.length; offset += 15) {
    const params = [JSON.stringify(blockIds)];
    const edits: string[] = [];
    const errors: string[] = [];
    for (const { index, modelId, replaceConfig } of patches.slice(offset, offset + 15)) {
      const path = `$[${index}]`;
      edits.push("?, 'pending', ?, json('[]'), ?, ?");
      params.push(`${path}.status`, `${path}.blockIds`, `${path}.modelId`, modelId);
      if (replaceConfig) {
        edits.push('?, ?');
        params.push(`${path}.configId`, modelId);
      }
      errors.push(`${path}.error`);
    }
    updateVariantColumns(db, messageId, `block_ids_json = ?,
      variants_json = json_remove(json_set(variants_json, ${edits.join(', ')}), ${errors.map(() => '?').join(', ')})`,
    [...params, ...errors], deviceId ?? null);
  }
}
