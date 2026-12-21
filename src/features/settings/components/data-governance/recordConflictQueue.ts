import { countRecordConflicts, listRecordConflicts, type RecordConflictCounts, type RecordConflictRow } from '@/api/dataGovernance';

export const conflictPageSize = 500;
const maxPageSize = 2000; // list_record_conflicts caps a request at 2,000 groups, not rows.

export function conflictKey(database: string, table: string, record: string) {
  return JSON.stringify([database, table, record]);
}

const rowKey = (row: RecordConflictRow) => conflictKey(row.database_name, row.table_name, row.record_id);

export interface ConflictGroup {
  databaseName: string;
  tableName: string;
  recordId: string;
  locals: RecordConflictRow[];
  clouds: RecordConflictRow[];
}

export function pairKey(pair: ConflictGroup) {
  return conflictKey(pair.databaseName, pair.tableName, pair.recordId);
}

export function conflictIds(pair: ConflictGroup) {
  return [...pair.locals, ...pair.clouds].map(row => row.id);
}

export function sameConflict(left: ConflictGroup, right: ConflictGroup) {
  const sameSide = (a: RecordConflictRow[], b: RecordConflictRow[]) =>
    a.length === b.length && a.every((row, i) => row.id === b[i].id && row.data_json === b[i].data_json);
  return pairKey(left) === pairKey(right) && sameSide(left.locals, right.locals) && sameSide(left.clouds, right.clouds);
}

/** A committed decision retires only the exact rows it covered, even if the re-read fails. */
export function withoutResolved(rows: RecordConflictRow[], resolved: ConflictGroup[]) {
  const retired = new Map(resolved.map(pair => [pairKey(pair), new Set(conflictIds(pair))]));
  return rows.filter(row => !retired.get(rowKey(row))?.has(row.id));
}

// A count read can predate the first list. Never publish fewer conflicts
// to the sync badge than are actually shown, including per-database totals.
function visibleCounts(rows: RecordConflictRow[]): RecordConflictCounts {
  const seen = new Set<string>();
  const perDatabase = new Map<string, { groups: number; rows: number }>();
  for (const row of rows) {
    const key = rowKey(row);
    const count = perDatabase.get(row.database_name) ?? { groups: 0, rows: 0 };
    count.rows++;
    if (!seen.has(key)) count.groups++;
    seen.add(key);
    perDatabase.set(row.database_name, count);
  }
  return { per_database: Object.fromEntries(perDatabase), total_groups: seen.size, total_rows: rows.length };
}

/**
 * Ordinary pagination uses the number of visible tuples as its offset. A
 * refresh re-reads the entire opened range. If rows moved across the page
 * boundary, rebuild from zero instead of mixing two versions of one group.
 */
export async function readConflictWindow(
  limit: number,
  isCurrent: () => boolean,
  append?: { rows: RecordConflictRow[]; total: number },
) {
  // List and count are separate IPC reads. Allow one rebuild if they
  // straddle an update, then keep the old view and offer an explicit retry.
  for (const previous of [append, undefined]) {
    const seen = new Set(previous?.rows.map(rowKey));
    const [first, counts] = await Promise.all([
      listRecordConflicts(previous ? conflictPageSize : Math.min(limit, maxPageSize), seen.size),
      countRecordConflicts(),
    ]);
    if (!isCurrent()) return;
    const total = counts.total_groups ?? 0;
    if (previous && (total !== previous.total || !first.length || first.some(row => seen.has(rowKey(row))))) {
      continue;
    }
    const list = previous ? [...previous.rows, ...first] : [...first];
    for (const row of first) seen.add(rowKey(row));
    if (seen.size > total) return { list, counts: visibleCounts(list), total: seen.size };
    if (previous || seen.size < maxPageSize || seen.size >= Math.min(limit, total)) {
      return { list, counts, total };
    }

    // The native host caps each read. A moving boundary must not truncate
    // the range and make an open draft look like a resolved conflict.
    while (seen.size < Math.min(limit, total)) {
      const more = await listRecordConflicts(Math.min(limit - seen.size, maxPageSize), seen.size);
      if (!isCurrent()) return;
      if (!more.length || more.some(row => seen.has(rowKey(row)))) break;
      for (const row of more) {
        seen.add(rowKey(row));
        list.push(row);
      }
    }
    if (seen.size === Math.min(limit, total)) return { list, counts, total };
  }
  throw new Error('[E_SYNC_CONFLICT_CHANGED]');
}
