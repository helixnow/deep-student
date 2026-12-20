import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import { dbJsonEquals, isJsonObject, parseJsonLossless } from '../../../platform/util/lossless-json.ts';
import type { EngineChange } from '../src/change-payload.ts';
import { cascadeKey, cascadeMembers, cascadeParent } from './cascade-members.ts';
import { isChatRestoreDelta } from './change-log.ts';
import { ensurePendingChangeLog } from './conflict-copy.ts';
import { unresolvedUploadKeys } from './conflicts.ts';
import { getRecordData } from './record-data.ts';
import { snapshotExclusions, snapshotTables } from './snapshot-scope.ts';
import { tableExists, tableHasColumn } from './sqlite-values.ts';

/** A user restored a conversation that may have been left out of a new
 * library. Old logs and cursors are not per-record evidence for this target.
 * Only a complete, verified history with no trace of this conversation can
 * authorize including its unsent dependencies in the ordinary upload. */
export function restoredChatHistory(db: DatabaseHandle, changes: readonly EngineChange[]) {
  if (!tableHasColumn(db, '__change_log', 'field_deltas_json')) return;
  const active = new Map(changes.filter(row => row.database_name === 'chat_v2' && row.table_name === 'chat_v2_sessions'
    && row.operation === 'Update' && isJsonObject(row.data) && row.data.persist_status === 'active'
    && row.data.deleted_at == null).map(row => [String(row.change_log_id), row]));
  if (!active.size) return;
  const restored = new Map<string, EngineChange>();
  for (const row of db.iterate<{ id: string; delta: string }>(
    `SELECT CAST(id AS TEXT) AS id,field_deltas_json AS delta FROM __change_log
      WHERE table_name='chat_v2_sessions' AND sync_version=0 AND operation='UPDATE' AND field_deltas_json IS NOT NULL`,
  )) {
    const owner = active.get(row.id);
    if (owner && isChatRestoreDelta(parseJsonLossless(row.delta))) restored.set(owner.record_id, owner);
  }
  if (!restored.size) return;
  const pending = new Set(changes.filter(row => row.database_name === 'chat_v2').map(cascadeKey));
  const tables = snapshotTables(db, 'chat_v2');
  const allowed = new Set(tables.map(table => table.table_name));
  const excluded = snapshotExclusions(db, tables);
  const held = unresolvedUploadKeys(db);
  if (tableExists(db, '__sync_quarantine')) {
    for (const row of db.iterate<Pick<EngineChange, 'table_name' | 'record_id'>>(
      'SELECT table_name,record_id FROM __sync_quarantine',
    )) held.add(cascadeKey(row));
  }
  const supplements = new Map<string, EngineChange[]>();
  const owners = new Map<string, string>();
  for (const [id, owner] of restored) {
    const rows = cascadeMembers(db, owner.table_name, id);
    if ([...rows.keys()].some(key => held.has(key)) || excluded.has(cascadeKey(owner))) continue;
    const additions: EngineChange[] = [];
    for (const [key, member] of rows) {
      if (excluded.has(key) || pending.has(key) || !allowed.has(member.table_name)) continue;
      const { table_name, record_id, pk } = member;
      const data = getRecordData(db, table_name, record_id, pk);
      if (!isJsonObject(data) || data.deleted_at != null) continue;
      additions.push({ database_name: 'chat_v2', table_name, record_id, operation: 'Insert',
        changed_at: typeof data.updated_at === 'string' && data.updated_at ? data.updated_at : owner.changed_at,
        change_log_id: null, data });
    }
    if (additions.length) {
      supplements.set(id, additions);
      for (const key of rows.keys()) owners.set(key, id);
    }
  }
  return {
    needsHistory: supplements.size > 0,
    related(row: EngineChange) {
      return row.database_name === 'chat_v2' && owners.has(cascadeKey(row));
    },
    observe(row: EngineChange) {
      if (row.database_name !== 'chat_v2') return;
      for (const key of [cascadeKey(row), cascadeParent(row)]) {
        const owner = key && owners.get(key);
        if (owner) supplements.delete(owner);
      }
    },
    // The proof is for the captured rows only. A new local edit or purge
    // while reading remote history must be picked up by a later pass.
    // Persist real pending ids before the first PUT, so an interrupted
    // publication can retry all the children even if the parent is visible.
    queue() {
      return db.transaction(tx => {
        const queued: EngineChange[] = [];
        for (const [id, additions] of supplements) {
          const owner = restored.get(id)!;
          const members = cascadeMembers(tx, owner.table_name, id);
          if (!dbJsonEquals(owner.data, getRecordData(tx, owner.table_name, id, 'id'))) throw new Error('会话在核对期间已变化');
          for (const row of additions) {
            const member = members.get(cascadeKey(row));
            if (!member || !dbJsonEquals(row.data, getRecordData(tx, row.table_name, row.record_id, member.pk))) {
              throw new Error('会话内容在核对期间已变化');
            }
            const journal = ensurePendingChangeLog(tx, row.table_name, row.record_id, 'INSERT', row.changed_at);
            if (journal == null) throw new Error('会话变更日志在核对期间已变化');
            queued.push({ ...row, change_log_id: journal });
          }
        }
        return queued;
      }, { behavior: 'immediate' });
    },
  };
}
