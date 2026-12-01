import { createHasherSync } from '../../../platform/crypto/sync.ts';
import { toRfc3339Opts } from '../../../platform/time/index.ts';
import type { SqlExecutor, SqlParam } from '../../../platform/storage/api.ts';
import { isJsonObject, parseJsonLossless, stringifyJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import { SyncError } from '../src/errors.ts';
import { MAX_DRIFT_MS } from '../src/hlc.ts';
import { lwwTimestampMillis, timestampValueToLwwString } from '../src/lww.ts';
import { getDefaultNoteHistory } from './apply-shared.ts';
import { latestConflictSideData } from './conflicts.ts';
import { normalizeSqliteSecondDeleteTimestamp } from './record-data.ts';
import {
  columnDeclaredType,
  jsonValueToSqlParam,
  logicalRecordId,
  quoteIdentifier,
  syncCompositeKeyColumns,
  tableExists,
  tableHasColumn,
  tableInfo,
} from './sqlite-values.ts';

export const DEFAULT_CONFLICT_COPY_LABEL_ZH = '本地冲突副本';
export const DEFAULT_CONFLICT_COPY_LABEL_EN = 'Conflict copy';
export const NOTE_RESOURCE_BASELINE_FIELD = '__sync_note_resource_data';

export function readLanguageSettingFromDb(db: SqlExecutor): string | null {
  try {
    if (!tableExists(db, 'settings')) return null;
    const value = db.pluck<unknown>("SELECT value FROM settings WHERE key = 'language'");
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
  } catch (_err) {
    return null;
  }
}

export function stripVirtualNoteContent(
  db: SqlExecutor,
  tableName: string,
  value: DbJson | null,
): { data: DbJson | null; virtualContentMd: string | null } {
  if (value === null || !isJsonObject(value)) return { data: value, virtualContentMd: null };
  if (tableName !== 'notes' || tableHasColumn(db, 'notes', 'content_md')) {
    return { data: value, virtualContentMd: null };
  }
  const hasVirtual = Object.hasOwn(value, 'content_md');
  const contentMd = typeof value.content_md === 'string' ? value.content_md : null;
  if (!hasVirtual && !Object.hasOwn(value, NOTE_RESOURCE_BASELINE_FIELD)) {
    return { data: value, virtualContentMd: null };
  }
  const copy: { [key: string]: DbJson } = { ...value };
  delete copy.content_md;
  delete copy[NOTE_RESOURCE_BASELINE_FIELD];
  return { data: copy, virtualContentMd: contentMd };
}

export function ensurePendingChangeLog(
  tx: SqlExecutor,
  tableName: string,
  recordId: string,
  operation: 'INSERT' | 'UPDATE' | 'DELETE',
  now: string,
): void {
  if (!tableExists(tx, '__change_log')) return;
  const pendingCount = Number(
    tx.pluck<number | bigint>(
      'SELECT COUNT(*) FROM __change_log WHERE table_name = ?1 AND record_id = ?2 AND sync_version = 0',
      [tableName, recordId],
    ) ?? 0,
  );
  if (pendingCount === 0) {
    tx.run(
      `INSERT INTO __change_log (table_name, record_id, operation, changed_at, sync_version)
       VALUES (?1, ?2, ?3, ?4, 0)`,
      [tableName, recordId, operation, now],
    );
  }
}

function extractEpochMillis(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value >= 100_000_000_000 ? Math.trunc(value) : value >= 1_000_000_000 ? Math.trunc(value * 1000) : null;
  }
  if (typeof value === 'bigint') {
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    return n >= 100_000_000_000 ? Math.trunc(n) : n >= 1_000_000_000 ? Math.trunc(n * 1000) : null;
  }
  const str = timestampValueToLwwString(value);
  if (str === null) return null;
  const parsed = lwwTimestampMillis(str);
  return parsed === null ? null : Number(parsed);
}

export function computeResolvedClock(
  db: SqlExecutor,
  tableName: string,
  recordId: string,
  snapshots: ReadonlyArray<DbJson | null | undefined>,
): { now: string; epochMs: number } {
  const wallMs = Date.now();
  let maxObserved = wallMs - 1;
  const observe = (val: unknown): void => {
    const ms = extractEpochMillis(val);
    if (ms !== null && ms > maxObserved) maxObserved = ms;
  };
  for (const snap of snapshots) {
    if (isJsonObject(snap)) {
      observe(snap.updated_at);
      observe(snap.deleted_at);
      if (
        tableName === 'notes'
        && typeof snap.resource_id === 'string'
        && tableExists(db, 'resources')
        && tableHasColumn(db, 'resources', 'updated_at')
      ) {
        try {
          const resRow = db.get<{ updated_at: unknown }>(
            'SELECT updated_at FROM resources WHERE id = ?1',
            [snap.resource_id],
          );
          if (resRow) observe(resRow.updated_at);
        } catch (_err) {
          void _err;
        }
      }
    }
  }
  if (tableName === 'notes' && tableExists(db, 'notes') && tableHasColumn(db, 'notes', 'updated_at')) {
    try {
      const noteRow = db.get<{ updated_at: unknown }>('SELECT updated_at FROM notes WHERE id = ?1', [recordId]);
      if (noteRow) observe(noteRow.updated_at);
    } catch (_err) {
      void _err;
    }
  }
  if (tableExists(db, '__sync_delete_versions')) {
    try {
      const delTs = db.pluck<string | null>(
        'SELECT changed_at FROM __sync_delete_versions WHERE table_name = ?1 AND record_id = ?2',
        [tableName, recordId],
      ) ?? null;
      if (delTs !== null) observe(delTs);
    } catch (_err) {
      void _err;
    }
  }
  if (tableExists(db, '__change_log')) {
    try {
      const base = "FROM __change_log WHERE table_name = ?1 AND UPPER(operation) = 'DELETE'";
      const key = logicalRecordId(tableName, recordId);
      const rows = syncCompositeKeyColumns(tableName)
        ? db.all<{ record_id: string; changed_at: string }>(`SELECT record_id, changed_at ${base}`, [tableName])
          .filter(candidate => logicalRecordId(tableName, candidate.record_id) === key)
        : db.all<{ changed_at: string }>(`SELECT changed_at ${base} AND record_id = ?2`, [tableName, recordId]);
      for (const row of rows) observe(normalizeSqliteSecondDeleteTimestamp(String(row.changed_at)));
    } catch (_err) {
      void _err;
    }
  }
  const epochMs = Math.min(Math.max(wallMs, maxObserved + 1), wallMs + Math.floor(MAX_DRIFT_MS / 2));
  const now = toRfc3339Opts(BigInt(epochMs) * 1_000_000n, 'Millis', true);
  return { now, epochMs };
}

export function timestampForColumn(
  tx: SqlExecutor,
  tableName: string,
  columnName: string,
  rfc3339Now: string,
  epochMs: number,
  sampleValue?: unknown,
): string | number {
  const declared = columnDeclaredType(tx, tableName, columnName);
  if (declared !== null && declared.toUpperCase().includes('INT')) return epochMs;
  if ((declared === null || declared.trim() === '') && (typeof sampleValue === 'number' || typeof sampleValue === 'bigint')) {
    return epochMs;
  }
  return rfc3339Now;
}

export function bumpUpdatedAtAndLog(
  tx: SqlExecutor,
  tableName: string,
  recordId: string,
  now: string,
  epochMs = Date.now(),
): void {
  if (!tableExists(tx, tableName)) return;
  if (tableHasColumn(tx, tableName, 'updated_at')) {
    try {
      const sample = tx.get<{ updated_at: unknown }>(
        `SELECT updated_at FROM ${quoteIdentifier(tableName)} WHERE id = ?1`,
        [recordId],
      );
      if (sample !== undefined) {
        const nextVal = timestampForColumn(tx, tableName, 'updated_at', now, epochMs, sample.updated_at);
        tx.run(
          `UPDATE ${quoteIdentifier(tableName)} SET updated_at = ?1 WHERE id = ?2`,
          [nextVal, recordId],
        );
      }
    } catch (_err) {
      void _err;
    }
  }
  ensurePendingChangeLog(tx, tableName, recordId, 'UPDATE', now);
}

export function extractNoteContentFromResource(raw: DbJson | null): string | null {
  if (raw === null) return null;
  if (typeof raw === 'string') return raw;
  if (isJsonObject(raw) && typeof raw.data === 'string') return raw.data;
  return null;
}

function legacyNoteResourceWrapper(db: SqlExecutor, raw: string): { field: 'content_md' | 'content'; body: string } | null {
  if (!raw.trimStart().startsWith('{')) return null;
  // Typed VFS resources store note bodies as raw text. Accept single-field
  // wrappers only for compatibility with untyped schemas.
  if (tableHasColumn(db, 'resources', 'type')) return null;
  let data: DbJson;
  try { data = parseJsonLossless(raw); } catch { return null; }
  if (!isJsonObject(data) || Object.keys(data).length !== 1) return null;
  for (const field of ['content_md', 'content'] as const) {
    const body = data[field];
    if (typeof body === 'string') return { field, body };
  }
  return null;
}

export function noteResourceBodyFields(db: SqlExecutor, raw: string): Record<string, DbJson> {
  const wrapper = legacyNoteResourceWrapper(db, raw);
  return wrapper ? { content_md: wrapper.body, [NOTE_RESOURCE_BASELINE_FIELD]: raw } : { content_md: raw };
}

export function encodeResourceDataPreservingShape(db: SqlExecutor, existingData: unknown, newBody: string): string {
  if (typeof existingData !== 'string') return newBody;
  const wrapper = legacyNoteResourceWrapper(db, existingData);
  if (!wrapper) return newBody;
  return wrapper.body === newBody ? existingData : stringifyJsonLossless({ [wrapper.field]: newBody });
}

export function acquireTemporaryNoteWriteGrants(
  tx: SqlExecutor,
  tableName: string,
  recordId: string,
): string[] {
  const granted: string[] = [];
  if (
    (tableName !== 'notes' && tableName !== 'resources')
    || !tableExists(tx, 'note_editor_lease_notes')
    || !tableExists(tx, 'note_editor_write_grants')
  ) {
    return granted;
  }
  const rows = tableName === 'notes'
    ? tx.all<{ token: string }>(
        `SELECT DISTINCT ln.token FROM note_editor_lease_notes ln
         WHERE ln.note_id = ?1
           AND NOT EXISTS (SELECT 1 FROM note_editor_write_grants g WHERE g.token = ln.token)`,
        [recordId],
      )
    : tx.all<{ token: string }>(
        `SELECT DISTINCT ln.token FROM note_editor_lease_notes ln
         JOIN notes n ON n.id = ln.note_id
         WHERE n.resource_id = ?1
           AND NOT EXISTS (SELECT 1 FROM note_editor_write_grants g WHERE g.token = ln.token)`,
        [recordId],
      );
  for (const row of rows) {
    if (row?.token) {
      tx.run('INSERT OR IGNORE INTO note_editor_write_grants (token) VALUES (?1)', [row.token]);
      granted.push(row.token);
    }
  }
  return granted;
}

export function releaseTemporaryNoteWriteGrants(tx: SqlExecutor, tokens: readonly string[]): void {
  for (const token of tokens) {
    tx.run('DELETE FROM note_editor_write_grants WHERE token = ?1', [token]);
  }
}

function formatConflictCopyDate(epochMs: number): string {
  const iso = new Date(epochMs).toISOString();
  return iso.slice(0, 10);
}

function appendConflictCopyLabel(
  base: string,
  dateStr: string,
  disambiguator: string,
  copyLabel = DEFAULT_CONFLICT_COPY_LABEL_ZH,
): string {
  const label = copyLabel.trim() || DEFAULT_CONFLICT_COPY_LABEL_ZH;
  const tag = `(${label} ${dateStr})`;
  const trimmed = base.trim();
  if (!trimmed) return `${label} ${dateStr} (${disambiguator})`;
  if (trimmed.includes(tag)) return `${trimmed} (${disambiguator})`;
  return `${trimmed} ${tag}`;
}

export function insertClonedTableRow(
  tx: SqlExecutor,
  tableName: string,
  rowObj: Record<string, DbJson>,
  idColumn: string,
  cloneId: string,
  now: string,
  epochMs: number,
): void {
  const cols = tableInfo(tx, tableName);
  const insertCols: string[] = [];
  const insertVals: SqlParam[] = [];
  for (const col of cols) {
    const colName = col.name;
    let rawVal: DbJson | undefined;
    if (colName === idColumn) {
      rawVal = cloneId;
    } else if (colName === 'created_at') {
      rawVal = timestampForColumn(tx, tableName, 'created_at', now, epochMs, rowObj.created_at);
    } else if (colName === 'updated_at') {
      rawVal = timestampForColumn(tx, tableName, 'updated_at', now, epochMs, rowObj.updated_at);
    } else if (colName === 'deleted_at') {
      rawVal = null;
    } else if (Object.hasOwn(rowObj, colName)) {
      rawVal = rowObj[colName];
    } else {
      continue;
    }
    insertCols.push(quoteIdentifier(colName));
    insertVals.push(jsonValueToSqlParam(rawVal ?? null) ?? null);
  }
  if (insertCols.length === 0) {
    throw new SyncError(`Database error: 无法克隆表 ${tableName} 的记录（无可用列）`);
  }
  const placeholders = insertVals.map((_, idx) => `?${idx + 1}`).join(', ');
  tx.run(
    `INSERT INTO ${quoteIdentifier(tableName)} (${insertCols.join(', ')}) VALUES (${placeholders})`,
    insertVals,
  );
  ensurePendingChangeLog(tx, tableName, cloneId, 'INSERT', now);
}

function cloneNoteAuxiliaryRows(
  tx: SqlExecutor,
  sourceNoteId: string,
  cloneNoteId: string,
  now: string,
  epochMs: number,
): void {
  if (tableExists(tx, 'folder_items')) {
    const hasDeletedAt = tableHasColumn(tx, 'folder_items', 'deleted_at');
    const whereClause = hasDeletedAt
      ? "WHERE item_type = 'note' AND item_id = ?1 AND deleted_at IS NULL"
      : "WHERE item_type = 'note' AND item_id = ?1";
    const mounts = tx.all<Record<string, unknown>>(
      `SELECT * FROM folder_items ${whereClause}`,
      [sourceNoteId],
    );
    for (const mount of mounts) {
      const mountObj: Record<string, DbJson> = {};
      for (const [k, v] of Object.entries(mount)) {
        mountObj[k] = (v ?? null) as DbJson;
      }
      mountObj.item_id = cloneNoteId;
      const cloneMountId = globalThis.crypto.randomUUID();
      insertClonedTableRow(tx, 'folder_items', mountObj, 'id', cloneMountId, now, epochMs);
    }
  }
  if (tableExists(tx, 'note_document_formats')) {
    const fmt = tx.get<Record<string, unknown>>(
      'SELECT * FROM note_document_formats WHERE note_id = ?1',
      [sourceNoteId],
    );
    if (fmt) {
      const fmtObj: Record<string, DbJson> = {};
      for (const [k, v] of Object.entries(fmt)) {
        fmtObj[k] = (v ?? null) as DbJson;
      }
      insertClonedTableRow(tx, 'note_document_formats', fmtObj, 'note_id', cloneNoteId, now, epochMs);
    }
  }
  if (tableHasColumn(tx, 'note_document_revisions', 'version_id')) {
    try {
      getDefaultNoteHistory()?.snapshotNotes?.(tx, [cloneNoteId], 'remote_sync');
    } catch (_err) {
      void _err;
    }
  }
}

export function captureLocalNoteBodyBeforeOverwrite(
  tx: SqlExecutor,
  tableName: string,
  recordId: string,
  localVirtualContentMd: string | null,
  localSnapshot: DbJson | null,
  cloudSnapshot: DbJson | null,
  preferLiveResourceRow = false,
): { body: string | null; isRawResourceData: boolean } {
  if (tableName !== 'notes') return { body: null, isRawResourceData: false };
  if (localVirtualContentMd !== null) {
    return { body: localVirtualContentMd, isRawResourceData: false };
  }
  if (!tableExists(tx, 'resources')) return { body: null, isRawResourceData: false };
  const localResId = isJsonObject(localSnapshot) && typeof localSnapshot.resource_id === 'string'
    ? localSnapshot.resource_id
    : null;
  const cloudResId = isJsonObject(cloudSnapshot) && typeof cloudSnapshot.resource_id === 'string'
    ? cloudSnapshot.resource_id
    : null;
  const currentNote = tx.get<{ resource_id: string | null }>('SELECT resource_id FROM notes WHERE id = ?1', [recordId]);
  const targetResId = typeof currentNote?.resource_id === 'string' ? currentNote.resource_id : null;
  if (preferLiveResourceRow) {
    const liveResId = targetResId ?? localResId;
    if (liveResId) {
      const resRow = tx.get<{ data: unknown }>('SELECT data FROM resources WHERE id = ?1', [liveResId]);
      if (typeof resRow?.data === 'string') {
        return { body: resRow.data, isRawResourceData: true };
      }
    }
  }
  const candidates = [...new Set([localResId, targetResId, cloudResId].filter((id): id is string => Boolean(id)))];
  for (const candidateId of candidates) {
    const rawRes = latestConflictSideData(tx, 'resources', candidateId, 'local');
    if (rawRes !== null) {
      try {
        const extracted = extractNoteContentFromResource(parseJsonLossless(rawRes));
        if (extracted !== null) return { body: extracted, isRawResourceData: true };
      } catch (_err) {
        void _err;
      }
    }
  }
  const fallbackResId = localResId ?? targetResId;
  if (fallbackResId) {
    const resRow = tx.get<{ data: unknown }>('SELECT data FROM resources WHERE id = ?1', [fallbackResId]);
    if (typeof resRow?.data === 'string') {
      return { body: resRow.data, isRawResourceData: true };
    }
  }
  return { body: null, isRawResourceData: false };
}

export function captureLocalLinkedNoteConflictBeforeOverwrite(
  tx: SqlExecutor,
  tableName: string,
  recordId: string,
): Record<string, DbJson> | null {
  if (tableName !== 'resources' || !tableExists(tx, 'notes')) return null;
  const linkedNote = tx.get<{ id: string }>('SELECT id FROM notes WHERE resource_id = ?1', [recordId]);
  if (!linkedNote?.id) return null;
  const rawLocalNote = latestConflictSideData(tx, 'notes', linkedNote.id, 'local');
  if (!rawLocalNote) return null;
  try {
    const parsed = parseJsonLossless(rawLocalNote);
    if (isJsonObject(parsed)) return parsed;
  } catch (_err) {
    void _err;
  }
  return null;
}

export function createLocalConflictCopy(
  tx: SqlExecutor,
  tableName: string,
  recordId: string,
  idColumn: string,
  now: string,
  epochMs: number,
  recordedLocalSnapshot: Record<string, DbJson>,
  capturedLocalNoteBody: { body: string | null; isRawResourceData: boolean },
  capturedLocalLinkedNote: Record<string, DbJson> | null,
  conflictCopyLabel = DEFAULT_CONFLICT_COPY_LABEL_ZH,
): void {
  const dateStr = formatConflictCopyDate(epochMs);
  const cloneId = globalThis.crypto.randomUUID();
  const shortTag = cloneId.slice(0, 4);

  if (tableName === 'notes') {
    const clonedNote: Record<string, DbJson> = { ...recordedLocalSnapshot };
    clonedNote.title = appendConflictCopyLabel(
      typeof recordedLocalSnapshot.title === 'string' ? recordedLocalSnapshot.title : '',
      dateStr,
      shortTag,
      conflictCopyLabel,
    );
    if (tableExists(tx, 'resources') && tableHasColumn(tx, 'notes', 'resource_id')) {
      const cloneResId = globalThis.crypto.randomUUID();
      const origResId = typeof recordedLocalSnapshot.resource_id === 'string'
        ? recordedLocalSnapshot.resource_id
        : null;
      const origResRow = origResId
        ? tx.get<Record<string, unknown>>('SELECT * FROM resources WHERE id = ?1', [origResId])
        : undefined;
      const rawBody = capturedLocalNoteBody.body ?? '';
      const finalResData = capturedLocalNoteBody.isRawResourceData
        ? rawBody
        : encodeResourceDataPreservingShape(tx, origResRow?.data, rawBody);
      const nextHash = createHasherSync('SHA-256').update(`${cloneId}\0${finalResData}`).digestHex();
      const clonedRes: Record<string, DbJson> = {};
      if (origResRow) {
        for (const [k, v] of Object.entries(origResRow)) {
          clonedRes[k] = (v ?? null) as DbJson;
        }
      }
      clonedRes.id = cloneResId;
      clonedRes.hash = nextHash;
      clonedRes.type = typeof clonedRes.type === 'string' && clonedRes.type ? clonedRes.type : 'note';
      clonedRes.source_id = cloneId;
      clonedRes.source_table = 'notes';
      clonedRes.data = finalResData;
      insertClonedTableRow(tx, 'resources', clonedRes, 'id', cloneResId, now, epochMs);
      clonedNote.resource_id = cloneResId;
    }
    insertClonedTableRow(tx, 'notes', clonedNote, idColumn, cloneId, now, epochMs);
    cloneNoteAuxiliaryRows(tx, recordId, cloneId, now, epochMs);
    return;
  }

  if (tableName === 'resources') {
    const linkedNote = tableExists(tx, 'notes')
      ? tx.get<Record<string, unknown>>('SELECT * FROM notes WHERE resource_id = ?1', [recordId])
      : undefined;
    const localDataStr = typeof recordedLocalSnapshot.data === 'string' ? recordedLocalSnapshot.data : '';
    if (linkedNote && typeof linkedNote.id === 'string') {
      const cloneNoteId = globalThis.crypto.randomUUID();
      const cloneResId = cloneId;
      const nextHash = createHasherSync('SHA-256').update(`${cloneNoteId}\0${localDataStr}`).digestHex();
      const clonedRes: Record<string, DbJson> = {
        ...recordedLocalSnapshot,
        id: cloneResId,
        hash: nextHash,
        source_id: cloneNoteId,
        source_table: 'notes',
      };
      insertClonedTableRow(tx, 'resources', clonedRes, 'id', cloneResId, now, epochMs);

      const baseNote: Record<string, DbJson> = {};
      for (const [k, v] of Object.entries(linkedNote)) {
        baseNote[k] = (v ?? null) as DbJson;
      }
      if (capturedLocalLinkedNote) {
        for (const [k, v] of Object.entries(capturedLocalLinkedNote)) {
          if (k !== 'content_md') baseNote[k] = v;
        }
      }
      baseNote.id = cloneNoteId;
      baseNote.resource_id = cloneResId;
      baseNote.title = appendConflictCopyLabel(
        typeof baseNote.title === 'string' ? baseNote.title : '',
        dateStr,
        shortTag,
        conflictCopyLabel,
      );
      insertClonedTableRow(tx, 'notes', baseNote, 'id', cloneNoteId, now, epochMs);
      cloneNoteAuxiliaryRows(tx, linkedNote.id, cloneNoteId, now, epochMs);
      return;
    }

    const nextHash = createHasherSync('SHA-256').update(`${cloneId}\0${localDataStr}`).digestHex();
    const clonedRes: Record<string, DbJson> = {
      ...recordedLocalSnapshot,
      id: cloneId,
      hash: nextHash,
    };
    insertClonedTableRow(tx, 'resources', clonedRes, idColumn, cloneId, now, epochMs);
    return;
  }

  const copy: Record<string, DbJson> = { ...recordedLocalSnapshot };
  if (tableName === 'anki_cards') {
    if (typeof copy.text === 'string' && copy.text.trim().length > 0) {
      copy.text = appendConflictCopyLabel(copy.text, dateStr, shortTag, conflictCopyLabel);
      if (typeof copy.front === 'string' && copy.front.trim().length > 0) {
        copy.front = appendConflictCopyLabel(copy.front, dateStr, shortTag, conflictCopyLabel);
      }
    } else if (typeof copy.front === 'string') {
      copy.front = appendConflictCopyLabel(copy.front, dateStr, shortTag, conflictCopyLabel);
    } else if (typeof copy.back === 'string') {
      copy.back = appendConflictCopyLabel(copy.back, dateStr, shortTag, conflictCopyLabel);
    }
    insertClonedTableRow(tx, 'anki_cards', copy, idColumn, cloneId, now, epochMs);
    return;
  }

  if (tableName === 'questions') {
    if (Object.hasOwn(copy, 'source_key')) copy.source_key = null;
    if (typeof copy.question_label === 'string' && copy.question_label.trim().length > 0) {
      copy.question_label = appendConflictCopyLabel(copy.question_label, dateStr, shortTag, conflictCopyLabel);
    } else if (typeof copy.content === 'string') {
      copy.content = appendConflictCopyLabel(copy.content, dateStr, shortTag, conflictCopyLabel);
    } else if (typeof copy.title === 'string') {
      copy.title = appendConflictCopyLabel(copy.title, dateStr, shortTag, conflictCopyLabel);
    }
    insertClonedTableRow(tx, 'questions', copy, idColumn, cloneId, now, epochMs);
    return;
  }

  if (tableName === 'mistakes') {
    if (Object.hasOwn(copy, 'irec_card_id')) copy.irec_card_id = null;
    if (typeof copy.mistake_summary === 'string' && copy.mistake_summary.trim().length > 0) {
      copy.mistake_summary = appendConflictCopyLabel(copy.mistake_summary, dateStr, shortTag, conflictCopyLabel);
    } else if (typeof copy.user_question === 'string') {
      copy.user_question = appendConflictCopyLabel(copy.user_question, dateStr, shortTag, conflictCopyLabel);
    } else if (typeof copy.title === 'string') {
      copy.title = appendConflictCopyLabel(copy.title, dateStr, shortTag, conflictCopyLabel);
    }
    insertClonedTableRow(tx, 'mistakes', copy, idColumn, cloneId, now, epochMs);
    return;
  }

  const labelColumns = ['title', 'name', 'file_name', 'front', 'text', 'user_question', 'content', 'question_label', 'label'];
  for (const col of labelColumns) {
    if (typeof copy[col] === 'string' && (copy[col] as string).trim().length > 0) {
      copy[col] = appendConflictCopyLabel(copy[col] as string, dateStr, shortTag, conflictCopyLabel);
      break;
    }
  }
  insertClonedTableRow(tx, tableName, copy, idColumn, cloneId, now, epochMs);
}
