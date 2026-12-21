import { forgetRestoredKey, RESTORED_PENDING } from './restored-source.ts';
import { defineQuery, StorageError, type CoordinatedDatabaseName, type SqlExecutor } from '../../../platform/storage/api.ts';
import type { RecordConflictCountEntry } from '../api.ts';
import { PENDING_CARD_REVIEW, PENDING_CASCADE, pendingOwnerDecisions } from './apply-quarantine.ts';
import { hasSyncTable } from './query-databases.ts';
import { answerDecisions } from './answer-decisions.ts';
import { reviewOwner, type EngineChange } from '../src/change-payload.ts';
import { cascadeDatabase, cascadeMarker, cascadeMembers, cascadeParent, heldCascadeIds } from './cascade-members.ts';
import { isJsonObject, parseJsonLossless } from '../../../platform/util/lossless-json.ts';
import { ambiguousLegacyEditId, logicalSyncRecordKey, tableExists, tableHasColumn, tableInfo } from './sqlite-values.ts';

/** An exact key is also held by a conflict that only recorded its legacy projection. */
export function unresolvedUploadKeyMatches(keys: ReadonlySet<string>, table: string, id: string): boolean {
  if (keys.has(logicalSyncRecordKey(table, id))) return true;
  if (table === 'mastery_events' && id.startsWith('me_qbank_')) {
    const submission = id.slice('me_qbank_'.length);
    if (keys.has(logicalSyncRecordKey('answer_submissions', submission))) return true;
    const correction = /^(as_[A-Za-z0-9_-]{10})_r[1-9][0-9]*$/u.exec(submission);
    if (correction && keys.has(logicalSyncRecordKey('answer_submissions', correction[1]!))) return true;
  }
  const legacy = ambiguousLegacyEditId(table, id);
  return legacy !== undefined && keys.has(logicalSyncRecordKey(table, legacy));
}

export function reviewChildKeys(db: SqlExecutor, id: string, visit: (table: string, recordId: string) => void) {
  for (const table of ['fsrs_card_states', 'fsrs_review_logs']) {
    if (!tableHasColumn(db, table, 'anki_card_id')) continue;
    const sql = table === 'fsrs_card_states'
      ? 'SELECT id FROM fsrs_card_states WHERE anki_card_id=?1'
      : 'SELECT id FROM fsrs_review_logs WHERE anki_card_id=?1';
    for (const row of db.all<{ id: string }>(sql, [id])) {
      visit(table, row.id);
      if (table === 'fsrs_review_logs') visit('fsrs7_log_memory', row.id);
    }
  }
}

export function reviewConflictKeys(db: SqlExecutor, id: string, visit: (table: string, recordId: string) => void) {
  reviewChildKeys(db, id, visit);
  if (!tableHasColumn(db, '__sync_quarantine', 'error')) return;
  for (const row of db.all<{ table_name: string; record_id: string }>(
    'SELECT table_name,record_id FROM __sync_quarantine WHERE error=?1', [PENDING_CARD_REVIEW + id],
  )) visit(row.table_name, row.record_id);
}

/** Records held until conflicts on the record, its note, or the note's resource are resolved. */
export function unresolvedUploadKeys(db: SqlExecutor, keyOf = logicalSyncRecordKey): Set<string> {
  const rows = tableExists(db, '__sync_conflicts') ? db.all<ConflictUploadRow>(
    'SELECT table_name, record_id, data_json FROM __sync_conflicts WHERE resolved_at IS NULL',
  ) : [];
  const keys = conflictUploadKeys(db, rows, keyOf);
  if (!tableExists(db, '__sync_id_aliases')) return keys;
  // A quarantined purge may target either ID of an earlier file merge.
  // Until the user resolves it the visible row can still contain the other
  // import's resource. Publishing it would revive the deleted ID or owner.
  const held = tableExists(db, '__sync_quarantine') ? db.all<{ remote_id: string; canonical_id: string }>(
    `SELECT DISTINCT a.remote_id,a.canonical_id FROM __sync_quarantine q JOIN __sync_id_aliases a
       ON a.table_name='files' AND q.record_id IN (a.remote_id,a.canonical_id)
       WHERE q.table_name='files' AND q.operation='DELETE'`) : [];
  for (const row of rows) {
    if (row.table_name !== 'files' || row.data_json !== 'null') continue;
    held.push(...db.all<{ remote_id: string; canonical_id: string }>(
      "SELECT remote_id,canonical_id FROM __sync_id_aliases WHERE table_name='files' AND ? IN (remote_id,canonical_id)", [row.record_id]));
  }
  if (!held.length) return keys;
  const placements = ['folder_items', 'vfs_space_mounts'].filter(table => tableHasColumn(db, table, 'item_id'));
  for (const { remote_id, canonical_id } of held) {
    const pair = [remote_id, canonical_id];
    for (const id of pair) keys.add(keyOf('files', id));
    const resources = db.all<{ id: string }>(
      `SELECT id FROM resources WHERE source_table='files' AND source_id IN (?1,?2)
       UNION SELECT resource_id FROM files WHERE id IN (?1,?2) AND resource_id IS NOT NULL`, pair);
    for (const { id } of resources) keys.add(keyOf('resources', id));
    for (const table of placements) {
      const links = db.all<{ id: string }>(
        `SELECT id FROM ${table} WHERE item_id IN (?,?) AND item_type IN ('file','image','textbook')`, pair);
      for (const { id } of links) keys.add(keyOf(table, id));
    }
  }
  return keys;
}

interface ConflictUploadRow {
  table_name: string;
  record_id: string;
  data_json: string;
}

/** A plan belongs to the question, not to a particular submission. Pause it
 * while the answer is disputed, without changing or removing the user's plan.
 * A conflict on counters alone must still allow independent submissions. */
function disputedQuestions(
  db: SqlExecutor, rows: readonly ConflictUploadRow[], keys: Set<string>,
  keyOf: typeof logicalSyncRecordKey,
): Set<string> {
  const ids = new Set<string>(), questions = new Set<string>();
  for (const row of rows) {
    if (row.table_name !== 'answer_submissions') continue;
    ids.add(row.record_id);
    try {
      const snapshot = parseJsonLossless(row.data_json);
      if (isJsonObject(snapshot) && typeof snapshot.question_id === 'string') questions.add(snapshot.question_id);
    } catch {
      // Legacy snapshots can be unreadable. Still include the live answer.
      continue;
    }
  }
  if (!ids.size) return questions;
  const aliases = tableExists(db, '__sync_id_aliases');
  const live = tableHasColumn(db, 'answer_submissions', 'question_id');
  // A correction or deletion can be logged under either writer's ID.
  for (const id of ids) {
    keys.add(keyOf('answer_submissions', id));
    if (aliases) {
      for (const entry of db.all<{ id: string }>(
        `SELECT remote_id AS id FROM __sync_id_aliases WHERE table_name='answer_submissions' AND canonical_id=?1
         UNION SELECT canonical_id FROM __sync_id_aliases WHERE table_name='answer_submissions' AND remote_id=?1`, [id],
      )) ids.add(entry.id);
    }
    if (live) {
      const question = db.pluck<string>('SELECT question_id FROM answer_submissions WHERE id=?1', [id]);
      if (question) questions.add(question);
    }
  }
  return questions;
}

export function conflictUploadKeys(
  db: SqlExecutor, rows: readonly ConflictUploadRow[], keyOf = logicalSyncRecordKey,
  incoming: readonly EngineChange[] = [],
): Set<string> {
  const keys = new Set<string>();
  const questions = disputedQuestions(db, rows, keys, keyOf);
  if (questions.size) {
    const plans = tableHasColumn(db, 'review_plans', 'question_id');
    for (const id of questions) {
      keys.add(keyOf('questions', id));
      if (plans) {
        for (const plan of db.all<{ id: string }>('SELECT id FROM review_plans WHERE question_id=?1', [id])) {
          keys.add(keyOf('review_plans', plan.id));
        }
      }
    }
    for (const change of incoming) {
      if (change.table_name === 'review_plans' && isJsonObject(change.data)
        && typeof change.data.question_id === 'string' && questions.has(change.data.question_id)) {
        keys.add(keyOf('review_plans', change.record_id));
      }
    }
  }
  const noteIds = new Set<string>();
  const reviewIds = new Set<string>();
  const hasLinkedResource = rows.length > 0 && tableHasColumn(db, 'notes', 'resource_id');
  const hasResourceRelations = rows.some(row => row.table_name === 'resources')
    && tableHasColumn(db, 'note_learning_relations', 'id') && tableHasColumn(db, 'note_learning_relations', 'resource_id');
  for (const row of rows) {
    keys.add(keyOf(row.table_name, row.record_id));
    if (cascadeDatabase(row.table_name)) {
      const snapshot = parseJsonLossless(row.data_json);
      if (isJsonObject(snapshot) && isJsonObject(snapshot[cascadeMarker])) {
        for (const member of cascadeMembers(db, row.table_name, row.record_id).values()) {
          keys.add(keyOf(member.table_name, member.record_id));
        }
        for (const [child, id] of heldCascadeIds(db, row.table_name, row.record_id, snapshot)) {
          keys.add(keyOf(child, id));
        }
        if (tableHasColumn(db, '__sync_quarantine', 'error')) {
          for (const member of db.iterate<{ table_name: string; record_id: string }>(
            'SELECT table_name,record_id FROM __sync_quarantine WHERE error=?1',
            [PENDING_CASCADE + row.table_name + ':' + row.record_id],
          )) keys.add(keyOf(member.table_name, member.record_id));
        }
      }
    }
    if (row.table_name === 'anki_cards') reviewIds.add(row.record_id);
    if (row.table_name === 'resources') {
      if (hasLinkedResource) {
        const linkedNotes = db.all<{ id: string }>('SELECT id FROM notes WHERE resource_id = ?1', [row.record_id]);
        for (const note of linkedNotes) noteIds.add(note.id);
      }
      if (hasResourceRelations) {
        const relations = db.all<{ id: string }>('SELECT id FROM note_learning_relations WHERE resource_id = ?1', [row.record_id]);
        for (const relation of relations) keys.add(keyOf('note_learning_relations', relation.id));
      }
    }
    if (row.table_name !== 'notes') continue;
    noteIds.add(row.record_id);
    try {
      const snapshot = JSON.parse(row.data_json) as { resource_id?: unknown } | null;
      if (typeof snapshot?.resource_id === 'string') keys.add(keyOf('resources', snapshot.resource_id));
    } catch {
      // The conflict and its live dependents still block upload if a stored snapshot is malformed.
      continue;
    }
  }
  for (const id of reviewIds) reviewConflictKeys(db, id, (table, child) => keys.add(keyOf(table, child)));
  if (noteIds.size === 0) return keys;

  const dependents = ([
    ['note_document_revisions', 'version_id'],
    ['note_learning_relations', 'id'],
  ] as const).filter(([table, column]) => tableHasColumn(db, table, column) && tableHasColumn(db, table, 'note_id'));
  for (const noteId of noteIds) {
    keys.add(keyOf('notes', noteId));
    keys.add(keyOf('note_document_formats', noteId));
    if (hasLinkedResource) {
      const resourceId = db.pluck<string | null>('SELECT resource_id FROM notes WHERE id = ?1', [noteId]);
      if (resourceId != null) keys.add(keyOf('resources', resourceId));
    }
    for (const [table, column] of dependents) {
      const rows = db.all<{ id: string }>(`SELECT ${column} AS id FROM ${table} WHERE note_id = ?1`, [noteId]);
      for (const row of rows) keys.add(keyOf(table, row.id));
    }
  }
  return keys;
}

/** A transfer or rollback must respect pending decisions just like the
 * normal uploader. Include incoming children which have no local row yet. */
export function touchesPendingRecordDecision(db: SqlExecutor, changes: readonly EngineChange[]): boolean {
  if (!changes.length || !tableExists(db, '__sync_conflicts')) return false;
  const conflicts = db.all<ConflictUploadRow>(`SELECT table_name,record_id,data_json FROM __sync_conflicts
    WHERE resolved_at IS NULL AND table_name IN ('notes','resources','note_document_formats','note_document_revisions',
      'note_learning_relations','anki_cards','fsrs_card_states','fsrs_review_logs','fsrs7_log_memory',
      'document_tasks','todo_lists','todo_items','chat_v2_sessions','answer_submissions')`);
  if (!conflicts.length) return false;
  const held = conflictUploadKeys(db, conflicts, logicalSyncRecordKey, changes);
  return changes.some(change => {
    if (unresolvedUploadKeyMatches(held, change.table_name, change.record_id)) return true;
    const parent = cascadeParent(change);
    if (parent && held.has(parent)) return true;
    if (change.table_name === 'todo_items' && isJsonObject(change.data) && typeof change.data.parent_id === 'string'
        && held.has(logicalSyncRecordKey('todo_items', change.data.parent_id))) return true;
    const owner = reviewOwner(change);
    if (owner && unresolvedUploadKeyMatches(held, 'anki_cards', owner)) return true;
    if (!isJsonObject(change.data)) return false;
    return typeof change.data.note_id === 'string' && unresolvedUploadKeyMatches(held, 'notes', change.data.note_id)
      || change.table_name === 'notes' && typeof change.data.resource_id === 'string'
        && unresolvedUploadKeyMatches(held, 'resources', change.data.resource_id);
  });
}

export function checkPendingRecordDecisions(db: SqlExecutor, changes: readonly EngineChange[]) {
  if (touchesPendingRecordDecision(db, changes)) {
    throw new Error('[E_SYNC_PENDING_RECORD_DECISION] 请先在同步冲突列表处理对应记录，再重试本次操作。');
  }
}

/** Count tuples, including keys containing separators, before the VFS answer projection. */
export function countUnresolvedConflicts(db: SqlExecutor, name: CoordinatedDatabaseName = 'vfs'): RecordConflictCountEntry {
  // Empty pre-side tables are safe to count without upgrading their schema.
  if (!hasSyncTable(db, '__sync_conflicts') || !db.get('SELECT 1 FROM __sync_conflicts LIMIT 1')) {
    return { groups: 0, rows: 0 };
  }
  const row = db.one<{ groups: number; rows: number }>(
    `SELECT COUNT(*) AS groups, COALESCE(SUM(n), 0) AS rows FROM (
       SELECT COUNT(*) AS n FROM __sync_conflicts WHERE resolved_at IS NULL GROUP BY table_name, record_id
     )`,
  );
  const combined = name === 'vfs' && row.groups >= 3 ? pendingAnswerDecisions(db, true).length : 0;
  return { groups: row.groups - combined * 2, rows: row.rows };
}

export function sqliteTableExists(db: SqlExecutor, table: string): boolean {
  try {
    return Boolean(db.pluck("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)", [table]));
  } catch {
    return false; // commands_sync.rs:4157 unwrap_or(false)
  }
}

/** Older callers sent rounded JSON numbers for IDs outside the safe range.
 * Such a number can point to the adjacent row. Only accept the exact decimal. */
export function quarantineRowId(value: number | string): bigint {
  if (!Number.isSafeInteger(value) && !(typeof value === 'string' && /^-?(0|[1-9][0-9]{0,18})$/.test(value))) {
    throw new Error('隔离记录 ID 无效，请刷新列表后重试');
  }
  const id = BigInt(value);
  if (id !== BigInt.asIntN(64, id)) throw new Error('隔离记录 ID 超出范围');
  return id;
}

export function discardQuarantine(db: SqlExecutor, id: number | bigint): boolean {
  const { sql, params } = pendingOwnerDecisions(db);
  return db.run(`DELETE FROM __sync_quarantine WHERE id NOT IN (${sql}) AND id=?${params.length + 1}`, [...params, id]).changes > 0;
}

export function discardAllQuarantine(db: SqlExecutor): number {
  const { sql, params } = pendingOwnerDecisions(db);
  return db.run(`DELETE FROM __sync_quarantine WHERE id NOT IN (${sql})`, params).changes;
}

/** commands_sync.rs:5040-5045. Callers treat SQL errors as zero. */
export function purgeResolvedConflicts(db: SqlExecutor, cutoff: string): number {
  const marker = tableHasColumn(db, '__sync_conflicts', 'resolution');
  return db.run(
    'DELETE FROM __sync_conflicts WHERE resolved_at IS NOT NULL AND resolved_at < ?1'
      + (marker ? ' AND resolution IS NOT ?2' : ''),
    marker ? [cutoff, RESTORED_PENDING] : [cutoff],
  ).changes;
}

export interface QuarantineRow {
  id: bigint;
  source_device_id: string;
  source_seq: bigint;
  table_name: string;
  record_id: string;
  operation: string;
  payload_json: string | null;
  error: string;
  attempts: bigint;
  first_seen: string;
  last_attempt: string;
}

/** commands_sync.rs:4192-4216. Errors surface to the caller with command-level context. */
export function listQuarantineRows(db: SqlExecutor): QuarantineRow[] {
  const { sql, params } = pendingOwnerDecisions(db);
  return readList(db,
    `SELECT id, source_device_id, source_seq, table_name, record_id, operation,
            payload_json, error, attempts, first_seen, last_attempt
     FROM __sync_quarantine WHERE id NOT IN (${sql})`, '隔离区', row => ({
    id: integer(row, 'id', 0), source_device_id: text(row, 'source_device_id', 1),
    source_seq: integer(row, 'source_seq', 2), table_name: text(row, 'table_name', 3),
    record_id: text(row, 'record_id', 4), operation: text(row, 'operation', 5),
    payload_json: nullableText(row, 'payload_json', 6), error: text(row, 'error', 7),
    attempts: integer(row, 'attempts', 8), first_seen: text(row, 'first_seen', 9),
    last_attempt: text(row, 'last_attempt', 10),
  }), params);
}

export interface RecordConflictRow {
  id: bigint;
  table_name: string;
  record_id: string;
  side: string;
  data_json: string;
  winning_device_id: string | null;
  losing_device_id: string | null;
  detected_at: string;
  resolved_at: string | null;
  resolution: string | null;
}

/** commands_sync.rs:4439-4445. */
export function listUnresolvedConflictRows(
  db: SqlExecutor, { gradesOnly = false, verify = false }: { gradesOnly?: boolean; verify?: boolean } = {},
): RecordConflictRow[] {
  // Older side-based tables can be displayed before the next write adds metadata.
  const columns = new Set(tableInfo(db, '__sync_conflicts').map(column => column.name));
  // A populated pre-side table needs its normal migration before it can be resolved.
  if (verify && !columns.has('side') && columns.has('id') && !db.get('SELECT 1 FROM __sync_conflicts LIMIT 1')) return [];
  const optional = (name: string, fallback = 'NULL') => columns.has(name) ? name : `${fallback} AS ${name}`;
  return readList(db,
    `SELECT id, table_name, record_id, side, data_json, ${optional('winning_device_id')},
            ${optional('losing_device_id')}, ${optional('detected_at', "''")}, resolved_at, ${optional('resolution')}
     FROM __sync_conflicts
     WHERE resolved_at IS NULL
     ${gradesOnly ? "AND table_name IN ('questions','answer_submissions','mastery_events')" : ''}
     ORDER BY detected_at DESC`, '冲突', row => ({
    id: integer(row, 'id', 0), table_name: text(row, 'table_name', 1),
    record_id: text(row, 'record_id', 2), side: text(row, 'side', 3),
    data_json: text(row, 'data_json', 4), winning_device_id: nullableText(row, 'winning_device_id', 5),
    losing_device_id: nullableText(row, 'losing_device_id', 6), detected_at: text(row, 'detected_at', 7),
    resolved_at: nullableText(row, 'resolved_at', 8), resolution: nullableText(row, 'resolution', 9),
  }), [], verify ? { allowMalformedLegacyRows: !columns.has('data_hash') } : undefined);
}

export function pendingAnswerDecisions(db: SqlExecutor, verify = false) {
  if (!db.pluck("SELECT 1 FROM __sync_conflicts WHERE table_name='answer_submissions' AND resolved_at IS NULL LIMIT 1")) return [];
  return answerDecisions(listUnresolvedConflictRows(db, { gradesOnly: true, verify }));
}

/** commands_sync.rs:4635：读取未解决冲突行的 generation。 */
export function listUnresolvedConflictIds(db: SqlExecutor, tableName: string, recordId: string): bigint[] {
  return db.all(defineQuery<[string, string], { id: bigint }>(
    `SELECT id FROM __sync_conflicts
     WHERE table_name = ?1 AND record_id = ?2 AND resolved_at IS NULL
      ORDER BY id ASC`, { options: { safeIntegers: true } }),
    [tableName, recordId],
  ).map(row => row.id);
}

export function unresolvedSnapshots(db: SqlExecutor, tableName: string, recordId: string) {
  return db.all(defineQuery<[string, string], {
    id: bigint; side: string; data_json: string; winning_device_id: string | null; losing_device_id: string | null;
  }>(
    `SELECT id, side, data_json, winning_device_id, losing_device_id FROM __sync_conflicts
     WHERE table_name = ?1 AND record_id = ?2 AND resolved_at IS NULL
     ORDER BY id DESC`, { options: { safeIntegers: true } }),
    [tableName, recordId],
  );
}

/** commands_sync.rs:4652：读取某侧最新快照。 */
export function latestConflictSideData(
  db: SqlExecutor,
  tableName: string,
  recordId: string,
  side: string,
): string | null {
  return db.pluck<string>(
    `SELECT data_json FROM __sync_conflicts
     WHERE table_name = ?1 AND record_id = ?2 AND side = ?3 AND resolved_at IS NULL
     ORDER BY id DESC LIMIT 1`,
    [tableName, recordId, side],
  ) ?? null;
}

/** commands_sync.rs:4885/4958：标记一条冲突已解决，返回受影响行数。 */
export function markConflictResolved(
  db: SqlExecutor,
  conflictId: number | bigint,
  tableName: string,
  recordId: string,
  resolvedAt: string,
  resolution: string,
): number {
  const changed = db.run(
    `UPDATE __sync_conflicts
     SET resolved_at = ?1, resolution = ?2
     WHERE id = ?3 AND table_name = ?4 AND record_id = ?5
       AND resolved_at IS NULL`,
    [resolvedAt, resolution, conflictId, tableName, recordId],
  ).changes;
  if (changed && !db.get('SELECT 1 FROM __sync_conflicts WHERE table_name=?1 AND record_id=?2 AND resolved_at IS NULL',
    [tableName, recordId])) forgetRestoredKey(db, tableName, recordId);
  return changed;
}

/** commands_sync.rs:4332：按 id 升序列出隔离项。 */
export function listQuarantineIds(db: SqlExecutor): bigint[] {
  const { sql, params } = pendingOwnerDecisions(db);
  return readList(db, `SELECT id FROM __sync_quarantine WHERE id NOT IN (${sql}) ORDER BY id`, '批量', row => integer(row, 'id', 0), params);
}

type RawRow = Record<string, unknown>;
const detail = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** Queue verification must not turn a failed SQLite step into a successful partial result.
 * Keep individually readable rows in mixed legacy tables and the retry-all decoding contract.
 */
function readList<T>(
  db: SqlExecutor, sql: string, kind: '隔离区' | '冲突' | '批量', decode: (row: RawRow) => T,
  params: string[] = [], verify?: { allowMalformedLegacyRows: boolean },
): T[] {
  const result: T[] = [];
  let decodeError: string | undefined;
  try {
    for (const row of db.iterate(defineQuery<string[], RawRow>(sql, { options: { safeIntegers: true } }), params)) {
      try { result.push(decode(row)); }
      catch (error) {
        if (kind === '隔离区') throw new Error(`读取隔离记录失败: ${detail(error)}`);
        if (verify) {
          if (!verify.allowMalformedLegacyRows) throw new Error(`读取冲突记录失败: ${detail(error)}`);
          decodeError ??= detail(error);
        }
      }
    }
  } catch (error) {
    if (error instanceof StorageError) {
      if (error.phase === 'prepare') throw new Error(`准备${kind}查询失败: ${error.message}`);
      if (error.phase === 'bind') throw new Error(`执行${kind}查询失败: ${error.message}`);
      if (error.phase === 'execute') {
        if (kind === '隔离区') throw new Error(`读取隔离记录失败: ${error.message}`);
        if (verify) throw new Error(`读取冲突记录失败: ${error.message}`);
        return result;
      }
    }
    throw error;
  }
  if (decodeError && !result.length) throw new Error(`读取冲突记录失败: ${decodeError}`);
  return result;
}

function invalidColumn(row: RawRow, name: string, index: number): never {
  const value = row[name];
  const type = value === null ? 'Null' : typeof value === 'string' ? 'Text'
    : typeof value === 'bigint' ? 'Integer' : typeof value === 'number' ? 'Real' : 'Blob';
  throw new Error(`Invalid column type ${type} at index: ${index}, name: ${name}`);
}
function integer(row: RawRow, name: string, index: number): bigint {
  const value = row[name];
  if (typeof value !== 'bigint') return invalidColumn(row, name, index);
  return value;
}
function text(row: RawRow, name: string, index: number): string {
  const value = row[name];
  if (typeof value !== 'string') return invalidColumn(row, name, index);
  return value;
}
function nullableText(row: RawRow, name: string, index: number): string | null {
  return row[name] === null ? null : text(row, name, index);
}
