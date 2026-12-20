import { toRfc3339Opts } from '../../../platform/time/index.ts';
import type { SqlExecutor, SqlParam } from '../../../platform/storage/api.ts';
import { dbJsonEquals, isJsonObject, parseJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import { applySingleChange, getDefaultNoteHistory } from './apply.ts';
import { suppressDownloadedEcho } from './apply-record.ts';
import { parseSyncChange } from '../src/change-payload.ts';
import { clearMatchingQuarantine, isTransientApplyError, PENDING_NOTE_HISTORY, quarantineChange, syncPayloadHash } from './apply-quarantine.ts';
import { beginApplySavepoint, releaseApplySavepoint, rollbackAndReleaseApplySavepoint } from './apply-shared.ts';
import { lwwTimestampMillis, timestampValueToLwwString } from '../src/lww.ts';
import { availableNoteResourceHash } from './resource-hash.ts';
import { changeLogMaxId, recomputeDerivedRefCountsIfRelevant, resourceOwnerTables } from './apply-refcounts.ts';
import {
  bumpUpdatedAtAndLog,
  computeResolvedClock,
  encodeResourceDataPreservingShape,
  ensurePendingChangeLog,
  extractNoteContentFromResource,
  isNoteSelfReference,
  stripVirtualNoteContent,
  timestampForColumn,
} from './conflict-copy.ts';
import { latestConflictSideData, listUnresolvedConflictIds, markConflictResolved, unresolvedSnapshots } from './conflicts.ts';
import { canonicalizeSyncValueForCompare, getRecordData, recordsSemanticallyEqualForSync } from './record-data.ts';
import { isLocalDerivedSyncColumn, quoteIdentifier, tableExists, tableHasColumn, tableInfo } from './sqlite-values.ts';

const PAIRED_NOTE_METADATA_FIELDS = ['title', 'deleted_at', 'folder_id', 'tags', 'props'] as const;

export function selectKeepLocalSnapshot(
  tableName: string,
  live: DbJson | null,
  local: DbJson | null,
  cloud: DbJson | null,
  db: SqlExecutor,
  recordId: string,
): DbJson | null {
  const restorable = (field: string) => {
    if (tableName === 'notes') return field !== 'updated_at';
    return tableName !== 'resources'
      || (field !== 'ref_count' && field !== 'updated_at' && !isLocalDerivedSyncColumn(tableName, field));
  };
  if (tableName === 'notes' && cloud === null && isJsonObject(local)) {
    if (live === null) return local;
    if (isJsonObject(live) && live.deleted_at != null && tableExists(db, '__sync_delete_versions')) {
      const deletion = db.pluck<string>(
        "SELECT changed_at FROM __sync_delete_versions WHERE table_name = 'notes' AND record_id = ?1",
        [recordId],
      );
      const deletedAt = timestampValueToLwwString(live.deleted_at);
      const deletionMillis = deletion === undefined ? null : lwwTimestampMillis(deletion);
      // A sync Delete only writes deleted_at. Local trash operations also advance updated_at.
      if (deletionMillis !== null && deletedAt !== null && lwwTimestampMillis(deletedAt) === deletionMillis
        && dbJsonEquals({ ...live, deleted_at: local.deleted_at ?? null }, local)) return local;
    }
    return live;
  }
  if (tableName === 'notes' || tableName === 'resources') {
    if (isJsonObject(live) && isJsonObject(local) && isJsonObject(cloud)) {
      const selected = { ...live };
      for (const [field, value] of Object.entries(local)) {
        if (restorable(field) && Object.hasOwn(cloud, field) && dbJsonEquals(live[field], cloud[field])) {
          selected[field] = value;
        }
      }
      return selected;
    }
  }
  const comparable = (row: DbJson | null) => isJsonObject(row)
    ? Object.fromEntries(Object.entries(row).filter(([field]) => restorable(field)))
    : row;
  return dbJsonEquals(comparable(live), comparable(cloud)) ? local : live;
}

export function resourceHasOtherOwners(tx: SqlExecutor, resourceId: string, noteId: string): boolean {
  if (tableHasColumn(tx, 'resources', 'ref_count')
    && tx.pluck('SELECT ref_count > 1 FROM resources WHERE id = ?1', [resourceId])) return true;
  return resourceOwnerTables(tx).some(table => {
    // A resolved self-link follows its note when the body changes. It is not
    // a second owner. Keep protecting independent or still-disputed links.
    if (table === 'note_learning_relations' && tableHasColumn(tx, table, 'note_id')
        && tableHasColumn(tx, table, 'locator_json') && tableHasColumn(tx, table, 'id')
        && tx.pluck('SELECT EXISTS(SELECT 1 FROM notes WHERE id=?1 AND resource_id=?2)', [noteId, resourceId])) {
      const links = tx.all<{ id: string; note_id: string; resource_id: string; locator_json: string }>(
        'SELECT id,note_id,resource_id,locator_json FROM note_learning_relations WHERE resource_id=?1', [resourceId],
      );
      return links.some(link => link.note_id !== noteId || !isNoteSelfReference(link, resourceId)
        || listUnresolvedConflictIds(tx, table, link.id).length > 0);
    }
    const otherOwner = table === 'notes' ? ' AND id <> ?2' : '';
    return Boolean(tx.pluck(
      `SELECT EXISTS(SELECT 1 FROM ${quoteIdentifier(table)} WHERE resource_id = ?1${otherOwner})`,
      table === 'notes' ? [resourceId, noteId] : [resourceId],
    ));
  });
}

function noteMetadataSemanticallyEqual(localNote: DbJson | null, cloudNote: DbJson | null): boolean {
  if (!isJsonObject(localNote) || !isJsonObject(cloudNote)) return false;
  for (const field of PAIRED_NOTE_METADATA_FIELDS) {
    const localVal = Object.hasOwn(localNote, field) ? (localNote[field] ?? null) : null;
    const cloudVal = Object.hasOwn(cloudNote, field) ? (cloudNote[field] ?? null) : null;
    if (!dbJsonEquals(canonicalizeSyncValueForCompare(localVal, 'column'), canonicalizeSyncValueForCompare(cloudVal, 'column'))) {
      return false;
    }
  }
  return true;
}

export function countQuarantineRows(db: SqlExecutor): number {
  if (!tableExists(db, '__sync_quarantine')) return 0;
  return Number(db.pluck<number | bigint>('SELECT COUNT(*) FROM __sync_quarantine') ?? 0);
}

function readConflictResourceBody(tx: SqlExecutor, resourceId: string | null, side: 'local' | 'cloud'): string | null {
  if (resourceId === null) return null;
  const raw = latestConflictSideData(tx, 'resources', resourceId, side);
  if (raw === null) return null;
  try {
    return extractNoteContentFromResource(parseJsonLossless(raw));
  } catch {
    return null;
  }
}

export function materializeMissingNoteResourceBeforeUpsert(
  tx: SqlExecutor,
  recordId: string,
  targetResId: string,
  resolution: string,
  virtualContentMd: string | null,
  now: string,
  epochMs: number,
  recordedLocalResourceId: string | null = null,
): void {
  if (!tableExists(tx, 'resources')) return;
  const exists = Boolean(tx.pluck('SELECT EXISTS(SELECT 1 FROM resources WHERE id = ?1)', [targetResId]));
  if (exists) return;

  const side = resolution === 'keep_local' ? 'local' : 'cloud';
  const initialBody = virtualContentMd ?? readConflictResourceBody(tx, targetResId, side)
    ?? readConflictResourceBody(tx, recordedLocalResourceId, side);
  if (initialBody === null) throw new Error('缺少冲突笔记的正文资源，请在来源设备重新同步或手动合并');
  const resCols = new Set(tableInfo(tx, 'resources').map(c => c.name));
  const insertCols: string[] = ['id'];
  const insertVals: SqlParam[] = [targetResId];
  const pushCol = (col: string, val: SqlParam): void => {
    if (!resCols.has(col)) return;
    insertCols.push(quoteIdentifier(col));
    insertVals.push(val);
  };
  if (resCols.has('hash')) pushCol('hash', availableNoteResourceHash(tx, recordId, targetResId, initialBody));
  pushCol('type', 'note');
  pushCol('source_id', recordId);
  pushCol('source_table', 'notes');
  pushCol('data', initialBody);
  pushCol('created_at', timestampForColumn(tx, 'resources', 'created_at', now, epochMs));
  pushCol('updated_at', timestampForColumn(tx, 'resources', 'updated_at', now, epochMs));
  const placeholders = insertVals.map((_, idx) => `?${idx + 1}`).join(', ');
  tx.run(`INSERT INTO resources (${insertCols.join(', ')}) VALUES (${placeholders})`, insertVals);
  ensurePendingChangeLog(tx, 'resources', targetResId, 'INSERT', now);
}

function ensureLinkedResourceExistsForCloudNote(
  tx: SqlExecutor,
  noteId: string,
  cloudResId: string,
  resolvedResourceId: string,
  cloudNoteDeleted: boolean,
  virtualContentMd: string | null,
  now: string,
  epochMs: number,
): string {
  const existing = tx.get<{ data: string | null; deleted_at?: unknown }>(
    tableHasColumn(tx, 'resources', 'deleted_at')
      ? 'SELECT data, deleted_at FROM resources WHERE id = ?1'
      : 'SELECT data FROM resources WHERE id = ?1',
    [cloudResId],
  );
  if (existing) {
    if (
      !cloudNoteDeleted
      && cloudResId !== resolvedResourceId
      && existing.deleted_at !== null
      && existing.deleted_at !== undefined
    ) {
      if (resourceHasOtherOwners(tx, cloudResId, noteId)) {
        const freshId = globalThis.crypto.randomUUID();
        materializeMissingNoteResourceBeforeUpsert(
          tx, noteId, freshId, 'keep_cloud', virtualContentMd ?? existing.data, now, epochMs,
        );
        return freshId;
      }
      const assignments: string[] = ['deleted_at = NULL'];
      const params: SqlParam[] = [];
      if (tableHasColumn(tx, 'resources', 'updated_at')) {
        params.push(timestampForColumn(tx, 'resources', 'updated_at', now, epochMs));
        assignments.push(`updated_at = ?${params.length}`);
      }
      params.push(cloudResId);
      tx.run(`UPDATE resources SET ${assignments.join(', ')} WHERE id = ?${params.length}`, params);
      ensurePendingChangeLog(tx, 'resources', cloudResId, 'UPDATE', now);
    }
    return cloudResId;
  }

  materializeMissingNoteResourceBeforeUpsert(tx, noteId, cloudResId, 'keep_cloud', virtualContentMd, now, epochMs);
  return cloudResId;
}

function applyPairedNoteUpdate(
  tx: SqlExecutor,
  noteId: string,
  data: Record<string, DbJson>,
  now: string,
  epochMs: number,
): void {
  if (tableHasColumn(tx, 'notes', 'updated_at')) {
    data.updated_at = timestampForColumn(tx, 'notes', 'updated_at', now, epochMs, data.updated_at);
  }
  if (tableExists(tx, '__sync_delete_versions')) {
    tx.run('DELETE FROM __sync_delete_versions WHERE table_name = ?1 AND record_id = ?2', ['notes', noteId]);
  }
  const applied = applySingleChange(
    tx,
    {
      table_name: 'notes',
      record_id: noteId,
      operation: 'Update',
      data,
      changed_at: now,
      change_log_id: null,
      database_name: 'vfs',
      suppress_change_log: false,
      source_device_id: null,
      source_seq: null,
    },
    'id',
    true,
    false,
    { deviceId: '' },
    true,
  );
  if (!applied) throw new Error(`Paired note conflict could not be applied: ${noteId}`);
  ensurePendingChangeLog(tx, 'notes', noteId, 'UPDATE', now);
}

function synchronizeNoteResource(
  tx: SqlExecutor,
  recordId: string,
  resolution: string,
  now: string,
  epochMs: number,
  virtualContentMd: string | null,
  localSnapshot: DbJson | null,
  cloudSnapshot: DbJson | null,
  cloudVirtualContentMd: string | null,
  liveBeforeResolution: DbJson | null,
): string[] {
  const localResId = isJsonObject(localSnapshot) && typeof localSnapshot.resource_id === 'string'
    ? localSnapshot.resource_id
    : null;
  const cloudResId = isJsonObject(cloudSnapshot) && typeof cloudSnapshot.resource_id === 'string'
    ? cloudSnapshot.resource_id
    : null;
  const currentNote = tx.get<{ resource_id: string | null }>('SELECT resource_id FROM notes WHERE id = ?1', [recordId]);
  const targetResId = currentNote?.resource_id ?? cloudResId ?? localResId;

  if (targetResId && (resolution !== 'keep_local' || currentNote)) {
    const deletedAt = tableHasColumn(tx, 'resources', 'deleted_at') ? 'deleted_at' : 'NULL AS deleted_at';
    const existingRes = tx.get<{ data: unknown; deleted_at: unknown }>(
      `SELECT data, ${deletedAt} FROM resources WHERE id = ?1`,
      [targetResId],
    );
    const shared = existingRes !== undefined && resourceHasOtherOwners(tx, targetResId, recordId);
    let keepLiveLocalBody = false;
    if (resolution === 'keep_local' && existingRes) {
      const restoredLocalLink = isJsonObject(liveBeforeResolution)
        && (liveBeforeResolution.resource_id === cloudResId || cloudSnapshot === null)
        && targetResId === localResId && liveBeforeResolution.resource_id !== targetResId;
      const cloudData = readConflictResourceBody(tx, targetResId, 'cloud')
        ?? (cloudResId === targetResId && cloudVirtualContentMd !== null
          ? encodeResourceDataPreservingShape(tx, existingRes.data, cloudVirtualContentMd) : null);
      const savedToNewResource = targetResId !== localResId && targetResId !== cloudResId;
      keepLiveLocalBody = !restoredLocalLink && (savedToNewResource || cloudData === null || existingRes.data !== cloudData);
    }
    let bodyToWrite = keepLiveLocalBody ? null : virtualContentMd;
    let rawResourceData = false;
    if (!keepLiveLocalBody && bodyToWrite === null && (resolution === 'keep_cloud' || resolution === 'keep_local' || resolution === 'keep_both')) {
      const side = resolution === 'keep_local' ? 'local' : 'cloud';
      const candidates = resolution === 'keep_local'
        ? [targetResId, localResId]
        : [cloudResId, targetResId, localResId];
      for (const candidateId of new Set(candidates)) {
        bodyToWrite = readConflictResourceBody(tx, candidateId, side);
        if (bodyToWrite !== null) {
          rawResourceData = true;
          break;
        }
      }
    }
    if (bodyToWrite !== null) {
      const nextData = rawResourceData ? bodyToWrite : encodeResourceDataPreservingShape(tx, existingRes?.data, bodyToWrite);
      if (shared && currentNote && (existingRes.data !== nextData || existingRes.deleted_at !== null)) {
        const freshId = globalThis.crypto.randomUUID();
        materializeMissingNoteResourceBeforeUpsert(tx, recordId, freshId, resolution, nextData, now, epochMs);
        tx.run('UPDATE notes SET resource_id = ?1 WHERE id = ?2', [freshId, recordId]);
        const previousLinks = new Set([targetResId]);
        if (isJsonObject(liveBeforeResolution) && typeof liveBeforeResolution.resource_id === 'string') {
          previousLinks.add(liveBeforeResolution.resource_id);
        }
        for (const previousId of previousLinks) {
          getDefaultNoteHistory()?.retargetNoteRelations?.(tx, recordId, previousId);
        }
        recomputeDerivedRefCountsIfRelevant(tx, [{ table_name: 'notes' }]);
      } else if (existingRes && !shared) {
        const assignments: string[] = ['data = ?1'];
        const params: SqlParam[] = [nextData];
        if (existingRes.data !== nextData && tableHasColumn(tx, 'resources', 'hash')) {
          params.push(availableNoteResourceHash(tx, recordId, targetResId, nextData));
          assignments.push(`hash = ?${params.length}`);
        }
        if (tableHasColumn(tx, 'resources', 'updated_at')) {
          params.push(timestampForColumn(tx, 'resources', 'updated_at', now, epochMs));
          assignments.push(`updated_at = ?${params.length}`);
        }
        if (tableHasColumn(tx, 'resources', 'deleted_at')) {
          assignments.push('deleted_at = NULL');
        }
        params.push(targetResId);
        tx.run(`UPDATE resources SET ${assignments.join(', ')} WHERE id = ?${params.length}`, params);
        ensurePendingChangeLog(tx, 'resources', targetResId, 'UPDATE', now);
      } else if (!existingRes) {
        materializeMissingNoteResourceBeforeUpsert(tx, recordId, targetResId, resolution, bodyToWrite, now, epochMs);
      }
      if (tableHasColumn(tx, 'note_document_revisions', 'version_id')) {
        try {
          getDefaultNoteHistory()?.snapshotNotes?.(tx, [recordId], 'remote_sync');
          if (tableExists(tx, 'note_document_formats')) {
            const fmtExists = Boolean(tx.pluck('SELECT EXISTS(SELECT 1 FROM note_document_formats WHERE note_id = ?1)', [recordId]));
            if (fmtExists) ensurePendingChangeLog(tx, 'note_document_formats', recordId, 'UPDATE', now);
          }
        } catch (_err) {
          void _err;
        }
      }
    } else if (existingRes) {
      if (!shared) bumpUpdatedAtAndLog(tx, 'resources', targetResId, now, epochMs);
      if (tableExists(tx, 'note_document_formats')) {
        const fmtExists = Boolean(tx.pluck('SELECT EXISTS(SELECT 1 FROM note_document_formats WHERE note_id = ?1)', [recordId]));
        if (fmtExists) ensurePendingChangeLog(tx, 'note_document_formats', recordId, 'UPDATE', now);
      }
    }
  }

  return [...new Set([targetResId, localResId, cloudResId].filter((id): id is string => Boolean(id)))];
}

/** Saving a note retargets its self references to a new resource. Only clear the
 * companion conflict when every side is the same relation to its own note. */
function resolveRetargetedSelfReferences(tx: SqlExecutor, noteId: string, resolution: string, now: string): void {
  if (!tableHasColumn(tx, 'note_learning_relations', 'note_id')) return;
  const deletedAt = tableHasColumn(tx, 'notes', 'deleted_at') ? 'deleted_at' : 'NULL AS deleted_at';
  const note = tx.get<{ resource_id: string; deleted_at: string | null }>(
    `SELECT resource_id, ${deletedAt} FROM notes WHERE id = ?1`, [noteId],
  );
  const resourceId = note?.resource_id;
  if (!resourceId) return;
  const relations = tx.all<{ id: string }>(
    `SELECT id FROM note_learning_relations r WHERE note_id = ?1 AND resource_id = ?2
       AND EXISTS (SELECT 1 FROM __sync_conflicts c WHERE c.table_name = 'note_learning_relations'
                   AND c.record_id = r.id AND c.resolved_at IS NULL)`,
    [noteId, resourceId],
  );
  if (!relations.length) return;
  const sources = unresolvedSnapshots(tx, 'notes', noteId).map(row => ({
    side: row.side, note: parseJsonLossless(row.data_json),
  }));
  for (const { id } of relations) {
    const current = getRecordData(tx, 'note_learning_relations', id, 'id');
    if (!isJsonObject(current) || !isNoteSelfReference(current, resourceId)) continue;
    const versions = unresolvedSnapshots(tx, 'note_learning_relations', id);
    const linked = versions.every(version => {
      const relation = parseJsonLossless(version.data_json);
      if (!isJsonObject(relation) || relation.note_id !== noteId) return false;
      // Trashing a note invalidates the relation at exactly deleted_at. A
      // different invalidation (missing block, external edit) needs its own choice.
      const source = sources.find(({ side, note }) => side === version.side && isJsonObject(note)
        && isNoteSelfReference(relation, note.resource_id) && (relation.invalidated_at ?? null) === (note.deleted_at ?? null));
      if (!source || (current.invalidated_at != null && current.invalidated_at !== note?.deleted_at)) return false;
      const retargeted = { ...relation, resource_id: resourceId, invalidated_at: current.invalidated_at ?? null };
      return recordsSemanticallyEqualForSync(current, retargeted)
        && recordsSemanticallyEqualForSync(retargeted, current);
    });
    if (!linked) continue;
    if (note?.deleted_at && current.invalidated_at == null) {
      tx.run('UPDATE note_learning_relations SET invalidated_at = ?1, updated_at = ?2, revision = revision + 1 WHERE id = ?3',
        [note.deleted_at, now, id]);
    }
    for (const version of versions) markConflictResolved(tx, version.id, 'note_learning_relations', id, now, resolution);
    ensurePendingChangeLog(tx, 'note_learning_relations', id, 'UPDATE', now);
  }
}

/** Consume only histories held for this note. A confirmed purge supersedes
 * those children. Restoring the owner also restores its pins and baselines. */
function settlePurgedNoteHistory(tx: SqlExecutor, noteId: string): void {
  if (!tableHasColumn(tx, '__sync_quarantine', 'payload_hash')) return;
  const rows = tx.all<{ payload_json: string; payload_hash: string }>(
    `SELECT payload_json, payload_hash FROM __sync_quarantine
     WHERE table_name='note_document_revisions' AND error=?1
       AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json,'$.data.note_id') END=?2
     ORDER BY id`, [PENDING_NOTE_HISTORY, noteId],
  );
  if (!rows.length) return;
  const restored = tx.pluck('SELECT EXISTS(SELECT 1 FROM notes WHERE id=?1)', [noteId]);
  for (const [index, row] of rows.entries()) {
    if (syncPayloadHash(row.payload_json) !== row.payload_hash) continue;
    const revision = parseSyncChange(row.payload_json);
    if (revision.table_name !== 'note_document_revisions' || !isJsonObject(revision.data) || revision.data.note_id !== noteId) continue;
    if (restored) {
      const savepoint = beginApplySavepoint(tx, index);
      try {
        const before = changeLogMaxId(tx);
        const applied = applySingleChange(tx, revision, 'version_id', true, false, { deviceId: '' });
        if (before !== null) suppressDownloadedEcho(tx, before, revision, '');
        releaseApplySavepoint(tx, savepoint);
        if (!applied) continue;
      } catch (error) {
        rollbackAndReleaseApplySavepoint(tx, savepoint);
        if (isTransientApplyError(error)) throw error;
        // An unsupported historical format must stay available for a newer
        // client without preventing a supported current note from reopening.
        quarantineChange(tx, revision, error);
        continue;
      }
    }
    clearMatchingQuarantine(tx, revision);
  }
}

/** A purge removes its one-to-one format row. Follow the note decision only
 * for a single matching pair, never a separate format edit or an unknown
 * capability. The note owner checks the envelope against the chosen text. */
function resolvePurgedNoteFormat(
  tx: SqlExecutor, noteId: string, resolution: string, now: string, cloud: DbJson | null, body: string | null,
): void {
  const table = 'note_document_formats';
  if ((resolution !== 'keep_cloud' && resolution !== 'keep_local') || body === null
      || !isJsonObject(cloud) || cloud.id !== noteId || cloud.deleted_at != null || typeof cloud.resource_id !== 'string'
      || !tableHasColumn(tx, table, 'note_id') || !tableHasColumn(tx, 'note_document_revisions', 'version_id')
      || tx.pluck('SELECT EXISTS(SELECT 1 FROM note_document_formats WHERE note_id=?1)', [noteId])) return;
  const formats = unresolvedSnapshots(tx, table, noteId);
  if (formats.length !== 2) return;
  const notes = unresolvedSnapshots(tx, 'notes', noteId);
  const source = notes.find(row => row.side === 'cloud');
  if (notes.length !== 2 || !source?.winning_device_id || !source.losing_device_id
      || source.winning_device_id === source.losing_device_id
      || !notes.some(row => row.side === 'local' && row.data_json === 'null')
      || !formats.some(row => row.side === 'local' && row.data_json === 'null')
      || [...notes, ...formats].some(row => row.winning_device_id !== source.winning_device_id
        || row.losing_device_id !== source.losing_device_id)) return;
  const raw = formats.find(row => row.side === 'cloud')?.data_json;
  const format = raw && parseJsonLossless(raw);
  const known = ['note_id', 'content_format', 'format_version', 'serializer_version', 'baseline_version_id', 'updated_at'];
  if (!isJsonObject(format) || Object.keys(format).some(key => !known.includes(key))) return;
  try {
    if (!getDefaultNoteHistory()?.matchesInferredFormat?.(noteId, body, format)) return;
  } catch {
    // Retain an unsupported or inconsistent format for a separate decision.
    return;
  }
  if (resolution === 'keep_cloud' && !applySingleChange(tx, {
    operation: 'Insert', changed_at: now, database_name: 'vfs', table_name: table,
    record_id: noteId, data: { ...format, updated_at: now },
  }, 'note_id', true, false, { deviceId: '' }, true)) return;
  ensurePendingChangeLog(tx, table, noteId, resolution === 'keep_cloud' ? 'INSERT' : 'DELETE', now);
  for (const row of formats) markConflictResolved(tx, row.id, table, noteId, now, resolution);
}

export function synchronizePairedNoteAndResource(
  tx: SqlExecutor,
  tableName: string,
  recordId: string,
  resolution: string,
  now: string,
  epochMs: number,
  virtualContentMd: string | null,
  localSnapshot: DbJson | null,
  cloudSnapshot: DbJson | null,
  cloudVirtualContentMd: string | null,
  liveBeforeResolution: DbJson | null,
): void {
  if (!tableExists(tx, 'notes') || !tableExists(tx, 'resources')) return;
  if (tableName === 'notes') {
    const resIds = synchronizeNoteResource(
      tx, recordId, resolution, now, epochMs, virtualContentMd, localSnapshot, cloudSnapshot,
      cloudVirtualContentMd, liveBeforeResolution,
    );
    resolveRetargetedSelfReferences(tx, recordId, resolution, now);
    settlePurgedNoteHistory(tx, recordId);
    if (localSnapshot === null && liveBeforeResolution === null) {
      resolvePurgedNoteFormat(tx, recordId, resolution, now, cloudSnapshot, cloudVirtualContentMd);
    }
    for (const resId of resIds) {
      const pairedIds = listUnresolvedConflictIds(tx, 'resources', resId);
      if (pairedIds.length === 0 || resourceHasOtherOwners(tx, resId, recordId)) continue;
      for (const id of pairedIds) {
        markConflictResolved(tx, id, 'resources', resId, now, resolution);
      }
    }
  } else if (tableName === 'resources') {
    const linkedNotes = tx.all<{ id: string }>('SELECT id FROM notes WHERE resource_id = ?1', [recordId]);
    for (const note of linkedNotes) {
      if (!note?.id) continue;
      const noteConflictIds = listUnresolvedConflictIds(tx, 'notes', note.id);
      if (noteConflictIds.length === 0) {
        bumpUpdatedAtAndLog(tx, 'notes', note.id, now, epochMs);
        continue;
      }

      if (resolution === 'keep_local') {
        const rawLocal = latestConflictSideData(tx, 'notes', note.id, 'local');
        const rawCloud = latestConflictSideData(tx, 'notes', note.id, 'cloud');
        const live = getRecordData(tx, 'notes', note.id, 'id');
        if (rawLocal === null || rawCloud === null) continue;
        const local = stripVirtualNoteContent(tx, 'notes', parseJsonLossless(rawLocal));
        const cloud = stripVirtualNoteContent(tx, 'notes', parseJsonLossless(rawCloud));
        const noteClock = computeResolvedClock(tx, 'notes', note.id, [live, local.data, cloud.data]);
        const noteEpochMs = Math.max(epochMs, noteClock.epochMs);
        const noteNow = noteEpochMs === epochMs ? now : noteClock.now;
        const selected = selectKeepLocalSnapshot('notes', live, local.data, cloud.data, tx, note.id);
        if (!isJsonObject(selected)) continue;
        if (isJsonObject(live) && !dbJsonEquals(live, selected)) {
          const restoredLink = live.resource_id !== selected.resource_id;
          if (restoredLink && typeof selected.resource_id === 'string') {
            materializeMissingNoteResourceBeforeUpsert(
              tx, note.id, selected.resource_id, resolution, local.virtualContentMd, noteNow, noteEpochMs,
            );
          }
          applyPairedNoteUpdate(tx, note.id, selected, noteNow, noteEpochMs);
          if (restoredLink) {
            synchronizeNoteResource(
              tx, note.id, resolution, noteNow, noteEpochMs, local.virtualContentMd, local.data, cloud.data,
              cloud.virtualContentMd, live,
            );
          }
          if (restoredLink || !dbJsonEquals(live.deleted_at, selected.deleted_at)) {
            recomputeDerivedRefCountsIfRelevant(tx, [{ table_name: 'notes' }]);
          }
        } else {
          bumpUpdatedAtAndLog(tx, 'notes', note.id, noteNow, noteEpochMs);
        }
        for (const id of noteConflictIds) {
          markConflictResolved(tx, id, 'notes', note.id, noteNow, resolution);
        }
        continue;
      }

      if (resolution === 'keep_cloud' || resolution === 'keep_both') {
        const rawCloudNote = latestConflictSideData(tx, 'notes', note.id, 'cloud');
        if (rawCloudNote === null) continue;
        let parsedCloudNote: DbJson | null;
        try {
          parsedCloudNote = parseJsonLossless(rawCloudNote);
        } catch (_err) {
          continue;
        }
        const currentLocalNote = getRecordData(tx, 'notes', note.id, 'id') as DbJson | null;
        const noteClock = computeResolvedClock(tx, 'notes', note.id, [currentLocalNote, parsedCloudNote]);
        const noteEpochMs = Math.max(epochMs, noteClock.epochMs);
        const noteNow = noteEpochMs === epochMs ? now : toRfc3339Opts(BigInt(noteEpochMs) * 1_000_000n, 'Millis', true);

        if (parsedCloudNote === null) {
          if (resolution !== 'keep_cloud') continue;
          applySingleChange(
            tx,
            {
              table_name: 'notes',
              record_id: note.id,
              operation: 'Delete',
              data: null,
              changed_at: noteNow,
              change_log_id: null,
              database_name: 'vfs',
              suppress_change_log: false,
              source_device_id: null,
              source_seq: null,
            },
            'id',
            true,
            false,
            { deviceId: '' },
          );
          ensurePendingChangeLog(tx, 'notes', note.id, 'DELETE', noteNow);
          for (const id of noteConflictIds) {
            markConflictResolved(tx, id, 'notes', note.id, noteNow, resolution);
          }
          continue;
        }

        const stripped = stripVirtualNoteContent(tx, 'notes', parsedCloudNote);
        if (!isJsonObject(stripped.data)) continue;
        const cloudNoteData: { [key: string]: DbJson } = { ...stripped.data };
        if (tableHasColumn(tx, 'notes', 'deleted_at') && !Object.hasOwn(cloudNoteData, 'deleted_at')) {
          cloudNoteData.deleted_at = null;
        }
        const cloudNoteDeleted = cloudNoteData.deleted_at !== null && cloudNoteData.deleted_at !== undefined;
        if (typeof cloudNoteData.resource_id === 'string' && cloudNoteData.resource_id.length > 0) {
          cloudNoteData.resource_id = ensureLinkedResourceExistsForCloudNote(
            tx,
            note.id,
            cloudNoteData.resource_id,
            recordId,
            cloudNoteDeleted,
            stripped.virtualContentMd,
            noteNow,
            noteEpochMs,
          );
        }
        applyPairedNoteUpdate(tx, note.id, cloudNoteData, noteNow, noteEpochMs);
        if (isJsonObject(currentLocalNote)
          && (currentLocalNote.resource_id !== cloudNoteData.resource_id
            || !dbJsonEquals(currentLocalNote.deleted_at, cloudNoteData.deleted_at))) {
          recomputeDerivedRefCountsIfRelevant(tx, [{ table_name: 'notes' }]);
        }
        if (tableExists(tx, 'note_document_formats')) {
          const fmtExists = Boolean(tx.pluck('SELECT EXISTS(SELECT 1 FROM note_document_formats WHERE note_id = ?1)', [note.id]));
          if (fmtExists) ensurePendingChangeLog(tx, 'note_document_formats', note.id, 'UPDATE', noteNow);
        }
        for (const id of noteConflictIds) {
          markConflictResolved(tx, id, 'notes', note.id, noteNow, resolution);
        }
        continue;
      }

      if (resolution === 'merged') {
        const rawLocalNote = latestConflictSideData(tx, 'notes', note.id, 'local');
        const rawCloudNote = latestConflictSideData(tx, 'notes', note.id, 'cloud');
        if (rawCloudNote === null) continue;
        let localNote: DbJson | null = null;
        let cloudNote: DbJson | null = null;
        try {
          localNote = rawLocalNote === null
            ? (getRecordData(tx, 'notes', note.id, 'id') as DbJson | null)
            : stripVirtualNoteContent(tx, 'notes', parseJsonLossless(rawLocalNote)).data;
          cloudNote = stripVirtualNoteContent(tx, 'notes', parseJsonLossless(rawCloudNote)).data;
        } catch (_err) {
          continue;
        }
        if (noteMetadataSemanticallyEqual(localNote, cloudNote)) {
          bumpUpdatedAtAndLog(tx, 'notes', note.id, now, epochMs);
          for (const id of noteConflictIds) {
            markConflictResolved(tx, id, 'notes', note.id, now, resolution);
          }
        }
      }
    }
  }
}
