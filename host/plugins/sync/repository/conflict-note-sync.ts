import { createHasherSync } from '../../../platform/crypto/sync.ts';
import { toRfc3339Opts } from '../../../platform/time/index.ts';
import type { SqlExecutor, SqlParam } from '../../../platform/storage/api.ts';
import { dbJsonEquals, isJsonObject, parseJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import { applySingleChange, getDefaultNoteHistory } from './apply.ts';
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
import { quoteIdentifier, tableExists, tableHasColumn, tableInfo } from './sqlite-values.ts';

const PAIRED_NOTE_METADATA_FIELDS = ['title', 'deleted_at', 'folder_id', 'tags', 'props'] as const;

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

export function materializeMissingNoteResourceBeforeUpsert(
  tx: SqlExecutor,
  recordId: string,
  targetResId: string,
  resolution: string,
  virtualContentMd: string | null,
  now: string,
  epochMs: number,
): void {
  if (!tableExists(tx, 'resources')) return;
  const exists = Boolean(tx.pluck('SELECT EXISTS(SELECT 1 FROM resources WHERE id = ?1)', [targetResId]));
  if (exists) return;

  let body = virtualContentMd;
  if (body === null) {
    const rawRes = latestConflictSideData(tx, 'resources', targetResId, resolution === 'keep_local' ? 'local' : 'cloud');
    if (rawRes !== null) {
      try {
        body = extractNoteContentFromResource(parseJsonLossless(rawRes));
      } catch (_err) {
        void _err;
      }
    }
  }
  const initialBody = body ?? '';
  const nextHash = createHasherSync('SHA-256').update(`${recordId}\0${initialBody}`).digestHex();
  const resCols = new Set(tableInfo(tx, 'resources').map(c => c.name));
  const insertCols: string[] = ['id'];
  const insertVals: SqlParam[] = [targetResId];
  const pushCol = (col: string, val: SqlParam): void => {
    if (!resCols.has(col)) return;
    insertCols.push(quoteIdentifier(col));
    insertVals.push(val);
  };
  pushCol('hash', nextHash);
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
): void {
  const existing = tx.get<{ id: string; deleted_at?: unknown }>(
    tableHasColumn(tx, 'resources', 'deleted_at')
      ? 'SELECT id, deleted_at FROM resources WHERE id = ?1'
      : 'SELECT id FROM resources WHERE id = ?1',
    [cloudResId],
  );
  if (existing) {
    if (
      !cloudNoteDeleted
      && cloudResId !== resolvedResourceId
      && tableHasColumn(tx, 'resources', 'deleted_at')
      && existing.deleted_at !== null
      && existing.deleted_at !== undefined
    ) {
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
    return;
  }

  materializeMissingNoteResourceBeforeUpsert(tx, noteId, cloudResId, 'keep_cloud', virtualContentMd, now, epochMs);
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
): void {
  if (!tableExists(tx, 'notes') || !tableExists(tx, 'resources')) return;
  if (tableName === 'notes') {
    const localResId = isJsonObject(localSnapshot) && typeof localSnapshot.resource_id === 'string'
      ? localSnapshot.resource_id
      : null;
    const cloudResId = isJsonObject(cloudSnapshot) && typeof cloudSnapshot.resource_id === 'string'
      ? cloudSnapshot.resource_id
      : null;
    const currentNote = tx.get<{ resource_id: string | null }>('SELECT resource_id FROM notes WHERE id = ?1', [recordId]);
    const targetResId = typeof currentNote?.resource_id === 'string' ? currentNote.resource_id : (cloudResId ?? localResId);

    if (targetResId) {
      let bodyToWrite = virtualContentMd;
      if (bodyToWrite === null && (resolution === 'keep_cloud' || resolution === 'keep_local' || resolution === 'keep_both')) {
        const side = resolution === 'keep_local' ? 'local' : 'cloud';
        const candidates = resolution === 'keep_local'
          ? [localResId, targetResId, cloudResId]
          : [cloudResId, targetResId, localResId];
        for (const candidateId of candidates) {
          if (!candidateId) continue;
          const rawRes = latestConflictSideData(tx, 'resources', candidateId, side);
          if (rawRes !== null) {
            try {
              bodyToWrite = extractNoteContentFromResource(parseJsonLossless(rawRes));
              if (bodyToWrite !== null) break;
            } catch (_err) {
              void _err;
            }
          }
        }
      }
      const existingRes = tx.get<{ id: string; data: unknown }>('SELECT id, data FROM resources WHERE id = ?1', [targetResId]);
      if (bodyToWrite !== null) {
        const nextHash = createHasherSync('SHA-256').update(`${recordId}\0${bodyToWrite}`).digestHex();
        if (existingRes) {
          const nextData = encodeResourceDataPreservingShape(existingRes.data, bodyToWrite);
          const assignments: string[] = ['data = ?1'];
          const params: SqlParam[] = [nextData];
          if (tableHasColumn(tx, 'resources', 'hash')) {
            params.push(nextHash);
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
        } else {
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
        bumpUpdatedAtAndLog(tx, 'resources', targetResId, now, epochMs);
        if (tableExists(tx, 'note_document_formats')) {
          const fmtExists = Boolean(tx.pluck('SELECT EXISTS(SELECT 1 FROM note_document_formats WHERE note_id = ?1)', [recordId]));
          if (fmtExists) ensurePendingChangeLog(tx, 'note_document_formats', recordId, 'UPDATE', now);
        }
      }
    }

    const resIds = [...new Set([targetResId, localResId, cloudResId].filter((id): id is string => Boolean(id)))];
    for (const resId of resIds) {
      const pairedIds = listUnresolvedConflictIds(tx, 'resources', resId);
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
        bumpUpdatedAtAndLog(tx, 'notes', note.id, now, epochMs);
        for (const id of noteConflictIds) {
          markConflictResolved(tx, id, 'notes', note.id, now, resolution);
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
          ensureLinkedResourceExistsForCloudNote(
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
        if (tableHasColumn(tx, 'notes', 'updated_at')) {
          cloudNoteData.updated_at = timestampForColumn(
            tx,
            'notes',
            'updated_at',
            noteNow,
            noteEpochMs,
            cloudNoteData.updated_at,
          );
        }
        if (tableExists(tx, '__sync_delete_versions')) {
          tx.run('DELETE FROM __sync_delete_versions WHERE table_name = ?1 AND record_id = ?2', ['notes', note.id]);
        }
        applySingleChange(
          tx,
          {
            table_name: 'notes',
            record_id: note.id,
            operation: 'Update',
            data: cloudNoteData,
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
          true,
        );
        ensurePendingChangeLog(tx, 'notes', note.id, 'UPDATE', noteNow);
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
