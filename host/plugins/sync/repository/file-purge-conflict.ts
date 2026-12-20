import type { DatabaseHandle, SqlExecutor } from '../../../platform/storage/api.ts';
import { dbJsonEquals, isJsonObject, parseJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import type { EngineChange } from '../src/change-payload.ts';
import { SyncError } from '../src/errors.ts';
import { MAX_DRIFT_MS } from '../src/hlc.ts';
import { lwwTimestampMillis } from '../src/lww.ts';
import { prepareDownloadAliases, prepareIndependentFileSplit, projectDownloadFiles, resolveAlias, type IdAliasMap } from './apply-id-aliases.ts';
import { applySingleChange, comparePublishedVersions } from './apply-record.ts';
import { changeLogMaxId, recomputeDerivedRefCountsIfRelevant } from './apply-refcounts.ts';
import { databaseError, keyOf } from './apply-shared.ts';
import { computeResolvedClock, insertClonedTableRow } from './conflict-copy.ts';
import { saveConflictRecord } from './conflict-resolver.ts';
import { markConflictResolved, unresolvedSnapshots } from './conflicts.ts';
import { getRecordData, recordsSemanticallyEqualForSync } from './record-data.ts';
import { scopedResourceHash } from './resource-hash.ts';
import { tableExists } from './sqlite-values.ts';
import { isRecordHeldByV5HeadCommit } from './v5-head-commit.ts';

type Pending = NonNullable<NonNullable<ReturnType<typeof prepareIndependentFileSplit>>['pendingPurge']>;
type Parents = ReadonlyMap<EngineChange, EngineChange | null>;

export const isFilePurge = (row: EngineChange) => row.table_name === 'files' && row.database_name === 'vfs'
  && row.operation === 'Delete' && row.hard_delete === true && row.data === null;

/** The change log keeps only the file ID, never the pre-edit bookmarks.
 * Only a permanent removal of one of two merged owners can require this
 * additional read. The normal single-owner path never scans old shards. */
export function filePurgeHistoryIndex(db: SqlExecutor, changes: readonly EngineChange[]) {
  if (!tableExists(db, '__sync_id_aliases') || !tableExists(db, '__change_log')) return;
  const needed = new Set<string>();
  const purges = new Map<string, EngineChange>();
  for (const row of changes) {
    if (!isFilePurge(row) || !row.source_device_id || !row.source_seq) continue;
    const pair = db.get<{ remote_id: string; canonical_id: string }>(`SELECT a.remote_id,a.canonical_id
      FROM __sync_id_aliases a JOIN __change_log l ON l.table_name='files' AND l.record_id=a.canonical_id
      WHERE a.table_name='files' AND ?1 IN (a.remote_id,a.canonical_id)
        AND l.sync_version=0 AND l.operation='UPDATE'`, [row.record_id]);
    if (!pair) continue;
    needed.add(pair.remote_id === row.record_id ? pair.canonical_id : pair.remote_id);
    // Two authors may both purge their original. There is only one offline
    // edit. Present it once, at its visible location, in either arrival order.
    if (!purges.has(pair.canonical_id) || row.record_id === pair.canonical_id) purges.set(pair.canonical_id, row);
  }
  if (!needed.size) return;
  const files = new Map<string, EngineChange>();
  function observe(row: EngineChange) {
    if (row.table_name !== 'files' || row.database_name !== 'vfs' || !needed.has(row.record_id)) return;
    const previous = files.get(row.record_id);
    const order = previous ? comparePublishedVersions(row, previous) : 1;
    if (previous && !order && !recordsSemanticallyEqualForSync(row.data, previous.data)) return unsafe();
    if (order > 0) files.set(row.record_id, row);
  }
  return { observe, files, purges };
}

function unsafe(): never {
  return databaseError('无法确认被删除的文件、资源和目录的归属或它们已经变化，请刷新后再处理。');
}

function waitForDecision(): never {
  throw new SyncError('[E_SYNC_FILE_PURGE_DECISION_REQUIRED] 这份资料还有未处理的删除冲突。请在同步冲突中选择保留本地副本或采用云端删除，再重试当前操作。');
}

function touchesPair(row: EngineChange, files: readonly string[], resources: readonly string[], placements: readonly string[]) {
  if ((row.database_name ?? 'vfs') !== 'vfs') return false;
  if (row.table_name === 'files') return files.includes(row.record_id);
  if (row.table_name === 'resources') return resources.includes(row.record_id);
  if (row.table_name !== 'folder_items' && row.table_name !== 'vfs_space_mounts') return false;
  return placements.includes(row.record_id) || (isJsonObject(row.data) && typeof row.data.item_id === 'string'
    && files.includes(row.data.item_id) && ['file','textbook','image'].includes(String(row.data.item_type)));
}

/** Updating either owner before the decision can supersede the stored
 * deletion or publish the offline edits under the other owner's ID.
 * This also applies to local transfers, quarantine and snapshot rollback. */
export function checkPendingFilePurges(db: SqlExecutor, changes: readonly EngineChange[], aliases?: IdAliasMap) {
  if (!changes.some(row => (row.database_name ?? 'vfs') === 'vfs'
      && ['files', 'resources', 'folder_items', 'vfs_space_mounts'].includes(row.table_name))
    || !tableExists(db, '__sync_conflicts')) return;
  const rows = db.all<{ data_json: string }>(`SELECT data_json FROM __sync_conflicts
    WHERE table_name='files' AND side='local' AND resolved_at IS NULL
      AND json_type(CASE WHEN json_valid(data_json) THEN data_json END, '$.__sync_file_purge')='object'`);
  for (const row of rows) {
    const snapshot = parseJsonLossless(row.data_json);
    const marker = isJsonObject(snapshot) && snapshot.__sync_file_purge;
    if (!marker || !isJsonObject(marker)) continue;
    const active = marker.retained_file;
    if (!isJsonObject(active) || typeof active.resource_id !== 'string' || typeof marker.resource_id !== 'string'
      || typeof marker.remote_id !== 'string' || typeof marker.canonical_id !== 'string' || typeof marker.placement_id !== 'string') return unsafe();
    const ids = [marker.remote_id, marker.canonical_id];
    const resources = [marker.resource_id, active.resource_id];
    const locations = [marker.placement_id, 'mnt_sync_' + marker.placement_id];
    if (changes.some(change => touchesPair(change, ids, resources, locations)
      || (aliases && change.table_name === 'files' && ids.includes(resolveAlias(aliases, 'files', change.record_id))))) {
      waitForDecision();
    }
  }
}

/** The additional update can also be part of the first download containing
 * the purge. Make the decision available before stopping that download.
 * No business rows or cursors are written here. */
export function stageOverlappingFilePurge(
  db: DatabaseHandle, changes: readonly EngineChange[], history: NonNullable<ReturnType<typeof filePurgeHistoryIndex>>, deviceId: string,
) {
  if (!changes.some(row => row.database_name === 'vfs' && (row.operation !== 'Delete'
    ? ['files', 'resources', 'folder_items', 'vfs_space_mounts'].includes(row.table_name)
    : isFilePurge(row) && history.files.has(row.record_id)))) return;
  const deletes = changes.filter(row => row.database_name === 'vfs' && row.operation === 'Delete'
    && (row.table_name === 'folder_items' || row.table_name === 'resources' || row.table_name === 'files'));
  const staged = db.transaction(tx => {
    const { purgeParents, aliases } = prepareDownloadAliases(tx, deletes);
    // A third import from a legacy client may lack the owner field needed
    // to separate it. Only a colliding key left after projection can still
    // merge into this pending pair.
    const incoming = projectDownloadFiles(tx, changes.filter(change => change.database_name === 'vfs'));
    let pending = false;
    for (const row of history.purges.values()) {
      const pair = prepareIndependentFileSplit(tx, row, aliases, undefined, 'defer')?.pendingPurge;
      if (!pair) continue;
      const affected = incoming.some(change => change !== row && purgeParents.get(change) !== row
        && (touchesPair(change, [pair.canonical, pair.alias], [pair.resource, pair.target], [pair.link.id])
          || (change.table_name === 'files' && isJsonObject(change.data) && change.data.sha256 === pair.local.sha256)));
      if (!affected) continue;
      deferFilePurge(tx, row, purgeParents, pair, deviceId, history.files);
      pending = true;
    }
    return pending;
  }, { behavior: 'immediate' });
  if (staged) waitForDecision();
}

/** A merged local file cannot be published while its original ID or its
 * resource owner is being purged. Only a complete, unambiguous deletion
 * from one writer can be decided as a single user-visible conflict. */
function describePurge(db: SqlExecutor, row: EngineChange, parents: Parents, pair: Pending, retainedFile: DbJson | undefined) {
  const { alias, canonical, local, target, resource, link } = pair;
  const children = [...parents].filter(([, parent]) => parent === row).map(([child]) => child);
  const placement = children.find(child => child.table_name === 'folder_items');
  const owner = children.find(child => child.table_name === 'resources');
  const location = row.record_id === alias ? link : db.get<{ id: string; item_type: string; folder_id: string | null }>(
    'SELECT id,item_type,folder_id FROM folder_items WHERE item_id=? AND deleted_at IS NULL', [canonical]);
  if (!isJsonObject(retainedFile) || retainedFile.id !== (row.record_id === alias ? canonical : alias)
    || retainedFile.resource_id !== resource || retainedFile.sha256 !== local.sha256 || retainedFile.blob_hash !== local.sha256
    || retainedFile.status !== 'active' || retainedFile.deleted_at !== null || Object.hasOwn(retainedFile, '__sync_file_purge')
    || ['file_name', 'last_page', 'bookmarks_json', 'tags_json', 'is_favorite'].some(key =>
      Object.hasOwn(local, key) && !Object.hasOwn(retainedFile, key))
    || children.length !== 2 || !placement || !owner || !location || location.id !== placement.record_id
    || !['file', 'image', 'textbook'].includes(location.item_type) || owner.record_id !== target
    || !row.source_device_id || !row.source_seq || typeof local.sha256 !== 'string' || local.id !== canonical
    || Object.hasOwn(local, '__sync_file_purge') || (location.folder_id !== null
      && !db.pluck('SELECT 1 FROM folders WHERE id=? AND deleted_at IS NULL', [location.folder_id]))) return unsafe();
  for (const change of [row, ...children]) {
    const time = lwwTimestampMillis(change.changed_at);
    if (change.operation !== 'Delete' || change.hard_delete !== true || change.data !== null
      || change.source_device_id !== row.source_device_id || String(change.source_seq) !== String(row.source_seq)
      || time === null || Number(time) > Date.now() + MAX_DRIFT_MS || isRecordHeldByV5HeadCommit(db, change)) return unsafe();
  }
  const removed = getRecordData(db, 'resources', target, 'id');
  const retained = getRecordData(db, 'resources', resource, 'id');
  if (!isJsonObject(removed) || !isJsonObject(retained)
    || removed.type !== 'file' || retained.type !== 'file' || removed.data !== retained.data
    || removed.metadata_json !== retained.metadata_json || removed.external_hash !== retained.external_hash
    || removed.storage_mode !== retained.storage_mode || removed.ocr_text !== retained.ocr_text
    || !((removed.hash === local.sha256 && retained.hash === scopedResourceHash(resource, local.sha256))
      || (retained.hash === local.sha256 && removed.hash === scopedResourceHash(target, local.sha256)))
    || db.pluck(`SELECT 1 FROM __change_log WHERE sync_version=0 AND (
       (table_name='files' AND (record_id=?1 OR (record_id=?2 AND operation<>'UPDATE')))
       OR (table_name='resources' AND record_id IN (?3,?4))
       OR (table_name='folder_items' AND record_id=?5))`, [alias, canonical, target, resource, location.id])
    || db.pluck(`SELECT 1 FROM __sync_conflicts WHERE resolved_at IS NULL AND (
       (table_name='resources' AND record_id IN (?,?)) OR (table_name='folder_items' AND record_id=?)
       OR (table_name='files' AND record_id=?))`, [target, resource, location.id, row.record_id === alias ? canonical : alias])) return unsafe();
  const evidence = {
    canonical_id: canonical, remote_id: alias, removed_id: row.record_id,
    resource_id: target, placement_id: location.id, folder_id: location.folder_id, item_type: location.item_type,
    source_device_id: row.source_device_id, source_seq: String(row.source_seq), changed_at: row.changed_at,
    resource_changed_at: owner.changed_at, placement_changed_at: placement.changed_at,
    resource_updated_at: removed.updated_at ?? null, retained_updated_at: retained.updated_at ?? null,
    retained_file: retainedFile,
  };
  return { evidence, children, removed, snapshot: { ...local, __sync_file_purge: evidence } };
}

export function deferFilePurge(
  db: SqlExecutor, row: EngineChange, parents: Parents, pair: Pending, localDeviceId: string,
  files?: ReadonlyMap<string, EngineChange>, onDeferred?: (key: string) => void,
) {
  const previous = files?.get(row.record_id === pair.alias ? pair.canonical : pair.alias);
  if (!previous || previous.operation === 'Delete' || !previous.source_device_id || !previous.source_seq) return unsafe();
  const { children, snapshot } = describePurge(db, row, parents, pair, previous.data);
  const identity = { table_name: 'files', record_id: row.record_id,
    winning_device_id: localDeviceId, losing_device_id: row.source_device_id };
  saveConflictRecord(db, { ...identity, side: 'Local', data: snapshot });
  saveConflictRecord(db, { ...identity, side: 'Cloud', data: null });
  for (const id of [pair.canonical, pair.alias]) onDeferred?.(keyOf('files', id));
  for (const id of [pair.resource, pair.target]) onDeferred?.(keyOf('resources', id));
  for (const child of children) onDeferred?.(keyOf(child.table_name, child.record_id));
  return children;
}

/** Rebuild only the three original tombstones. The side data is never
 * passed to the row writer, and all IDs are rechecked against live owners. */
function deletionRows(recordId: string, marker: Record<string, DbJson>): EngineChange[] {
  if (marker.removed_id !== recordId || typeof marker.changed_at !== 'string' || typeof marker.source_device_id !== 'string'
    || typeof marker.source_seq !== 'string' || !/^[1-9][0-9]*$/u.test(marker.source_seq)
    || typeof marker.placement_id !== 'string' || typeof marker.resource_id !== 'string'
    || typeof marker.placement_changed_at !== 'string' || typeof marker.resource_changed_at !== 'string') return unsafe();
  const file: EngineChange = { database_name: 'vfs', table_name: 'files', record_id: recordId, source_device_id: marker.source_device_id,
    source_seq: BigInt(marker.source_seq), operation: 'Delete', hard_delete: true, data: null, changed_at: marker.changed_at };
  return [file, { ...file, table_name: 'folder_items', record_id: marker.placement_id, changed_at: marker.placement_changed_at },
    { ...file, table_name: 'resources', record_id: marker.resource_id, changed_at: marker.resource_changed_at }];
}

function keepEditedCopy(
  tx: SqlExecutor, local: Record<string, DbJson>, details: ReturnType<typeof describePurge>, label: string, now: string, epochMs: number,
) {
  const token = globalThis.crypto.randomUUID();
  const id = 'file_' + token, resource = 'res_' + globalThis.crypto.randomUUID();
  const sha256 = local.blob_hash + '_copy_' + id;
  const name = typeof local.file_name === 'string' ? local.file_name : '';
  const dot = name.lastIndexOf('.');
  const tag = ' (' + label + ' ' + new Date(epochMs).toISOString().slice(0, 10) + ' ' + token.slice(0, 4) + ')';
  const file_name = dot > 0 ? name.slice(0, dot) + tag + name.slice(dot) : name + tag;
  insertClonedTableRow(tx, 'resources', { ...details.removed, source_id: id, hash: sha256 }, 'id', resource, now, epochMs);
  insertClonedTableRow(tx, 'files', { ...local, sha256, resource_id: resource, file_name }, 'id', id, now, epochMs);
  insertClonedTableRow(tx, 'folder_items', {
    item_id: id, item_type: details.evidence.item_type, folder_id: details.evidence.folder_id,
  }, 'id', 'fi_' + globalThis.crypto.randomUUID(), now, epochMs);
}

export function resolveFilePurge(
  db: DatabaseHandle, recordId: string, resolution: string, expected: readonly bigint[], copyLabel: string,
): void {
  if (resolution !== 'keep_cloud' && resolution !== 'keep_local') databaseError('请确认采用删除或保留本地副本。');
  const refreshed = db.transaction(tx => {
    const actual = unresolvedSnapshots(tx, 'files', recordId).reverse();
    const local = actual.find(row => row.side === 'local');
    const cloud = actual.find(row => row.side === 'cloud');
    if (!local || !cloud || actual.length !== 2 || expected.length !== 2 || actual.some((row, index) => row.id !== expected[index])
      || cloud.data_json !== 'null') return unsafe();
    const snapshot = parseJsonLossless(local.data_json);
    if (!isJsonObject(snapshot) || !isJsonObject(snapshot.__sync_file_purge)) return unsafe();
    const rows = deletionRows(recordId, snapshot.__sync_file_purge);
    const file = rows[0]!;
    const { aliases, purgeParents } = prepareDownloadAliases(tx, rows);
    const split = prepareIndependentFileSplit(tx, file, aliases, undefined, 'resolve');
    if (!split?.pendingPurge) return unsafe();
    const details = describePurge(tx, file, purgeParents, split.pendingPurge, snapshot.__sync_file_purge.retained_file);
    if (!dbJsonEquals(details.evidence, snapshot.__sync_file_purge)
      || file.source_device_id !== local.losing_device_id || file.source_device_id !== cloud.losing_device_id) return unsafe();
    const { now, epochMs } = computeResolvedClock(tx, 'files', recordId, [snapshot, split.pendingPurge.local]);
    if (!dbJsonEquals(details.snapshot, snapshot)) {
      // Reading can continue while the dialog is open. Refuse the stale
      // decision but commit an updated local side so refresh is actionable.
      if (snapshot.id !== split.pendingPurge.canonical || snapshot.sha256 !== split.pendingPurge.local.sha256
        || snapshot.resource_id !== split.pendingPurge.local.resource_id || snapshot.blob_hash !== split.pendingPurge.local.blob_hash
        || !saveConflictRecord(tx, { table_name: 'files', record_id: recordId, side: 'Local', data: details.snapshot,
          winning_device_id: local.winning_device_id, losing_device_id: local.losing_device_id })
        || markConflictResolved(tx, local.id, 'files', recordId, now, 'superseded') !== 1) return unsafe();
      return true;
    }
    const before = changeLogMaxId(tx);
    if (before === null) return unsafe();
    for (const row of rows) {
      if (!applySingleChange(tx, row, 'id', true, false, { deviceId: '' })) return unsafe();
      if (row === file) split.finish(details.evidence.retained_file);
    }
    // The accepted remote deletion and its local alias repair must never
    // become new outgoing edits. Only the explicitly requested copy can.
    tx.run(`UPDATE __change_log SET sync_version=? WHERE sync_version=0 AND
      (id>? OR (table_name='files' AND record_id=?))`, [Math.floor(epochMs / 1000), before, split.pendingPurge.canonical]);
    if (resolution === 'keep_local') keepEditedCopy(tx, split.pendingPurge.local, details, copyLabel, now, epochMs);
    recomputeDerivedRefCountsIfRelevant(tx, rows);
    for (const { id } of actual) {
      if (markConflictResolved(tx, id, 'files', recordId, now, resolution) !== 1) return unsafe();
    }
    return false;
  }, { behavior: 'immediate' });
  if (refreshed) databaseError('[E_SYNC_CONFLICT_CHANGED] 冲突已在后台变化，旧决策未执行，请刷新后重新确认。');
}
