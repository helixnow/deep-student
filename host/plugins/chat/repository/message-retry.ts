/** Whole-answer retry. Read the prompt and the version being retried in one
 * snapshot, then recheck them under the same write lock as the rewind. */
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { ChatMessage, Variant } from '../api.ts';
import { ChatV2Error } from '../src/error.ts';
import { MESSAGE_COLUMNS, rowToMessage, type MessageRow } from './messages.ts';
import { liveRowSql } from './sessions.ts';
import { updateVariantColumns } from './variant-mutations.ts';
import { readRetryBlocks, readRetryQuestion, readRetryReply } from './variant-retry.ts';

function checkReferences(message: ChatMessage): void {
  const snapshot = message._meta?.contextSnapshot;
  if (!snapshot) return;
  for (const refs of [snapshot.userRefs, snapshot.retrievalRefs]) {
    if (refs != null && (!Array.isArray(refs) || refs.some(ref => typeof ref?.resourceId !== 'string'))) {
      throw new ChatV2Error('Validation', 'The saved attachments are incomplete. Reopen the conversation and retry.');
    }
  }
}

export function readMessageRetry(db: SqlExecutor, sessionId: string, messageId: string) {
  // Preserve the whole-answer command's validation errors for old IPC clients.
  const role = db.pluck<string>('SELECT role FROM chat_v2_messages WHERE id = ?1 AND session_id = ?2',
    [messageId, sessionId]);
  if (role == null) throw new ChatV2Error('MessageNotFound', messageId);
  if (role !== 'assistant') {
    throw new ChatV2Error('Validation', 'Retry is only for assistant messages. Use edit_and_resend for user messages.');
  }
  const { message: reply, stored } = readRetryReply(db, sessionId, messageId, false);
  if (stored.variants.some(v => v.status === 'pending' || v.status === 'streaming')) {
    throw new ChatV2Error('Other', 'Please wait for this reply to finish or cancel it before retrying.');
  }
  if (reply.variants?.some(v => typeof v.modelId !== 'string' || !Number.isFinite(v.createdAt))) {
    throw new ChatV2Error('Validation', 'This reply has invalid version data. Reopen the conversation and try again.');
  }
  const question = readRetryQuestion(db, reply, 'wholeMessage');
  checkReferences(question.message);
  const blocks = readRetryBlocks(db, messageId, [...stored.ownedIds]);
  return { reply, question, blocks };
}
export type MessageRetry = ReturnType<typeof readMessageRetry>;

/** Match the visible, stable order used by the confirmation in the history viewer. */
function following(db: SqlExecutor): string {
  return `FROM chat_v2_messages m WHERE m.session_id = ?1 AND ${liveRowSql(db, 'm')}
    AND (m.timestamp, m.rowid) > (SELECT timestamp, rowid FROM chat_v2_messages WHERE id = ?2)
    ORDER BY m.timestamp, m.rowid`;
}

/** A legacy caller may omit the confirmation scope. Never extend it across an await. */
export function retryFollowingIds(db: SqlExecutor, sessionId: string, messageId: string): string[] {
  return db.all<{ id: string }>(`SELECT m.id ${following(db)}`, [sessionId, messageId]).map(row => row.id);
}

export function verifiedRetryMessages(db: SqlExecutor, original: MessageRetry, keepReply: boolean): ChatMessage[] {
  const { sessionId, id } = original.reply;
  const { reply, question, blocks } = readMessageRetry(db, sessionId, id);
  if (JSON.stringify(question) !== JSON.stringify(original.question)
    || JSON.stringify(reply) !== JSON.stringify(original.reply)
    || blocks.size !== original.blocks.size || [...blocks].some(([key, value]) => value !== original.blocks.get(key))) {
    throw new ChatV2Error('Validation', 'The question or reply changed. Reopen the conversation and retry the current version.');
  }
  const later = db.all<MessageRow>(`SELECT ${MESSAGE_COLUMNS} ${following(db)}`, [sessionId, id]);
  if (later.some(row => row.id === question.message.id)) {
    throw new ChatV2Error('Validation', 'The original question follows this reply. Reopen the conversation.');
  }
  // A physical DELETE would cascade through a block already removed by sync.
  const removed = later.map(row => row.id);
  if (!keepReply) removed.push(id);
  if (removed.length && db.pluck(`SELECT 1 FROM chat_v2_blocks b
    WHERE b.message_id IN (SELECT value FROM json_each(?1)) AND NOT (${liveRowSql(db, 'b')}) LIMIT 1`,
  [JSON.stringify(removed)])) {
    throw new ChatV2Error('Validation', 'A message is partially deleted. Retry in a new branch to keep the remaining history.');
  }
  try {
    const messages = later.map(row => rowToMessage(row));
    for (const message of messages) checkReferences(message);
    if (!keepReply) checkReferences(reply);
    return [reply, ...messages];
  } catch {
    throw new ChatV2Error('Validation', 'A later message is damaged. Retry in a new branch to keep the remaining history.');
  }
}

/** Preserve numeric literals, extension fields and historical tool payloads.
 * Only the new version starts empty. Message-level IDs also index shared blocks. */
export function reserveMessageVersion(db: SqlExecutor, reply: ChatMessage, first: Variant | undefined, next: Variant,
  deviceId?: string): void {
  const params = [next.id];
  let versions = 'variants_json';
  if (first) {
    // Copy snapshots from their JSON source. JS numbers cannot represent
    // every u64 skill version. Runtime payloads keep their normal privacy filter.
    const copies: string[] = [];
    params.push(JSON.stringify(first));
    for (const key of ['skillSnapshotBefore', 'skillSnapshotAfter', 'executionSnapshot'] as const) {
      if (first.meta?.[key] == null) continue;
      copies.push('?, json_extract(meta_json, ?)');
      params.push(`$.meta.${key}`, `$.${key}`);
    }
    versions = copies.length ? `json_array(json_set(?, ${copies.join(', ')}))` : 'json_array(json(?))';
  } else if (reply.variants?.some(v => v.meta?.versioned !== true)) {
    // In particular meta may be JSON null, in which case setting a nested
    // path directly would silently leave that version unmarked.
    versions = `(SELECT json_group_array(json_set(v.value, '$.meta',
      json_set(COALESCE(json_extract(v.value, '$.meta'), '{}'), '$.versioned', json('true'))))
      FROM json_each(variants_json) v)`;
  }
  params.push(JSON.stringify(next));
  const clearTerminal = reply._meta?.stoppedByUser != null || reply._meta?.terminalError != null
    ? ", meta_json = json_remove(meta_json, '$.stoppedByUser', '$.terminalError')" : '';
  updateVariantColumns(db, reply.id, `active_variant_id = ?,
    variants_json = json_insert(${versions}, '$[#]', json(?))${clearTerminal}`, params, deviceId ?? null);
}
