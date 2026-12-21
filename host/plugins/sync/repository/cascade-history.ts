import type { DatabaseHandle, SqlExecutor } from '../../../platform/storage/api.ts';
import { isJsonObject, type DbJson } from '../../../platform/util/lossless-json.ts';
import { type EngineChange, removed } from '../src/change-payload.ts';
import { PENDING_CASCADE } from './apply-quarantine.ts';
import { comparePublishedVersions } from './apply-record.ts';
import { getDefaultNoteHistory } from './apply-shared.ts';
import { cascadeDatabase, cascadeKey, cascadeMarker, cascadeMembers, cascadeParent, cascadeTable, noteChildTable, softCascade } from './cascade-members.ts';
import { getRecordData, recordsSemanticallyEqualForSync } from './record-data.ts';
import { logicalSyncRecordKey as key, parseRecordKeyValues, primaryKeyColumns, tableExists, tableHasColumn } from './sqlite-values.ts';

export const unsafeCascade = () => new Error('[E_SYNC_CASCADE_DELETE_CONFLICT] 无法核实整组删除。请分别备份，核实各设备上的记录后重试。');

function revisionPin(value: DbJson | undefined): boolean {
  if (value == null || value === false || value === 0 || value === 0n) return false;
  if (value === true || value === 1 || value === 1n) return true;
  throw unsafeCascade();
}

/** Trash changes visibility, not content. Do not replace either side's
 * independent edits as part of selecting the parent visibility. */
export function sameBeforeTrash(table: string, active: DbJson, archived: DbJson, parent: DbJson) {
  if (!isJsonObject(active) || !isJsonObject(archived) || !isJsonObject(parent)) return false;
  const comparable = { ...archived };
  if (table === 'chat_v2_sessions' && archived.persist_status === 'deleted') comparable.persist_status = 'active';
  if ((table === 'todo_lists' || table === 'todo_items') && archived.deleted_at === parent.deleted_at) {
    comparable.deleted_at = null;
  }
  return recordsSemanticallyEqualForSync(comparable, active) && recordsSemanticallyEqualForSync(active, comparable);
}

/** Only a later publication by the same writer proves that the earlier
 * visibility change is obsolete. Neither a newer wall clock from another
 * device nor an update to a different item can cancel a deletion. */
export function laterPublication(row: EngineChange, incoming: readonly EngineChange[]) {
  const { table_name: table } = row;
  if (!row.source_device_id || !row.source_seq) return;
  let latest: EngineChange | undefined;
  for (const candidate of incoming) {
    if (candidate.table_name !== table || candidate.record_id !== row.record_id
        || candidate.database_name !== row.database_name) continue;
    if (!candidate.source_seq || candidate.source_device_id !== row.source_device_id) return;
    if (candidate.source_seq <= row.source_seq || comparePublishedVersions(candidate, row) <= 0) continue;
    if (!latest || candidate.source_seq > latest.source_seq!) latest = candidate;
  }
  return latest;
}

export function laterVisibility(row: EngineChange, incoming: readonly EngineChange[], parent: DbJson) {
  const { table_name: table, data } = row;
  const latest = laterPublication(row, incoming);
  if (!latest || latest.operation !== 'Update' || !isJsonObject(data) || !isJsonObject(latest.data)) return;
  const wasTrash = softCascade(table, data);
  const isTrash = softCascade(table, latest.data);
  if (wasTrash === isTrash) return;
  const active = wasTrash ? latest.data : data;
  const archived = wasTrash ? data : latest.data;
  // Once the author restores the same owner, a later title edit cannot
  // keep their old trash decision alive. Let normal apply merge the edit.
  if (wasTrash && active.id === row.record_id && archived.id === row.record_id && active.deleted_at == null
      && cascadeDatabase(table) && (table !== 'todo_items' || active.todo_list_id === archived.todo_list_id)) return latest;
  return sameBeforeTrash(table, active, archived, table === 'todo_items' ? parent : archived) ? latest : undefined;
}

/** The dependency sorter will apply deletes last. Remove only a superseded
 * trash operation, together with its exact list batch when each affected
 * child also has an explicit matching restoration. */
export function withoutRestoredTrash(changes: readonly EngineChange[]) {
  if (!changes.some(row => softCascade(row.table_name, row.data))) return changes;
  const byId = new Map<string, EngineChange[]>();
  const byList = new Map<string, EngineChange[]>();
  for (const row of changes) {
    const key = cascadeKey(row);
    if (!byId.has(key)) byId.set(key, []);
    byId.get(key)!.push(row);
    if (row.table_name === 'todo_items' && isJsonObject(row.data) && typeof row.data.todo_list_id === 'string') {
      if (!byList.has(row.data.todo_list_id)) byList.set(row.data.todo_list_id, []);
      byList.get(row.data.todo_list_id)!.push(row);
    }
  }
  const restored = new Set<EngineChange>();
  for (const row of changes) {
    if (row.table_name === 'notes' || row.operation !== 'Update' || !softCascade(row.table_name, row.data)
        || !isJsonObject(row.data)) continue;
    const trash = row.data;
    if (!laterVisibility(row, byId.get(cascadeKey(row))!, trash)) continue;
    if (row.table_name === 'todo_lists') {
      const children = (byList.get(row.record_id) ?? []).filter(child => child.operation === 'Update'
        && child.database_name === row.database_name && child.source_device_id === row.source_device_id
        && isJsonObject(child.data) && child.data.deleted_at === trash.deleted_at);
      if (children.some(child => !laterVisibility(child, byId.get(cascadeKey(child))!, trash))) continue;
      for (const child of children) restored.add(child);
    }
    restored.add(row);
  }
  return restored.size ? changes.filter(row => !restored.has(row)) : changes;
}

/** A locally purged parent no longer has a body. Read past the cursor only
 * when new cloud work overlaps its outstanding delete journal. Keep payloads
 * for those concrete keys, never an unrelated library or chat transcript. */
export function cascadeHistory(
  db: DatabaseHandle, database: string, incoming: readonly EngineChange[], rebuild: ReadonlySet<string>,
) {
  if ((!rebuild.size && !incoming.some(row => (cascadeTable(row.table_name) || row.table_name === 'notes')
      && (!removed(row) || softCascade(row.table_name, row.data)))) || !tableExists(db, '__change_log')) return;
  const notes = new Map<string, string>();
  if (database === 'vfs' && (rebuild.size || incoming.some(row => row.table_name === 'notes'))) {
    const changes = new Map<string, EngineChange>();
    for (const row of incoming) if (row.table_name === 'notes') {
      const before = changes.get(row.record_id);
      if (!before || comparePublishedVersions(row, before) > 0) changes.set(row.record_id, row);
    }
    for (const { id } of db.all<{ id: string }>(
      "SELECT DISTINCT record_id AS id FROM __change_log WHERE sync_version=0 AND operation='DELETE' AND table_name='notes'",
    )) {
      const current = changes.get(id);
      const stored = tableHasColumn(db, '__sync_conflicts', 'data_json') ? db.pluck<string | null>(
        `SELECT json_extract(data_json,'$.resource_id') FROM __sync_conflicts WHERE table_name='notes'
          AND record_id=?1 AND side='cloud' AND resolved_at IS NULL AND json_valid(data_json)
          AND json_type(data_json,'$.__sync_cascade_delete')='object'`, [id],
      ) : null;
      if (!stored && !softCascade('notes', current?.data ?? null)) continue;
      const resource = isJsonObject(current?.data) ? current.data.resource_id : stored;
      if (current?.operation !== 'Delete' && typeof resource === 'string' && getRecordData(db, 'notes', id, 'id') === null) {
        notes.set(id, resource);
      }
    }
  }
  const resources = new Map<string, string>();
  for (const [id, resource] of notes) {
    if (resources.has(resource)) throw unsafeCascade();
    resources.set(resource, id);
  }
  const noteOwner = (row: EngineChange) => {
    if (!notes.size) return;
    const id = row.table_name === 'resources' ? resources.get(row.record_id)
      : row.table_name === 'notes' || row.table_name === 'note_document_formats' ? row.record_id
        : noteChildTable(row.table_name) && isJsonObject(row.data) ? row.data.note_id : null;
    return typeof id === 'string' && notes.has(id) ? key('notes', id) : undefined;
  };
  const pending = db.all<Pick<EngineChange, 'table_name' | 'record_id'>>(
    "SELECT DISTINCT table_name,record_id FROM __change_log WHERE sync_version=0 AND operation='DELETE'",
  ).filter(row => cascadeTable(row.table_name) || row.table_name === 'notes' && notes.has(row.record_id));
  // A task purge is separate from a list purge. A concurrent restore or
  // trash action on the same item may involve its entire subtree. Child
  // tombstones alone do not authorize restoring the parent or its list.
  const tasks = new Set<string>(), parents = new Set<string>();
  const latestTasks = new Map<string, EngineChange>();
  if (database === 'vfs') {
    for (const row of incoming) if (row.table_name === 'todo_items') {
      const before = latestTasks.get(row.record_id);
      if (!before || comparePublishedVersions(row, before) > 0) latestTasks.set(row.record_id, row);
    }
    for (const row of latestTasks.values()) {
      if (!removed(row) && isJsonObject(row.data) && typeof row.data.parent_id === 'string') parents.add(row.data.parent_id);
    }
    // A child's insertion does not update its parent. A purge journals
    // each missing item without its former parent. Reconstruct the path
    // from history only after one of those exact IDs has overlapped.
    const deleted = pending.filter(row => row.table_name === 'todo_items');
    if (deleted.some(({ record_id: id }) => parents.has(id)
        || latestTasks.has(id) && latestTasks.get(id)!.operation !== 'Delete')) {
      for (const row of deleted) tasks.add(row.record_id);
    }
  }
  const roots = pending.filter(row => cascadeDatabase(row.table_name) === database
    && (row.table_name !== 'todo_items' || tasks.has(row.record_id) || rebuild.has(cascadeKey(row)))
    && getRecordData(db, row.table_name, row.record_id, 'id') === null);
  const purged = new Set(roots.map(cascadeKey));
  const wanted = new Set(pending.map(cascadeKey));
  const trash = database === 'vfs' && tableHasColumn(db, 'todo_lists', 'deleted_at')
    ? "table_name='todo_lists' AND record_id IN (SELECT id FROM todo_lists WHERE deleted_at IS NOT NULL)"
    : database === 'chat_v2' && tableHasColumn(db, 'chat_v2_sessions', 'persist_status')
      ? "table_name='chat_v2_sessions' AND record_id IN (SELECT id FROM chat_v2_sessions WHERE persist_status='deleted')" : null;
  if (trash) {
    for (const root of db.iterate<Pick<EngineChange, 'table_name' | 'record_id'>>(
      `SELECT DISTINCT table_name,record_id FROM __change_log WHERE sync_version=0 AND operation='UPDATE' AND ${trash}`,
    )) {
      roots.push(root);
      for (const key of cascadeMembers(db, root.table_name, root.record_id).keys()) wanted.add(key);
    }
  }
  if (parents.size && tableHasColumn(db, 'todo_items', 'parent_id') && tableHasColumn(db, 'todo_items', 'deleted_at')) {
    for (const { id } of db.iterate<{ id: string }>(`WITH hidden AS (
      SELECT id,parent_id,todo_list_id,deleted_at FROM todo_items WHERE deleted_at IS NOT NULL AND id IN (
        SELECT record_id FROM __change_log WHERE sync_version=0 AND operation='UPDATE' AND table_name='todo_items'))
      SELECT h.id FROM hidden h WHERE NOT EXISTS (
        SELECT 1 FROM hidden parent WHERE parent.id=h.parent_id AND parent.deleted_at=h.deleted_at)
        AND NOT EXISTS (SELECT 1 FROM todo_lists l WHERE l.id=h.todo_list_id AND l.deleted_at=h.deleted_at)`)) {
      const members = cascadeMembers(db, 'todo_items', id);
      if (![...members.values()].some(row => parents.has(row.record_id))) continue;
      roots.push({ table_name: 'todo_items', record_id: id });
      tasks.add(id);
      for (const key of members.keys()) wanted.add(key);
    }
  }
  if (!roots.length) return;
  if (tableExists(db, '__sync_quarantine')) {
    for (const row of db.iterate<Pick<EngineChange, 'table_name' | 'record_id'>>(
      'SELECT table_name,record_id FROM __sync_quarantine WHERE substr(error,1,length(?1))=?1', [PENDING_CASCADE],
    )) wanted.add(cascadeKey(row));
  }
  const affected = incoming.filter(row => {
    if (row.table_name === 'todo_items' && latestTasks.get(row.record_id) !== row) return false;
    if (noteOwner(row)) return true;
    if (softCascade(row.table_name, row.data)) return purged.has(cascadeKey(row));
    if (removed(row) || !cascadeTable(row.table_name)) return false;
    return wanted.has(cascadeKey(row)) || wanted.has(cascadeParent(row) ?? '')
      || tasks.size > 0 && row.table_name === 'todo_items' && isJsonObject(row.data)
        && typeof row.data.parent_id === 'string' && wanted.has(key('todo_items', row.data.parent_id));
  });
  if (!affected.length && !roots.some(row => rebuild.has(cascadeKey(row)))) return;
  const publications = new Map<string, EngineChange[]>();
  for (const row of incoming) {
    if (!cascadeTable(row.table_name) && !noteOwner(row)) continue;
    const key = cascadeKey(row);
    wanted.add(key);
    const versions = publications.get(key);
    if (versions) versions.push(row);
    else publications.set(key, [row]);
  }
  const latest = new Map<string, EngineChange>();
  function observe(row: EngineChange) {
    if (row.database_name !== database) return;
    const note = noteOwner(row);
    if (!cascadeTable(row.table_name) && !note) return;
    const id = cascadeKey(row);
    if (note) wanted.add(id);
    if (!wanted.has(id) && !wanted.has(cascadeParent(row) ?? '')) return;
    const old = latest.get(id);
    const cmp = old ? comparePublishedVersions(row, old) : 1;
    // Republishing a note includes its immutable revisions. The same revision
    // can be pinned on just one peer, even with identical clocks and sequences.
    // Keep the newest publication's provenance and the union of valid pins.
    if (old && row.table_name === 'note_document_revisions' && !removed(row) && !removed(old)
        && isJsonObject(old.data) && isJsonObject(row.data)) {
      const { pinned: oldPin, ...before } = old.data;
      const { pinned: newPin, ...after } = row.data;
      if (!recordsSemanticallyEqualForSync(before, after) || !recordsSemanticallyEqualForSync(after, before)) {
        throw unsafeCascade();
      }
      const retained = revisionPin(oldPin);
      const pinned = revisionPin(newPin) || retained;
      const newest = cmp >= 0 ? row : old;
      latest.set(id, pinned ? { ...newest, data: { ...(cmp >= 0 ? after : before), pinned: 1 } } : newest);
      return;
    }
    if (old && cmp === 0 && (!recordsSemanticallyEqualForSync(old.data, row.data)
        || !recordsSemanticallyEqualForSync(row.data, old.data))) throw unsafeCascade();
    if (cmp >= 0) latest.set(id, row);
  }
  function groups() {
    const targets = new Set(roots.map(cascadeKey));
    const selected = new Map<string, EngineChange[]>();
    for (const key of targets) if (rebuild.has(key)) selected.set(key, []);
    const ownerOf = (row: EngineChange) => {
      const note = noteOwner(row);
      if (note) return note;
      if (row.table_name === 'todo_items' && (tasks.size || rebuild.size)) {
        const list = cascadeParent(row);
        if (list && targets.has(list)) return list;
        // The highest conflicting ancestor owns the whole task subtree,
        // including descendants trashed independently in an earlier round.
        let item: EngineChange | undefined = row;
        let root: string | undefined;
        const seen = new Set<string>();
        while (item) {
          const id = cascadeKey(item);
          if (seen.has(id)) throw unsafeCascade();
          seen.add(id);
          if (targets.has(id)) root = id;
          const parent: unknown = isJsonObject(item.data) ? item.data.parent_id : null;
          item = typeof parent === 'string' ? latest.get(key('todo_items', parent)) : undefined;
        }
        if (root) return root;
      }
      let current: EngineChange | undefined = row;
      while (current) {
        const parent = cascadeParent(current);
        if (!parent) return cascadeKey(current);
        current = latest.get(parent);
      }
      return;
    };
    for (const row of affected) {
      const owner = ownerOf(row);
      if (owner && targets.has(owner)) selected.set(owner, []);
    }
    for (const row of latest.values()) {
      if (row.operation === 'Delete') continue;
      const group = selected.get(ownerOf(row) ?? '');
      if (!group) continue;
      // Another intermediate that this device never saw could have
      // unobserved descendants. Do not offer an incomplete reconstruction.
      if (!wanted.has(cascadeKey(row))) throw unsafeCascade();
      group.push(row);
    }
    return [...selected].map(([key, rows]) => {
      const owner = latest.get(key);
      if (!owner || owner.operation === 'Delete' || !isJsonObject(owner.data)
          || (removed(owner) || owner.data.persist_status === 'deleted')
            && !(purged.has(key) && softCascade(owner.table_name, owner.data))) throw unsafeCascade();
      return { owner, rows };
    });
  }
  function confirmsChildPurge(previous: EngineChange, child: string) {
    const last = latest.get(child);
    if (!previous.source_device_id || !previous.source_seq || !last?.source_seq
        || last.source_device_id !== previous.source_device_id || last.source_seq <= previous.source_seq
        || last.operation !== 'Delete' || !last.hard_delete || last.data !== null) return false;
    // A missing cached message is replaceable only if the same author
    // explicitly removed it in this pull and it is still gone in history.
    let confirmed = false;
    for (const row of publications.get(child) ?? []) {
      if (row.source_device_id !== last.source_device_id || !row.source_seq) return false;
      if (row.operation === 'Delete' && row.hard_delete && row.data === null
          && BigInt(row.source_seq) === BigInt(last.source_seq)) confirmed = true;
    }
    return confirmed;
  }
  return { database, db, observe, groups, rebuild, confirmsChildPurge };
}

/** Revalidate both ownership and the cross-references not enforced by
 * SQLite. In particular an undo must retain its deleted rating tombstone. */
export function remoteMembers(
  tx: SqlExecutor, owner: EngineChange, group: readonly EngineChange[], trash: DbJson = null, restoredAfter?: string,
) {
  const cloud = new Map(group.map(row => [cascadeKey(row), row]));
  const rows = new Map<string, { table_name: string; record_id: string; pk: string }>();
  const states = new Set<string>();
  const columns = new Map<string, string[]>();
  const root = cascadeKey(owner);
  const note = owner.table_name === 'notes' && isJsonObject(owner.data) ? owner.data : undefined;
  const item = owner.table_name === 'todo_items' && isJsonObject(owner.data) ? owner.data : undefined;
  if (item) {
    if (typeof item.todo_list_id !== 'string' || !tx.pluck('SELECT 1 FROM todo_lists WHERE id=?1', [item.todo_list_id])
        || item.parent_id != null && (typeof item.parent_id !== 'string'
          || !tx.pluck('SELECT 1 FROM todo_items WHERE id=?1 AND todo_list_id=?2', [item.parent_id, item.todo_list_id]))) {
      throw unsafeCascade();
    }
  }
  if (note) {
    const resource = typeof note.resource_id === 'string' && cloud.get(key('resources', note.resource_id))?.data;
    const format = cloud.get(key('note_document_formats', owner.record_id))?.data;
    if (!isJsonObject(resource) || resource.type !== 'note' || resource.deleted_at != null || typeof resource.data !== 'string'
        || !isJsonObject(format) || format.note_id !== owner.record_id || format.baseline_version_id != null
          && (typeof format.baseline_version_id !== 'string' || !cloud.has(key('note_document_revisions', format.baseline_version_id)))) {
      throw unsafeCascade();
    }
    getDefaultNoteHistory()?.validateBatchFormats?.(tx, group);
  }
  const existing = softCascade(owner.table_name, trash) ? cascadeMembers(tx, owner.table_name, owner.record_id) : undefined;
  if (restoredAfter === undefined && existing && [...existing.keys()].some(key => !cloud.has(key))) throw unsafeCascade();
  if (cloud.size !== group.length || !cloud.has(root)) throw unsafeCascade();
  for (const row of group) {
    const { table_name: table, record_id: id, data } = row;
    if (row.operation === 'Delete' || !isJsonObject(data) || !row.source_device_id || !row.source_seq
        || row.database_name !== cascadeDatabase(owner.table_name) || Object.hasOwn(data, cascadeMarker)) throw unsafeCascade();
    if (!columns.has(table)) columns.set(table, primaryKeyColumns(tx, table));
    const pk = columns.get(table)!;
    const values = parseRecordKeyValues(table, id, pk);
    if (!pk.length || pk.some((field, i) => data[field] !== values[i])) throw unsafeCascade();
    const local = getRecordData(tx, table, id, pk[0]!);
    if (note && table === 'resources' && isJsonObject(local)) {
      if (local.deleted_at != null || local.type !== 'note' || local.data !== data.data) throw unsafeCascade();
    } else if (local !== null) {
      if (!existing?.has(cascadeKey(row))) throw unsafeCascade();
      if (!sameBeforeTrash(table, data, local, trash)) {
        // Once the user has restored the parent locally they can continue
        // editing before syncing. In this path existing rows are never
        // overwritten. Require a real later edit and unchanged ownership.
        if (restoredAfter === undefined || !isJsonObject(local) || local.deleted_at != null
            || local.persist_status === 'deleted' || cascadeParent({ ...row, data: local }) !== cascadeParent(row)
            || ['parent_id', 'block_id', 'block_ids_json'].some(field => data[field] !== local[field])
            || !tx.pluck(`SELECT EXISTS(SELECT 1 FROM __change_log WHERE table_name=?1 AND record_id=?2
                  AND operation='UPDATE' AND sync_version=0 AND id>CAST(?3 AS INTEGER))`, [table, id, restoredAfter])) {
          throw unsafeCascade();
        }
      }
    }
    if (note && row !== owner && (table === 'resources' ? id !== note.resource_id
      : !noteChildTable(table) || data.note_id !== owner.record_id)) throw unsafeCascade();
    if (item && (table !== 'todo_items' || data.todo_list_id !== item.todo_list_id
      || item.deleted_at != null && data.deleted_at == null)) throw unsafeCascade();
    let parent = note ? owner : row;
    const visited = new Set<string>();
    while (cascadeKey(parent) !== root) {
      if (visited.has(cascadeKey(parent))) throw unsafeCascade();
      visited.add(cascadeKey(parent));
      const next = cloud.get(item && isJsonObject(parent.data) && typeof parent.data.parent_id === 'string'
        ? key('todo_items', parent.data.parent_id) : cascadeParent(parent) ?? '');
      if (!next) throw unsafeCascade();
      parent = next;
    }
    const link = (name: string, value: unknown) => {
      if (typeof value !== 'string' || !value) throw unsafeCascade();
      const related = cloud.get(key(name, value));
      if (!related || !isJsonObject(related.data)) throw unsafeCascade();
      return related.data;
    };
    if (table === 'fsrs_card_states' && !removed(row)) {
      const card = cascadeParent(row)!;
      if (states.has(card)) throw unsafeCascade();
      states.add(card);
    } else if (table === 'fsrs_review_logs'
        && link('fsrs_card_states', data.card_state_id).anki_card_id !== data.anki_card_id) throw unsafeCascade();
    if (table === 'todo_items' && data.parent_id && !(item && id === owner.record_id)) link(table, data.parent_id);
    if (table === 'chat_v2_messages') {
      if (data.parent_id) link(table, data.parent_id);
      const blockIds: unknown = JSON.parse(String(data.block_ids_json ?? '[]'));
      if (!Array.isArray(blockIds) || blockIds.some(block => link('chat_v2_blocks', block).message_id !== id)) throw unsafeCascade();
    }
    if (table === 'chat_v2_attachments' && data.block_id
        && link('chat_v2_blocks', data.block_id).message_id !== data.message_id) throw unsafeCascade();
    rows.set(cascadeKey(row), { table_name: table, record_id: id, pk: pk[0]! });
  }
  return rows;
}
