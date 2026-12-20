import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { isJsonObject, parseJsonLossless, stringifyJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import { compareLwwTimestamps, compareTimestamps, timestampValueToLwwString } from '../src/lww.ts';
import { latestDeletionFloor } from './deletion-metadata.ts';
import { readV5RowMeta, writeV5RowMeta } from './v5-row-metadata.ts';
import { logicalRecordId, syncMetadataRecordIds, tableExists, tableColumnNames, primaryKeyColumns, parseRecordKeyValues, buildPrimaryKeyPredicate, quoteIdentifier, jsonValueToSqlParam, getSafe, rowToJson, selectWithTypes } from './sqlite-values.ts';

export interface UnknownFieldVersion { hlc: string; dev: string; seq?: number | bigint }
export interface VersionedUnknownField extends UnknownFieldVersion { value: DbJson }

function isEnvelope(value: DbJson | undefined): value is VersionedUnknownField & Record<string, DbJson> {
  return isJsonObject(value) && Object.hasOwn(value, 'value') && typeof value.hlc === 'string' && typeof value.dev === 'string';
}

export function hasStoredUnknownFields(db: SqlExecutor): boolean {
  return tableExists(db, '__sync_unknown_fields') && Boolean(db.get('SELECT 1 FROM __sync_unknown_fields LIMIT 1'));
}

export function readStoredUnknownFields(db: SqlExecutor, table: string, id: string, prune = false): Record<string, DbJson> {
  if (!tableExists(db, '__sync_unknown_fields')) return {};
  const ids = syncMetadataRecordIds(table, id);
  const rows = db.all<{ record_id: string; fields_json: string; updated_at: string }>(`SELECT record_id, fields_json, updated_at FROM __sync_unknown_fields
    WHERE table_name=? AND record_id IN (${ids.map(() => '?').join(',')})`, [table, ...ids]);
  if (!rows.length) return {};
  const floor = latestDeletionFloor(db, table, ids);
  let unversionedFloor: ReturnType<typeof latestDeletionFloor> | null = null;
  const byId = new Map(rows.map(row => [row.record_id, row]));
  const fields: Record<string, DbJson> = {};
  // Prefer the canonical spelling for ties and keep the latest causal value per field.
  for (const key of ids.reverse()) {
    const row = byId.get(key);
    if (!row) continue;
    const value = parseJsonLossless(row.fields_json);
    if (!isJsonObject(value)) continue;
    const before = Object.keys(value).length;
    for (const [field, incoming] of Object.entries(value)) {
      const version = isEnvelope(incoming) ? incoming : undefined;
      if (!version && unversionedFloor === null) unversionedFloor = latestDeletionFloor(db, table, ids, true);
      const deletion = version ? floor : unversionedFloor;
      if (deletion && compareLwwTimestamps(version?.hlc ?? row.updated_at, version?.dev ?? '', '',
        deletion.hlc, version ? deletion.dev : '', '') <= 0) {
        delete value[field];
        continue;
      }
      const previous = fields[field];
      if (isEnvelope(previous) && (!isEnvelope(incoming)
        || compareLwwTimestamps(incoming.hlc, incoming.dev, '', previous.hlc, previous.dev, '') < 0)) continue;
      fields[field] = incoming;
    }
    if (prune && Object.keys(value).length < before) {
      if (Object.keys(value).length) {
        db.run('UPDATE __sync_unknown_fields SET fields_json=? WHERE table_name=? AND record_id=?',
          [stringifyJsonLossless(value), table, key]);
      } else {
        db.run('DELETE FROM __sync_unknown_fields WHERE table_name=? AND record_id=?', [table, key]);
      }
    }
  }
  return fields;
}

export function replaceStoredUnknownFields(db: SqlExecutor, table: string, id: string, fields: Record<string, DbJson>, changedAt?: string): void {
  db.exec(`CREATE TABLE IF NOT EXISTS __sync_unknown_fields (
    table_name TEXT NOT NULL, record_id TEXT NOT NULL, fields_json TEXT NOT NULL,
    source_schema_version INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY(table_name, record_id))`);
  const ids = syncMetadataRecordIds(table, id);
  if (Object.keys(fields).length) {
    db.run(`INSERT INTO __sync_unknown_fields(table_name, record_id, fields_json, updated_at)
      VALUES(?1, ?2, ?3, coalesce(?4,datetime('now')))
      ON CONFLICT(table_name, record_id) DO UPDATE SET fields_json=excluded.fields_json,
        updated_at=coalesce(?4,__sync_unknown_fields.updated_at)`,
    [table, ids.shift()!, stringifyJsonLossless(fields), changedAt ?? null]);
  }
  if (ids.length) db.run(`DELETE FROM __sync_unknown_fields WHERE table_name=? AND record_id IN (
    ${ids.map(() => '?').join(',')})`, [table, ...ids]);
}

export function discardUnknownFieldsThrough(db: SqlExecutor, table: string, id: string, floor: UnknownFieldVersion): void {
  if (!tableExists(db, '__sync_unknown_fields')) return;
  const fields = readStoredUnknownFields(db, table, id, true);
  if (!Object.keys(fields).length) return;
  for (const [key, field] of Object.entries(fields)) {
    if (!isEnvelope(field) || compareLwwTimestamps(field.hlc, field.dev, '', floor.hlc, floor.dev, '') <= 0) delete fields[key];
  }
  replaceStoredUnknownFields(db, table, id, fields);
}

export function readUnknownFields(db: SqlExecutor, table: string, id: string): Record<string, DbJson> {
  return readUnknownFieldsForRoundTrip(db, table, id).values;
}

export function readUnknownFieldsForRoundTrip(db: SqlExecutor, table: string, id: string, prune = false): {
  values: Record<string, DbJson>; fieldDeltas: Record<string, UnknownFieldVersion>;
} {
  const values: Record<string, DbJson> = {};
  const fieldDeltas: Record<string, UnknownFieldVersion> = {};
  for (const [key, stored] of Object.entries(readStoredUnknownFields(db, table, id, prune))) {
    values[key] = isEnvelope(stored) ? stored.value : stored;
    if (isEnvelope(stored)) {
      const { value: _value, ...version } = stored;
      fieldDeltas[key] = version;
    }
  }
  return { values, fieldDeltas };
}

export function vaultUnknownFieldsWithVersion(db: SqlExecutor, table: string, id: string,
  incoming: Record<string, VersionedUnknownField>, floorDeletedHlc?: string): void {
  const fields = readStoredUnknownFields(db, table, id, true);
  if (!Object.keys(incoming).length) return;
  let floor = floorDeletedHlc;
  let floorDev = '';
  const meta = latestDeletionFloor(db, table, syncMetadataRecordIds(table, id));
  if (meta && (!floor || compareTimestamps(meta.hlc, floor) >= 0)) {
    floor = meta.hlc;
    floorDev = meta.dev;
  }
  let changed = false;
  for (const [key, field] of Object.entries(incoming)) {
    if (floor && compareLwwTimestamps(field.hlc, floorDeletedHlc ? '' : field.dev, '', floor, floorDeletedHlc ? '' : floorDev, '') <= 0) continue;
    const previous = fields[key];
    if (isEnvelope(previous) && compareLwwTimestamps(field.hlc, field.dev, '', previous.hlc, previous.dev, '') <= 0) continue;
    fields[key] = { ...field };
    changed = true;
  }
  if (changed) replaceStoredUnknownFields(db, table, id, fields);
}

export function vaultUnknownFields(db: SqlExecutor, table: string, id: string, fields: Record<string, DbJson>, changedAt?: string): void {
  const previous = readStoredUnknownFields(db, table, id, true);
  if (Object.keys(fields).length === 0) return;
  // A legacy round-trip cannot mint a newer causal version for an opaque column.
  fields = Object.fromEntries(Object.entries(fields).filter(([key]) => !isEnvelope(previous[key])));
  const deltas = '__sync_field_deltas';
  if (isJsonObject(previous[deltas]) && isJsonObject(fields[deltas])) fields = { ...fields, [deltas]: { ...previous[deltas], ...fields[deltas] } };
  if (Object.keys(fields).length) replaceStoredUnknownFields(db, table, id, { ...previous, ...fields }, changedAt);
}

/** Run after a schema upgrade; remove only fields successfully restored to an existing row. */
export function rehydrateUnknownFieldsIfColumnsExist(db: SqlExecutor, table: string): void {
  if (!tableExists(db, '__sync_unknown_fields')) return;
  const known = new Set(tableColumnNames(db, table));
  const pk = primaryKeyColumns(db, table);
  const ids = new Set(db.all<{ record_id: string }>('SELECT record_id FROM __sync_unknown_fields WHERE table_name=?1', [table])
    .map(row => logicalRecordId(table, row.record_id)));
  for (const id of ids) {
    db.exec('SAVEPOINT sync_rehydrate_unknown_fields');
    try {
      const fields = readStoredUnknownFields(db, table, id, true);
      if (Object.keys(fields).length === 0) { db.exec('RELEASE SAVEPOINT sync_rehydrate_unknown_fields'); continue; }
      const meta = readV5RowMeta(db, table, id);
      const versions = meta ? parseJsonLossless(meta.col_versions_json) : {};
      if (!isJsonObject(versions)) throw new TypeError('列版本不是对象');
      const keyValues = parseRecordKeyValues(table, id, pk);
      const columns = [...known];
      const existing = getSafe(db, `SELECT ${selectWithTypes(columns)} FROM ${quoteIdentifier(table)} WHERE ${buildPrimaryKeyPredicate(pk)}`, keyValues);
      if (!existing) { db.exec('RELEASE SAVEPOINT sync_rehydrate_unknown_fields'); continue; }
      const versioned = Object.values(fields).some(isEnvelope);
      if (!meta && versioned) {
        const local = rowToJson(existing, columns);
        const bootstrap = { hlc: timestampValueToLwwString(local.updated_at ?? local.created_at) ?? '000000000000000-00000',
          dev: typeof local.device_id === 'string' ? local.device_id : '' };
        for (const col of columns) if (!pk.includes(col) && local[col] !== null) versions[col] = { ...bootstrap };
        db.exec(`CREATE TABLE IF NOT EXISTS __sync_row_meta (
          table_name TEXT NOT NULL, record_id TEXT NOT NULL, floor_deleted_hlc TEXT, floor_deleted_dev TEXT,
          col_versions_json TEXT NOT NULL, PRIMARY KEY(table_name,record_id))`);
        writeV5RowMeta(db, table, id, {
          floor_deleted_hlc: null,
          floor_deleted_dev: null,
          col_versions_json: stringifyJsonLossless(versions),
        });
      }
      const restored = Object.keys(fields).filter(key => {
        if (!known.has(key) || pk.includes(key)) return false;
        const field = fields[key];
        if (!isEnvelope(field)) return !meta?.floor_deleted_hlc;
        if (meta?.floor_deleted_hlc && compareLwwTimestamps(field.hlc, field.dev, '', meta.floor_deleted_hlc, meta.floor_deleted_dev ?? '', '') <= 0) return false;
        const local = versions[key];
        return !isJsonObject(local) || typeof local.hlc !== 'string' || typeof local.dev !== 'string'
          || compareLwwTimestamps(field.hlc, field.dev, '', local.hlc, local.dev, '') > 0;
      });
      if (!restored.length) { db.exec('RELEASE SAVEPOINT sync_rehydrate_unknown_fields'); continue; }
      const values = restored.map(key => {
        const field = fields[key]!;
        const value = jsonValueToSqlParam(isEnvelope(field) ? field.value : field);
        if (value === undefined) throw new TypeError(`列无法转换到 SQLite: ${key}`);
        return value;
      });
      const changed = db.run(`UPDATE ${quoteIdentifier(table)} SET ${restored.map((key, i) => `${quoteIdentifier(key)}=?${i + 1}`).join(',')} WHERE ${buildPrimaryKeyPredicate(pk, restored.length + 1)}`,
        [...values, ...keyValues]).changes;
      if (!changed) { db.exec('RELEASE SAVEPOINT sync_rehydrate_unknown_fields'); continue; }
      for (const key of restored) {
        const field = fields[key];
        if (isEnvelope(field)) {
          const { value: _value, ...version } = field;
          versions[key] = version;
        }
        delete fields[key];
      }
      if (meta || versioned) writeV5RowMeta(db, table, id, {
        floor_deleted_hlc: meta?.floor_deleted_hlc ?? null,
        floor_deleted_dev: meta?.floor_deleted_dev ?? null,
        col_versions_json: stringifyJsonLossless(versions),
      });
      replaceStoredUnknownFields(db, table, id, fields);
      db.exec('RELEASE SAVEPOINT sync_rehydrate_unknown_fields');
    } catch (error) {
      db.exec('ROLLBACK TO SAVEPOINT sync_rehydrate_unknown_fields');
      db.exec('RELEASE SAVEPOINT sync_rehydrate_unknown_fields');
      throw error;
    }
  }
}
