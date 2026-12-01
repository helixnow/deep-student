import { toRfc3339Opts } from '../../../platform/time/index.ts';
import type { SqlExecutor, SqlParam } from '../../../platform/storage/api.ts';
import { dbJsonEquals, isJsonObject, parseJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import { applySingleChange, getDefaultNoteHistory } from './apply.ts';
import { lwwTimestampMillis, timestampValueToLwwString } from '../src/lww.ts';
import { availableNoteResourceHash } from './resource-hash.ts';
import { recomputeDerivedRefCountsIfRelevant, userTablesWithColumn } from './apply-refcounts.ts';
import {
  bumpUpdatedAtAndLog,
  computeResolvedClock,
  encodeResourceDataPreservingShape,
  ensurePendingChangeLog,
  extractNoteContentFromResource,
  stripVirtualNoteContent,
  timestampForColumn,
} from './conflict-copy.ts';
import { latestConflictSideData, listUnresolvedConflictIds, markConflictResolved } from './conflicts.ts';
import { canonicalizeSyncValueForCompare, getRecordData } from './record-data.ts';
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

function resourceHasOtherOwners(tx: SqlExecutor, resourceId: string, noteId: string): boolean {
  if (tableHasColumn(tx, 'resources', 'ref_count')
    && tx.pluck('SELECT ref_count > 1 FROM resources WHERE id = ?1', [resourceId])) return true;
  return userTablesWithColumn(tx, 'resource_id').some(table => {
    if (table === 'resources') return false;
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
    if (!dbJsonEquals(canonicalizeSyncValueForCompare(localVal), canonicalizeSyncValueForCompare(cloudVal))) {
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
    ?? readConflictResourceBody(tx, recordedLocalResourceId, side) ?? '';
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
