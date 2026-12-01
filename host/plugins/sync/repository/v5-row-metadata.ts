import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { isJsonObject, parseJsonLossless, stringifyJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import { compareLwwTimestamps } from '../src/lww.ts';
import { syncMetadataRecordIds, tableExists } from './sqlite-values.ts';
import type { UnknownFieldVersion } from './unknown-fields.ts';

type ColVersions = Record<string, UnknownFieldVersion>;

function compareVersion(a: UnknownFieldVersion, b: UnknownFieldVersion): number {
  return compareLwwTimestamps(a.hlc, a.dev, '', b.hlc, b.dev, '');
}

export function parseVersions(text: string): ColVersions {
  const raw = parseJsonLossless(text);
  if (!isJsonObject(raw)) throw new TypeError('列版本不是对象');
  const result: ColVersions = {};
  for (const [col, value] of Object.entries(raw)) {
    if (!isJsonObject(value) || typeof value.hlc !== 'string' || typeof value.dev !== 'string') throw new TypeError(`无效列版本: ${col}`);
    result[col] = { hlc: value.hlc, dev: value.dev };
    if (typeof value.seq === 'number' || typeof value.seq === 'bigint') result[col]!.seq = value.seq;
  }
  return result;
}

export interface V5RowMetaRow {
  col_versions_json: string;
  floor_deleted_hlc: string | null;
  floor_deleted_dev: string | null;
}

export function readV5RowMeta(db: SqlExecutor, table: string, id: string): V5RowMetaRow | undefined {
  if (!tableExists(db, '__sync_row_meta')) return undefined;
  const ids = syncMetadataRecordIds(table, id);
  const rows = db.all<V5RowMetaRow>(
    'SELECT floor_deleted_hlc, floor_deleted_dev, col_versions_json FROM __sync_row_meta'
      + ' WHERE table_name=? AND record_id IN (' + ids.map(() => '?').join(',') + ')',
    [table, ...ids],
  );
  if (rows.length <= 1) return rows[0];
  const versions: ColVersions = {};
  let floor: UnknownFieldVersion | undefined;
  for (const row of rows) {
    if (row.floor_deleted_hlc) {
      const candidate = { hlc: row.floor_deleted_hlc, dev: row.floor_deleted_dev ?? '' };
      if (!floor || compareVersion(candidate, floor) > 0) floor = candidate;
    }
    for (const [col, version] of Object.entries(parseVersions(row.col_versions_json))) {
      if (!versions[col] || compareVersion(version, versions[col]!) > 0) versions[col] = version;
    }
  }
  for (const [col, version] of Object.entries(versions)) {
    if (floor && compareVersion(version, floor) <= 0) delete versions[col];
  }
  return {
    col_versions_json: stringifyJsonLossless(versions as unknown as DbJson),
    floor_deleted_hlc: floor?.hlc ?? null,
    floor_deleted_dev: floor?.dev ?? null,
  };
}

export function writeV5RowMeta(db: SqlExecutor, table: string, id: string, row: V5RowMetaRow): void {
  const [canonical, ...aliases] = syncMetadataRecordIds(table, id);
  db.run(`INSERT INTO __sync_row_meta(table_name,record_id,floor_deleted_hlc,floor_deleted_dev,col_versions_json)
    VALUES(?,?,?,?,?) ON CONFLICT(table_name,record_id) DO UPDATE SET floor_deleted_hlc=excluded.floor_deleted_hlc,
    floor_deleted_dev=excluded.floor_deleted_dev,col_versions_json=excluded.col_versions_json`,
  [table, canonical!, row.floor_deleted_hlc, row.floor_deleted_dev, row.col_versions_json]);
  if (aliases.length) db.run('DELETE FROM __sync_row_meta WHERE table_name=? AND record_id IN ('
    + aliases.map(() => '?').join(',') + ')', [table, ...aliases]);
}
