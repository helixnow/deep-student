/**
 * SQL / pure helpers for `ref_handlers.rs` (resource references and context injection).
 * OCR-page, XML-escape and inject-mode helpers live in `src/ref-injection.ts`.
 *
 * Dynamic table names mirror `get_source_id_type`; every identifier comes from the
 * closed mapping below, never from user input.
 */
import type { Context } from '@deepseek-ai/cordis';
import { rustTrim, utf8ByteLength, charCount, takeChars } from '../../../platform/util/portable.ts';
import { posix } from '../../../platform/util/path.ts';
import { cleanOcrText } from '../../vfs-repos/api.ts';
import { toBase64 } from '../../../platform/crypto/encoding.ts';
import { defineQuery } from '../../../platform/storage/query.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type {
  BlobRepository,
  FileRepository,
  FolderRepository,
  IdAliasRepository,
  VfsFile,
} from '../../vfs-repos/api.ts';
import type {
  MultimodalContentBlock,
  VfsResourceRef,
  VfsResourceType,
} from '../../../../contracts/ipc/generated/L13-vfs-api.ts';
import type { ResourceInjectModes } from '../../../../contracts/ipc/generated/_shared.ts';
import { escapeXmlAttr, escapeXmlContent, joinOcrPagesText, parseOcrPagesJson } from '../src/ref-injection.ts';

export {
  escapeXmlAttr,
  escapeXmlContent,
  joinOcrPagesText,
  parseOcrPagesJson,
  resolveImageInjectModes,
  resolvePdfInjectModes,
} from '../src/ref-injection.ts';

export type RefResourceType = VfsResourceType;

export interface SourceTypeInfo {
  type: RefResourceType;
  table: string;
  titleColumn: string;
}

/** ref_handlers.rs:1502-1538 `get_source_id_type`. */
export function getSourceIdType(sourceId: string): SourceTypeInfo | null {
  if (sourceId.startsWith('note_')) return { type: 'note', table: 'notes', titleColumn: 'title' };
  if (sourceId.startsWith('mm_')) return { type: 'mindmap', table: 'mindmaps', titleColumn: 'title' };
  // Rust `tb_` 教材；L11 使用 `file_` 前缀，两者都在 files 表。
  if (sourceId.startsWith('tb_')) return { type: 'textbook', table: 'files', titleColumn: 'file_name' };
  if (sourceId.startsWith('file_') || sourceId.startsWith('att_')) {
    return { type: 'file', table: 'files', titleColumn: 'file_name' };
  }
  if (sourceId.startsWith('exam_')) {
    return { type: 'exam', table: 'exam_sheets', titleColumn: 'COALESCE(exam_name, id)' };
  }
  if (sourceId.startsWith('tr_')) {
    return { type: 'translation', table: 'translations', titleColumn: 'COALESCE(title, id)' };
  }
  if (sourceId.startsWith('essay_session_')) {
    return { type: 'essay', table: 'essay_sessions', titleColumn: 'COALESCE(title, id)' };
  }
  if (sourceId.startsWith('essay_')) {
    return { type: 'essay', table: 'essays', titleColumn: 'COALESCE(title, id)' };
  }
  return null;
}

/** ref_handlers.rs:372-379 `qualify_title_expr_with_alias`. */
export function qualifyTitleExpr(titleColumn: string, alias: string): string {
  if (titleColumn === 'COALESCE(exam_name, id)') return `COALESCE(${alias}.exam_name, ${alias}.id)`;
  if (titleColumn === 'COALESCE(title, id)') return `COALESCE(${alias}.title, ${alias}.id)`;
  if (titleColumn.includes('(')) return titleColumn;
  return `${alias}.${titleColumn}`;
}

const RESOURCE_REF_TABLES = new Set(['notes', 'mindmaps', 'files', 'exam_sheets', 'translations', 'essays', 'essay_sessions']);

function knownTable(table: string): string {
  if (!RESOURCE_REF_TABLES.has(table)) throw new Error(`unexpected ref table: ${table}`);
  return table;
}

// Older databases can have deletion markers on just one side of a link.
// Inspect the schema explicitly. A failed visibility check must never be
// retried as an unrestricted content read.
function hasColumn(conn: SqlExecutor, table: string, column: string): boolean {
  return conn.pluck<number>('SELECT COUNT(*) FROM pragma_table_info(?1) WHERE name = ?2', [table, column]) === 1;
}

// Sync can deliver a folder tombstone before its descendants. A usable
// membership must reach a live root, even when entering via a nested folder.
function folderPathCte(start: '?1' | 'fi.folder_id'): string {
  return `WITH RECURSIVE folder_path AS (
    SELECT id, parent_id, title, 1 AS depth FROM folders WHERE id = ${start} AND deleted_at IS NULL
    UNION ALL
    SELECT f.id, f.parent_id, f.title, fp.depth + 1
    FROM folders f JOIN folder_path fp ON f.id = fp.parent_id
    WHERE fp.depth < 11 AND f.deleted_at IS NULL
  )`;
}

const liveFolder = `(fi.folder_id IS NULL OR EXISTS (
  ${folderPathCte('fi.folder_id')} SELECT 1 FROM folder_path WHERE parent_id IS NULL))`;

const membershipTypes: Record<string, string> = {
  notes: "'note'", mindmaps: "'mindmap'", files: "'file', 'image', 'textbook'", exam_sheets: "'exam'",
  translations: "'translation'", essays: "'essay'", essay_sessions: "'essay', 'essay_session'",
};

function visibleLocation(table: string, id: string): string {
  const link = `fi.item_type IN (${membershipTypes[knownTable(table)]}) AND fi.item_id = ${id} AND fi.deleted_at IS NULL`;
  // Standalone items and items with a second, live location remain usable.
  return `(NOT EXISTS (SELECT 1 FROM folder_items fi WHERE ${link})
    OR EXISTS (SELECT 1 FROM folder_items fi WHERE ${link} AND ${liveFolder}))`;
}

function visibleSource(conn: SqlExecutor, table: string, alias: 't' | 'e' = 't'): string {
  const filters = [];
  const hasFolders = hasColumn(conn, 'folder_items', 'deleted_at');
  if (hasFolders) filters.push(visibleLocation(table, `${alias}.id`));
  if (hasColumn(conn, table, 'deleted_at')) filters.push(`${alias}.deleted_at IS NULL`);
  if (table === 'files' && hasColumn(conn, table, 'status')) {
    filters.push(`${alias}.status IS NOT 'deleted' AND ${alias}.status IS NOT 'expired'`);
  }
  if (table !== 'essay_sessions' && hasColumn(conn, 'resources', 'deleted_at')) {
    // Files and legacy exams can be standalone. Only the resource actually
    // linked by this source matters, even when another source shares its data.
    filters.push(`NOT EXISTS (SELECT 1 FROM resources r WHERE r.id = ${alias}.resource_id AND r.deleted_at IS NOT NULL)`);
  }
  if (table === 'essays' && hasColumn(conn, table, 'session_id') && hasColumn(conn, 'essay_sessions', 'deleted_at')) {
    const hidden = hasFolders ? ` OR NOT ${visibleLocation('essay_sessions', 's.id')}` : '';
    filters.push(`NOT EXISTS (SELECT 1 FROM essay_sessions s WHERE s.id = ${alias}.session_id
      AND (s.deleted_at IS NOT NULL${hidden}))`);
  }
  return filters.join(' AND ') || '1';
}

function canonicalFolderItemType(itemType: string): string {
  return itemType === 'textbook' ? 'file' : itemType;
}

const resourceRefQuery = defineQuery<[string], { title: string; hash: string | null }>(
  `SELECT %TITLE% AS title, r.hash AS hash
   FROM %TABLE% t LEFT JOIN resources r ON t.resource_id = r.id
   WHERE t.id = ?1`,
  { name: 'vfs.refs.resourceRef' },
);

const attachmentTypeQuery = defineQuery<[string], { type: string | null; mime_type: string | null; file_name: string | null }>(
  'SELECT type, mime_type, file_name FROM files WHERE id = ?1',
  { name: 'vfs.refs.attachmentType' },
);

const essaySessionTitleQuery = defineQuery<[string], { title: string }>(
  'SELECT COALESCE(title, id) AS title FROM essay_sessions WHERE id = ?1 AND deleted_at IS NULL',
  { name: 'vfs.refs.essaySessionTitle' },
);
const essaySessionHashQuery = defineQuery<[string], { hash: string }>(
  `SELECT COALESCE(r.hash, '') AS hash
   FROM essays e LEFT JOIN resources r ON e.resource_id = r.id
   WHERE e.session_id = ?1 AND %VISIBLE%
   ORDER BY e.round_number DESC, e.updated_at DESC LIMIT 1`,
  { name: 'vfs.refs.essaySessionHash' },
);
const essaySessionUpdatedAtQuery = defineQuery<[string], { value: string }>(
  "SELECT COALESCE(updated_at, '') AS value FROM essay_sessions WHERE id = ?1 AND deleted_at IS NULL",
  { name: 'vfs.refs.essaySessionUpdatedAt' },
);

const sourceIdByResourceIdQuery = defineQuery<[string], { source_id: string | null; type: string }>(
  'SELECT source_id, type FROM resources WHERE id = ?1',
  { name: 'vfs.refs.sourceIdByResourceId' },
);

const folderItemForResourceQuery = defineQuery<[string, string], { folder_id: string | null }>(
  `SELECT folder_id FROM folder_items fi
   WHERE item_id = ?1 AND (item_type = ?2 OR (?2 = 'file' AND item_type IN ('image', 'textbook'))
     OR (?2 = 'essay' AND item_type = 'essay_session')) AND deleted_at IS NULL AND ${liveFolder}
   ORDER BY item_type = ?2 DESC, id
   LIMIT 1`,
  { name: 'vfs.refs.folderItemForResource' },
);
const folderPathQuery = defineQuery<[string], { title: string }>(
  `${folderPathCte('?1')} SELECT title FROM folder_path
   WHERE EXISTS (SELECT 1 FROM folder_path WHERE parent_id IS NULL) ORDER BY depth DESC`,
  { name: 'vfs.refs.folderPath' },
);

const resourceDataQuery = defineQuery<[string], { data: string | null }>(
  'SELECT data FROM resources WHERE id = ?1',
  { name: 'vfs.refs.resourceData' },
);
const resourceIdBySourceQuery = defineQuery<[string], { resource_id: string | null }>(
  'SELECT t.resource_id FROM %TABLE% t WHERE t.id = ?1',
  { name: 'vfs.refs.resourceIdBySource' },
);

function fileWhere(conn: SqlExecutor): string {
  // A resource id may have several owners. Never reinterpret an explicit
  // deleted file id as a request for the contents of a different file.
  return `WHERE (t.id = ?1 OR (t.resource_id = ?1 AND NOT EXISTS (SELECT 1 FROM files WHERE id = ?1)))
    AND ${visibleSource(conn, 'files')} ORDER BY t.id LIMIT 1`;
}
// A legacy scan is a fallback only until the sheet has its own questions.
// Even a tombstone means the scan may contain a withdrawn question or image.
const examPreviewQuery = defineQuery<[string], { preview_json: string | null }>(
  `SELECT preview_json FROM exam_sheets WHERE id = ?1 AND deleted_at IS NULL
     AND json_extract(metadata_json, '$.question_document_version') IS NOT 2
     AND NOT EXISTS (SELECT 1 FROM questions WHERE exam_id = ?1)
     AND json_valid(preview_json) AND json_type(preview_json) = 'object'`,
  { name: 'vfs.refs.examPreview' },
);

const essaySessionInfoQuery = defineQuery<[string], {
  title: string; essay_type: string | null; total_rounds: number;
}>(
  `SELECT COALESCE(title, '') AS title, essay_type, total_rounds
   FROM essay_sessions WHERE id = ?1 AND deleted_at IS NULL`,
  { name: 'vfs.refs.essaySessionInfo' },
);
const essaySessionRowsQuery = defineQuery<[string], { round_number: number; data: string | null }>(
  `SELECT e.round_number, r.data
   FROM essays e LEFT JOIN resources r ON e.resource_id = r.id
   WHERE e.session_id = ?1 AND %VISIBLE%
   ORDER BY e.round_number ASC, e.created_at ASC`,
  { name: 'vfs.refs.essaySessionRows' },
);

function tableSql(query: { sql: string }, table: string, title = 'id'): string {
  return query.sql.replaceAll('%TABLE%', knownTable(table)).replaceAll('%TITLE%', title);
}

/** ref_handlers.rs:1553-1570 `get_attachment_type_with_conn`. */
export function getAttachmentType(conn: SqlExecutor, sourceId: string): RefResourceType {
  const row = conn.get(attachmentTypeQuery, [sourceId]);
  if (row?.type === 'image' || row?.mime_type?.toLowerCase().startsWith('image/')
    || /\.(?:jpe?g|png|webp|gif|bmp)$/i.test(row?.file_name ?? '')) return 'image';
  return 'file';
}

/** ref_handlers.rs:310-370 `get_resource_ref_with_conn`. */
export function getResourceRef(conn: SqlExecutor, sourceId: string, aliases?: IdAliasRepository): VfsResourceRef | null {
  const info = getSourceIdType(sourceId);
  if (info === null) return null;
  if (sourceId.startsWith('essay_session_')) return getEssaySessionRef(conn, sourceId);
  const sql = tableSql(resourceRefQuery, info.table, qualifyTitleExpr(info.titleColumn, 't'))
    + ` AND ${visibleSource(conn, info.table)}`;
  const row = conn.get<{ title: string; hash: string | null }>(sql, [sourceId]);
  if (row === undefined && info.table === 'files' && aliases) {
    const id = aliases.resolveFileAlias(conn, 'files', sourceId);
    if (id !== sourceId && getSourceIdType(id)?.table === 'files') return getResourceRef(conn, id);
  }
  // SQLite can store a BLOB in a TEXT column. Don't let one damaged title
  // or hash invalidate the IPC response for every other member of the batch.
  if (row === undefined || typeof row.title !== 'string'
    || (row.hash !== null && typeof row.hash !== 'string')) return null;
  return {
    sourceId,
    resourceHash: row.hash ?? '',
    type: info.type === 'file' ? getAttachmentType(conn, sourceId) : info.type,
    name: row.title,
  };
}

/** ref_handlers.rs:385-442 `get_essay_session_ref_with_conn`. */
function getEssaySessionRef(conn: SqlExecutor, sessionId: string): VfsResourceRef | null {
  if (!resourceExists(conn, 'essay_sessions', sessionId)) return null;
  const title = conn.get(essaySessionTitleQuery, [sessionId])?.title;
  if (typeof title !== 'string') return null;
  const sql = essaySessionHashQuery.sql.replace('%VISIBLE%', visibleSource(conn, 'essays', 'e'));
  let hash = conn.get<{ hash: string }>(sql, [sessionId])?.hash ?? '';
  if (hash === '') hash = conn.get(essaySessionUpdatedAtQuery, [sessionId])?.value ?? '';
  if (typeof hash !== 'string') return null;
  return { sourceId: sessionId, resourceHash: hash, type: 'essay', name: title };
}

function folderMemberRef(conn: SqlExecutor, itemId: string): VfsResourceRef | null {
  // Count and expansion must skip exactly the same unreadable members.
  try { return getResourceRef(conn, itemId); }
  catch { return null; }
}

/** ref_handlers.rs:445-490 `get_folder_refs_with_conn`. */
export function getFolderRefs(
  conn: SqlExecutor,
  folders: FolderRepository,
  folderId: string,
  maxItems: number,
): VfsResourceRef[] {
  if (!conn.get(folderPathQuery, [folderId])) return [];
  const folderIds = folders.getFolderIdsRecursive(conn, folderId);
  const items = folders.getItemsByFolders(conn, folderIds);
  const refs: VfsResourceRef[] = [];
  for (const item of items) {
    if (refs.length >= maxItems) break;
    const ref = folderMemberRef(conn, item.itemId);
    if (ref !== null) refs.push(ref);
  }
  return refs;
}

/** ref_handlers.rs:492-504 `get_folder_ref_count_with_conn`. */
export function getFolderRefCount(
  conn: SqlExecutor,
  folders: FolderRepository,
  folderId: string,
): number {
  if (!conn.get(folderPathQuery, [folderId])) return 0;
  const folderIds = folders.getFolderIdsRecursive(conn, folderId);
  const items = folders.getItemsByFolders(conn, folderIds);
  let count = 0;
  for (const item of items) if (folderMemberRef(conn, item.itemId) !== null) count += 1;
  return count;
}

/** ref_handlers.rs:244-303 `vfs_get_resource_ref_count` body. */
export function getResourceRefCount(conn: SqlExecutor, sourceId: string, aliases?: IdAliasRepository): number {
  if (sourceId.startsWith('essay_session_')) {
    return Number(conn.pluck<number>(
      `SELECT COALESCE(SUM(COALESCE(r.ref_count, 0)), 0)
       FROM essays e LEFT JOIN resources r ON e.resource_id = r.id
       WHERE e.session_id = ?1 AND e.deleted_at IS NULL`, [sourceId]) ?? 0);
  }
  const info = getSourceIdType(sourceId);
  if (info !== null) {
    const id = info.table === 'files' && aliases ? aliases.resolveFileAlias(conn, 'files', sourceId) : sourceId;
    if (getSourceIdType(id)?.table !== info.table) return 0;
    const sql = `SELECT COALESCE(r.ref_count, 0)
      FROM ${knownTable(info.table)} t LEFT JOIN resources r ON t.resource_id = r.id
      WHERE t.id = ?1 AND ${visibleSource(conn, info.table)}`;
    return Number(conn.pluck<number>(sql, [id]) ?? 0);
  }
  try {
    return Number(conn.pluck<number>(
      'SELECT COALESCE(ref_count, 0) FROM resources WHERE source_id = ?1', [sourceId]) ?? 0);
  } catch (error) {
    throw new Error(`Query failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const ownerTables: Partial<Record<RefResourceType, string>> = {
  note: 'notes', mindmap: 'mindmaps', file: 'files', image: 'files', textbook: 'files',
  exam: 'exam_sheets', translation: 'translations', essay: 'essays',
};

/** A legacy wrapper points at a live source without owning its content. An
 * unowned old revision, a selection or a folder is not such a wrapper. */
function isSingleSourceRef(data: string | null, source: string, type: RefResourceType): boolean {
  if (!data) return false;
  let value: unknown;
  try { value = JSON.parse(data); } catch { return false; }
  const container = asRecord(value);
  if (!container || container.folderId != null || container.truncated === true
    || (container.totalCount != null && container.totalCount !== 1)) return false;
  const refs = container.refs;
  if (!Array.isArray(refs) || refs.length !== 1) return false;
  const ref = asRecord(refs[0]);
  if (ref?.sourceId !== source || ref.snippet != null) return false;
  const variant = asRecord(ref.type);
  return ref.type === type || (variant !== null && Object.keys(variant).length === 1 && variant[type] === null);
}

/** A deduplicated resource's source_id is only a hint. Prefer a live owner
 * of the requested type. Only an explicit single-source wrapper may follow
 * that source after it has been rebound to another resource. */
export function resolveSourceIdByResourceId(
  conn: SqlExecutor, resourceId: string, type?: RefResourceType, aliases?: IdAliasRepository,
): string | null {
  const sql = sourceIdByResourceIdQuery.sql + (hasColumn(conn, 'resources', 'deleted_at') ? ' AND deleted_at IS NULL' : '');
  const resource = conn.get<{ source_id: string | null; type: string }>(sql, [resourceId]);
  if (resource === undefined) {
    const id = aliases && aliases.resolveFileAlias(conn, 'resources', resourceId);
    return id && id !== resourceId ? resolveSourceIdByResourceId(conn, id, type, aliases) : null;
  }
  const source = rustTrim(resource.source_id ?? '');
  const table = type === undefined ? getSourceIdType(source)?.table : ownerTables[type];
  if (table && table !== 'essay_sessions') {
    const owner = conn.pluck<string>(`SELECT t.id FROM ${knownTable(table)} t
      WHERE t.resource_id = ?1 AND ${visibleSource(conn, table)}
      ORDER BY CASE WHEN t.id = ?2 THEN 0 ELSE 1 END, t.id LIMIT 1`, [resourceId, source]);
    if (owner !== undefined) return owner;
  }
  const expected = type ?? getSourceIdType(source)?.type;
  if (!expected || resource.type !== expected || !source) return null;
  // A removed file can leave its full inline payload behind. Only inspect
  // wrapper JSON if its target could still be resolved, including old IDs.
  if (table === 'files') {
    const target = aliases ? aliases.resolveFileAlias(conn, 'files', source) : source;
    if (!resourceExists(conn, table, target)) return null;
  }
  const data = conn.get(resourceDataQuery, [resourceId])?.data ?? null;
  return isSingleSourceRef(data, source, expected) ? source : null;
}

/** ref_handlers.rs:520-527 existence probe. */
export function resourceExists(conn: SqlExecutor, table: string, id: string): boolean {
  return conn.pluck<number>(
    `SELECT 1 FROM ${knownTable(table)} t WHERE t.id = ?1 AND ${visibleSource(conn, table)}`, [id]) !== undefined;
}

/** ref_handlers.rs:981-1016 `get_resource_path_with_conn`. */
export function getResourcePath(
  conn: SqlExecutor,
  sourceId: string,
  type: RefResourceType,
): string {
  const itemType = type === 'image' ? 'file' : canonicalFolderItemType(type);
  const item = conn.get(folderItemForResourceQuery, [sourceId, itemType]);
  if (item === undefined || item.folder_id === null) return sourceId;
  const titles = conn.all(folderPathQuery, [item.folder_id]).map(row => row.title);
  return `${titles.join('/')}/${sourceId}`;
}

/** ref_handlers.rs:1473-1494 `get_resource_title_with_conn`. */
export function getResourceTitle(conn: SqlExecutor, sourceId: string): string | null {
  const info = getSourceIdType(sourceId);
  if (info === null) return null;
  const row = conn.pluck<string | null>(
    `SELECT ${info.titleColumn} FROM ${knownTable(info.table)} t WHERE t.id = ?1 AND ${visibleSource(conn, info.table)}`,
    [sourceId]);
  return row ?? null;
}

function isLikelyImagePayload(raw: string): boolean {
  const trimmed = rustTrim(raw);
  if (trimmed === '') return false;
  let candidate = trimmed;
  if (trimmed.toLowerCase().startsWith('data:')) {
    const marker = ';base64,';
    const markerIndex = trimmed.toLowerCase().indexOf(marker);
    if (markerIndex < 0) return false;
    const mime = trimmed.slice(5, markerIndex).trim().toLowerCase();
    if (mime !== '' && !mime.startsWith('image/')) return false;
    candidate = trimmed.slice(markerIndex + marker.length);
  }
  const normalized = candidate.replace(/[\r\n]+/g, '');
  if (normalized.length < 4 || normalized.length % 4 === 1) return false;
  if (normalized.length <= 1024) {
    return /^[A-Za-z0-9+/]+={0,2}$/.test(normalized);
  }
  return /^[A-Za-z0-9+/]+$/.test(normalized.slice(0, 512))
    && /^[A-Za-z0-9+/]+={0,2}$/.test(normalized.slice(-512));
}

function isResourceDataLookupSql(query: unknown): boolean {
  const sql = typeof query === 'string'
    ? query
    : (query !== null && typeof query === 'object' && 'sql' in query && typeof (query as { sql?: unknown }).sql === 'string')
      ? (query as { sql: string }).sql
      : '';
  return sql.trim().replace(/\s+/g, ' ').toLowerCase() === 'select data from resources where id = ?1';
}

/**
 * Read-only SqlExecutor view that suppresses `resources.data` lookups so
 * `FileRepository.getContent` skips non-image metadata in `resources.data`
 * and falls through to `file.blobHash` / `file.originalPath`.
 */
function createResourceDataBypassConn(conn: SqlExecutor): SqlExecutor {
  return {
    get inTransaction() { return conn.inTransaction; },
    get(query: unknown, ...args: unknown[]) {
      if (isResourceDataLookupSql(query)) {
        return { data: null } as never;
      }
      return (conn.get as (...callArgs: unknown[]) => unknown)(query, ...args) as never;
    },
    one: ((query: unknown, ...args: unknown[]) =>
      (conn.one as (...callArgs: unknown[]) => unknown)(query, ...args)) as SqlExecutor['one'],
    pluck: ((query: unknown, params?: unknown) =>
      (conn.pluck as (q: unknown, p?: unknown) => unknown)(query, params)) as SqlExecutor['pluck'],
    all: ((query: unknown, ...args: unknown[]) =>
      (conn.all as (...callArgs: unknown[]) => unknown)(query, ...args)) as SqlExecutor['all'],
    iterate: ((query: unknown, ...args: unknown[]) =>
      (conn.iterate as (...callArgs: unknown[]) => unknown)(query, ...args)) as SqlExecutor['iterate'],
    run: ((query: unknown, params?: unknown) =>
      (conn.run as (q: unknown, p?: unknown) => unknown)(query, params)) as SqlExecutor['run'],
    exec: (sql: string) => conn.exec(sql),
  };
}

/** ref_handlers.rs:1042-1170 `get_resource_content_with_conn`. */
export function getRawResourceContent(
  conn: SqlExecutor,
  blobsDir: string,
  files: FileRepository,
  sourceId: string,
  type: RefResourceType,
  log: Context['logger'],
): string | null {
  log.info('[PDF_DEBUG] get_resource_content_with_conn: source_id=%s, resource_type=%s', sourceId, type);
  if (sourceId.startsWith('essay_session_')) return getEssaySessionContent(conn, sourceId, log);

  const info = getSourceIdType(sourceId);
  if (info === null) {
    log.info('[PDF_DEBUG] get_source_id_type returned None for source_id=%s', sourceId);
    return null;
  }
  log.info('[PDF_DEBUG] get_source_id_type: source_id=%s, inferred_type=%s, table_name=%s', sourceId, info.type, info.table);

  const source = conn.get<{ resource_id: string | null }>(
    tableSql(resourceIdBySourceQuery, info.table) + ` AND ${visibleSource(conn, info.table)}`, [sourceId]);
  if (source === undefined) return null;
  const resourceId = source.resource_id;

  // Two sheets with identical initial scans can share one resource_id. Their
  // previews subsequently diverge. Text and page blocks must use the same sheet.
  if (type === 'exam') return conn.get(examPreviewQuery, [sourceId])?.preview_json ?? null;

  if (type === 'image') {
    log.info('[PDF_DEBUG] Image branch: reading binary/base64 via VfsFileRepo::get_content_with_conn first');
    try {
      const content = files.getContent(conn, blobsDir, sourceId);
      if (content !== null && isLikelyImagePayload(content)) {
        log.info('[PDF_DEBUG] VfsFileRepo returned valid image content, len=%d', utf8ByteLength(content));
        return content;
      }
      if (content !== null) {
        log.warn('[PDF_DEBUG] VfsFileRepo returned non-image payload for image source_id=%s, retrying with blob/file fallback', sourceId);
        const fallbackContent = files.getContent(createResourceDataBypassConn(conn), blobsDir, sourceId);
        if (fallbackContent !== null && isLikelyImagePayload(fallbackContent)) {
          log.info('[PDF_DEBUG] VfsFileRepo blob/file fallback returned valid image content, len=%d', utf8ByteLength(fallbackContent));
          return fallbackContent;
        }
      }
    } catch (error) { log.info('[PDF_DEBUG] VfsFileRepo returned error: %s', error); throw error; }

    if (resourceId !== null) {
      const data = conn.get(resourceDataQuery, [resourceId])?.data ?? null;
      if (data !== null && isLikelyImagePayload(data)) return data;
    }
    return null;
  }

  log.info('[PDF_DEBUG] resource_id query: source_id=%s, resource_id=%s', sourceId, resourceId);
  if (resourceId !== null) {
    const data = conn.get(resourceDataQuery, [resourceId])?.data ?? null;
    log.info('[PDF_DEBUG] resources table query: res_id=%s, has_content=%s, content_len=%d', resourceId, data !== null, utf8ByteLength(data ?? ''));
    // Empty text is a valid body. Only files can fall back to binary storage.
    if (data !== null && (data !== '' || info.table !== 'files')) return data;
    if (data === '') log.info('[PDF_DEBUG] resources.data is empty string, falling back to blob/special handling');
    else log.info('[PDF_DEBUG] resources.data is NULL, falling back to blob/special handling');
  }
  log.info('[PDF_DEBUG] No resource_id found, falling back to special type handling: resource_type=%s', type);

  if (type === 'file' || type === 'textbook') {
    log.info('[PDF_DEBUG] Image/File/Textbook branch: calling VfsFileRepo::get_content_with_conn');
    try {
      const content = files.getContent(conn, blobsDir, sourceId);
      if (content === null) log.info('[PDF_DEBUG] VfsFileRepo returned None');
      else log.info('[PDF_DEBUG] VfsFileRepo returned content, len=%d', utf8ByteLength(content));
      return content;
    } catch (error) { log.info('[PDF_DEBUG] VfsFileRepo returned error: %s', error); throw error; }
  }
  log.info('[PDF_DEBUG] %s branch: returning None (content should be in resources.data)', type === 'mindmap' ? 'MindMap' : type);
  return null;
}

// The old writer always inserted one count separator after the complete name.
// Neither names nor entries were escaped, so any second separator anywhere
// makes a prefix match unreliable. Never split on a newline in a file name.
function legacyZipExtension(file: VfsFile, ownedUpload: boolean): string | null {
  const text = file.extractedText;
  const prefix = '[#archive-manifest]\n压缩包 ';
  if (!text?.startsWith(prefix)) return null;
  const separator = '：共 ';
  const end = text.indexOf(separator);
  if (end <= prefix.length || text.lastIndexOf(separator) !== end
    || !/^\d+ 个条目(?:（仅显示前 \d+ 条）)?\n- /.test(text.slice(end + separator.length))) return null;
  const name = text.slice(prefix.length, end);
  const extension = posix.extname(name).slice(1).toLowerCase();
  if (extension === 'zip') return extension;
  // Only an unchanged ordinary upload can opt in to reading the payload.
  const mime = file.mimeType?.trim().toLowerCase();
  return ownedUpload && file.blobHash && name === file.fileName
    && (mime === 'application/zip' || mime === 'application/x-zip-compressed') ? extension : null;
}

// Use only the owning import's metadata. A shared blob path belongs to the
// first writer and a display name can change independently of the contents.
export function getFileImportExtension(conn: SqlExecutor, file: VfsFile): string | null {
  if (file.originalPath) return posix.extname(file.originalPath).slice(1).toLowerCase();
  if (!file.resourceId) return null;
  let row: { extension: unknown; name: unknown; legacy: number | null } | undefined;
  try {
    row = conn.get(
      `SELECT json_extract(metadata_json, '$.extra.importExtension') AS extension,
              json_extract(metadata_json, '$.name') AS name,
              metadata_json IS NULL AND source_table = 'files' AND hash = ?3 AS legacy
         FROM resources WHERE id = ?1 AND source_id = ?2 AND (metadata_json IS NULL OR json_valid(metadata_json))`,
      [file.resourceId, file.id, file.sha256]);
  } catch { row = undefined; } // Older tables may lack import metadata.
  if (typeof row?.extension === 'string') return row.extension;
  if (typeof row?.name === 'string') return posix.extname(row.name).slice(1).toLowerCase();
  return legacyZipExtension(file, row?.legacy === 1);
}

/** ref_handlers.rs:1427-1439 `get_extracted_text_with_conn`. */
export function getExtractedText(conn: SqlExecutor, sourceId: string): string | null {
  try {
    const value = conn.pluck<string | null>(`SELECT t.extracted_text FROM files t ${fileWhere(conn)}`, [sourceId]) ?? null;
    return value !== null && rustTrim(value) !== '' ? value : null;
  } catch { return null; } // Rust query_row(...).ok().flatten().
}

/** ref_handlers.rs:1446-1471 `get_ocr_pages_text_with_conn`. */
export function getOcrPagesText(conn: SqlExecutor, sourceId: string, log: Pick<Context['logger'], 'warn'>): string | null {
  let json: string | null;
  try { json = conn.pluck<string | null>(`SELECT t.ocr_pages_json FROM files t ${fileWhere(conn)}`, [sourceId]) ?? null; }
  catch { return null; }
  if (json === null || rustTrim(json) === '') return null;
  const pages = parseOcrPagesJson(json, log);
  return pages.length === 0 ? null : joinOcrPagesText(pages);
}

/** ref_handlers.rs:1313-1408 `get_image_ocr_text_with_conn`. */
export function getImageOcrText(conn: SqlExecutor, sourceId: string, log: Context['logger']): string | null {
  try {
    // Use the same visible file as the content and preview lookups. Never log
    // the OCR body or read a sibling file when an explicit ID is in the trash.
    const value = conn.pluck<string | null>(`SELECT r.ocr_text FROM files t
      JOIN resources r ON r.id = t.resource_id ${fileWhere(conn)}`, [sourceId]);
    return cleanOcrText(value ?? null);
  } catch (error) {
    log.warn('[OCR_DIAG] Could not read image OCR for source_id=%s: %s', sourceId, error);
    return null;
  }
}

/** ref_handlers.rs:1184-1300 `get_essay_session_content_with_conn`. */
export function getEssaySessionContent(conn: SqlExecutor, sessionId: string, log: Context['logger']): string | null {
  const MAX_CHARS = 20_000;
  const MAX_ROUNDS = 10;
  if (!resourceExists(conn, 'essay_sessions', sessionId)) return null;
  const info = conn.get(essaySessionInfoQuery, [sessionId]);
  if (info === undefined) return null;
  const displayTitle = info.title === '' ? '未命名' : info.title;
  const header = `# 作文会话: ${displayTitle}\n类型: ${info.essay_type ?? '未知'}, 总轮次: ${info.total_rounds}`;
  const sql = essaySessionRowsQuery.sql.replace('%VISIBLE%', visibleSource(conn, 'essays', 'e'));
  const rows = conn.all<{ round_number: number; data: string | null }>(sql, [sessionId]);
  if (rows.length === 0) return header;

  const parts: string[] = [header];
  let totalChars = charCount(header);
  let truncated = rows.length > MAX_ROUNDS;
  for (const row of rows.slice(0, MAX_ROUNDS)) {
    const roundHeader = `\n## 第 ${row.round_number} 轮`;
    totalChars += charCount(roundHeader);
    if (totalChars >= MAX_CHARS) {
      truncated = true;
      break;
    }
    parts.push(roundHeader);
    if (row.data !== null) {
      const remaining = MAX_CHARS - totalChars;
      const length = charCount(row.data);
      if (length > remaining) {
        parts.push(takeChars(row.data, remaining));
        totalChars = MAX_CHARS;
        truncated = true;
        break;
      }
      totalChars += length;
      parts.push(row.data);
    }
  }
  if (truncated) parts.push('\n\n[内容过长，已截断]');
  log.info('[VFS::RefHandlers] essay_session content: session_id=%s, rounds=%d, chars=%d', sessionId, Math.min(MAX_ROUNDS, rows.length), totalChars);
  return parts.join('\n');
}

/** ref_handlers.rs:340-412 `extract_file_text_with_strategy` without live parser. */
export function extractFileTextWithStrategy(
  conn: SqlExecutor,
  sourceId: string,
  parsedTextFromDocument: string | null,
  log: Pick<Context['logger'], 'warn'>,
): string | null {
  const ocrText = getOcrPagesText(conn, sourceId, log);
  let parsedText = getExtractedText(conn, sourceId);
  if (parsedText === null || utf8ByteLength(parsedText) < 1000) {
    if (parsedTextFromDocument !== null && utf8ByteLength(parsedTextFromDocument) > utf8ByteLength(parsedText ?? '')) {
      parsedText = parsedTextFromDocument;
    }
  }
  return selectExtractedText(ocrText, parsedText, null, sourceId);
}

/** ref_handlers.rs:340-412 step 4: OCR vs parsed text, UTF-8 byte lengths, ties go to parsed text. */
export function selectExtractedText(
  ocrText: string | null,
  parsedText: string | null,
  log: Pick<Context['logger'], 'debug'> | null,
  sourceId: string,
): string | null {
  const ocrLength = utf8ByteLength(ocrText ?? '');
  const parsedLength = utf8ByteLength(parsedText ?? '');
  log?.debug('[TextExtract] Parsed text for source_id=%s: len=%d', sourceId, parsedLength);
  if (ocrLength > parsedLength) {
    log?.debug('[TextExtract] Using OCR text (larger): %d > %d', ocrLength, parsedLength);
    return ocrText;
  }
  if (parsedLength > 0) {
    log?.debug('[TextExtract] Using parsed text: %d >= %d', parsedLength, ocrLength);
    return parsedText;
  }
  if (ocrLength > 0) {
    log?.debug('[TextExtract] Using OCR text (only available): %d', ocrLength);
    return ocrText;
  }
  log?.debug('[TextExtract] No text available for source_id=%s', sourceId);
  return null;
}

export interface FilePreviewRow {
  previewJson: string | null;
  ocrPagesJson: string | null;
  fileName: string | null;
}

/** ref_handlers.rs:1700-1720 file preview lookup. */
export function getFilePreviewRow(conn: SqlExecutor, fileId: string): FilePreviewRow | null {
  const row = conn.get<{ preview_json: string | null; ocr_pages_json: string | null; file_name: string | null }>(
    `SELECT t.preview_json, t.ocr_pages_json, t.file_name FROM files t ${fileWhere(conn)}`, [fileId]);
  if (row === undefined) return null;
  return {
    previewJson: row.preview_json,
    ocrPagesJson: row.ocr_pages_json,
    fileName: row.file_name,
  };
}

function parseJsonObject(raw: string | null, log: Context['logger'], kind: string, id: string): Record<string, unknown> | null {
  if (raw === null || rustTrim(raw) === '') return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch (error) {
    log.warn('[VFS::RefHandlers] Failed to parse preview_json for %s=%s: %s', kind, id, error);
    return null;
  }
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function stringField(record: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string') return value;
  }
  return null;
}

function readBlobBase64(
  conn: SqlExecutor,
  blobs: BlobRepository,
  blobsDir: string,
  hash: string,
  readBytes: (path: string) => Promise<Uint8Array>,
): Promise<string | null> {
  return (async () => {
    try {
      const path = blobs.getBlobPath(conn, blobsDir, hash);
      if (path === null) return null;
      return toBase64(await readBytes(path));
    } catch {
      return null;
    }
  })();
}

export async function* getImageResourceContent(
  conn: SqlExecutor, blobsDir: string, files: FileRepository, blobs: BlobRepository,
  sourceId: string, log: Context['logger'], readBytes: (path: string) => Promise<Uint8Array>,
  preferOriginal: boolean,
): AsyncGenerator<string> {
  if (!resourceExists(conn, 'files', sourceId)) return;
  const file = files.getFile(conn, sourceId);
  const hashes = preferOriginal ? [file?.blobHash, file?.compressedBlobHash] : [file?.compressedBlobHash, file?.blobHash];
  for (const hash of new Set(hashes)) {
    if (!hash) continue;
    const encoded = await readBlobBase64(conn, blobs, blobsDir, hash, readBytes);
    if (encoded !== null) yield encoded;
  }
  const inline = getRawResourceContent(conn, blobsDir, files, sourceId, 'image', log);
  if (inline !== null) yield inline;
}

/** ref_handlers.rs:1638-1690 exam multimodal blocks (canonical, then preview). */
export async function getExamMultimodalBlocks(
  conn: SqlExecutor,
  blobsDir: string,
  blobs: BlobRepository,
  examId: string,
  document: { materials: Record<string, unknown>[]; questions: { images?: unknown }[] } | null,
  log: Context['logger'],
  readBytes: (path: string) => Promise<Uint8Array>,
): Promise<MultimodalContentBlock[] | null> {
  if (!resourceExists(conn, 'exam_sheets', examId)) return null;
  if (document !== null) {
    const blocks: MultimodalContentBlock[] = [{
      type: 'text', text: JSON.stringify(document),
    }];
    const seen = new Set<string>();
    const images: Array<Record<string, unknown>> = [];
    for (const item of [...document.materials, ...document.questions]) {
      for (const raw of asArray(item.images)) {
        const image = asRecord(raw);
        if (image !== null) images.push(image);
      }
    }
    for (const image of images) {
      const hash = stringField(image, 'hash');
      if (hash === null || seen.has(hash)) continue;
      seen.add(hash);
      const encoded = await readBlobBase64(conn, blobs, blobsDir, hash, readBytes);
      if (encoded === null) {
        blocks.push({
          type: 'text',
          text: `[REQUIRED_QUESTION_IMAGE_UNAVAILABLE: ${JSON.stringify(image['id'] ?? null)}]`,
        });
      } else {
        blocks.push({
          type: 'image',
          mediaType: stringField(image, 'mime') ?? 'image/png',
          base64: encoded,
        });
      }
    }
    return blocks;
  }

  const preview = parseJsonObject(conn.get(examPreviewQuery, [examId])?.preview_json ?? null, log, 'exam_id', examId);
  if (preview === null) return null;
  const blocks: MultimodalContentBlock[] = [];
  for (const rawPage of asArray(preview['pages'])) {
    const page = asRecord(rawPage);
    if (page === null) continue;
    const hash = stringField(page, 'blob_hash', 'blobHash');
    if (hash !== null) {
      const encoded = await readBlobBase64(conn, blobs, blobsDir, hash, readBytes);
      if (encoded !== null) {
        blocks.push({
          type: 'image',
          mediaType: stringField(page, 'mimeType', 'mime_type') ?? blobs.getBlob(conn, hash)?.mimeType ?? 'image/png',
          base64: encoded,
        });
      }
    }
    let pageText = '';
    for (const rawCard of asArray(page['cards'])) {
      const card = asRecord(rawCard);
      if (card === null) continue;
      const label = stringField(card, 'question_label', 'questionLabel') ?? '';
      const ocr = stringField(card, 'ocr_text', 'ocrText', 'content', 'text');
      if (ocr !== null) {
        pageText += `<question label="${escapeXmlAttr(label)}">${escapeXmlContent(ocr)}</question>\n`;
      }
    }
    if (pageText !== '') blocks.push({ type: 'text', text: pageText });
  }
  return blocks.length === 0 ? null : blocks;
}

/** ref_handlers.rs:1724-1833 PDF page image + OCR blocks. */
export async function getFileMultimodalBlocks(
  conn: SqlExecutor,
  blobsDir: string,
  blobs: BlobRepository,
  fileId: string,
  log: Context['logger'],
  readBytes: (path: string) => Promise<Uint8Array>,
  { sourceId = fileId, includeOcr = false }: { sourceId?: string; includeOcr?: boolean } = {},
): Promise<MultimodalContentBlock[] | null> {
  const row = getFilePreviewRow(conn, fileId);
  if (row === null || row.previewJson === null || rustTrim(row.previewJson) === '') return null;
  const preview = parseJsonObject(row.previewJson, log, 'file_id', fileId);
  if (preview === null) return null;
  const ocrPages = row.ocrPagesJson === null ? [] : parseOcrPagesJson(row.ocrPagesJson, log);
  const displayName = row.fileName ?? fileId;
  const blocks: MultimodalContentBlock[] = [];

  // A partial preview need not begin at page zero. Match the page reader's
  // explicit indices and keep OCR even for pages that have no rendered image.
  const pages = new Map<number, Record<string, unknown>>();
  for (const [position, raw] of asArray(preview['pages']).entries()) {
    const page = asRecord(raw);
    if (page === null) continue;
    const index = page.pageIndex ?? page.page_index ?? position;
    if (typeof index === 'number' && Number.isSafeInteger(index) && index >= 0 && !pages.has(index)) {
      pages.set(index, page);
    }
  }
  const indices = new Set(pages.keys());
  if (includeOcr) ocrPages.forEach((text, index) => { if (text !== null) indices.add(index); });
  for (const pageIndex of [...indices].sort((a, b) => a - b)) {
    const page = pages.get(pageIndex) ?? {};
    const compressedHash = stringField(page, 'compressedBlobHash', 'compressed_blob_hash');
    const originalHash = stringField(page, 'blobHash', 'blob_hash');
    let selected: { base64: string; compressed: boolean } | null = null;
    if (compressedHash !== null && compressedHash !== originalHash) {
      const encoded = await readBlobBase64(conn, blobs, blobsDir, compressedHash, readBytes);
      if (encoded !== null) selected = { base64: encoded, compressed: true };
    }
    if (selected === null && originalHash !== null) {
      const encoded = await readBlobBase64(conn, blobs, blobsDir, originalHash, readBytes);
      if (encoded !== null) selected = { base64: encoded, compressed: false };
    }
    if (selected !== null) {
      const pageNumber = pageIndex + 1;
      const label = `[PDF@${sourceId}:${pageNumber}] ${displayName} 第${pageNumber}页`;
      blocks.push({
        type: 'text',
        text: `<pdf_page name="${escapeXmlAttr(displayName)}" source_id="${escapeXmlAttr(sourceId)}" page="${pageNumber}">${escapeXmlContent(label)}</pdf_page>`,
      });
      blocks.push({
        type: 'image',
        mediaType: selected.compressed
          ? 'image/jpeg'
          : stringField(page, 'mimeType', 'mime_type') ?? 'image/png',
        base64: selected.base64,
      });
    }
    const ocrText = ocrPages[pageIndex] ?? null;
    if (ocrText !== null && rustTrim(ocrText) !== '') {
      blocks.push({
        type: 'text',
        text: `<page number="${pageIndex + 1}">${escapeXmlContent(ocrText)}</page>`,
      });
    }
  }

  return blocks.length === 0 ? null : blocks;
}

export type { ResourceInjectModes };
