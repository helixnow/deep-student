/** Plan a repair from active snapshot rows. A remote deletion, old ID or
 * business key is positive evidence that this is not a new record. */
import type { CoordinatedDatabaseName, SqlExecutor, StorageService } from '../../../platform/storage/api.ts';
import { isJsonObject, stringifyJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import type { EngineChange } from '../src/change-payload.ts';
import { requiredSnapshotParent } from '../src/snapshot-batches.ts';
import { foreignKeyColumns } from './apply-id-aliases.ts';
import { registryBusinessUniqueColumns, uniqueIndexColumnGroups } from './apply-record.ts';
import { countQuarantineRows } from './conflict-note-sync.ts';
import { unresolvedUploadKeys } from './conflicts.ts';
import { restoredLocalKeys } from './restored-source.ts';
import { SYNC_FIELD_DELTAS_KEY, VFS_RESOURCE_OWNERS } from './record-data.ts';
import { hasInstallationDeck, snapshotTables } from './snapshot-scope.ts';
import {
  isLocalDerivedSyncColumn, jsonValueToAliasKey, logicalSyncRecordKey, parseRecordKeyValues,
  resolveLegacyCompositeUpsertId, tableExists, tableInfo, type TableColumn,
} from './sqlite-values.ts';

type Data = Record<string, DbJson>;
interface Table {
  columns: Set<string>;
  wire: TableColumn[];
  pk: string[];
  unique: string[][];
  cardIdentity?: (row: Data) => string;
  parents: ReturnType<typeof foreignKeyColumns>;
  seen: Set<string>;
  removed: Set<string>;
  upserts: Set<string>;
  businessKeys: Set<string>;
  aliases: Set<string>;
}

function tableKey(database: string, table: string): string { return database + '.' + table; }
function key(database: string, table: string, id: string): string {
  return database + '.' + logicalSyncRecordKey(table, id);
}
function rowKey(change: EngineChange): string {
  const id = resolveLegacyCompositeUpsertId(change.table_name, change.record_id, change.data);
  return key(change.database_name ?? '', change.table_name, id);
}
/** PRAGMA index_info omits the expression in idx_anki_cards_dedup_unique.
 * Use the V20260724 expression (including SQLite's Unicode length) rather
 * than treating all cards from a document as the same business identity. */
function cardIdentity(db: SqlExecutor, data: Data): string {
  const { source_type, source_id, id, text, front, back } = data;
  if (typeof source_type !== 'string' || typeof source_id !== 'string' || typeof id !== 'string'
      || (text != null && typeof text !== 'string') || typeof front !== 'string' || typeof back !== 'string') {
    throw new Error('卡片缺少可验证的业务键');
  }
  return db.pluck<string>(`SELECT json_array(?1,?2,CASE
    WHEN ?1='apkg_import' THEN ?3
    WHEN ?4 IS NOT NULL AND length(?4)>0 THEN ?4
    ELSE printf('%d:%s|%s',length(?5),?5,?6) END)`, [source_type, source_id, id, text ?? null, front, back])!;
}
function uniqueValues(table: Table, data: Data): string[] {
  const values: string[] = [];
  for (const columns of table.unique) {
    if (table.cardIdentity && columns.join(',') === 'source_type,source_id') {
      if (Number(data.is_error_card) === 0) values.push(table.cardIdentity(data));
      continue;
    }
    if (columns.some(column => data[column] == null)) continue;
    values.push(stringifyJsonLossless([columns, columns.map(column => data[column]!)]));
  }
  return values;
}

const names: CoordinatedDatabaseName[] = ['vfs', 'chat_v2', 'mistakes', 'llm_usage'];
const defaultDeck = key('mistakes', 'anki_decks', 'deck_default');
const needsResolution = () => new Error('[E_SYNC_SUPPLEMENT_NEEDS_SYNC] 请先处理未解决的冲突和隔离记录。');

export function missingRecordIndex(local: StorageService) {
  const tables = new Map<string, Table>();
  const parentOwners = new Map<string, string | null>();
  const restoredConflicts = new Set<string>();
  const installationDeck = hasInstallationDeck(local.database('mistakes'));
  for (const name of names) {
    const db = local.database(name);
    if (countQuarantineRows(db)) throw needsResolution();
    const conflicts = unresolvedUploadKeys(db);
    if (conflicts.size) {
      const restored = restoredLocalKeys(db);
      for (const id of conflicts) {
        if (!restored.has(id)) throw needsResolution();
        restoredConflicts.add(name + '.' + id);
      }
    }
    for (const { table_name: table, columns, pkColumns } of snapshotTables(db, name)) {
      const unique = uniqueIndexColumnGroups(db, table)
        .filter(group => group.some(column => !pkColumns.includes(column)));
      const registered = registryBusinessUniqueColumns({ databaseName: name }, table);
      if (registered.length && registered.every(column => columns.has(column))) unique.push(registered);
      tables.set(tableKey(name, table), {
        columns, pk: pkColumns, unique, parents: foreignKeyColumns(db, table),
        ...(table === 'anki_cards' ? { cardIdentity: (row: Data) => cardIdentity(db, row) } : {}),
        wire: tableInfo(db, table).filter(field => !isLocalDerivedSyncColumn(table, field.name)),
        seen: new Set(), removed: new Set(), upserts: new Set(), businessKeys: new Set(), aliases: new Set(),
      });
    }
    if (tableExists(db, '__sync_id_aliases')) {
      for (const row of db.iterate<{ table_name: string; remote_id: string; canonical_id: string }>(
        'SELECT table_name, remote_id, canonical_id FROM __sync_id_aliases',
      )) {
        const table = tables.get(tableKey(name, row.table_name));
        table?.aliases.add(key(name, row.table_name, row.remote_id));
        table?.aliases.add(key(name, row.table_name, row.canonical_id));
      }
    }
  }

  const tableOf = (row: EngineChange) => {
    const table = tables.get(tableKey(row.database_name ?? '', row.table_name));
    if (!table) throw new Error('变更来自未知数据库或数据表');
    return table;
  };

  // Index ALL operations, without the ordinary pull's LWW deduplication.
  function observe(row: EngineChange): void {
    const table = tableOf(row);
    const id = rowKey(row);
    table.seen.add(id);
    const wireId = resolveLegacyCompositeUpsertId(row.table_name, row.record_id, row.data);
    const parts = parseRecordKeyValues(row.table_name, wireId, table.pk);
    if (row.operation === 'Delete') { table.removed.add(id); return; }
    const data = row.data;
    if (!isJsonObject(data) || Object.keys(data).some(col => col !== SYNC_FIELD_DELTAS_KEY && !table.columns.has(col))
        || table.wire.some(col => !Object.hasOwn(data, col.name) || (col.notNull && data[col.name] === null))) {
      throw new Error('历史记录缺少完整行或含未知字段');
    }
    if (table.pk.some((col, i) => data[col] == null || jsonValueToAliasKey(data[col]!) !== parts[i])) {
      throw new Error('历史记录主键与内容不一致');
    }
    table.upserts.add(id);
    if (data.deleted_at != null) table.removed.add(id);
    if (row.table_name === 'qbank_groups' || row.table_name === 'qbank_materials' || row.table_name === 'insight_revisions') {
      const value = row.table_name === 'insight_revisions' ? data.insight_id : data.exam_id;
      const owner = typeof value === 'string' ? value : null;
      const previous = parentOwners.get(id);
      parentOwners.set(id, previous === undefined || previous === owner ? owner : null);
    }
    for (const value of uniqueValues(table, data)) table.businessKeys.add(value);
  }

  function select(snapshot: readonly EngineChange[]) {
    const proposed = new Map<string, EngineChange>();
    const unresolved = new Set(restoredConflicts);
    const activeRemote = new Set<string>();
    const incomplete = new Set<Table>();
    for (const table of tables.values()) {
      // The read-only snapshot excludes disputed rows. Only verified remote
      // history can establish that a restored key has already been deleted.
      if (unresolved.size) for (const id of table.removed) unresolved.delete(id);
      if (table.unique.length && [...table.removed].some(id => !table.upserts.has(id))) incomplete.add(table);
    }
    const deckTable = tables.get(tableKey('mistakes', 'anki_decks'));
    if (installationDeck && !deckTable?.removed.has(defaultDeck) && !deckTable?.aliases.has(defaultDeck)) {
      activeRemote.add(defaultDeck);
    }
    let skipped_existing = 0, skipped_ambiguous = 0, skipped_dependencies = 0;
    for (const row of snapshot) {
      if (row.operation !== 'Insert' || row.change_log_id != null || !isJsonObject(row.data) || row.data.deleted_at != null) {
        throw new Error('候选记录不是完整的活动快照行');
      }
      const table = tableOf(row), id = rowKey(row);
      if (table.seen.has(id)) {
        if (!table.removed.has(id) && !table.aliases.has(id)) activeRemote.add(id);
        skipped_existing++;
      } else if (incomplete.has(table) || table.aliases.has(id)
          || uniqueValues(table, row.data).some(value => table.businessKeys.has(value))) {
        skipped_ambiguous++;
      } else proposed.set(id, row);
    }

    // A peer can delete a restored candidate while the confirmation is open.
    // Only report an empty preview if verified history excludes every disputed
    // row as deleted. Keep the decisions pending and never authorize an upload.
    if (unresolved.size || (restoredConflicts.size && proposed.size)) throw needsResolution();

    // Keep children only if every referenced parent is available. A child's
    // own removal can invalidate its children (e.g. card → state → log → memory).
    const children = new Map<string, string[]>(), blocked: string[] = [];
    for (const [id, row] of proposed) {
      const db = row.database_name!, data = row.data as Data;
      const depends = (database: string, table: string, raw: DbJson | undefined, needsNew = false) => {
        if (raw == null) return;
        const parent = key(database, table, String(raw));
        if (!needsNew && activeRemote.has(parent)) return;
        if (!proposed.has(parent)) { blocked.push(id); return; }
        const group = children.get(parent) ?? [];
        group.push(id);
        children.set(parent, group);
      };
      const required = requiredSnapshotParent(row);
      if (required) {
        if (typeof required.id !== 'string' || !required.id) blocked.push(id);
        else depends(required.database, required.table, required.id, true);
      }
      for (const fk of tableOf(row).parents) {
        const parent = tables.get(tableKey(db, fk.parentTable));
        if (!parent || !parent.pk.includes(fk.parentColumn)) continue;
        if (required?.database === db && required.table === fk.parentTable) continue;
        depends(db, fk.parentTable, data[fk.childColumn]);
      }
      if (row.table_name === 'qbank_group_materials') {
        // Both foreign keys are (parent_id, exam_id), not just parent_id.
        // An existing parent must have one unambiguous exam throughout history.
        for (const [table, parent] of [['qbank_groups', data.group_id], ['qbank_materials', data.material_id]] as const) {
          const parentId = key(db, table, String(parent));
          const candidate = proposed.get(parentId)?.data;
          const exam = isJsonObject(candidate) ? candidate.exam_id : parentOwners.get(parentId);
          if (typeof exam !== 'string' || exam !== data.exam_id) blocked.push(id);
        }
      }
      if (row.table_name === 'insights' || row.table_name === 'insight_evidence') {
        const card = row.table_name === 'insights' ? row.record_id : data.insight_id;
        const revision = row.table_name === 'insights' ? data.current_revision_id : data.revision_id;
        if (revision != null) {
          if (row.table_name === 'insights') depends(db, 'insight_revisions', revision);
          const revisionId = key(db, 'insight_revisions', String(revision));
          const candidate = proposed.get(revisionId)?.data;
          const owner = isJsonObject(candidate) ? candidate.insight_id : parentOwners.get(revisionId);
          if (typeof owner !== 'string' || owner !== card) blocked.push(id);
        }
      }
      if (row.table_name === 'fsrs_review_logs') {
        const stateId = key('mistakes', 'fsrs_card_states', String(data.card_state_id));
        const state = proposed.get(stateId);
        if (state && (!isJsonObject(state.data) || state.data.anki_card_id !== data.anki_card_id)) blocked.push(stateId);
      }
    }
    while (blocked.length) {
      const id = blocked.pop()!;
      if (!proposed.delete(id)) continue;
      skipped_dependencies++;
      for (const child of children.get(id) ?? []) blocked.push(child);
    }
    // source_id may be the first owner of a shared body. Check all surviving
    // references after dependency pruning, not a single arbitrary owner.
    const referenced = new Set<string>();
    for (const row of proposed.values()) {
      if (row.database_name === 'vfs' && isJsonObject(row.data) && typeof row.data.resource_id === 'string') {
        referenced.add(row.data.resource_id);
      }
    }
    for (const [id, row] of proposed) {
      if (row.database_name === 'vfs' && row.table_name === 'resources' && isJsonObject(row.data)
          && typeof row.data.source_table === 'string'
          && (VFS_RESOURCE_OWNERS.has(row.data.source_table) || row.data.source_table === 'insights')
          && !referenced.has(row.record_id)) {
        proposed.delete(id);
        skipped_dependencies++;
      }
    }
    const counts = new Map<string, { database_name: string; table_name: string; count: number }>();
    for (const { database_name, table_name } of proposed.values()) {
      const k = tableKey(database_name!, table_name);
      const group = counts.get(k) ?? { database_name: database_name!, table_name, count: 0 };
      group.count++;
      counts.set(k, group);
    }
    return {
      rows: proposed,
      summary: { candidate_count: proposed.size, tables: [...counts.values()], skipped_existing, skipped_dependencies, skipped_ambiguous },
    };
  }
  return { observe, select, hasRestoredConflicts: restoredConflicts.size > 0 };
}
