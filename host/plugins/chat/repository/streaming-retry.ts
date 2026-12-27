/** The single-model pipeline can checkpoint a reserved answer several times.
 * Keep the original question and only advance the expected version on COMMIT. */
import type { SqlExecutor, SqlParam, TransactionScope } from '../../../platform/storage/api.ts';
import { isJsonObject, parseJsonLossless, stringifyJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import type { ChatMessage, MessageBlock, MessageMeta, Variant } from '../api.ts';
import { ChatV2Error } from '../src/error.ts';
import { ensureSessionWritable } from '../src/handlers.ts';
import { databaseNow } from '../src/types.ts';
import { checkpointBlocks, listBlockPositions, toolReceipt, updateBlock, type StoredBlock, type ToolReceipt } from './blocks.ts';
import { normalizeMessageMeta, normalizeVariantMeta } from './messages.ts';
import { liveRowSql, readableSessionSql } from './sessions.ts';
import { updateVariantColumns } from './variant-mutations.ts';
import { readRetryQuestion, readRetryReply } from './variant-retry.ts';
import { checkNewBlocks, checkSavedBlocks } from './variant-retry-result.ts';

type Target = { sessionId: string; messageId: string; variantId: string | null; fresh?: boolean };
type JsonObject = Record<string, DbJson>;
export interface Checkpoint extends Target {
  question: string | null;
  identity: string;
  continuing: boolean;
  prefix: string[];
  order: string[];
  saved: Map<string, string>;
  written: Set<string>;
  original: Set<string>;
  receipts: Map<string, ToolReceipt>;
}

function changed(): never {
  throw new ChatV2Error('Validation', 'The reply changed. Reopen the conversation and retry the current version.');
}

function object(text: string | null): JsonObject {
  const value = parseJsonLossless(text ?? '{}');
  if (!isJsonObject(value)) changed();
  return value;
}

function replyIdentity(message: ChatMessage, version: JsonObject | null, ids: string[]) {
  return stringifyJsonLossless([message.timestamp, message.parentId ?? null, message.persistentStableId ?? null,
    message.supersedes ?? null, version?.createdAt ?? null, version?.modelId ?? null, version?.configId ?? null, version?.status ?? null, version ? ids : null]);
}

function read(db: SqlExecutor, target: Target) {
  const { messageId, sessionId, variantId } = target;
  // A workspace can dispatch work inside its own read-only subagent
  // session. Only user-initiated retries need the additional edit check.
  if (!target.fresh) ensureSessionWritable(db, sessionId);
  const { stored, message } = readRetryReply(db, sessionId, messageId, false);
  const index = stored.variants.findIndex(v => v.id === variantId);
  if (variantId !== null && index < 0) throw new ChatV2Error('VariantNotFound', variantId);
  if (variantId === null && stored.variants.length) changed();
  const path = `$[${index}]`;
  const version = index < 0 ? null : object(db.pluck<string>(
    'SELECT json_extract(variants_json, ?) FROM chat_v2_messages WHERE id = ?', [path, messageId])!);
  const ids = stored.variants[index]?.blockIds ?? stored.blockIds;
  return { stored, message, path, version, ids, identity: replyIdentity(message, version, ids) };
}

/** Older, standalone persistence clients also use updateMessageWithConn to
 * recover assistant-only history. They have neither an admitted run nor a prompt. */
export function standaloneUpdate(db: SqlExecutor, target: Target): boolean {
  ensureSessionWritable(db, target.sessionId);
  const { message, stored } = readRetryReply(db, target.sessionId, target.messageId, false);
  if (target.variantId === null) {
    if (stored.variants.length) changed();
    return true;
  }
  if (message.parentId != null || db.pluck(`SELECT 1 FROM chat_v2_messages m WHERE m.session_id = ? AND m.role = 'user'
    AND (m.timestamp, m.rowid) < (SELECT timestamp, rowid FROM chat_v2_messages WHERE id = ?) LIMIT 1`,
  [target.sessionId, target.messageId])) return false;
  if (stored.variants.length && !stored.variants.some(v => v.id === target.variantId && v.status === 'streaming')) changed();
  return true;
}

export function capture(db: SqlExecutor, target: Target, continuing: boolean, content: string,
  userId?: string | null): Checkpoint {
  const { message, version, identity, ids, stored } = read(db, target);
  if (!continuing && (version?.status !== 'streaming' || ids.length)) changed();
  const question = readRetryQuestion(db, message, 'wholeMessage');
  if ((userId != null && question.message.id !== userId) || (content && question.content !== content)) changed();
  const saved = checkpointBlocks(db, target.messageId, ids);
  if (saved.size !== ids.length) changed();
  const original = new Set([...stored.ownedIds, ...stored.blockIds, ...stored.sharedIds, ...stored.variants.flatMap(v => v.blockIds)]);
  return { ...target, continuing, question: JSON.stringify(question), identity, prefix: ids, order: ids, saved,
    written: new Set(), original, receipts: new Map() };
}

/** A newly registered send must not move an existing question, reply or
 * deterministic user block across sessions. Tombstones also own their IDs. */
export function checkNewTurn(db: SqlExecutor, sessionId: string, replyId: string, userId?: string, userBlockId?: string): void {
  if (userId === replyId || !db.pluck(`SELECT 1 FROM chat_v2_sessions s
    WHERE s.id = ? AND ${readableSessionSql(db)}
      AND NOT EXISTS (SELECT 1 FROM chat_v2_messages WHERE id IN (?, ?))
      AND NOT EXISTS (SELECT 1 FROM chat_v2_blocks WHERE id = ?)`,
  [sessionId, userId ?? null, replyId, userBlockId ?? null])) changed();
}

/** Reserve a new reply before dispatch, including tool-only first rounds.
 * A frontend crash save can already own the current running text. The first
 * prepare() must verify it like any other pre-saved block, never adopt it. */
export function startToolTurn(db: SqlExecutor, sessionId: string, messageId: string, userId: string | null,
  content: string, parentId?: string): Checkpoint {
  db.run(`INSERT INTO chat_v2_messages (id, session_id, role, block_ids_json, timestamp, parent_id)
    VALUES (?, ?, 'assistant', '[]', ?, ?) ON CONFLICT(id) DO NOTHING`,
  [messageId, sessionId, Date.now(), parentId ?? null]);
  const target = { sessionId, messageId, variantId: null, fresh: true };
  const { message, identity } = read(db, target);
  // A workspace wake has no new user row. Never bind it to the last
  // unrelated question simply because that one precedes the new message.
  const question = userId === null ? null : readRetryQuestion(db, message, 'wholeMessage');
  if (question && (question.message.id !== userId || question.content !== content)) changed();
  return { ...target, continuing: false, question: question && JSON.stringify(question), identity,
    prefix: [], order: [], saved: new Map(), written: new Set(), original: new Set(), receipts: new Map() };
}

function assertMatch(db: SqlExecutor, state: Checkpoint, current: ReturnType<typeof read>) {
  if (state.identity !== current.identity) changed();
  const question = state.question === null ? null : readRetryQuestion(db, current.message, 'wholeMessage');
  if (question && JSON.stringify(question) !== state.question) changed();
  if (!current.version) {
    // A crash saver can append new IDs, but a peer can also continue the
    // unversioned answer. The previously committed order must remain intact.
    const previous = current.ids.filter(id => state.saved.has(id));
    if (previous.length !== state.order.length || previous.some((id, i) => id !== state.order[i])) changed();
  }
  const saved = checkpointBlocks(db, state.messageId, [...state.saved.keys(), ...state.receipts.keys()]);
  for (const [id, expected] of state.saved) if (saved.get(id) !== expected) changed();
  for (const [id, receipt] of state.receipts) {
    if (!state.saved.has(id) && saved.get(id) !== receipt.snapshot) changed();
  }
  return question;
}

/** A single round still commits both messages, their blocks and replay in one
 * transaction. Once another writer has populated the reservation, use the
 * incremental merge instead so its independent data survives. */
export function directTurn(db: SqlExecutor, state: Checkpoint, blocks: readonly MessageBlock[]) {
  if (!state.fresh || state.question === null || state.saved.size || state.receipts.size) return;
  if (!db.pluck(`SELECT 1 FROM chat_v2_messages m WHERE m.id = ?
    AND m.block_ids_json = '[]' AND m.meta_json IS NULL AND m.attachments_json IS NULL
    AND m.shared_context_json IS NULL AND m.variants_json IS NULL AND m.active_variant_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM chat_v2_blocks b WHERE b.message_id = m.id)`, [state.messageId])) return;
  const current = read(db, state);
  const question = assertMatch(db, state, current);
  if (!question) changed();
  checkNewBlocks(db, blocks.map(block => block.id));
  return { userTime: question.message.timestamp, assistantTime: current.message.timestamp };
}

export function checkDirectSave(db: SqlExecutor, message: ChatMessage): void {
  checkSavedBlocks(db, message.id, message.blockIds);
  if (!db.pluck(`SELECT 1 FROM chat_v2_messages WHERE id = ? AND session_id = ?
    AND block_ids_json = ? AND meta_json IS NOT NULL`, [message.id, message.sessionId, JSON.stringify(message.blockIds)])) changed();
}

/** The frontend crash saver, tool execution and workspace injection may
 * pre-save this run's block before the pipeline reaches a checkpoint. */
function preSaved(db: SqlExecutor, block: MessageBlock, state: Checkpoint): boolean {
  if (block.toolName) {
    // A matching ID and tool input do not prove we wrote an existing result.
    return state.receipts.get(block.id)?.input === JSON.stringify([block.toolName, block.toolInput]);
  }
  const row = db.get<{ content: string | null; status: string }>(
    `SELECT content, status FROM chat_v2_blocks
    WHERE id = ? AND message_id = ? AND block_type = ? AND tool_name IS NULL`,
  [block.id, state.messageId, block.type]);
  if (!row) return false;
  if (block.type === 'content' || block.type === 'thinking') {
    return row.status === 'running' && (block.content ?? '').startsWith(row.content ?? '');
  }
  return block.type === 'workspace_injection' && row.content === (block.content ?? null);
}

function hasBlockClock(db: SqlExecutor): boolean {
  return !!db.pluck("SELECT 1 FROM pragma_table_info('chat_v2_blocks') WHERE name = 'updated_at'");
}

/** An UPSERT can silently miss a dirty update, or inherit the last device's
 * old updated_at. The owner UPDATE checks changes and clears stale replay. */
export function updateSavedBlock(db: SqlExecutor, block: StoredBlock): void {
  updateBlock(db, block);
  const clock = hasBlockClock(db);
  const fields = clock ? 'block_index = ?, updated_at = ?' : 'block_index = ?';
  const params = clock ? [block.blockIndex, databaseNow()] : [block.blockIndex];
  if (!db.run(`UPDATE chat_v2_blocks SET ${fields} WHERE id = ? AND message_id = ?`, [...params, block.id, block.messageId]).changes) {
    throw new ChatV2Error('BlockNotFound', block.id);
  }
}

/** A new send can also encounter an ID already owned by another message.
 * Check the whole tool batch before any generic block upsert or replay. */
export function checkToolOwners(db: SqlExecutor, messageId: string, blocks: readonly MessageBlock[]): void {
  const ids = blocks.filter(block => block.toolName).map(block => block.id);
  if (ids.length && db.pluck(`SELECT 1 FROM chat_v2_blocks b WHERE b.id IN (SELECT value FROM json_each(?))
    AND (b.message_id != ? OR NOT (${liveRowSql(db, 'b')})) LIMIT 1`, [JSON.stringify(ids), messageId])) changed();
}

/** A silent SQLite IGNORE on either half of a pre-save must roll back both. */
export function checkWorkspaceInjection(db: TransactionScope, sessionId: string, messageId: string, blockId: string): void {
  if (!db.pluck(`SELECT 1 FROM chat_v2_messages m JOIN chat_v2_sessions s ON s.id = m.session_id
    JOIN chat_v2_blocks b ON b.message_id = m.id
    WHERE m.id = ? AND m.session_id = ? AND m.role = 'assistant' AND b.id = ? AND b.block_type = 'workspace_injection'
      AND b.id IN (SELECT value FROM json_each(m.block_ids_json))
      AND ${liveRowSql(db, 'm')} AND ${liveRowSql(db, 'b')} AND ${readableSessionSql(db)}`,
  [messageId, sessionId, blockId])) changed();
}

/** Only the report changed. Never update a peer's block by ID alone. */
export function saveToolReport(db: TransactionScope, sessionId: string, messageId: string, block: MessageBlock,
  state?: Checkpoint): void {
  if (block.messageId !== messageId || !db.run(`UPDATE chat_v2_blocks AS b SET tool_output_json = ?
    WHERE b.id = ? AND b.message_id = ? AND b.block_type = ? AND b.tool_name = ? AND ${liveRowSql(db, 'b')}
      AND EXISTS (SELECT 1 FROM chat_v2_messages m JOIN chat_v2_sessions s ON s.id = m.session_id
        WHERE m.id = b.message_id AND m.session_id = ? AND m.role = 'assistant'
          AND ${liveRowSql(db, 'm')} AND ${readableSessionSql(db)})`,
  [JSON.stringify(block.toolOutput), block.id, messageId, block.type, block.toolName ?? null, sessionId]).changes) changed();
  if (state) {
    const saved = checkpointBlocks(db, messageId, [block.id]).get(block.id);
    if (!saved || !state.written.has(block.id)) changed();
    db.afterCommit(() => state.saved.set(block.id, saved));
  }
}

/** A tool may finish before its siblings have returned to the pipeline. On
 * unversioned replies their pre-saved IDs already appear in the message. */
export function checkToolBlock(db: TransactionScope, state: Checkpoint, sessionId: string, block: MessageBlock,
  previous: readonly MessageBlock[]): void {
  if (sessionId !== state.sessionId || state.written.has(block.id)) changed();
  const { stored, message, version, path } = prepare(db, state, [...previous, block],
    listBlockPositions(db, state.messageId, 'anki_cards'));
  const previousReceipt = state.receipts.get(block.id);
  // If the process stops before the next checkpoint, an unassigned receipt
  // would be replayed as shared history when the reader switches versions.
  let identity = state.identity;
  if (version && !previousReceipt) {
    const ids = stored.variants.find(v => v.id === state.variantId)!.blockIds;
    if (ids.includes(block.id)) changed();
    updateVariantColumns(db, state.messageId, 'variants_json = json_insert(variants_json, ?, ?)',
      [`${path}.blockIds[#]`, block.id]);
    identity = replyIdentity(message, version, [...ids, block.id]);
  }
  // The retry loop may annotate the returned output in place after saving.
  const receipt = toolReceipt(db, block, previousReceipt?.position ?? state.order.length);
  db.afterCommit(() => {
    state.identity = identity;
    state.receipts.set(block.id, receipt);
  });
}

export function prepare(db: SqlExecutor, state: Checkpoint, blocks: readonly MessageBlock[],
  anki: [number, string][]) {
  const current = read(db, state);
  assertMatch(db, state, current);
  const { stored } = current;
  const other = new Set([...stored.sharedIds, ...stored.variants.filter(v => v.id !== state.variantId).flatMap(v => v.blockIds)]);
  const incoming = new Set<string>();
  const fresh: string[] = [];
  for (const block of blocks) {
    const id = block.id;
    if (!id || block.messageId !== state.messageId || incoming.has(id) || other.has(id)) changed();
    incoming.add(id);
    if (state.written.has(id)) continue;
    if (state.original.has(id) || state.saved.has(id)) changed();
    if (stored.blockIds.includes(id)) {
      if (!stored.ownedIds.has(id) || !preSaved(db, block, state)) changed();
    } else fresh.push(id);
  }
  if (fresh.length) checkNewBlocks(db, fresh);
  const ids = [...state.prefix, ...incoming];
  // A pack returns one aggregate to the loop. Its child receipts were saved
  // separately and must stay with this version, after the existing prefix.
  let nextChild = 0;
  for (const [id, { position }] of state.receipts) {
    if (!stored.ownedIds.has(id) || other.has(id) || !stored.blockIds.includes(id)) changed();
    if (!incoming.has(id)) {
      const index = Math.max(nextChild, position);
      ids.splice(index, 0, id);
      nextChild = index + 1;
    }
  }
  for (const [position, id] of anki) {
    if (stored.ownedIds.has(id) && !other.has(id) && !ids.includes(id)) ids.splice(position, 0, id);
  }
  const included = new Set(ids);
  const extra = current.ids.filter(id => !included.has(id));
  if (extra.length) {
    // Template previews and subagent notices are separate UI blocks written
    // through upsert_streaming_block. They can finish on a different clock.
    // Preserve their position without adopting or rewriting their contents.
    if (current.version || db.pluck<number>(`SELECT COUNT(*) FROM chat_v2_blocks b
      WHERE b.message_id = ? AND b.id IN (SELECT value FROM json_each(?))
        AND b.block_type IN ('template_preview', 'subagent_retry')
        AND b.tool_name = b.block_type AND ${liveRowSql(db, 'b')}`,
    [state.messageId, JSON.stringify(extra)]) !== extra.length) changed();
  }
  return { ...current, ids, incoming, other };
}

export interface Result {
  status: Variant['status'];
  meta: MessageMeta;
  error?: string;
}

/** Normalize only this turn's additions. Legacy tool payloads and extension
 * fields must not pass through the current message schema or JS numbers. */
function mergeMeta(db: SqlExecutor, state: Checkpoint, result: Result): string {
  const previous = object(db.pluck<string | null>('SELECT meta_json FROM chat_v2_messages WHERE id = ?', [state.messageId]) ?? null);
  const next = object(JSON.stringify(normalizeMessageMeta(result.meta)));
  delete previous.stoppedByUser;
  delete previous.terminalError;
  if (isJsonObject(previous.chatParams) && isJsonObject(next.chatParams)) {
    if (state.continuing && Array.isArray(previous.chatParams.roundTimings) && Array.isArray(next.chatParams.roundTimings)) {
      next.chatParams.roundTimings = [...previous.chatParams.roundTimings, ...next.chatParams.roundTimings];
    }
    next.chatParams = { ...previous.chatParams, ...next.chatParams };
  }
  if (Array.isArray(previous.toolResults) && Array.isArray(next.toolResults)) {
    next.toolResults = [...previous.toolResults, ...next.toolResults];
  }
  if (isJsonObject(previous.responseReasoningItems) && isJsonObject(next.responseReasoningItems)) {
    next.responseReasoningItems = { ...previous.responseReasoningItems, ...next.responseReasoningItems };
  }
  return stringifyJsonLossless({ ...previous, ...next });
}

export function save(db: SqlExecutor, state: Checkpoint, prepared: ReturnType<typeof prepare>, result?: Result): Checkpoint {
  const { ids, incoming, stored, version, path } = prepared;
  const { sessionId, messageId, variantId } = state;
  checkSavedBlocks(db, messageId, ids);
  const fields = ['block_ids_json = ?'];
  const owned = new Set(ids);
  const messageIds = version ? [...stored.blockIds.filter(id => !owned.has(id)), ...ids] : [...ids];
  if (!version) stored.blockIds.forEach((id, i) => { if (!owned.has(id)) messageIds.splice(i, 0, id); });
  const params: SqlParam[] = [JSON.stringify(messageIds)];
  if (version) {
    version.blockIds = ids;
    if (result) {
      version.status = result.status;
      if (result.error) version.error = result.error; else delete version.error;
      if (result.meta.modelId != null) version.modelId = result.meta.modelId;
      if (result.meta.usage != null) version.usage = object(JSON.stringify(result.meta.usage));
      const { executionSnapshot, skillRuntimeBefore, skillRuntimeAfter } = result.meta;
      const meta = normalizeVariantMeta({ executionSnapshot, skillRuntimeBefore, skillRuntimeAfter, versioned: true });
      version.meta = { ...(isJsonObject(version.meta) ? version.meta : {}), ...object(JSON.stringify(meta)) };
    }
    fields.push('variants_json = json_set(variants_json, ?, json(?))');
    params.push(path, stringifyJsonLossless(version));
  }
  // Match the continuation UI. The formerly interrupted prefix is readable
  // text again. Tool errors and references shared with other versions stay put.
  if (result?.status === 'success' && state.continuing && state.prefix.length) {
    const prefix = state.prefix.filter(id => !prepared.other.has(id));
    const clock = hasBlockClock(db);
    db.run(`UPDATE chat_v2_blocks SET status = 'success', error = NULL${clock ? ', updated_at = ?' : ''}
      WHERE message_id = ? AND id IN (SELECT value FROM json_each(?))
        AND block_type IN ('content', 'thinking') AND status = 'error'`,
    [...(clock ? [databaseNow()] : []), messageId, JSON.stringify(prefix)]);
  }
  if (result && (variantId === null || stored.activeVariantId === variantId)) {
    fields.push('meta_json = ?');
    params.push(mergeMeta(db, state, result));
  }
  updateVariantColumns(db, messageId, fields.join(', '), params);
  if (result) {
    db.run('UPDATE chat_v2_sessions SET updated_at = ? WHERE id = ?', [databaseNow(), sessionId]);
    return state;
  }
  // The next checkpoint already owns the top-level results in saved.
  const receipts = new Map([...state.receipts].filter(([id]) => !incoming.has(id)));
  return { ...state, identity: read(db, state).identity, order: ids, saved: checkpointBlocks(db, messageId, ids), written: incoming, receipts };
}

/** A failed final transaction must not reinsert a deleted block on the
 * pipeline's partial-save attempt. Release only our own unfinished slot. */
export function settle(db: SqlExecutor, state: Checkpoint, error: string | null): void {
  const { identity, version, path } = read(db, state);
  if (!version || version.status !== 'streaming' || identity !== state.identity) return;
  version.status = error === null ? 'cancelled' : 'error';
  if (error === null) delete version.error; else version.error = error;
  updateVariantColumns(db, state.messageId, 'variants_json = json_set(variants_json, ?, json(?))',
    [path, stringifyJsonLossless(version)]);
}
