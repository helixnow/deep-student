import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { isJsonObject, parseJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import type { EngineChange } from '../src/change-payload.ts';
import { REASON_RESTORED_SOURCE } from '../src/history.ts';
import { lwwTimestampMillis } from '../src/lww.ts';
import { comparePublishedVersions } from './apply-record.ts';
import { keyOf } from './apply-shared.ts';
import { isNoteSelfReference } from './conflict-copy.ts';
import { getRecordData, recordsSemanticallyEqualForSync } from './record-data.ts';
import { tableExists } from './sqlite-values.ts';

function same(left: DbJson, right: DbJson) {
  return recordsSemanticallyEqualForSync(left, right) && recordsSemanticallyEqualForSync(right, left);
}

function samePlan(left: DbJson, right: DbJson) {
  return isJsonObject(left) && isJsonObject(right) && typeof left.updated_at === 'string'
    && left.updated_at === right.updated_at && left.fsrs_plan_revision === left.updated_at
    && right.fsrs_plan_revision === right.updated_at && same(left, right);
}

/** Reading the old root after a full restore can replay both sides of a
 * Trash operation. Suppress the older self-reference only when the same
 * writer published both complete states and we already have the latter. */
function skipAppliedNoteTrash(
  db: SqlExecutor, rows: readonly EngineChange[], owners: ReadonlyMap<string, EngineChange[]>,
  pending: ReadonlySet<string>, restored: ReadonlySet<string>, skip: Set<EngineChange>,
) {
  const before = rows.at(-2);
  const after = rows.at(-1)!;
  const old = before?.data;
  const next = after.data;
  if (!before?.source_seq || !after.source_seq || BigInt(before.source_seq) + 1n !== BigInt(after.source_seq)
      || rows.some(row => row.source_device_id !== after.source_device_id)
      || before.operation === 'Delete' || after.operation === 'Delete'
      || !isJsonObject(old) || !isJsonObject(next) || typeof next.note_id !== 'string'
      || typeof next.resource_id !== 'string' || next.relation_type !== 'source' || !isNoteSelfReference(next, next.resource_id)
      || (old.invalidated_at == null) === (next.invalidated_at == null)
      || !same({ ...old, invalidated_at: next.invalidated_at ?? null }, next)) return;
  const note = next.note_id;
  const versions = owners.get(note);
  if (!versions || versions.some(row => row.source_device_id !== after.source_device_id)) return;
  const prior = versions.filter(row => row.source_seq === before.source_seq);
  const current = versions.filter(row => row.source_seq === after.source_seq);
  const owner = current.at(-1)?.data;
  if (!prior.length || !isJsonObject(owner) || owner.resource_id !== next.resource_id
      || !next.updated_at || next.updated_at !== owner.updated_at || next.invalidated_at !== owner.deleted_at
      || current.some(row => row.operation === 'Delete' || !isJsonObject(row.data) || !same(owner, row.data))
      || prior.some(row => row.operation === 'Delete' || !isJsonObject(row.data)
        || row.data.deleted_at !== old.invalidated_at || !same({ ...row.data, deleted_at: next.invalidated_at ?? null }, owner))) return;
  const trashed = next.invalidated_at == null ? old : next;
  if (typeof trashed.invalidated_at !== 'string' || trashed.invalidated_at !== trashed.updated_at
      || typeof old.updated_at !== 'string' || typeof next.updated_at !== 'string') return;
  const earlier = lwwTimestampMillis(old.updated_at);
  const later = lwwTimestampMillis(next.updated_at);
  if (earlier === null || later === null || earlier >= later) return;
  for (const [table, id] of [['notes', note], ['resources', next.resource_id]] as const) {
    if (pending.has(keyOf(table, id)) || restored.has(keyOf(table, id)) || db.get(
      'SELECT 1 FROM __sync_conflicts WHERE table_name=?1 AND record_id=?2 AND resolved_at IS NULL', [table, id])) return;
  }
  const live = getRecordData(db, after.table_name, after.record_id, 'id');
  const parent = getRecordData(db, 'notes', note, 'id');
  if (!isJsonObject(live) || !isJsonObject(parent) || live.updated_at !== next.updated_at
      || parent.updated_at !== owner.updated_at || !same(live, next) || !same(parent, owner)) return;
  skip.add(before);
  for (const row of prior) skip.add(row);
}

/** A restored client reads the destination from the beginning. A previously
 * discarded version is only a replay if this download independently contains
 * its successor. A timestamp alone is insufficient to discard an edit. */
export function restoredReplays(
  db: SqlExecutor, changes: readonly EngineChange[], restored: ReadonlySet<string>, pending: ReadonlySet<string>,
  resources: ReadonlyMap<string, ReadonlyMap<string, EngineChange>>,
): Set<EngineChange> {
  const skip = new Set<EngineChange>();
  const groups = new Map<string, EngineChange[]>();
  const owners = new Map<string, EngineChange[]>();
  for (const change of changes) {
    if (change.table_name === 'notes') {
      const versions = owners.get(change.record_id) ?? [];
      versions.push(change);
      owners.set(change.record_id, versions);
    }
    const key = keyOf(change.table_name, change.record_id);
    if (!restored.has(key) && change.table_name !== 'review_plans' && change.table_name !== 'note_learning_relations') continue;
    const group = groups.get(key) ?? [];
    group.push(change);
    groups.set(key, group);
  }
  let decisions: Map<string, DbJson[]> | undefined;
  for (const [key, rows] of groups) {
    const last = rows.at(-1)!;
    if (rows.length < 2 || !last.source_device_id || !last.source_seq || pending.has(key)) continue;
    const { table_name: table, record_id: id } = last;
    if (!tableExists(db, table)) continue;
    if (db.get('SELECT 1 FROM __sync_conflicts WHERE table_name=?1 AND record_id=?2 AND resolved_at IS NULL', [table, id])) continue;
    if (table === 'note_learning_relations' && !restored.has(key)) {
      skipAppliedNoteTrash(db, rows, owners, pending, restored, skip);
    } else if (table === 'review_plans' && !restored.has(key) && tableExists(db, '__sync_record_history')) {
      if (!samePlan(getRecordData(db, table, id, 'id'), last.data)) continue;
      if (!decisions) {
        decisions = new Map();
        for (const row of db.all<{ id: string; data: string }>(
          `SELECT json_extract(data_json,'$.record_id') AS id,json_extract(data_json,'$.data_json') AS data
           FROM __sync_record_history WHERE reason=?1 AND json_extract(data_json,'$.source')='conflict'
            AND json_extract(data_json,'$.table_name')='review_plans'
            AND json_extract(data_json,'$.reason') IN ('keep_local','keep_cloud')`, [REASON_RESTORED_SOURCE])) {
          const versions = decisions.get(row.id) ?? [];
          if (row.data) versions.push(parseJsonLossless(row.data));
          decisions.set(row.id, versions);
        }
      }
      const archived = decisions.get(id);
      if (!archived) continue;
      const seen = new Map<string, bigint>();
      for (const row of rows.slice(0, -1).reverse()) {
        if (!row.source_device_id || !row.source_seq || row.operation === 'Delete' || comparePublishedVersions(last, row) <= 0) continue;
        if (archived.some(value => samePlan(value, row.data))) seen.set(row.source_device_id, BigInt(row.source_seq));
        if ((seen.get(row.source_device_id) ?? 0n) >= BigInt(row.source_seq)) skip.add(row);
      }
    } else if (table === 'notes' && isJsonObject(last.data) && last.data.deleted_at == null
        && typeof last.data.updated_at === 'string' && typeof last.data.title === 'string' && typeof last.data.tags === 'string'
        && typeof last.data.resource_id === 'string' && tableExists(db, 'note_document_revisions')) {
      const newest = lwwTimestampMillis(last.data.updated_at);
      for (const row of rows.slice(0, -1)) {
        const old = row.data;
        if (!isJsonObject(old) || !row.source_device_id || typeof old.resource_id !== 'string'
            || typeof old.updated_at !== 'string' || typeof old.title !== 'string' || typeof old.tags !== 'string') continue;
        const time = lwwTimestampMillis(old.updated_at);
        const content = resources.get(row.source_device_id)?.get(old.resource_id)?.data;
        if (time === null || newest === null || time >= newest || !isJsonObject(content) || typeof content.data !== 'string') continue;
        if (!same(last.data, { ...old, resource_id: last.data.resource_id, title: last.data.title, tags: last.data.tags })) continue;
        if (db.get(`SELECT 1 FROM note_document_revisions WHERE note_id=?1 AND title=?2 AND tags_json=?3
          AND content_md=?4`, [id, old.title, old.tags, content.data])) skip.add(row);
      }
    } else if (last.operation === 'Delete' && last.hard_delete
        && ['resources','fsrs_card_states','fsrs_review_logs','fsrs7_log_memory'].includes(table)
        && getRecordData(db, table, id, table === 'fsrs7_log_memory' ? 'log_id' : 'id') === null) {
      for (const row of rows.slice(0, -1)) {
        if (row.operation === 'Delete' || !row.source_seq || comparePublishedVersions(last, row) <= 0) continue;
        if (row.source_device_id === last.source_device_id && BigInt(row.source_seq) < BigInt(last.source_seq)) skip.add(row);
        else if (table === 'resources' && isJsonObject(row.data) && row.data.source_table === 'notes'
            && typeof row.data.source_id === 'string' && typeof row.data.data === 'string'
            && tableExists(db, 'note_document_revisions')
            && db.get('SELECT 1 FROM note_document_revisions WHERE note_id=?1 AND content_md=?2',
              [row.data.source_id, row.data.data])) skip.add(row);
      }
    }
  }
  return skip;
}
