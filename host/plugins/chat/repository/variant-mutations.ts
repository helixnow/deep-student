/** Read and patch existing versions without reserializing the whole message.
 * The general message writer normalizes metadata and can evict old versions
 * from an oversized legacy row. These operations never add a version. */
import type { SqlExecutor, SqlParam } from '../../../platform/storage/api.ts';
import { isJsonObject, parseJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import type { SessionState, Variant } from '../api.ts';
import { ChatV2Error } from '../src/error.ts';
import { applySkillState, type SkillState } from '../src/session-skill-state.ts';
import { databaseNow } from '../src/types.ts';
import type { MessageRow } from './messages.ts';
import { liveRowSql, readableSessionSql } from './sessions.ts';

export interface StoredVariant extends Pick<Variant, 'id' | 'status' | 'blockIds'> {
  versioned: boolean;
  skillSnapshot?: DbJson;
}

function invalidVersions(): never {
  throw new ChatV2Error('Validation', 'This reply has invalid version data. Reopen the conversation and try again.');
}

function parseField(text: string | null): DbJson {
  if (text === null) return null;
  try { return parseJsonLossless(text); } catch { return invalidVersions(); }
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function blockIds(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every(validId)) invalidVersions();
  return value;
}

function readVariants(text: string | null): StoredVariant[] {
  const values = parseField(text) ?? [];
  if (!Array.isArray(values)) invalidVersions();
  const ids = new Set<string>();
  return values.map(value => {
    if (!isJsonObject(value) || !validId(value.id) || ids.has(value.id) || !validId(value.status)) invalidVersions();
    ids.add(value.id);
    const meta = value.meta;
    if (meta != null && !isJsonObject(meta)) invalidVersions();
    return { id: value.id, status: value.status, blockIds: blockIds(value.blockIds),
      versioned: meta?.versioned === true, skillSnapshot: meta?.skillSnapshotAfter ?? meta?.skillSnapshotBefore };
  });
}

/** Call inside the same immediate transaction as the mutation. The normal
 * maintenance getters also return rows retained as sync tombstones. */
export function loadVariantMutation(
  db: SqlExecutor, sessionId: string, messageId: string, action: 'switch' | 'delete' | 'retry',
) {
  const row = db.get<Pick<MessageRow, 'session_id' | 'role' | 'active_variant_id' | 'variants_json'
    | 'block_ids_json' | 'shared_context_json'>>(`SELECT m.session_id, m.role, m.active_variant_id,
      m.variants_json, m.block_ids_json, m.shared_context_json
    FROM chat_v2_messages m JOIN chat_v2_sessions s ON s.id = m.session_id
    WHERE m.id = ?1 AND ${liveRowSql(db, 'm')} AND ${readableSessionSql(db)}`, [messageId]);
  if (!row) throw new ChatV2Error('MessageNotFound', messageId);
  if (row.session_id !== sessionId) {
    throw new ChatV2Error('Validation', `Permission denied: cannot ${action} variant for message in another session`);
  }
  if (row.role !== 'assistant') throw new ChatV2Error('Validation', 'Only assistant replies can have variants.');
  const shared = parseField(row.shared_context_json);
  if (shared != null && !isJsonObject(shared)) invalidVersions();
  const sharedIds = [shared?.ragBlockId, shared?.memoryBlockId, shared?.graphBlockId,
    shared?.webSearchBlockId, shared?.multimodalBlockId].filter(validId);
  const owned = db.all<{ id: string }>(`SELECT b.id FROM chat_v2_blocks b
    WHERE b.message_id = ?1 AND ${liveRowSql(db, 'b')}`, [messageId]);
  return { activeVariantId: row.active_variant_id, variants: readVariants(row.variants_json),
    blockIds: blockIds(parseField(row.block_ids_json)), sharedIds, ownedIds: new Set(owned.map(b => b.id)) };
}

/** Repository-internal. Pass only fixed SET clauses with positional ? bindings,
 * after checking ownership in the same immediate transaction. The sync reader
 * compares the row's updated_at, not just its change journal timestamp. */
export function updateVariantColumns(db: SqlExecutor, messageId: string, columns: string, params: readonly SqlParam[],
  reservationDevice?: string | null): void {
  const values = [...params];
  // Only admitting a new run transfers ownership. A reader can select a
  // different version on another device while this run is still writing.
  if (reservationDevice !== undefined && db.pluck("SELECT 1 FROM pragma_table_info('chat_v2_messages') WHERE name = 'device_id'")) {
    columns += ', device_id = ?';
    values.push(reservationDevice);
  }
  if (db.pluck("SELECT 1 FROM pragma_table_info('chat_v2_messages') WHERE name = 'updated_at'")) {
    columns += ', updated_at = ?';
    values.push(databaseNow());
  }
  if (!db.run(`UPDATE chat_v2_messages SET ${columns} WHERE id = ?`, [...values, messageId]).changes) {
    throw new ChatV2Error('MessageNotFound', messageId);
  }
}

export function setActiveVariant(db: SqlExecutor, messageId: string, variantId: string): void {
  updateVariantColumns(db, messageId, 'active_variant_id = ?', [variantId]);
}

/** A version change must not round-trip a draft or project newer settings
 * through the current client's chat parameter and panel schemas. */
export function setVariantSkills(db: SqlExecutor, sessionId: string, skills: SkillState): void {
  const state: SessionState = { sessionId, updatedAt: databaseNow() };
  applySkillState(state, skills);
  const result = db.run(`INSERT INTO chat_v2_session_state
      (session_id, active_skill_ids_json, loaded_skill_ids_json, skill_state_json, updated_at)
    VALUES (?1, ?2, ?3, ?4, ?5)
    ON CONFLICT(session_id) DO UPDATE SET active_skill_ids_json = excluded.active_skill_ids_json,
      loaded_skill_ids_json = excluded.loaded_skill_ids_json, skill_state_json = excluded.skill_state_json,
      updated_at = excluded.updated_at`,
  [sessionId, state.activeSkillIdsJson ?? null, state.loadedSkillIdsJson ?? null, state.skillStateJson ?? null, state.updatedAt]);
  if (!result.changes) throw new ChatV2Error('Database', 'Could not save the skill settings for this reply. Please try again.');
}

/** json_remove preserves unknown fields and numeric literals of the other versions. */
export function deleteVariantAt(
  db: SqlExecutor, messageId: string, index: number, activeId: string, ids: string[], soleSuccess: boolean,
): void {
  // The single-answer renderer also checks message-level flags. After a
  // stopped/failed sibling is gone these belong to the old answer, including
  // its usage. The survivor carries its own usage in variants_json.
  const clearTerminal = soleSuccess ? `, meta_json = CASE
    WHEN NOT json_valid(meta_json) THEN meta_json
    WHEN json_extract(meta_json, '$.stoppedByUser') = 1 OR json_extract(meta_json, '$.terminalError') IS NOT NULL
      THEN json_remove(meta_json, '$.stoppedByUser', '$.terminalError', '$.usage')
    ELSE meta_json END` : '';
  updateVariantColumns(db, messageId,
    `variants_json = json_remove(variants_json, ?), active_variant_id = ?, block_ids_json = ?${clearTerminal}`,
    [`$[${index}]`, activeId, JSON.stringify(ids)]);
}
