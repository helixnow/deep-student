import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { isJsonObject, type DbJson } from '../../../platform/util/lossless-json.ts';
import { type EngineChange, removed } from '../src/change-payload.ts';
import { cascadeDatabase, cascadeTable } from './cascade-members.ts';
import { comparePublishedVersions } from './apply-record.ts';
import { logicalSyncRecordKey as key, quoteIdentifier, tableExists, tableHasColumn, tableInfo, type TableColumn } from './sqlite-values.ts';

type RowId = Pick<EngineChange, 'table_name' | 'record_id'>;
type Link = { parent: string; column: string };
type Data = Record<string, DbJson>;

// Other graphs, e.g. notes and their immutable history, use their own
// decision protocol. Only follow relationships with a verified loss case.
const protectedParent = (table: string) => cascadeDatabase(table) != null
  || table === 'chat_v2_messages' || table === 'chat_v2_blocks';

export function assertNoPendingCascadeEdit(db: SqlExecutor, changes: readonly EngineChange[]): void {
  if (hasPendingCascadeEdit(db, changes)) {
    throw new Error('[E_SYNC_CASCADE_DELETE_CONFLICT] 一台设备删除了上级记录，另一台仍有新增或编辑的下级记录。请先分别备份，再核对删除记录和未同步内容。');
  }
}

/** A parent can be clean while another device is editing its descendants.
 * SQLite's cascade reports no FK violation when it silently deletes them.
 * Follow declared single-key CASCADE edges in the current database, including
 * intermediates which were unchanged and therefore absent from the package. */
export function hasPendingCascadeEdit(
  db: SqlExecutor, incoming: readonly EngineChange[], outgoing?: readonly EngineChange[],
): boolean {
  if (!incoming.some(row => cascadeTable(row.table_name)) || !tableExists(db, '__change_log')) return false;
  const local = outgoing ?? db.all<RowId>(
    'SELECT DISTINCT table_name,record_id FROM __change_log WHERE sync_version=0'
      + (tableHasColumn(db, '__sync_conflicts', 'resolved_at')
        ? ' UNION SELECT table_name,record_id FROM __sync_conflicts WHERE resolved_at IS NULL' : ''),
  );
  if (!local.some(row => cascadeTable(row.table_name))) return false;
  const remote = new Map<string, EngineChange>();
  for (const row of incoming) {
    if (!cascadeTable(row.table_name)) continue;
    const id = key(row.table_name, row.record_id);
    const before = remote.get(id);
    if (!before || comparePublishedVersions(row, before) >= 0) remote.set(id, row);
  }
  const links = new Map<string, Link[]>(), schemas = new Map<string, TableColumn[]>();
  const schema = (table: string) => {
    if (!schemas.has(table)) schemas.set(table, tableInfo(db, table));
    return schemas.get(table)!;
  };
  const primary = (table: string) => {
    const columns = schema(table).filter(c => c.pkOrder > 0);
    return columns.length === 1 ? columns[0]!.name : null;
  };
  const parents = (table: string) => {
    if (!links.has(table)) {
      const rows = db.all<{ id: number; table: string; from: string; to: string | null; on_delete: string }>(
        `PRAGMA foreign_key_list(${quoteIdentifier(table)})`,
      );
      links.set(table, rows.filter(f => f.on_delete === 'CASCADE' && cascadeTable(f.table)
        && rows.filter(r => r.id === f.id).length === 1 && primary(f.table) !== null
        && (!f.to || f.to === primary(f.table))).map(f => ({ parent: f.table, column: f.from })));
      // The todo repository removes a task's subtree explicitly. SQLite
      // only detaches surviving children via SET NULL, which would present
      // an unseen new child as an unrelated top-level task.
      if (table === 'todo_items' && schema(table).some(c => c.name === 'parent_id')) {
        links.get(table)!.push({ parent: table, column: 'parent_id' });
      }
      // FSRS stores its owning card without declaring an FK. Deleting the
      // document task can still cascade through that card during a decision.
      if ((table === 'fsrs_card_states' || table === 'fsrs_review_logs')
          && schema(table).some(c => c.name === 'anki_card_id')) {
        links.get(table)!.push({ parent: 'anki_cards', column: 'anki_card_id' });
      }
    }
    return links.get(table)!;
  };
  const bodies = new Map<string, Data | null>();
  const read = (table: string, id: string) => {
    const identity = key(table, id);
    if (!bodies.has(identity)) {
      const pk = primary(table);
      if (!pk) return null;
      const fields = new Set([pk, ...parents(table).map(f => f.column)]);
      for (const col of schema(table)) if (col.name === 'deleted_at'
          || (table === 'chat_v2_sessions' && col.name === 'persist_status')) fields.add(col.name);
      const columns = [...fields].map(quoteIdentifier).join(',');
      bodies.set(identity, db.get<Data>(
        `SELECT ${columns} FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(pk)}=?1`, [id],
      ) ?? null);
    }
    return bodies.get(identity);
  };
  const pending = new Set<string>(), deleted = new Set<string>(), cloudDeleted = new Set<string>();
  for (const row of remote.values()) {
    if (removed(row) || (row.table_name === 'chat_v2_sessions' && isJsonObject(row.data)
        && row.data.persist_status === 'deleted')) cloudDeleted.add(key(row.table_name, row.record_id));
  }
  for (const row of local) {
    if (!cascadeTable(row.table_name) || !primary(row.table_name)) continue;
    const id = key(row.table_name, row.record_id);
    const body = read(row.table_name, row.record_id);
    if (!body || body.deleted_at != null || body.persist_status === 'deleted') deleted.add(id);
    else pending.add(id);
  }
  const overlap = (roots: Set<string>, rows: Iterable<RowId>, fromCloud: boolean) => {
    if (!roots.size) return false;
    const seen = new Set<string>();
    const stack = [...rows];
    while (stack.length) {
      const { table_name: table, record_id: id } = stack.pop()!;
      const identity = key(table, id);
      if (seen.has(identity) || !cascadeTable(table)) continue;
      seen.add(identity);
      const data = fromCloud ? remote.get(identity)?.data : null;
      for (const link of parents(table)) {
        const parent = isJsonObject(data) && Object.hasOwn(data, link.column)
          ? data[link.column] : read(table, id)?.[link.column];
        if (typeof parent !== 'string' && typeof parent !== 'number' && typeof parent !== 'bigint') continue;
        const target = key(link.parent, String(parent));
        if (protectedParent(link.parent) && roots.has(target)) return true;
        stack.push({ table_name: link.parent, record_id: String(parent) });
      }
    }
    return false;
  };
  return overlap(cloudDeleted, local.filter(row => pending.has(key(row.table_name, row.record_id))), false)
    || (deleted.size > 0 && overlap(deleted, [...remote.values()].filter(row =>
      !cloudDeleted.has(key(row.table_name, row.record_id)) && isJsonObject(row.data)), true));
}
