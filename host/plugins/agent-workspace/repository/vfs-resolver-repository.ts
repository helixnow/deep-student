/**
 * `chat_v2/vfs_resolver.rs` 的 SQL 只读访问层。
 *
 * 与 Rust 一样，VFS 库是同一连接上的同步查询；错误在调用方按 Rust 的
 * `match conn.query_row(..)` 分支处理（有的分支降级为空，有的视为未找到）。
 * SQL 集中在本目录，符合 host 边界规则。
 */
import type { VfsResourceRef } from '../src/vfs-resolver/model.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';

// A restored database may predate soft deletion on just one of the joined
// tables. Probe this connection, never retry a failed read without its filters.
function hasColumn(db: SqlExecutor, table: string, column: string): boolean {
  return Boolean(db.pluck('SELECT 1 FROM pragma_table_info(?1) WHERE name = ?2', [table, column]));
}

const locationTypes: Record<string, string> = {
  notes: "'note'", files: "'file', 'image', 'textbook'", exam_sheets: "'exam'",
  essays: "'essay'", essay_sessions: "'essay_session', 'essay'", translations: "'translation'",
  mindmaps: "'mindmap'", insights: "'insightcard', 'insight_card'",
};

/** A synced folder may arrive in the trash before its children. An item
 * without a folder is standalone. For a linked item require a path to a live
 * root. UNION terminates even for old cyclic directory links. */
function liveLocationSql(db: SqlExecutor, table: string, alias: string): string {
  const types = locationTypes[table];
  if (!types || !hasColumn(db, 'folder_items', 'deleted_at') || !hasColumn(db, 'folders', 'deleted_at')) return '1';
  const linked = `fi.item_id = ${alias}.id AND fi.item_type IN (${types}) AND fi.deleted_at IS NULL`;
  return `(NOT EXISTS (SELECT 1 FROM folder_items fi WHERE ${linked})
    OR EXISTS (SELECT 1 FROM folder_items fi WHERE ${linked} AND (fi.folder_id IS NULL OR EXISTS (
      WITH RECURSIVE parents(id, parent_id) AS (
        SELECT id, parent_id FROM folders WHERE id = fi.folder_id AND deleted_at IS NULL
        UNION SELECT f.id, f.parent_id FROM folders f JOIN parents p ON f.id = p.parent_id WHERE f.deleted_at IS NULL
      ) SELECT 1 FROM parents WHERE parent_id IS NULL))))`;
}

function liveRowSql(db: SqlExecutor, table: string, alias: string): string {
  const active = hasColumn(db, table, 'deleted_at') ? `${alias}.deleted_at IS NULL` : '1';
  return `${active} AND ${liveLocationSql(db, table, alias)}`;
}

// Files, exams and individual essay rounds may have no parent in older data.
// Only an actual tombstone on their own link makes them unavailable.
function liveParentSql(db: SqlExecutor, table: string, alias: string, column = 'resource_id',
  parent = 'resources'): string {
  if (!hasColumn(db, table, column) || !hasColumn(db, parent, 'deleted_at')) return '1';
  return `NOT EXISTS (SELECT 1 FROM ${parent} p WHERE p.id = ${alias}.${column} AND NOT (${liveRowSql(db, parent, 'p')}))`;
}

function fileColumns(db: SqlExecutor): Set<string> {
  return new Set(db.all<{ name: string }>("SELECT name FROM pragma_table_info('files')").map(row => row.name));
}

/** Share the same live file selection for cached text, previews and binary reads.
 * A resource can have more than one file. An explicit file id must never resolve
 * to another file when that exact row is in the trash. */
function fileWhereSql(db: SqlExecutor, columns = fileColumns(db)): string {
  const status = columns.has('status') ? "AND f.status IS NOT 'deleted'" : '';
  const live = columns.has('deleted_at') ? 'AND f.deleted_at IS NULL' : '';
  const alias = columns.has('resource_id')
    ? 'OR (f.resource_id = ?1 AND NOT EXISTS (SELECT 1 FROM files WHERE id = ?1))' : '';
  const owner = columns.has('resource_id') && hasColumn(db, 'resources', 'deleted_at')
    ? 'AND NOT EXISTS (SELECT 1 FROM resources r WHERE r.id = f.resource_id AND r.deleted_at IS NOT NULL)' : '';
  return `WHERE (f.id = ?1 ${alias}) ${live} ${status} ${owner} AND ${liveLocationSql(db, 'files', 'f')}
    ORDER BY f.id LIMIT 1`;
}

/** Match the synced VFS listing. Stop at the first local row, even if it
 * is in the trash. UNION also terminates a cycle of unresolved remote ids. */
function syncedId(db: SqlExecutor, table: 'files' | 'resources', id: string): string {
  if (!hasColumn(db, '__sync_id_aliases', 'canonical_id')) return id;
  return db.pluck<string>(`WITH RECURSIVE chain(id) AS (
    SELECT ?1 UNION SELECT a.canonical_id FROM __sync_id_aliases a JOIN chain c ON c.id = a.remote_id
      WHERE a.table_name = ?2 AND NOT EXISTS (SELECT 1 FROM ${table} t WHERE t.id = c.id)
    ) SELECT c.id FROM chain c JOIN ${table} t ON c.id = t.id LIMIT 1`, [id, table]) ?? id;
}

function singleSourcePointer(db: SqlExecutor, resourceId: string) {
  const row = db.get<{ source: string; data: string }>(`SELECT source_id AS source, data FROM resources r
    WHERE id = ?1 AND ${liveRowSql(db, 'resources', 'r')}`, [resourceId]);
  if (!row?.source || !row.data || row.source.startsWith('res_')) return null;
  const data = JSON.parse(row.data);
  if (!Array.isArray(data?.refs) || data.refs.length !== 1 || data.folderId != null || data.truncated === true
    || (data.totalCount != null && data.totalCount !== 1)) return null;
  const pointer = data.refs[0];
  if (pointer?.sourceId !== row.source || pointer.snippet != null) return null;
  const type = pointer.type;
  const kind = type && typeof type === 'object' && Object.keys(type).length === 1 && Object.values(type)[0] === null
    ? Object.keys(type)[0] : type;
  return { sourceId: row.source, type: kind, hash: pointer.resourceHash };
}

export interface FileBinding {
  id: string;
  resourceId?: string | null;
  resourceHash?: string | null;
  blobHash?: string | null;
  compressedBlobHash?: string | null;
  contentHash?: string | null;
  sha256?: string | null;
}

/** A stable file id can be rebound to new bytes while a document is being
 * parsed. Read the binding and its visibility together, including for aliases. */
export function readableFileBinding(db: SqlExecutor, sourceId: string, type?: VfsResourceRef['type']): FileBinding | null {
  try {
    if (typeof db.all !== 'function') return { id: sourceId };
    const columns = fileColumns(db);
    // Providers without a local files table own the content lookup themselves.
    if (!columns.has('id')) return { id: sourceId };
    const fields = ['f.id'];
    if (columns.has('resource_id')) {
      fields.push('f.resource_id AS resourceId');
      if (hasColumn(db, 'resources', 'hash')) {
        fields.push('(SELECT r.hash FROM resources r WHERE r.id = f.resource_id) AS resourceHash');
      }
    }
    if (columns.has('blob_hash')) fields.push('f.blob_hash AS blobHash');
    if (columns.has('compressed_blob_hash')) fields.push('f.compressed_blob_hash AS compressedBlobHash');
    if (columns.has('content_hash')) fields.push('f.content_hash AS contentHash');
    if (columns.has('sha256')) fields.push('f.sha256');
    const sql = `SELECT ${fields.join(', ')} FROM files f ${fileWhereSql(db, columns)}`;
    const file = db.get<FileBinding>(sql, [sourceId]);
    if (file) return file;
    if (!sourceId.startsWith('res_')) {
      const id = syncedId(db, 'files', sourceId);
      return id !== sourceId ? db.get<FileBinding>(sql, [id]) ?? null : null;
    }
    const resourceId = syncedId(db, 'resources', sourceId);
    if (resourceId !== sourceId) {
      const current = db.get<FileBinding>(sql, [resourceId]);
      if (current) return current;
    }
    const pointer = singleSourcePointer(db, resourceId);
    if (!pointer || !['file', 'image', 'textbook'].includes(pointer.type) || (type && pointer.type !== type)) return null;
    const target = db.get<FileBinding>(sql, [syncedId(db, 'files', pointer.sourceId)]);
    if (!target || (pointer.hash && pointer.hash !== (target.contentHash || target.sha256)
      && (target.blobHash || pointer.hash !== target.resourceHash))) return null;
    return target;
  } catch {
    return null;
  }
}

export function sameFileBinding(before: FileBinding, after: FileBinding | null): boolean {
  return after !== null && before.id === after.id && before.resourceId === after.resourceId
    && before.resourceHash === after.resourceHash && before.blobHash === after.blobHash
    && before.compressedBlobHash === after.compressedBlobHash && before.contentHash === after.contentHash
    && before.sha256 === after.sha256;
}

export function readableFileId(db: SqlExecutor, sourceId: string): string | null {
  return readableFileBinding(db, sourceId)?.id ?? null;
}

const ownerTables = {
  file: 'files', textbook: 'files', image: 'files', note: 'notes', essay: 'essays',
  exam: 'exam_sheets', translation: 'translations', mindmap: 'mindmaps', insightcard: 'insights',
} as const;

/** A stable business id stays authoritative, including a removed one. Older
 * snapshots sometimes kept only a resource id or an unrecognised local id.
 * Resolve those through a current owner of the requested type, never via an
 * arbitrary resources.source_id left behind by deduplication. */
export function resolveVfsSource(db: SqlExecutor, ref: VfsResourceRef): VfsResourceRef | null {
  if (ref.type === 'retrieval') return ref;
  const alias = ref.sourceId.startsWith('res_');
  const table = ownerTables[ref.type];
  try {
    if (!alias && (!ref.resourceId || /^(?:file|att|tb|note|essay|tr|exam|mm|ic|fld)_/.test(ref.sourceId))) {
      if (table !== 'files') return ref;
      const id = syncedId(db, 'files', ref.sourceId);
      return id === ref.sourceId ? ref : { ...ref, sourceId: id };
    }
    if (alias && ref.resourceId && ref.resourceId !== ref.sourceId) return null;
    if (!alias && db.pluck(`SELECT 1 FROM ${table} WHERE id = ?1`, [ref.sourceId])) return ref;
    const resourceId = syncedId(db, 'resources', alias ? ref.sourceId : ref.resourceId!);
    if (table === 'files') {
      const file = readableFileBinding(db, resourceId, ref.type);
      return file ? { ...ref, sourceId: file.id } : null;
    }
    let owner: string | undefined;
    if (table === 'insights') {
      owner = db.pluck<string>(`SELECT i.id FROM insights i JOIN insight_revisions rev ON i.current_revision_id = rev.id
        WHERE rev.resource_id = ?1 AND ${liveRowSql(db, 'insights', 'i')}
          AND ${liveRowSql(db, 'insight_revisions', 'rev')} ORDER BY i.id LIMIT 1`, [resourceId]);
    } else {
      const parent = table === 'essays' ? liveParentSql(db, table, 't', 'session_id', 'essay_sessions') : '1';
      owner = db.pluck<string>(`SELECT t.id FROM ${table} t WHERE t.resource_id = ?1
        AND ${liveRowSql(db, table, 't')} AND ${parent} ORDER BY t.id LIMIT 1`, [resourceId]);
    }
    if (owner) return { ...ref, sourceId: owner };
    const pointer = singleSourcePointer(db, resourceId);
    return pointer?.type === ref.type ? { ...ref, sourceId: pointer.sourceId } : null;
  } catch {
    return null;
  }
}

/** Capture every binary source before the first parser or OPFS await. A
 * later file might already have been replaced when its turn arrives. Text
 * resources (including essay rounds and questions) intentionally read live. */
export function captureVfsSource(db: SqlExecutor, input: VfsResourceRef) {
  if (input.type !== 'file' && input.type !== 'image' && input.type !== 'textbook') {
    return () => resolveVfsSource(db, input);
  }
  const ref = resolveVfsSource(db, input);
  if (!ref) return () => null;
  const before = readableFileBinding(db, ref.sourceId);
  return () => {
    if (ref !== input && resolveVfsSource(db, input)?.sourceId !== ref.sourceId) return null;
    const after = readableFileBinding(db, ref.sourceId);
    // Keep the existing missing-image / textbook feedback for absent rows.
    if (before === null ? after !== null : !sameFileBinding(before, after)) return null;
    return ref;
  };
}

export interface TextbookFileRow {
  fileName: string | null;
  pageCount: number | null;
  ocrPagesJson: string | null;
  extractedText: string | null;
  previewJson: string | null;
}

/** `resolve_textbook`：按 id 优先、resource_id 兜底取一行。 */
export function textbookFileRow(db: SqlExecutor, sourceId: string): TextbookFileRow | null {
  try {
    const row = db.get<{
      fileName: string | null;
      pageCount: number | null;
      ocrPagesJson: string | null;
      extractedText: string | null;
      previewJson: string | null;
    }>(
      'SELECT file_name AS fileName, page_count AS pageCount, ocr_pages_json AS ocrPagesJson, extracted_text AS extractedText, preview_json AS previewJson FROM files f ' +
      fileWhereSql(db),
      [sourceId],
    );
    if (!row) return null;
    return {
      fileName: row.fileName ?? null,
      pageCount: row.pageCount ?? null,
      ocrPagesJson: row.ocrPagesJson ?? null,
      extractedText: row.extractedText ?? null,
      previewJson: row.previewJson ?? null,
    };
  } catch (error) {
    return null;
  }
}

/** `resolve_question_image_blob`：`files` 表按 id / resource_id 兜底。 */
export function questionImageBlobHash(db: SqlExecutor, fileId: string): string | null {
  try {
    const value = db.pluck<string | null>(
      'SELECT COALESCE(compressed_blob_hash, blob_hash) FROM files f ' + fileWhereSql(db),
      [fileId],
    );
    return value ?? null;
  } catch (error) {
    return null;
  }
}

export interface ExamQuestionRow {
  label: string;
  content: string;
  status: string;
  difficulty: string | null;
  questionType: string | null;
  answer: string | null;
  explanation: string | null;
  userNote: string | null;
  userAnswer: string | null;
  attemptCount: number;
  correctCount: number;
  tags: string;
}

/** `build_exam_questions_ssot_block` 的题目查询；prepare/query 失败返回 null。 */
export function examQuestionRows(db: SqlExecutor, examId: string, limit: number): ExamQuestionRow[] | null {
  try {
    const rows = db.all<{
      label: string;
      content: string;
      status: string;
      difficulty: string | null;
      questionType: string | null;
      answer: string | null;
      explanation: string | null;
      userNote: string | null;
      userAnswer: string | null;
      attemptCount: number;
      correctCount: number;
      tags: string;
    }>(
      "SELECT COALESCE(question_label, '') AS label, COALESCE(content, '') AS content, COALESCE(status, 'new') AS status, " +
      'difficulty, question_type AS questionType, answer, explanation, user_note AS userNote, user_answer AS userAnswer, ' +
      'COALESCE(attempt_count, 0) AS attemptCount, COALESCE(correct_count, 0) AS correctCount, COALESCE(tags, \'[]\') AS tags ' +
      'FROM questions WHERE exam_id = ?1 AND deleted_at IS NULL ' +
      'ORDER BY created_at ASC, id ASC LIMIT ?2',
      [examId, limit],
    );
    return rows.map(row => ({
      label: row.label ?? '',
      content: row.content ?? '',
      status: row.status ?? 'new',
      difficulty: row.difficulty ?? null,
      questionType: row.questionType ?? null,
      answer: row.answer ?? null,
      explanation: row.explanation ?? null,
      userNote: row.userNote ?? null,
      userAnswer: row.userAnswer ?? null,
      attemptCount: Number(row.attemptCount ?? 0),
      correctCount: Number(row.correctCount ?? 0),
      tags: row.tags ?? '[]',
    }));
  } catch (error) {
    return null;
  }
}

/** `build_exam_questions_ssot_block` 的 COUNT(*)（`unwrap_or(0)`）。 */
export function examQuestionTotal(db: SqlExecutor, examId: string): number {
  try {
    const value = db.pluck<number>(
      'SELECT COUNT(*) FROM questions WHERE exam_id = ?1 AND deleted_at IS NULL',
      [examId],
    );
    return Number(value ?? 0);
  } catch (error) {
    return 0;
  }
}

export interface ExamHistoryRow {
  questionId: string;
  label: string;
  userAnswer: string;
  isCorrect: number | null;
  gradingMethod: string;
  submittedAt: string;
}

/** `build_exam_history_xml`：每题最近 5 条作答；旧库/缺表返回空。 */
export function examHistoryRows(db: SqlExecutor, examId: string): ExamHistoryRow[] {
  try {
    const rows = db.all<{
      questionId: string;
      label: string | null;
      userAnswer: string;
      isCorrect: number | null;
      gradingMethod: string;
      submittedAt: string;
    }>(
      'SELECT sub.question_id AS questionId, sub.question_label AS label, sub.user_answer AS userAnswer, sub.is_correct AS isCorrect, ' +
      'sub.grading_method AS gradingMethod, sub.submitted_at AS submittedAt FROM (' +
      'SELECT s.question_id, q.question_label, s.user_answer, s.is_correct, s.grading_method, ' +
      's.submitted_at, ROW_NUMBER() OVER (PARTITION BY s.question_id ORDER BY s.submitted_at DESC) AS rn ' +
      'FROM answer_submissions s INNER JOIN questions q ON q.id = s.question_id ' +
      'WHERE q.exam_id = ?1 AND q.deleted_at IS NULL AND s.deleted_at IS NULL) sub ' +
      'WHERE sub.rn <= 5 ORDER BY sub.question_id, sub.submitted_at DESC',
      [examId],
    );
    return rows.map(row => ({
      questionId: row.questionId,
      label: row.label ?? '',
      userAnswer: row.userAnswer,
      isCorrect: row.isCorrect === null || row.isCorrect === undefined ? null : Number(row.isCorrect),
      gradingMethod: row.gradingMethod,
      submittedAt: row.submittedAt,
    }));
  } catch (error) {
    return [];
  }
}

export interface ExamManualImageRow {
  label: string;
  imagesJson: string;
}

/** `append_exam_manual_images`：题目手动图片；缺表/查询失败返回 null。 */
export function examManualImageRows(db: SqlExecutor, examId: string): ExamManualImageRow[] | null {
  try {
    const rows = db.all<{ label: string; imagesJson: string }>(
      "SELECT COALESCE(question_label, '') AS label, COALESCE(images_json, '[]') AS imagesJson " +
      'FROM questions WHERE exam_id = ?1 AND deleted_at IS NULL',
      [examId],
    );
    return rows.map(row => ({ label: row.label ?? '', imagesJson: row.imagesJson ?? '[]' }));
  } catch (error) {
    return null;
  }
}

export interface BlobRow {
  relativePath: string;
}

/** `resolve_exam`：`undefined` = 查询出错；`null` = 行存在但 preview_json 为空。 */
export function examPreviewJsonRow(db: SqlExecutor, examId: string): string | null | undefined {
  try {
    const row = db.get<{ previewJson: string | null }>(
      `SELECT preview_json AS previewJson FROM exam_sheets x WHERE x.id = ?1
        AND ${liveRowSql(db, 'exam_sheets', 'x')} AND ${liveParentSql(db, 'exam_sheets', 'x')}`,
      [examId],
    );
    return row ? (row.previewJson ?? null) : undefined;
  } catch (error) {
    return undefined;
  }
}

/** A version-2 bank with no remaining questions is deliberately empty. Older
 * banks may mix migrated cards with independent preview-only questions. */
export function deletedExamCards(db: SqlExecutor, examId: string): Set<string> | null {
  try {
    const ids = new Set<string>();
    if (!hasColumn(db, 'questions', 'deleted_at')) return ids;
    const card = hasColumn(db, 'questions', 'card_id') ? 'card_id' : 'NULL';
    const removed = db.all<{ id: string; cardId: string | null }>(
      `SELECT id, ${card} AS cardId FROM questions WHERE exam_id = ?1 AND deleted_at IS NOT NULL`, [examId]);
    if (removed.length === 0) return ids;
    if (hasColumn(db, 'exam_sheets', 'metadata_json') && db.pluck(
      `SELECT 1 FROM exam_sheets WHERE id = ?1 AND json_valid(metadata_json)
        AND json_extract(metadata_json, '$.question_document_version') = 2
        AND NOT EXISTS (SELECT 1 FROM questions WHERE exam_id = ?1 AND deleted_at IS NULL)`, [examId])) return null;
    for (const row of removed) {
      ids.add(row.id);
      if (row.cardId) ids.add(row.cardId);
    }
    return ids;
  } catch {
    return null;
  }
}

/** `VfsBlobRepo::get_blob_with_conn` 的路径解析所需列。 */
export function blobRow(db: SqlExecutor, hash: string): BlobRow | null {
  try {
    const row = db.get<{ relativePath: string }>(
      'SELECT relative_path AS relativePath FROM blobs WHERE hash = ?1',
      [hash],
    );
    return row ? { relativePath: row.relativePath } : null;
  } catch (error) {
    return null;
  }
}

// ------------------------------------------------------------------ 笔记 / 作文 / 翻译 / 导图 / 灵感卡

export interface ResourceTitleRow {
  data: string | null;
  title: string | null;
}

/** `resolve_note`：`notes JOIN resources`；无行或查询失败均返回 null（Rust 两者都返回空）。 */
export function noteContentRow(db: SqlExecutor, noteId: string): ResourceTitleRow | null {
  try {
    const row = db.get<{ data: string | null; title: string | null }>(
      `SELECT r.data, n.title FROM notes n JOIN resources r ON n.resource_id = r.id
        WHERE n.id = ?1 AND ${liveRowSql(db, 'notes', 'n')} AND ${liveRowSql(db, 'resources', 'r')}`,
      [noteId],
    );
    return row ? { data: row.data ?? null, title: row.title ?? null } : null;
  } catch (error) {
    return null;
  }
}

/** `resolve_essay`：单个作文轮次，`essays JOIN resources`。 */
export function essayContentRow(db: SqlExecutor, essayId: string): ResourceTitleRow | null {
  try {
    const row = db.get<{ data: string | null; title: string | null }>(
      `SELECT r.data, e.title FROM essays e JOIN resources r ON e.resource_id = r.id
        WHERE e.id = ?1 AND ${liveRowSql(db, 'essays', 'e')} AND ${liveRowSql(db, 'resources', 'r')}
          AND ${liveParentSql(db, 'essays', 'e', 'session_id', 'essay_sessions')}`,
      [essayId],
    );
    return row ? { data: row.data ?? null, title: row.title ?? null } : null;
  } catch (error) {
    return null;
  }
}

export interface EssaySessionInfo {
  title: string;
  essayType: string | null;
  totalRounds: number;
}

export type EssaySessionInfoResult =
  | { kind: 'ok'; info: EssaySessionInfo }
  | { kind: 'notFound' }
  | { kind: 'error'; message: string };

/** `resolve_essay_session` 第 1 步：区分 NotFound 与真正的 SQL 错误。 */
export function essaySessionInfoRow(db: SqlExecutor, sessionId: string): EssaySessionInfoResult {
  try {
    const row = db.get<{ title: string; essayType: string | null; totalRounds: number }>(
      "SELECT COALESCE(title, '') AS title, essay_type AS essayType, total_rounds AS totalRounds FROM essay_sessions s " +
      `WHERE s.id = ?1 AND ${liveRowSql(db, 'essay_sessions', 's')}`,
      [sessionId],
    );
    if (!row) return { kind: 'notFound' };
    return {
      kind: 'ok',
      info: {
        title: row.title ?? '',
        essayType: row.essayType ?? null,
        totalRounds: Number(row.totalRounds ?? 0),
      },
    };
  } catch (error) {
    return { kind: 'error', message: error instanceof Error ? error.message : String(error) };
  }
}

export interface EssayRoundRow {
  roundNumber: number;
  data: string | null;
}

export type EssayRoundsResult =
  | { kind: 'ok'; rows: EssayRoundRow[] }
  | { kind: 'error'; message: string };

/** `resolve_essay_session` 第 2 步：所有轮次内容（`LEFT JOIN resources`）。 */
export function essayRoundRows(db: SqlExecutor, sessionId: string): EssayRoundsResult {
  try {
    const rows = db.all<{ roundNumber: number; data: string | null }>(
      'SELECT e.round_number AS roundNumber, r.data FROM essays e LEFT JOIN resources r ON e.resource_id = r.id ' +
      `WHERE e.session_id = ?1 AND ${liveRowSql(db, 'essays', 'e')} AND ${liveRowSql(db, 'resources', 'r')} ` +
      'ORDER BY e.round_number ASC, e.created_at ASC',
      [sessionId],
    );
    return {
      kind: 'ok',
      rows: rows.map(row => ({ roundNumber: Number(row.roundNumber ?? 0), data: row.data ?? null })),
    };
  } catch (error) {
    return { kind: 'error', message: error instanceof Error ? error.message : String(error) };
  }
}

/** `resolve_translation`：`translations JOIN resources`。 */
export function translationContentRow(db: SqlExecutor, translationId: string): ResourceTitleRow | null {
  try {
    const row = db.get<{ data: string | null; title: string | null }>(
      `SELECT r.data, t.title FROM translations t JOIN resources r ON t.resource_id = r.id
        WHERE t.id = ?1 AND ${liveRowSql(db, 'translations', 't')} AND ${liveRowSql(db, 'resources', 'r')}`,
      [translationId],
    );
    return row ? { data: row.data ?? null, title: row.title ?? null } : null;
  } catch (error) {
    return null;
  }
}

export interface MindmapContentRow {
  data: string | null;
  title: string | null;
  description: string | null;
}

export type MindmapContentResult =
  | { kind: 'ok'; row: MindmapContentRow }
  | { kind: 'notFound' }
  | { kind: 'error'; message: string };

/** `resolve_mindmap`：未找到与 SQL 错误在 Rust 中同样返回“未找到”块，这里保留区分供日志。 */
export function mindmapContentRow(db: SqlExecutor, mindmapId: string): MindmapContentResult {
  try {
    const row = db.get<{ data: string | null; title: string | null; description: string | null }>(
      'SELECT r.data, m.title, m.description FROM mindmaps m JOIN resources r ON m.resource_id = r.id ' +
      `WHERE m.id = ?1 AND ${liveRowSql(db, 'mindmaps', 'm')} AND ${liveRowSql(db, 'resources', 'r')}`,
      [mindmapId],
    );
    if (!row) return { kind: 'notFound' };
    return {
      kind: 'ok',
      row: {
        data: row.data ?? null,
        title: row.title ?? null,
        description: row.description ?? null,
      },
    };
  } catch (error) {
    return { kind: 'error', message: error instanceof Error ? error.message : String(error) };
  }
}

/** `resolve_insight_card`：当前修订正文；任何失败都返回 null（Rust 返回空 Vec）。 */
export function insightCardContentRow(db: SqlExecutor, insightId: string): ResourceTitleRow | null {
  try {
    const row = db.get<{ data: string | null; title: string | null }>(
      'SELECT r.data, i.title FROM insights i ' +
      'JOIN insight_revisions rev ON i.current_revision_id = rev.id ' +
      'JOIN resources r ON rev.resource_id = r.id ' +
      `WHERE i.id = ?1 AND ${liveRowSql(db, 'insights', 'i')}
        AND ${liveRowSql(db, 'insight_revisions', 'rev')} AND ${liveRowSql(db, 'resources', 'r')}`,
      [insightId],
    );
    return row ? { data: row.data ?? null, title: row.title ?? null } : null;
  } catch (error) {
    return null;
  }
}

// ------------------------------------------------------------------ 图片 / 文件 / PDF

/** `get_image_ocr_text`：`files JOIN resources`，id 优先、resource_id 兜底。 */
export function imageOcrTextRow(db: SqlExecutor, sourceId: string): string | null {
  try {
    const row = db.get<{ ocrText: string | null }>(
      'SELECT r.ocr_text AS ocrText FROM files f JOIN resources r ON f.resource_id = r.id ' +
      fileWhereSql(db),
      [sourceId],
    );
    return row ? (row.ocrText ?? null) : null;
  } catch (error) {
    return null;
  }
}

/** `resolve_file` 的已存储 `extracted_text`（id 优先、resource_id 兜底）。 */
export function fileExtractedTextRow(db: SqlExecutor, sourceId: string): string | null {
  try {
    const row = db.get<{ extractedText: string | null }>(
      'SELECT extracted_text AS extractedText FROM files f ' + fileWhereSql(db),
      [sourceId],
    );
    return row ? (row.extractedText ?? null) : null;
  } catch (error) {
    return null;
  }
}

export interface PdfFileRow {
  previewJson: string | null;
  extractedText: string | null;
  pageCount: number | null;
  ocrPagesJson: string | null;
}

/** `resolve_pdf` 的 files 行；查询失败与无行都返回 null（Rust 走 fallback）。 */
export function pdfFileRow(db: SqlExecutor, sourceId: string): PdfFileRow | null {
  try {
    const row = db.get<{
      previewJson: string | null;
      extractedText: string | null;
      pageCount: number | null;
      ocrPagesJson: string | null;
    }>(
      'SELECT preview_json AS previewJson, extracted_text AS extractedText, page_count AS pageCount, ocr_pages_json AS ocrPagesJson FROM files f ' +
      fileWhereSql(db),
      [sourceId],
    );
    if (!row) return null;
    return {
      previewJson: row.previewJson ?? null,
      extractedText: row.extractedText ?? null,
      pageCount: row.pageCount === null || row.pageCount === undefined ? null : Number(row.pageCount),
      ocrPagesJson: row.ocrPagesJson ?? null,
    };
  } catch (error) {
    return null;
  }
}
