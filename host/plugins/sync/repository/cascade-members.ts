import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { isJsonObject, type DbJson } from '../../../platform/util/lossless-json.ts';
import { compareUtf8 } from '../../../platform/util/portable.ts';
import { type EngineChange } from '../src/change-payload.ts';
import { resourceHasOtherOwners } from './conflict-note-sync.ts';
import { encodeCompositeRecordId, logicalSyncRecordKey, quoteIdentifier, tableExists, tableHasColumn } from './sqlite-values.ts';

export const cascadeDatabase = (table: string) => table === 'document_tasks' ? 'mistakes'
  : table === 'todo_lists' || table === 'todo_items' || table === 'notes' ? 'vfs'
    : table === 'chat_v2_sessions' ? 'chat_v2' : undefined;
export const cascadeMarker = '__sync_cascade_delete';
export const softCascade = (table: string, data: DbJson) => isJsonObject(data) && (
  (table === 'todo_lists' || table === 'todo_items' || table === 'notes')
    && typeof data.deleted_at === 'string' && data.deleted_at.length > 0
  || table === 'chat_v2_sessions' && data.persist_status === 'deleted' && data.deleted_at == null
);
export const cascadeKey = (row: Pick<EngineChange, 'table_name' | 'record_id'>) =>
  logicalSyncRecordKey(row.table_name, row.record_id);

export const noteChildTable = (table: string) => table === 'note_document_formats'
  || table === 'note_document_revisions' || table === 'note_learning_relations';

const parents = new Map<string, readonly [string, string]>([
  ['anki_cards', ['document_tasks', 'task_id']],
  ['fsrs_card_states', ['anki_cards', 'anki_card_id']],
  ['fsrs_review_logs', ['anki_cards', 'anki_card_id']],
  ['fsrs7_log_memory', ['fsrs_review_logs', 'log_id']],
  ['todo_items', ['todo_lists', 'todo_list_id']],
  ['chat_v2_messages', ['chat_v2_sessions', 'session_id']],
  ['chat_v2_session_tags', ['chat_v2_sessions', 'session_id']],
  ['chat_v2_session_mistakes', ['chat_v2_sessions', 'session_id']],
  ['chat_v2_compactions', ['chat_v2_sessions', 'session_id']],
  ['chat_v2_blocks', ['chat_v2_messages', 'message_id']],
  ['chat_v2_attachments', ['chat_v2_messages', 'message_id']],
]);

export function cascadeParentLink({ table_name, data }: EngineChange) {
  const link = parents.get(table_name);
  if (!link || !isJsonObject(data)) return;
  const id = data[link[1]];
  if (typeof id === 'string' && id) return { table: link[0], id };
}

export function cascadeParent(row: EngineChange) {
  const link = cascadeParentLink(row);
  return link && logicalSyncRecordKey(link.table, link.id);
}

// Ordinary notes have their own edit, history and shared-body merge. Only
// an explicit trash versus purge decision includes a note in this graph.
export const cascadeTable = (table: string) => table !== 'notes' && (cascadeDatabase(table) != null || parents.has(table));

export function cascadeDescendant(owner: string, child: string): boolean {
  if (owner === 'notes') return noteChildTable(child) || child === 'resources';
  if (owner === 'todo_items') return child === 'todo_items';
  let relation = parents.get(child);
  while (relation) {
    if (relation[0] === owner) return true;
    relation = parents.get(relation[0]);
  }
  return false;
}

/** A list purge owns all of its tasks. An item purge owns just its subtree.
 * Walk up from pending edits once, even if a whole list was removed. */
export function pendingItemRemovals(db: SqlExecutor, changes: readonly EngineChange[]) {
  const ids = new Set<string>();
  if (!tableHasColumn(db, 'todo_items', 'parent_id') || !tableExists(db, '__change_log')) return ids;
  const items = new Set<string>(), lists = new Set<string>();
  for (const row of changes) {
    if ((row.database_name ?? 'vfs') !== 'vfs'
        || !(row.operation === 'Delete' && row.hard_delete || softCascade(row.table_name, row.data))) continue;
    if (row.table_name === 'todo_items') items.add(row.record_id);
    if (row.table_name === 'todo_lists') lists.add(row.record_id);
  }
  if (!items.size) return ids;
  for (const task of db.iterate<{ id: string; parent_id: string | null; todo_list_id: string }>(`
    WITH RECURSIVE touched(id,parent_id,todo_list_id) AS (
      SELECT id,parent_id,todo_list_id FROM todo_items WHERE id IN (
        SELECT record_id FROM __change_log WHERE sync_version=0 AND table_name='todo_items' AND operation<>'DELETE')
      UNION SELECT p.id,p.parent_id,p.todo_list_id FROM todo_items p JOIN touched t ON t.parent_id=p.id
    ) SELECT id,parent_id,todo_list_id FROM touched`)) {
    if (items.has(task.id) && !lists.has(task.todo_list_id) && !(task.parent_id && items.has(task.parent_id))) ids.add(task.id);
  }
  return ids;
}

export function snapshotMemberIds(table: string, snapshot: DbJson, previous = false) {
  const marker = isJsonObject(snapshot) && snapshot[cascadeMarker];
  if (!isJsonObject(marker)) return;
  const members = previous ? marker.previous_members : marker.members;
  if (!Array.isArray(members)) return;
  const ids: [string, string][] = [];
  for (const item of members) {
    if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== 'string'
        || !cascadeDescendant(table, item[0]) || typeof item[1] !== 'string' || !item[1]) return;
    ids.push([item[0], item[1]]);
  }
  return ids;
}

/** Only for holding pending changes, never for materializing a recovery.
 * A user can add a reply before or after seeing a conflict, then remove
 * the conversation. FK DELETE entries run before the parent's AFTER DELETE
 * journal and no longer identify the parent. Retain possible child deletions
 * in that interval even when a new preview replaces the original one. */
export function heldCascadeIds(db: SqlExecutor, table: string, id: string, snapshot: DbJson) {
  const marker = isJsonObject(snapshot) && snapshot[cascadeMarker];
  if (snapshot !== null && !isJsonObject(marker)) return [];
  // On the first preview independently added children have already
  // disappeared. The journal still records the local purge that removed them.
  const captured = snapshot === null ? [] : snapshotMemberIds(table, snapshot);
  const ids = [...(captured ?? []), ...(snapshotMemberIds(table, snapshot, true) ?? [])];
  if (table === 'notes' || table === 'todo_items') return ids;
  if (!tableExists(db, '__change_log')) return ids;
  const through = isJsonObject(marker) && typeof marker.through === 'string' ? marker.through : '0';
  const latest = db.get<{ serial: string; operation: string }>(
    `SELECT CAST(id AS TEXT) AS serial,operation FROM __change_log WHERE sync_version=0
      AND table_name=?1 AND record_id=?2 AND id>CAST(?3 AS INTEGER) ORDER BY id DESC LIMIT 1`, [table, id, through],
  );
  const purge = latest?.operation === 'DELETE' ? latest.serial : null;
  // Before exact IDs were recorded, a missing child could have belonged
  // to this group even when its parent has not yet been purged.
  if (!purge && captured) return ids;
  // No other parent's AFTER DELETE can run in the middle of this
  // owner's FK cascade. Keep earlier independent purges publishable.
  for (const row of db.iterate<{ table_name: string; record_id: string }>(
    `SELECT table_name,record_id FROM __change_log WHERE sync_version=0 AND operation='DELETE'
      AND id>CAST(?1 AS INTEGER) AND (?2 IS NULL OR (id<CAST(?2 AS INTEGER)
        AND id>COALESCE((SELECT MAX(id) FROM __change_log WHERE table_name=?3
          AND operation='DELETE' AND id<CAST(?2 AS INTEGER)), 0)))`, [through, purge, table],
  )) {
    if (cascadeDescendant(table, row.table_name)) ids.push([row.table_name, row.record_id]);
  }
  return ids;
}

/** Only these owner graphs have a complete, tested restore/delete operation.
 * They deliberately exclude independent learning events and local chat state. */
export function cascadeMembers(db: SqlExecutor, table: string, id: string) {
  const rows = new Map<string, { table_name: string; record_id: string; pk: string }>();
  const add = (name: string, recordId: string, pk = 'id') => {
    rows.set(logicalSyncRecordKey(name, recordId), { table_name: name, record_id: recordId, pk });
  };
  const members = (name: string, where: string, pk = 'id') => {
    if (!tableExists(db, name)) return;
    const sql = `SELECT ${quoteIdentifier(pk)} AS id FROM ${quoteIdentifier(name)} WHERE ${where}`;
    for (const row of db.iterate<{ id: string }>(sql, [id])) add(name, row.id, pk);
  };
  if (table === 'notes' && tableExists(db, 'resources')) {
    members('resources', 'id IN (SELECT resource_id FROM notes WHERE id=?1)');
  }
  add(table, id);
  if (table === 'notes') {
    members('note_document_formats', 'note_id=?1', 'note_id');
    members('note_document_revisions', 'note_id=?1', 'version_id');
    members('note_learning_relations', 'note_id=?1');
  } else if (table === 'document_tasks' && tableExists(db, 'anki_cards')) {
    const cards = 'SELECT id FROM anki_cards WHERE task_id=?1';
    members('anki_cards', 'task_id=?1');
    members('fsrs_card_states', `anki_card_id IN (${cards})`);
    members('fsrs_review_logs', `anki_card_id IN (${cards})`);
    if (tableExists(db, 'fsrs_review_logs')) {
      members('fsrs7_log_memory', `log_id IN (SELECT id FROM fsrs_review_logs WHERE anki_card_id IN (${cards}))`, 'log_id');
    }
  } else if (table === 'todo_lists') {
    members('todo_items', 'todo_list_id=?1');
  } else if (table === 'todo_items') {
    // purgeTodoItem explicitly deletes the descendants. The self FK only
    // detaches them, so using the list FK here would include siblings.
    for (const item of db.iterate<{ id: string; same_list: number }>(`
      WITH RECURSIVE descendants(id,todo_list_id) AS (
        SELECT id,todo_list_id FROM todo_items WHERE parent_id=?1
        UNION SELECT item.id,item.todo_list_id FROM todo_items item JOIN descendants d ON item.parent_id=d.id
      ) SELECT id,todo_list_id=(SELECT todo_list_id FROM todo_items WHERE id=?1) AS same_list FROM descendants`, [id])) {
      if (item.id === id || !item.same_list) throw new Error('[E_SYNC_CASCADE_DELETE_CONFLICT] 无法核实任务层级。');
      add('todo_items', item.id);
    }
  } else if (table === 'chat_v2_sessions' && tableExists(db, 'chat_v2_messages')) {
    members('chat_v2_messages', 'session_id=?1');
    const message = 'message_id IN (SELECT id FROM chat_v2_messages WHERE session_id=?1)';
    members('chat_v2_blocks', message);
    members('chat_v2_attachments', message);
    members('chat_v2_compactions', 'session_id=?1');
    for (const [name, column] of [['chat_v2_session_tags', 'tag'], ['chat_v2_session_mistakes', 'mistake_id']] as const) {
      if (!tableExists(db, name)) continue;
      for (const row of db.iterate<{ value: string }>(
        `SELECT ${quoteIdentifier(column)} AS value FROM ${quoteIdentifier(name)} WHERE session_id=?1`, [id])) {
        add(name, encodeCompositeRecordId(name, ['session_id', column], [id, row.value]), 'session_id');
      }
    }
  }
  return rows;
}

export function cascadeSnapshot(
  db: SqlExecutor, table: string, id: string, owner: DbJson, rows = cascadeMembers(db, table, id), reversible = false,
  prior?: DbJson,
) {
  // A list restore only restores items trashed with that exact list batch.
  // Older independently deleted items remain members (for FK safety) but
  // do not participate in this choice or its displayed affected count.
  let affected = rows;
  if (table === 'notes' && isJsonObject(owner) && typeof owner.resource_id === 'string'
      && resourceHasOtherOwners(db, owner.resource_id, id)) {
    affected = new Map(rows);
    affected.delete(logicalSyncRecordKey('resources', owner.resource_id));
  }
  if (reversible && table === 'todo_lists' && tableExists(db, 'todo_items')) {
    affected = new Map(rows);
    for (const child of db.iterate<{ id: string }>(
      `SELECT id FROM todo_items WHERE todo_list_id=?1 AND deleted_at IS NOT NULL
        AND deleted_at IS NOT (SELECT deleted_at FROM todo_lists WHERE id=?1)`, [id],
    )) affected.delete(logicalSyncRecordKey('todo_items', child.id));
  }
  if (reversible && table === 'todo_items') {
    affected = new Map(rows);
    for (const child of db.iterate<{ id: string }>(
      `SELECT id FROM todo_items WHERE todo_list_id=(SELECT todo_list_id FROM todo_items WHERE id=?1)
        AND deleted_at IS NOT NULL AND deleted_at IS NOT (SELECT deleted_at FROM todo_items WHERE id=?1)`, [id],
    )) affected.delete(logicalSyncRecordKey('todo_items', child.id));
  }
  const counts = new Map<string, number>();
  for (const row of affected.values()) counts.set(row.table_name, (counts.get(row.table_name) ?? 0) + 1);
  const tables = [...counts].map(([table_name, count]) => ({ table_name, count }))
    .sort((a, b) => Number(b.table_name === table) - Number(a.table_name === table) || compareUtf8(a.table_name, b.table_name));
  let pending = 0, through = '';
  for (const row of db.iterate<{ id: string; table_name: string; record_id: string }>(
    'SELECT CAST(id AS TEXT) AS id,table_name,record_id FROM __change_log WHERE sync_version=0 ORDER BY __change_log.id',
  )) {
    if (!affected.has(cascadeKey(row))) continue;
    pending++;
    through = row.id;
  }
  // The FK graph can disappear before the user answers. Retain just its
  // local keys on the existing conflict, including separately removed
  // children whose DELETE journal no longer contains the parent ID.
  // Quarantine IDs can change while a missing body is fetched again.
  // Identical groups must compare equal regardless of insertion order.
  const order = (a: [string, string], b: [string, string]) => compareUtf8(a[0], b[0]) || compareUtf8(a[1], b[1]);
  const members = [...rows.values()].filter(member => member.table_name !== table || member.record_id !== id)
    .map<[string, string]>(member => [member.table_name, member.record_id]).sort(order);
  const held = new Map<string, [string, string]>();
  for (const [child, key] of heldCascadeIds(db, table, id, prior ?? null)) {
    const identity = logicalSyncRecordKey(child, key);
    if (!rows.has(identity)) held.set(identity, [child, key]);
  }
  const data = isJsonObject(owner) ? { ...owner, [cascadeMarker]: {
    version: 1, tables, pending, through, members, ...(held.size && { previous_members: [...held.values()].sort(order) }),
  } } : null;
  return { rows, affected, data };
}
