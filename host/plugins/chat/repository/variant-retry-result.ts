/** Targeted writes for an admitted parallel run. Keep the original JSON for
 * unrelated versions: serializeVariants may evict them from large legacy rows. */
import type { DatabaseHandle, SqlExecutor, TransactionScope } from '../../../platform/storage/api.ts';
import { isJsonObject, parseJsonLossless, stringifyJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import type { ChatMessage, MessageBlock, ToolResultInfo, Variant } from '../api.ts';
import { ChatV2Error } from '../src/error.ts';
import { incrementSkillVersion, parseSkillState } from '../src/session-skill-state.ts';
import { databaseNow } from '../src/types.ts';
import { checkpointBlocks, saveToolBlockRaw, toolReceipt, type ToolReceipt } from './blocks.ts';
import { databaseOperation } from './errors.ts';
import { normalizeMessageMeta, normalizeVariant } from './messages.ts';
import { liveRowSql, readableSessionSql } from './sessions.ts';
import { setVariantSkills, updateVariantColumns } from './variant-mutations.ts';
import { readRetryQuestion, readRetryReply } from './variant-retry.ts';

type Version = Record<string, DbJson>;
type Entry = { index: number; value: Version; identity: string };
export interface Reservation {
  sessionId: string;
  messageId: string;
  activeId: string | null;
  versions: Map<string, string>;
  /** Number of preceding text and thinking blocks, in tool call order. */
  tools: Map<string, Map<string, ToolReceipt>>;
  question: string | null;
  freshUserId?: string;
}

function changed(): never {
  throw new ChatV2Error('Validation', 'The reply changed. Reopen the conversation and retry the current version.');
}

/** Reuse admission's exact question (including its canonical inputs and
 * identity) even on older replies without parent_id. A standalone pipeline
 * run can have no user row, and a fresh send can have only attachments. */
function question(db: SqlExecutor, reply: ChatMessage, freshUserId?: string): string | null {
  if (freshUserId === undefined) {
    if (reply.parentId == null && !db.pluck(`SELECT 1 FROM chat_v2_messages m
      WHERE m.session_id = ?1 AND m.role = 'user'
        AND (m.timestamp, m.rowid) < (SELECT timestamp, rowid FROM chat_v2_messages WHERE id = ?2) LIMIT 1`,
    [reply.sessionId, reply.id])) return null;
    return JSON.stringify(readRetryQuestion(db, reply));
  }
  const user = db.get(`SELECT m.id, m.timestamp, m.persistent_stable_id, m.parent_id, m.supersedes,
      m.block_ids_json, m.attachments_json,
      json_extract(m.meta_json, '$.canonicalContent', '$.contextSnapshot') AS input_snapshot FROM chat_v2_messages m
    WHERE m.session_id = ?1 AND m.id = ?2 AND m.role = 'user' AND ${liveRowSql(db, 'm')}`, [reply.sessionId, freshUserId]);
  if (!user) changed();
  const content = db.all(`SELECT b.id, b.content FROM chat_v2_blocks b
    WHERE b.message_id = ?1 AND b.block_type = 'content' AND ${liveRowSql(db, 'b')}
    ORDER BY b.block_index, b.rowid`, [freshUserId]);
  return JSON.stringify([user, content]);
}

function identity(message: ChatMessage, value: Version): string {
  return stringifyJsonLossless([message.timestamp, message.parentId ?? null, message.persistentStableId ?? null,
    message.supersedes ?? null,
    value.id ?? null, value.createdAt ?? null, value.modelId ?? null, value.configId ?? null, value.status ?? null, value.blockIds ?? null]);
}

function load(db: SqlExecutor, sessionId: string, messageId: string, ids: readonly string[]) {
  const { stored, message } = readRetryReply(db, sessionId, messageId, ids.length > 1);
  const entries = new Map<string, Entry>();
  const rows = db.all<{ idx: number; value: string }>(`SELECT j.key AS idx, j.value
    FROM chat_v2_messages m, json_each(m.variants_json) j
    WHERE m.id = ?1 AND json_extract(j.value, '$.id') IN (SELECT value FROM json_each(?2))`,
  [messageId, JSON.stringify(ids)]);
  for (const row of rows) {
    const value = parseJsonLossless(row.value);
    if (!isJsonObject(value) || typeof value.id !== 'string') changed();
    entries.set(value.id, { index: row.idx, value, identity: identity(message, value) });
  }
  return { ...stored, entries, message };
}

function unfinished(v: Version): boolean {
  return v.status === 'pending' || v.status === 'streaming';
}

/** Capture synchronously, before model/config lookups. Direct pipeline callers
 * can rerun a completed version without the command's pending reset. */
export function capture(db: SqlExecutor, sessionId: string, messageId: string, ids: readonly string[],
  { direct = false, freshUserId }: { direct?: boolean; freshUserId?: string } = {}): Reservation {
  const current = load(db, sessionId, messageId, ids);
  const versions = new Map<string, string>();
  for (const id of ids) {
    const entry = current.entries.get(id);
    if (!entry) throw new ChatV2Error('VariantNotFound', id);
    if (!direct && (!unfinished(entry.value) || !Array.isArray(entry.value.blockIds) || entry.value.blockIds.length)) changed();
    versions.set(id, entry.identity);
  }
  return { sessionId, messageId, activeId: current.activeVariantId, versions, tools: new Map(), freshUserId,
    question: question(db, current.message, freshUserId) };
}

function matches(reserved: Reservation, id: string, entry: Entry | undefined): entry is Entry {
  return entry !== undefined && reserved.versions.get(id) === entry.identity;
}

/** A later model round may arrive after another device changed the first
 * receipt, including its replay data or which versions refer to it. */
function checkReceipts(db: SqlExecutor, current: ReturnType<typeof load>, variantId: string, tools: Map<string, ToolReceipt>) {
  if (!tools.size) return;
  const saved = checkpointBlocks(db, current.message.id, [...tools.keys()]);
  const claimed = new Set([...current.sharedIds, ...current.variants.filter(v => v.id !== variantId).flatMap(v => v.blockIds)]);
  const indexed = new Set(current.blockIds);
  for (const [id, receipt] of tools) {
    if (saved.get(id) !== receipt.snapshot || !indexed.has(id) || claimed.has(id)) changed();
  }
}

function currentVersion(db: SqlExecutor, reserved: Reservation, variantId: string) {
  const current = load(db, reserved.sessionId, reserved.messageId, [variantId]);
  const entry = current.entries.get(variantId);
  if (!matches(reserved, variantId, entry)
    || question(db, current.message, reserved.freshUserId) !== reserved.question) changed();
  const tools = reserved.tools.get(variantId);
  if (tools) checkReceipts(db, current, variantId, tools);
  return { current, entry };
}

/** The response can arrive after a peer has changed the target. Do not
 * dispatch another side effect against stale history and check only later. */
export function checkRound(db: DatabaseHandle, reserved: Reservation, variantId: string): void {
  db.transaction(tx => { currentVersion(tx, reserved, variantId); }, { behavior: 'deferred' });
}

/** Attach a receipt in the executor's transaction. Keep its exact committed
 * value across rounds, but permit only the current round to retry or wake it. */
export function toolRound(reserved: Reservation, variantId: string, textCount: number) {
  const { messageId, sessionId } = reserved;
  const tools = reserved.tools.get(variantId) ?? new Map<string, ToolReceipt>();
  const written = new Set<string>();
  const pending = new Set<string>();
  let open = true;
  function check(db: TransactionScope, session: string, block: MessageBlock): void {
    if (!open || session !== sessionId || block.messageId !== messageId || !block.id) changed();
    pending.add(block.id);
    const { current, entry } = currentVersion(db, reserved, variantId);
    if (current.sharedIds.includes(block.id)
      || current.variants.some(v => v.id !== variantId && v.blockIds.includes(block.id))) changed();
    const previous = tools.get(block.id);
    const receipt = toolReceipt(block, textCount);
    let next = entry.identity;
    if (previous) {
      if (!written.has(block.id) || previous.input !== receipt.input) changed();
    } else {
      const ids = current.variants[entry.index]!.blockIds;
      if (ids.includes(block.id) || current.blockIds.includes(block.id)) changed();
      checkNewBlocks(db, [block.id]);
      updateVariantColumns(db, messageId, 'variants_json = json_insert(variants_json, ?, ?)',
        [`$[${entry.index}].blockIds[#]`, block.id]);
      next = identity(current.message, { ...entry.value, blockIds: [...ids, block.id] });
    }
    db.afterCommit(() => {
      reserved.versions.set(variantId, next);
      tools.set(block.id, receipt);
      reserved.tools.set(variantId, tools);
      written.add(block.id);
      pending.delete(block.id);
    });
  }
  return {
    check,
    saved(id: string, success: boolean, output: unknown, error?: string | null) {
      return written.has(id) && tools.get(id)?.result === JSON.stringify([success ? 'success' : 'error', output, error]);
    },
    save(db: DatabaseHandle, block: MessageBlock) {
      databaseOperation(() => saveToolBlockRaw(db, sessionId, block, check));
    },
    verify() {
      // A pack returns only an aggregate. A missing child cannot be recovered
      // by persisting that aggregate. Do not report a complete tool round.
      if (pending.size) throw new ChatV2Error('Database', 'Could not save the tool result for this reply.');
    },
    close(results: readonly ToolResultInfo[]) {
      open = false;
      for (const { blockId } of results) {
        if (!blockId || !written.has(blockId)) continue;
        const receipt = tools.get(blockId)!;
        tools.delete(blockId);
        tools.set(blockId, receipt);
      }
    },
  };
}

/** The command has already reserved the first ID. Append only the new siblings. */
export function append(db: SqlExecutor, reserved: Reservation, siblings: readonly Variant[]): Reservation {
  const { sessionId, messageId, versions } = reserved;
  const ids = [...versions.keys()];
  const current = load(db, sessionId, messageId, ids);
  if (question(db, current.message) !== reserved.question || ids.some(id => !matches(reserved, id, current.entries.get(id)))) changed();
  if (siblings.length) {
    const paths = siblings.map(() => "'$[#]', json(?)").join(', ');
    updateVariantColumns(db, messageId, `variants_json = json_insert(variants_json, ${paths})`,
      siblings.map(v => JSON.stringify(normalizeVariant(v))));
  }
  const result = capture(db, sessionId, messageId, [...ids, ...siblings.map(v => v.id)]);
  // The retry command chose its first reservation. A prior version may
  // already have been selected before the pipeline even began.
  result.activeId = ids[0]!;
  return result;
}

/** Both normal creation ports use upsert, including on tombstones. Check the
 * entire incoming set before any call to those ports in the same transaction. */
export function checkNewMessage(db: SqlExecutor, sessionId: string, messageId: string): void {
  if (!db.pluck(`SELECT 1 FROM chat_v2_sessions s WHERE s.id = ?1 AND ${readableSessionSql(db)}`, [sessionId])
    || db.pluck('SELECT 1 FROM chat_v2_messages WHERE id = ?1', [messageId])) changed();
}

export function checkNewBlocks(db: SqlExecutor, ids: readonly string[]): void {
  if (new Set(ids).size !== ids.length || db.pluck(
    'SELECT 1 FROM chat_v2_blocks WHERE id IN (SELECT value FROM json_each(?1)) LIMIT 1', [JSON.stringify(ids)])) changed();
}

export function checkSavedBlocks(db: SqlExecutor, messageId: string, ids: readonly string[]): void {
  const count = db.pluck<number>(`SELECT COUNT(*) FROM chat_v2_blocks b WHERE b.message_id = ?1
    AND ${liveRowSql(db, 'b')} AND b.id IN (SELECT value FROM json_each(?2))`, [messageId, JSON.stringify(ids)]);
  if (count !== ids.length) throw new ChatV2Error('Database', 'Could not save the reply content. Please try again.');
}

function patchVersion(value: Version, result: Variant, parallel: boolean): void {
  const next = parseJsonLossless(JSON.stringify(normalizeVariant(result)));
  if (!isJsonObject(next)) changed();
  value.status = result.status;
  value.blockIds = result.blockIds;
  if (parallel) {
    value.modelId = result.modelId;
    value.configId = result.configId ?? null;
  }
  for (const key of ['usage', 'error']) {
    if (next[key] == null) delete value[key]; else value[key] = next[key];
  }
  // Batch execution starts with a normalized copy of the old metadata. Only
  // overwrite fields authored by this run, retaining opaque and replay fields.
  const meta = isJsonObject(value.meta) ? value.meta : {};
  const incoming = isJsonObject(next.meta) ? next.meta : {};
  for (const key of ['executionSnapshot', 'canonicalArtifacts', 'toolFacePrefix', 'roundTimings']) {
    if (incoming[key] == null) delete meta[key]; else meta[key] = incoming[key];
  }
  if (Object.keys(meta).length) value.meta = meta;
  else delete value.meta;
}

function restoreSkills(db: SqlExecutor, sessionId: string, value: Version): void {
  if (!isJsonObject(value.meta)) return;
  const snapshot = value.meta.skillSnapshotAfter ?? value.meta.skillSnapshotBefore;
  if (snapshot == null) return;
  const state = parseSkillState(stringifyJsonLossless(snapshot));
  if (!state) throw new ChatV2Error('Validation', 'This reply has invalid skill settings. Choose a different version.');
  if (state.branchLocalSkillIds.length) state.version = incrementSkillVersion(state.version);
  setVariantSkills(db, sessionId, { ...state, branchLocalSkillIds: [], legacyMigrated: false });
}

/** Recheck ownership under BEGIN IMMEDIATE. Only an unchanged selection can
 * follow the successful result. Return whether this run made the selection. */
export function commit(db: SqlExecutor, reserved: Reservation, results: Variant[], ids: string[],
  active: string | null, parallel?: ChatMessage): boolean {
  const { sessionId, messageId } = reserved;
  const current = load(db, sessionId, messageId, results.map(v => v.id));
  if (question(db, current.message, reserved.freshUserId) !== reserved.question) changed();
  const paths: string[] = [];
  const values: string[] = [];
  const receipts = new Set<string>();
  const versionIds: string[] = [];
  for (const result of results) {
    const entry = current.entries.get(result.id);
    if (!entry) throw new ChatV2Error('VariantNotFound', result.id);
    if (!matches(reserved, result.id, entry)) changed();
    const blockIds = [...result.blockIds];
    const tools = reserved.tools.get(result.id);
    if (tools?.size) {
      checkReceipts(db, current, result.id, tools);
      let offset = 0;
      const clock = db.pluck("SELECT 1 FROM pragma_table_info('chat_v2_blocks') WHERE name = 'updated_at'");
      for (const [id, receipt] of tools) {
        const index = Math.min(receipt.position + offset++, blockIds.length);
        blockIds.splice(index, 0, id);
        receipts.add(id);
        if (receipt.blockIndex === index || result.status === 'error') continue;
        // The executor saves immediately. Only now do we know the final
        // order, including text and earlier calls that finished later.
        const fields = clock ? 'block_index = ?, updated_at = ?' : 'block_index = ?';
        if (!db.run(`UPDATE chat_v2_blocks SET ${fields} WHERE id = ? AND message_id = ?`,
          [index, ...(clock ? [databaseNow()] : []), id, messageId]).changes) changed();
      }
    }
    versionIds.push(...blockIds);
    patchVersion(entry.value, { ...result, blockIds }, !!parallel);
    paths.push('?, json(?)');
    values.push(`$[${entry.index}]`, stringifyJsonLossless(entry.value));
  }
  const referenced = new Set([...current.sharedIds, ...current.blockIds, ...current.variants.flatMap(v => v.blockIds)]);
  if (ids.some(id => referenced.has(id))) changed();
  const select = active != null && current.activeVariantId === reserved.activeId;
  // Keep shared retrievals before the version timelines. Pre-saved tools
  // already exist at message level, but their surrounding text arrives now.
  const owned = new Set(versionIds);
  const blockIds = [...current.blockIds.filter(id => !receipts.has(id)), ...ids.filter(id => !owned.has(id)), ...versionIds];
  const fields = [`variants_json = json_set(variants_json, ${paths.join(', ')})`];
  if (select && parallel?._meta) {
    fields.push("meta_json = json_patch(COALESCE(meta_json, '{}'), ?)");
    values.push(JSON.stringify(normalizeMessageMeta(parallel._meta)));
  } else if (select && results.some(v => v.id === active && v.status === 'success')
    && (current.message._meta?.terminalError || current.message._meta?.stoppedByUser)) {
    fields.push("meta_json = json_remove(meta_json, '$.stoppedByUser', '$.terminalError', '$.usage')");
  }
  if (parallel?.sharedContext && Object.keys(parallel.sharedContext).length) {
    fields.push("shared_context_json = json_patch(COALESCE(shared_context_json, '{}'), ?)");
    values.push(JSON.stringify(parallel.sharedContext));
  }
  updateVariantColumns(db, messageId, `${fields.join(', ')}, block_ids_json = ?, active_variant_id = ?`,
    [...values, JSON.stringify(blockIds), select ? active : current.activeVariantId]);
  if (select && !parallel) restoreSkills(db, sessionId, current.entries.get(active)!.value);
  return select;
}

/** Best effort after failure: a removed/replaced reservation belongs to
 * somebody else. Release only our own still-busy versions. */
export function settle(db: SqlExecutor, reserved: Reservation, error: string | null): void {
  const { sessionId, messageId, versions } = reserved;
  const { entries } = load(db, sessionId, messageId, [...versions.keys()]);
  const patches: string[] = [];
  const values: string[] = [];
  for (const [id, entry] of entries) {
    if (!matches(reserved, id, entry) || !unfinished(entry.value)) continue;
    entry.value.status = error === null ? 'cancelled' : 'error';
    if (error === null) delete entry.value.error; else entry.value.error = error;
    patches.push('?, json(?)');
    values.push(`$[${entry.index}]`, stringifyJsonLossless(entry.value));
  }
  if (patches.length) updateVariantColumns(db, messageId,
    `variants_json = json_set(variants_json, ${patches.join(', ')})`, values);
}
