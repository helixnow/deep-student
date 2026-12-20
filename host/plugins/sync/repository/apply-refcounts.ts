import type { DatabaseHandle, SqlExecutor, SqlParam } from '../../../platform/storage/api.ts';
import type { EngineChange } from '../src/change-payload.ts';
import { serializeSyncChange } from '../src/change-payload.ts';
import { mergeField, fieldMergeColumnsForTable } from '../src/field-merge.ts';
import { ClockDriftSuspectedError, SyncError } from '../src/errors.ts';
import { syncClassificationRegistry } from '../src/classification.ts';
import { MAX_DRIFT_MS } from '../src/hlc.ts';
import { isJsonFloat, isJsonObject, parseJsonLossless, stringifyJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import { compareLwwTimestamps, lwwDevicePair, lwwTimestampMillis, timestampValueToLwwString } from '../src/lww.ts';
import { recomputeTodoCompletedPomodorosIfRelevant } from './pomodoro-counts.ts';
import { snapshotRecordWithData } from './history.ts';
import { newBatchId, REASON_POLICY_OVERRIDE } from '../src/history.ts';
import { canonicalizeSyncValueForCompare, getRecordData, recordsSemanticallyEqualForSync, SYNC_FIELD_DELTAS_KEY } from './record-data.ts';
import { saveConflictRecord, ensureConflictTable, resolveOne } from './conflict-resolver.ts';
import {
  buildPrimaryKeyPredicate,
  columnDeclaredType,
  ensureTableAllowedAndExists,
  getTableColumns,
  isLocalDerivedSyncColumn,
  jsonValueToAliasKey,
  jsonValueToSqlParam,
  parseRecordKeyValues,
  pluckSafe,
  primaryKeyColumns,
  quoteIdentifier,
  rowToJson,
  selectWithTypes,
  tableColumnNames,
  tableExists,
  tableHasColumn,
} from './sqlite-values.ts';
import {
  type ApplyChangeFailure,
  type ApplyChangesResult,
  type ApplyContext,
  type NoteHistoryHooks,
  beginApplySavepoint,
  databaseError,
  emptyApplyChangesResult,
  getDefaultNoteHistory,
  keyOf,
  message,
  releaseApplySavepoint,
  rollbackAndReleaseApplySavepoint,
  setDefaultNoteHistory,
  suppressEchoChangeLog,
} from './apply-shared.ts';

export function changesAffectRefCounts(db: SqlExecutor, changes: ReadonlyArray<Pick<EngineChange, 'table_name'>>): boolean {
  const seen = new Set<string>();
  for (const change of changes) {
    const table = change.table_name;
    if (seen.has(table)) continue;
    seen.add(table);
    if (table === 'resources' || table === 'blobs') return true;
    for (const column of ['resource_id', 'blob_hash', 'compressed_blob_hash', 'image_blob_hash', 'preview_json', 'images_json',
      'descriptor_json', 'user_answer', 'document_json', 'import_state_json']) {
      if (tableHasColumn(db, table, column)) return true;
    }
  }
  return false;
}

export function changeLogMaxId(db: SqlExecutor): bigint | null {
  if (!tableExists(db, '__change_log')) return null;
  try {
    return pluckSafe<bigint>(db, 'SELECT COALESCE(MAX(id), 0) FROM __change_log') ?? 0n;
  } catch {
    return null;
  }
}

export function userTablesWithColumn(db: SqlExecutor, columnName: string): string[] {
  const tables = db.all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_\\_%' ESCAPE '\\'",
  ).map(row => row.name);
  return tables.filter(table => tableHasColumn(db, table, columnName));
}

/** Search units are rebuilt from their source and can appear while a
 * confirmation is open. They are not another owner of the source body.
 * Their separate image_blob_hash references are still counted below. */
export function resourceOwnerTables(db: SqlExecutor): string[] {
  return userTablesWithColumn(db, 'resource_id').filter(table => table !== 'resources' && table !== 'vfs_index_units');
}

function recomputeResourceRefCounts(db: SqlExecutor): void {
  if (!tableHasColumn(db, 'resources', 'ref_count')) return;
  const subqueries: string[] = [];
  for (const table of resourceOwnerTables(db)) {
    const ident = quoteIdentifier(table);
    const deletedFilter = tableHasColumn(db, table, 'deleted_at') ? ' AND deleted_at IS NULL' : '';
    subqueries.push(`SELECT resource_id AS resource_id FROM ${ident} WHERE resource_id IS NOT NULL${deletedFilter}`);
  }
  try {
    if (subqueries.length === 0) {
      db.run('UPDATE resources SET ref_count = 0 WHERE ref_count IS NOT 0');
      return;
    }
    const refsUnion = subqueries.join(' UNION ALL ');
    db.run(`UPDATE resources
       SET ref_count = rc.cnt
       FROM (
           SELECT resource_id, COUNT(*) AS cnt
           FROM (${refsUnion}) refs
           WHERE refs.resource_id IS NOT NULL
           GROUP BY resource_id
       ) rc
       WHERE resources.id = rc.resource_id
         AND resources.ref_count IS NOT rc.cnt`);
    db.run(`UPDATE resources
       SET ref_count = 0
       WHERE ref_count IS NOT 0
         AND id NOT IN (
             SELECT refs.resource_id FROM (${refsUnion}) refs
             WHERE refs.resource_id IS NOT NULL
         )`);
  } catch (error) {
    databaseError(`重算 resources.ref_count 失败: ${message(error)}`);
  }
}

function blobReferenceQueries(db: SqlExecutor): string[] {
  const subqueries: string[] = [];
  if (tableHasColumn(db, 'files', 'blob_hash')) {
    subqueries.push('SELECT blob_hash AS blob_hash FROM files WHERE blob_hash IS NOT NULL');
  }
  if (tableHasColumn(db, 'files', 'compressed_blob_hash')) {
    // "压缩不划算"路径把 compressed_blob_hash 指向原始 blob_hash 而不额外
    // store_blob(+1)，等值时不得重复计数。
    subqueries.push(`SELECT compressed_blob_hash AS blob_hash FROM files
       WHERE compressed_blob_hash IS NOT NULL
         AND compressed_blob_hash IS NOT blob_hash`);
  }
  if (tableHasColumn(db, 'vfs_index_units', 'image_blob_hash')) {
    subqueries.push(
      'SELECT image_blob_hash AS blob_hash FROM vfs_index_units WHERE image_blob_hash IS NOT NULL',
    );
  }
  // JSON 内嵌 blob 引用必须参与重算，否则仅存在于 JSON 的图片会被清零并
  // 被启动清扫物理删除。json_valid 守卫让非法 JSON 行按无引用处理。
  for (const table of ['files', 'exam_sheets']) {
    if (!tableHasColumn(db, table, 'preview_json')) continue;
    // TS writes camelCase. Older snapshots can have snake_case or a serde
    // field-order sequence. Count one reference per distinct image on each
    // page, including when compression reuses the original image.
    const doc = 'CASE WHEN json_valid(owner.preview_json) THEN owner.preview_json END';
    const ownerKey = tableHasColumn(db, table, 'id') ? 'id' : 'rowid';
    subqueries.push(`SELECT lower(ref.value) AS blob_hash
       FROM ${quoteIdentifier(table)} AS owner,
            json_each(${doc}, CASE json_type(${doc}) WHEN 'array' THEN '$[0]' ELSE '$.pages' END) AS page,
            json_each(CASE WHEN page.type IN ('object', 'array') THEN page.value END) AS ref
       WHERE ref.type = 'text' AND ref.value <> ''
         AND (ref.key IN ('blobHash','blob_hash','compressedBlobHash','compressed_blob_hash')
              OR (page.type = 'array' AND ref.key IN (1, 5)))
       GROUP BY owner.${ownerKey}, page.key, lower(ref.value)`);
  }
  if (tableHasColumn(db, 'questions', 'images_json')) {
    subqueries.push(`SELECT ref.value AS blob_hash
       FROM questions, json_tree(CASE WHEN json_valid(images_json) THEN images_json END) AS ref
       WHERE ref.key = 'hash' AND ref.type = 'text' AND ref.value <> ''`);
  }
  // Each attempt is an independent reference. Replacing today's answer must
  // not make an earlier submission or review image eligible for cleanup.
  for (const table of ['questions', 'answer_submissions', 'review_history']) {
    if (!tableHasColumn(db, table, 'user_answer')) continue;
    const answer = 'CASE WHEN json_valid(user_answer) THEN user_answer END';
    subqueries.push(`SELECT lower(ref.value) AS blob_hash
       FROM ${quoteIdentifier(table)}, json_tree(${answer}, '$.images') AS ref
       WHERE json_extract(${answer}, '$.type') = 'image_answer'
         AND ref.key = 'hash' AND ref.type = 'text' AND ref.value <> ''`);
  }
  if (tableHasColumn(db, 'qbank_materials', 'images_json')) {
    subqueries.push(`SELECT ref.value AS blob_hash
       FROM qbank_materials, json_tree(qbank_materials.images_json) AS ref
       WHERE qbank_materials.images_json IS NOT NULL
         AND json_valid(qbank_materials.images_json)
         AND ref.key = 'hash' AND ref.type = 'text'
         AND ref.value IS NOT NULL AND ref.value <> ''`);
  }
  if (tableHasColumn(db, 'qbank_sources', 'descriptor_json')) {
    subqueries.push(`SELECT ref.value AS blob_hash
       FROM qbank_sources, json_tree(qbank_sources.descriptor_json) AS ref
       WHERE qbank_sources.descriptor_json IS NOT NULL
         AND json_valid(qbank_sources.descriptor_json)
         AND ref.key = 'blob_hash' AND ref.type = 'text'
         AND ref.value IS NOT NULL AND ref.value <> ''`);
  }
  if (tableHasColumn(db, 'qbank_import_jobs', 'document_json')) {
    subqueries.push(`SELECT ref.value AS blob_hash
       FROM qbank_import_jobs, json_tree(qbank_import_jobs.document_json) AS ref
       WHERE qbank_import_jobs.status IN ('ready', 'needs_review', 'partial')
         AND json_valid(qbank_import_jobs.document_json)
         AND ref.key = 'hash' AND ref.type = 'text'
         AND ref.value IS NOT NULL AND ref.value <> ''`);
    subqueries.push(`SELECT ref.value AS blob_hash
       FROM qbank_import_jobs, json_tree(qbank_import_jobs.metadata_json) AS ref
       WHERE qbank_import_jobs.status IN ('ready', 'needs_review', 'partial')
         AND json_valid(qbank_import_jobs.metadata_json)
         AND ref.key IN ('blob_hash', 'content_hash') AND ref.type = 'text'
         AND ref.value IS NOT NULL AND ref.value <> ''`);
  }
  if (tableHasColumn(db, 'exam_sheets', 'import_state_json')) {
    subqueries.push(`SELECT ref.value AS blob_hash
       FROM exam_sheets, json_tree(exam_sheets.import_state_json) AS ref
       WHERE exam_sheets.import_state_json IS NOT NULL
         AND json_valid(exam_sheets.import_state_json)
         AND ref.key IN ('blob_hash', 'hash') AND ref.type = 'text' AND ref.value <> ''`);
  }
  for (const table of ['qbank_papers', 'qbank_practice_drafts', 'qbank_practice_attempts']) {
    if (!tableHasColumn(db, table, 'document_json')) continue;
    const ident = quoteIdentifier(table);
    const doc = 'CASE WHEN json_valid(document_json) THEN document_json END';
    subqueries.push(`SELECT ref.value AS blob_hash FROM ${ident}, json_tree(${doc}) ref
       WHERE ref.key IN ('hash','blob_hash','blobHash') AND ref.type='text' AND ref.value<>''`);
    const answer = "CASE WHEN a.type='text' AND json_valid(a.value) THEN a.value END";
    subqueries.push(`SELECT lower(ref.value) AS blob_hash FROM ${ident},json_each(${doc},'$.answers') a,
       json_tree(${answer}, '$.images') ref
       WHERE COALESCE(json_extract(${answer}, '$.type'), 'image_answer') = 'image_answer'
         AND json_type(${answer}, '$.images') = 'array'
         AND ref.key='hash' AND ref.type='text' AND ref.value<>''`);
  }
  return subqueries;
}

/** Check the actual owners, including historical answers. A sender's
 * ref_count describes only that sender, and may predate the other writes in
 * this transaction. This also works when the catalog row is already gone. */
export function liveBlobReferences(db: SqlExecutor, hashes: readonly string[]): Set<string> {
  const live = new Set<string>();
  if (hashes.length === 0) return live;
  const sources = blobReferenceQueries(db);
  if (!sources.length) return live;
  for (const row of db.iterate<{ blob_hash: string }>(
    `SELECT DISTINCT blob_hash FROM (${sources.join(' UNION ALL ')})
       WHERE blob_hash IN (SELECT value FROM json_each(?1))`, [JSON.stringify(hashes)],
  )) {
    live.add(row.blob_hash);
  }
  return live;
}

/** orderedChangesForApply places all blob owners before blob deletions.
 * Inspect the applied rows once, at the point the first blob is released. */
export function withBlobDeleteGuard(
  db: SqlExecutor, changes: readonly EngineChange[], context: ApplyContext,
): ApplyContext {
  const hashes = changes.filter(c => c.table_name === 'blobs' && c.operation === 'Delete').map(c => c.record_id);
  if (!hashes.length) return context;
  let live: Set<string> | undefined;
  return { ...context, blobInUse: hash => (live ??= liveBlobReferences(db, hashes)).has(hash) };
}

export function recomputeBlobRefCounts(db: SqlExecutor): void {
  if (!tableHasColumn(db, 'blobs', 'ref_count')) return;
  const subqueries = blobReferenceQueries(db);
  try {
    if (subqueries.length === 0) {
      db.run('UPDATE blobs SET ref_count = 0 WHERE ref_count IS NOT 0');
      return;
    }
    const refsUnion = subqueries.join(' UNION ALL ');
    db.run(`UPDATE blobs
       SET ref_count = rc.cnt
       FROM (
           SELECT blob_hash, COUNT(*) AS cnt
           FROM (${refsUnion}) refs
           WHERE refs.blob_hash IS NOT NULL
           GROUP BY blob_hash
       ) rc
       WHERE blobs.hash = rc.blob_hash
         AND blobs.ref_count IS NOT rc.cnt`);
    db.run(`UPDATE blobs
       SET ref_count = 0
       WHERE ref_count IS NOT 0
         AND hash NOT IN (
             SELECT refs.blob_hash FROM (${refsUnion}) refs
             WHERE refs.blob_hash IS NOT NULL
         )`);
  } catch (error) {
    databaseError(`重算 blobs.ref_count 失败: ${message(error)}`);
  }
}

export function recomputeDerivedRefCountsIfRelevant(db: SqlExecutor, changes: ReadonlyArray<Pick<EngineChange, 'table_name'>>): void {
  if (!changesAffectRefCounts(db, changes)) return;
  const preLogMax = changeLogMaxId(db);
  recomputeResourceRefCounts(db);
  recomputeBlobRefCounts(db);
  if (preLogMax !== null) {
    try {
      db.run(
        `UPDATE __change_log SET sync_version = ?1
         WHERE id > ?2 AND sync_version = 0 AND table_name IN ('resources', 'blobs')`,
        [Math.floor(Date.now() / 1000), preLogMax],
      );
    } catch { // boundary-allow empty-catch: Rust recompute_derived_ref_counts 对回声抑制 UPDATE 用 `let _ = conn.execute(...)`。
    }
  }
}
