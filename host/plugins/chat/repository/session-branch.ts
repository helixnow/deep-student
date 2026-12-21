/** Branching needs the visibility of a history read but the original storage
 * JSON. The IPC projection and the normal message writer are both lossy for
 * legacy variants. All reads and inserts below share the caller's IMMEDIATE transaction. */
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { isJsonObject, parseJsonLossless, stringifyJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import { classifyJsonNumber, jsonNumberToRawJSON } from '../../../platform/util/index.ts';
import type { ContextSnapshot, SessionState } from '../api.ts';
import { contextSnapshotAllResourceIds } from '../src/context-snapshot.ts';
import { ChatV2Error } from '../src/error.ts';
import { generateBlockId, generateMessageId, generateVariantId, remapIdsInValue } from '../src/snapshot.ts';
import { historyBoundaryId, type CompactionRecord } from './compactions.ts';
import { historyContentGapSql, historyThinkingGapSql, MESSAGE_COLUMNS, type MessageRow } from './messages.ts';
import { liveRowSql, readableSessionSql, rowToSession, SESSION_COLUMNS, type SessionRow } from './sessions.ts';

type BranchRow = MessageRow & { missing_content: number; missing_thinking: number };
type BranchBlock = {
  id: string; message_id: string; block_type: string; variant_id: string | null;
  tool_input_json: string | null; tool_output_json: string | null;
};
type JsonObject = Record<string, DbJson>;

function invalidHistory(): never {
  throw new ChatV2Error('Validation', 'Could not copy this part of the conversation. Reopen it or branch from an earlier message.');
}

function checkInsert(changes: number): void {
  if (changes !== 1) throw new ChatV2Error('Database', 'Could not save the entire branch. Please try again.');
}

function parse(text: string | null): DbJson {
  if (text == null) return null;
  try { return parseJsonLossless(text); } catch { return invalidHistory(); }
}

function object(text: string | null): JsonObject | null {
  const value = parse(text);
  return value === null || isJsonObject(value) ? value : invalidHistory();
}

function ids(value: DbJson | undefined): string[] {
  if (!Array.isArray(value) || !value.every((id): id is string => typeof id === 'string' && id !== '')) invalidHistory();
  return value;
}

function json(value: DbJson): string | null {
  return value === null ? null : stringifyJsonLossless(value);
}

export function branchSource(db: SqlExecutor, sessionId: string) {
  // Local trash and archive still have distinct status errors in the command.
  const row = db.get<SessionRow>(`SELECT ${SESSION_COLUMNS} FROM chat_v2_sessions s
    WHERE s.id = ?1 AND ${liveRowSql(db, 's')}`, [sessionId]);
  if (!row) throw new ChatV2Error('SessionNotFound', sessionId);
  const session = rowToSession(row);
  // The typed history decoder treats metadata nested beyond 127 levels as
  // absent. Never replace a valid legacy object (or its large numbers) with {}.
  if (row.metadata_json !== null && session.metadata === undefined) {
    try {
      session.metadata = JSON.parse(row.metadata_json, (_key, value: unknown, context?: { source?: string }) => {
        if (typeof value !== 'number') return value;
        if (!context?.source) invalidHistory();
        return jsonNumberToRawJSON(classifyJsonNumber(context.source));
      });
    } catch { invalidHistory(); }
    // The ordinary reader could not enforce these settings on a later open.
    if (isJsonObject(session.metadata) && (session.metadata.is_subagent === true
      || session.metadata.sessionInferenceBoundary != null)) invalidHistory();
  }
  return session;
}

/** Retain the position of a deleted question without reading its payload.
 * A missing parent and an unspecified parent have different retry semantics:
 * only the latter is allowed to fall back to the preceding user. */
export function branchPrefix(db: SqlExecutor, sessionId: string, cutId: string, record: CompactionRecord | null) {
  const live = liveRowSql(db, 'm');
  const order = db.all<{ id: string; role: string; live: number }>(`SELECT m.id, m.role, ${live} AS live
    FROM chat_v2_messages m WHERE m.session_id = ?1
      AND (m.timestamp, m.rowid) <= (SELECT timestamp, rowid FROM chat_v2_messages m
        WHERE m.id = ?2 AND m.session_id = ?1 AND ${live})
    ORDER BY m.timestamp, m.rowid`, [sessionId, cutId]);
  if (order.at(-1)?.id !== cutId) {
    throw new ChatV2Error('MessageNotFound', `${cutId} (not found in session ${sessionId})`);
  }
  const messageIds = new Map<string, string>();
  const missingPrompts = new Map<string, string>();
  const assistants = new Set<string>();
  let missing: string | null = null;
  for (const row of order) {
    if (row.role === 'user') missing = row.live ? null : row.id;
    else assistants.add(row.id);
    if (!row.live) continue;
    messageIds.set(row.id, generateMessageId());
    if (missing !== null) missingPrompts.set(row.id, missing);
  }
  const prefixIds = JSON.stringify([...messageIds.keys()]);
  // A physically missing or foreign assistant block has no trustworthy type.
  // Its reasoning cannot be distinguished from other receipts on this turn.
  const rows = db.all<BranchRow>(`SELECT ${MESSAGE_COLUMNS}, ${historyContentGapSql(db)} AS missing_content,
      (${historyThinkingGapSql(db)} OR (m.role = 'assistant' AND m.meta_json IS NOT NULL AND EXISTS (
        SELECT 1 FROM json_each(CASE WHEN json_valid(m.block_ids_json) THEN m.block_ids_json ELSE '[]' END) ref
        WHERE NOT EXISTS (SELECT 1 FROM chat_v2_blocks b WHERE b.id = ref.value AND b.message_id = m.id)
      ))) AS missing_thinking
    FROM chat_v2_messages m WHERE m.session_id = ?1 AND ${live}
      AND EXISTS (SELECT 1 FROM chat_v2_sessions s WHERE s.id = ?1 AND ${readableSessionSql(db)})
      AND m.id IN (SELECT value FROM json_each(?2)) ORDER BY m.timestamp, m.rowid`, [sessionId, prefixIds]);
  if (rows.length !== messageIds.size) invalidHistory();
  // Only a verified summary artifact may be carried over from after the cut.
  const compaction = record && messageIds.has(historyBoundaryId(record)) ? record : null;
  const extra = compaction && !messageIds.has(compaction.summaryMessageId) ? compaction.summaryMessageId : null;
  if (extra !== null) messageIds.set(extra, generateMessageId());
  const selected = extra === null ? prefixIds : JSON.stringify([...messageIds.keys()]);
  const liveBlock = liveRowSql(db, 'b');
  const columns = new Set(db.all<{ name: string }>("PRAGMA table_info('chat_v2_blocks')").map(row => row.name));
  const replay = ['llm_content', 'tool_call_id', 'round_text'].every(key => columns.has(key));
  const variant = columns.has('variant_id');
  const blocks = db.all<BranchBlock>(`SELECT b.id, b.message_id, b.block_type, b.tool_input_json, b.tool_output_json,
      ${variant ? 'b.variant_id' : 'NULL AS variant_id'}
    FROM chat_v2_blocks b WHERE b.message_id IN (SELECT value FROM json_each(?1)) AND ${liveBlock}
      AND (b.message_id IS NOT ?2 OR b.block_type = 'compaction_summary')
    ORDER BY b.message_id, b.block_index, b.rowid`, [selected, extra]);
  // Match the first block verified by getActiveHistoryCompaction, even when
  // a legacy summary message has an empty or stale block ID list. Never
  // promote an unverified summary just because it occurs before the cut.
  const summary = blocks.find(b => b.block_type === 'compaction_summary' && b.message_id === compaction?.summaryMessageId);
  const retained = blocks.filter(b => b.block_type !== 'compaction_summary' || b === summary);
  return { rows, blocks: retained, messageIds, missingPrompts, assistants, compaction, extra, summary, liveBlock, replay, variant };
}

type Prefix = ReturnType<typeof branchPrefix>;

/** The normal writer excludes private skill bodies and obsolete tool policy
 * even for old rows received from sync. Keep the actual replay options. */
function stripPrivateRuntime(meta: JsonObject): void {
  for (const runtime of [meta.skillRuntimeBefore, meta.skillRuntimeAfter]) {
    if (!isJsonObject(runtime)) continue;
    delete runtime.skillContents;
    delete runtime.skillAllowedTools;
  }
}

function remapMeta(meta: JsonObject, mapped: (id: string) => string | undefined,
  gap: boolean, missingThinking: boolean, resources: string[]): void {
  stripPrivateRuntime(meta);
  if (missingThinking) delete meta.responseReasoningItems;
  if (gap && !Array.isArray(meta.canonicalContent)) delete meta.canonicalContent;
  if (gap && Array.isArray(meta.canonicalContent)) {
    meta.canonicalContent = meta.canonicalContent.filter(part =>
      isJsonObject(part) && typeof part.type === 'string' && part.type !== 'text');
  }
  if (meta.toolResults != null) {
    if (!Array.isArray(meta.toolResults)) invalidHistory();
    meta.toolResults = meta.toolResults.filter(result => {
      if (!isJsonObject(result)) invalidHistory();
      if (missingThinking) {
        delete result.reasoningContent;
        delete result.thoughtSignature;
      }
      if (!result.blockId) return true;
      const id = typeof result.blockId === 'string' && mapped(result.blockId);
      if (id) {
        result.blockId = id;
        // As in normalizeMessageMeta, the linked block owns these payloads.
        result.input = null;
        result.output = null;
        return true;
      }
      if (typeof result.toolCallId === 'string' && isJsonObject(meta.responseReasoningItems)) {
        delete meta.responseReasoningItems[result.toolCallId];
      }
      return false;
    });
  }
  if (meta.contextSnapshot != null) {
    const snapshot = meta.contextSnapshot;
    if (!isJsonObject(snapshot)) invalidHistory();
    for (const refs of [snapshot.userRefs, snapshot.retrievalRefs]) {
      if (refs != null && (!Array.isArray(refs) || !refs.every(ref => isJsonObject(ref) && typeof ref.resourceId === 'string'))) {
        invalidHistory();
      }
    }
    for (const id of contextSnapshotAllResourceIds(snapshot as ContextSnapshot)) resources.push(id);
  }
}

function copyMessage(db: SqlExecutor, row: BranchRow, sessionId: string, prefix: Prefix,
  owned: Map<string, string>, resources: string[]) {
  const { messageIds, missingPrompts } = prefix;
  const selected = new Map<string, string>();
  const mapped = (id: string) => {
    const value = owned.get(id);
    if (value) selected.set(id, value);
    return value;
  };
  const listed = ids(parse(row.block_ids_json));
  // Like readRetryQuestion, old user messages with an empty block index
  // still have readable owned content. Never fall back from a broken list.
  const originalIds = row.role === 'user' && !listed.length ? [...owned.keys()] : listed;
  if (prefix.summary?.message_id === row.id && !originalIds.includes(prefix.summary.id)) originalIds.push(prefix.summary.id);
  const blockIds = originalIds.flatMap(id => mapped(id) ?? []);
  const gap = !!row.missing_content || (row.role === 'user' && originalIds.length !== blockIds.length);
  const variants = parse(row.variants_json);
  const versionIds = new Map<string, string>();
  if (variants !== null) {
    if (!Array.isArray(variants)) invalidHistory();
    for (const variant of variants) {
      if (!isJsonObject(variant) || typeof variant.id !== 'string' || !variant.id || versionIds.has(variant.id)) invalidHistory();
      const id = generateVariantId();
      versionIds.set(variant.id, id);
      variant.id = id;
      variant.blockIds = ids(variant.blockIds).flatMap(id => mapped(id) ?? []);
      if (isJsonObject(variant.meta)) stripPrivateRuntime(variant.meta);
    }
  }
  const meta = object(row.meta_json);
  const shared = object(row.shared_context_json);
  if (shared) {
    for (const name of ['rag', 'memory', 'graph', 'webSearch', 'multimodal']) {
      const key = name + 'BlockId';
      const old = shared[key];
      if (old == null) continue;
      const mappedId = typeof old === 'string' && mapped(old);
      if (mappedId) shared[key] = mappedId;
      else {
        delete shared[key];
        delete shared[name + 'Sources'];
        if (isJsonObject(meta?.sources)) delete meta.sources[name];
      }
    }
  }
  if (meta) remapMeta(meta, mapped, gap, !!row.missing_thinking, resources);
  const missing = row.parent_id == null || prefix.assistants.has(row.parent_id) ? missingPrompts.get(row.id) : null;
  const parent = missing ?? row.parent_id;
  // A deleted or foreign parent must remain unresolvable in this session.
  // Give the missing edge a branch-local ID just as for an ordinary remap.
  const parentId = parent == null ? null : messageIds.get(parent) ?? generateMessageId();
  const result = db.run(`INSERT INTO chat_v2_messages (${MESSAGE_COLUMNS})
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  [messageIds.get(row.id)!, sessionId, row.role, JSON.stringify(blockIds), row.timestamp, row.persistent_stable_id,
    parentId, row.supersedes == null ? null : messageIds.get(row.supersedes) ?? null, json(meta), row.attachments_json,
    row.active_variant_id == null ? null : versionIds.get(row.active_variant_id) ?? null, json(variants), json(shared)]);
  checkInsert(result.changes);
  return { selected, versionIds, gap };
}

/** Only selected, live, owned blocks get new IDs. Copy scalar data directly
 * from SQLite so content and replay never have to round-trip through JS.
 * A compiled prompt or round can include text from another, removed block. */
export function copyBranchHistory(db: SqlExecutor, sessionId: string, prefix: Prefix): string[] {
  const { rows, blocks, messageIds, replay, variant } = prefix;
  const resources: string[] = [];
  const owned = new Map<string, Map<string, string>>();
  for (const block of blocks) {
    const map = owned.get(block.message_id) ?? new Map<string, string>();
    map.set(block.id, generateBlockId());
    owned.set(block.message_id, map);
  }
  const selectedBlocks = new Map<string, string>();
  const versions = new Map<string, Map<string, string>>();
  const gaps = new Set<string>();
  for (const row of rows) {
    const { selected, versionIds, gap } = copyMessage(db, row, sessionId, prefix, owned.get(row.id) ?? new Map(), resources);
    for (const [id, newId] of selected) selectedBlocks.set(id, newId);
    if (versionIds.size) versions.set(row.id, versionIds);
    if (gap) gaps.add(row.id);
  }
  if (prefix.extra !== null) {
    const summary = prefix.summary;
    if (!summary) invalidHistory();
    const blockId = owned.get(prefix.extra)!.get(summary.id)!;
    selectedBlocks.set(summary.id, blockId);
    // A later message can also contain unrelated content, attachments, or
    // context references. Recreate just the envelope of the summary.
    checkInsert(db.run(`INSERT INTO chat_v2_messages (id, session_id, role, block_ids_json, timestamp)
      SELECT ?, ?, 'assistant', ?, timestamp FROM chat_v2_messages WHERE id = ?`,
    [messageIds.get(prefix.extra)!, sessionId, JSON.stringify([blockId]), prefix.extra]).changes);
  }
  const allIds = new Map([...messageIds, ...selectedBlocks]);
  const sql = `INSERT INTO chat_v2_blocks (id, message_id, block_type, status, block_index, content, tool_name,
      tool_input_json, tool_output_json, citations_json, error, started_at, ended_at, first_chunk_at
      ${variant ? ', variant_id' : ''} ${replay ? ', llm_content, tool_call_id, round_text' : ''})
    SELECT ?, ?, b.block_type, b.status, b.block_index, b.content, b.tool_name,
      ?, ?, b.citations_json, b.error, b.started_at, b.ended_at, b.first_chunk_at
      ${variant ? ', ?' : ''} ${replay ? `, CASE WHEN ? AND b.block_type = 'content' THEN NULL ELSE b.llm_content END,
        b.tool_call_id, CASE WHEN ? THEN NULL ELSE b.round_text END` : ''}
    FROM chat_v2_blocks b WHERE b.id = ? AND b.message_id = ? AND ${prefix.liveBlock}`;
  const remap = (text: string | null) => text == null ? null : stringifyJsonLossless(remapIdsInValue(parse(text), allIds) as DbJson);
  for (const block of blocks) {
    const newId = selectedBlocks.get(block.id);
    if (!newId) continue;
    const gap = gaps.has(block.message_id);
    const newVersion = block.variant_id ? versions.get(block.message_id)?.get(block.variant_id) : null;
    const result = db.run(sql, [newId, messageIds.get(block.message_id)!, remap(block.tool_input_json),
      remap(block.tool_output_json), ...(variant ? [newVersion ?? null] : []), ...(replay ? [gap, gap] : []),
      block.id, block.message_id]);
    checkInsert(result.changes);
  }
  return resources;
}

/** Copy settings in their original storage format. Omit composer drafts,
 * pending context and panel state, and persist only the rebased skill state. */
export function copyBranchState(db: SqlExecutor, sourceId: string, state: SessionState): void {
  const result = db.run(`INSERT INTO chat_v2_session_state
      (session_id, chat_params_json, features_json, mode_state_json, loaded_skill_ids_json,
       active_skill_ids_json, skill_state_json, updated_at)
    SELECT ?, chat_params_json, features_json, mode_state_json, ?, ?, ?, ?
      FROM chat_v2_session_state WHERE session_id = ?`,
  [state.sessionId, state.loadedSkillIdsJson ?? null, state.activeSkillIdsJson ?? null,
    state.skillStateJson ?? null, state.updatedAt, sourceId]);
  checkInsert(result.changes);
}
