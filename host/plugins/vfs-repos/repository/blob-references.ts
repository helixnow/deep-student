import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { sha256HexSync } from '../../../platform/crypto/sync.ts';
import { decodeBase64Standard } from '../../../platform/util/portable.ts';
import { INLINE_SIZE_THRESHOLD, normalizeAttachmentBase64 } from './attachment-utils.ts';
import { logWarn } from './logger.ts';

type ImageRef = { hash: string; mime?: string; id?: string };
type Document = Record<string, unknown>;

function object(value: unknown): value is Document {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parse(raw: string, location: string): unknown {
  try { return JSON.parse(raw) as unknown; }
  catch {
    logWarn(`[VFS] Skipping invalid JSON in ${location}`);
    return undefined;
  }
}

// Include trashed owners and references whose blobs have not yet been restored.
const directOwners = [
  'SELECT blob_hash, mime_type FROM files WHERE blob_hash IS NOT NULL',
  `SELECT compressed_blob_hash, NULL FROM files
    WHERE compressed_blob_hash IS NOT NULL AND compressed_blob_hash IS NOT blob_hash`,
  `SELECT r.external_hash, f.mime_type FROM files f JOIN resources r ON r.id = f.resource_id
    WHERE f.blob_hash IS NULL AND r.storage_mode = 'external' AND r.external_hash IS NOT NULL`,
  'SELECT image_blob_hash, image_mime_type FROM vfs_index_units WHERE image_blob_hash IS NOT NULL',
].join(' UNION ALL ');

// Use an explicit stack so deep documents do not exhaust the JS call stack.
function* imageRefs(root: unknown, fields: readonly string[]): Generator<ImageRef> {
  const stack = [root];
  while (stack.length) {
    const item = stack.pop();
    if (Array.isArray(item)) {
      for (const child of item) if (child !== null && typeof child === 'object') stack.push(child);
    } else if (object(item)) {
      for (const [key, value] of Object.entries(item)) {
        if (value !== null && typeof value === 'object') stack.push(value);
        else if (typeof value === 'string' && fields.includes(key)) {
          yield {
            hash: value.toLowerCase(),
            mime: typeof item.mime === 'string' ? item.mime : undefined,
            id: typeof item.id === 'string' ? item.id : undefined,
          };
        }
      }
    }
  }
}

function* previewRefs(document: unknown): Generator<ImageRef> {
  const pages = Array.isArray(document) ? document[0] : object(document) ? document.pages : null;
  if (!pages || typeof pages !== 'object') return;
  for (const page of Array.isArray(pages) ? pages : Object.values(pages)) {
    const images = Array.isArray(page) ? [page[1], page[5]] : object(page)
      ? [page.blobHash, page.blob_hash, page.compressedBlobHash, page.compressed_blob_hash] : [];
    // Original and compressed images can share the same blob on a page.
    const hashes = new Set<string>();
    for (const image of images) if (typeof image === 'string') hashes.add(image.toLowerCase());
    for (const hash of hashes) yield { hash };
  }
}

function* answerRefs(raw: string, location: string): Generator<ImageRef> {
  // Answers may also be plain text. Older encoded image answers omit the type.
  if (!raw.trimStart().startsWith('{')) return;
  const answer = parse(raw, location);
  if (object(answer) && (answer.type ?? 'image_answer') === 'image_answer' && Array.isArray(answer.images)) {
    yield* imageRefs(answer.images, ['hash']);
  }
}

function* paperRefs(document: unknown, location: string): Generator<ImageRef> {
  yield* imageRefs(document, ['hash', 'blob_hash', 'blobHash']);
  const answers = object(document) ? document.answers : null;
  if (answers && typeof answers === 'object') {
    for (const raw of Object.values(answers)) {
      if (typeof raw === 'string') yield* answerRefs(raw, location);
    }
  } else if (typeof answers === 'string') yield* answerRefs(answers, location);
}

type Source = {
  table: string;
  column: string;
  fields?: readonly string[];
  pendingImport?: boolean;
};

const sources: Source[] = [
  { table: 'files', column: 'preview_json' },
  { table: 'exam_sheets', column: 'preview_json' },
  { table: 'questions', column: 'images_json', fields: ['hash'] },
  { table: 'qbank_materials', column: 'images_json', fields: ['hash'] },
  { table: 'qbank_sources', column: 'descriptor_json', fields: ['blob_hash'] },
  { table: 'qbank_import_jobs', column: 'document_json', fields: ['hash'], pendingImport: true },
  { table: 'qbank_import_jobs', column: 'metadata_json', fields: ['blob_hash', 'content_hash'], pendingImport: true },
  { table: 'exam_sheets', column: 'import_state_json', fields: ['blob_hash', 'hash'] },
  ...['questions', 'answer_submissions', 'review_history'].map(table => ({ table, column: 'user_answer' })),
  ...['qbank_papers', 'qbank_practice_drafts', 'qbank_practice_attempts'].map(table => ({ table, column: 'document_json' })),
];

function* documentRefs(conn: SqlExecutor): Generator<ImageRef> {
  for (const { table, column, fields, pendingImport } of sources) {
    const filter = pendingImport ? " AND status IN ('ready', 'needs_review', 'partial')" : '';
    const keys = conn.all<{ id: string }>(`SELECT id FROM ${table} WHERE ${column} IS NOT NULL${filter}`);
    for (const { id } of keys) {
      const raw = conn.pluck<string>(`SELECT ${column} FROM ${table} WHERE id = ?1`, [id]);
      if (typeof raw !== 'string' || (column === 'user_answer' && !raw.trimStart().startsWith('{'))) continue;
      const location = `${table}.${column} (id=${id})`;
      const document = parse(raw, location);
      if (fields) yield* imageRefs(document, fields);
      else if (column === 'preview_json') yield* previewRefs(document);
      else if (column === 'user_answer') {
        if (object(document) && document.type === 'image_answer') yield* imageRefs(document.images, ['hash']);
      } else yield* paperRefs(document, location);
    }
  }
}

export function hasBlobReference(conn: SqlExecutor, hash: string): boolean {
  if (conn.pluck(`SELECT 1 FROM (${directOwners}) WHERE blob_hash = ?1 LIMIT 1`, [hash])) return true;
  for (const ref of documentRefs(conn)) if (ref.hash === hash) return true;
  return false;
}

export function readBlobReferences(conn: SqlExecutor, hash: string): { refCount: number; mimeType: string | null } {
  const result = conn.one<{ refCount: number; mimeType: string | null }>(`SELECT COUNT(*) AS refCount,
    MAX(CASE WHEN typeof(mime_type) = 'text' THEN mime_type END) AS mimeType
    FROM (${directOwners}) WHERE blob_hash = ?1`, [hash]);
  for (const ref of documentRefs(conn)) {
    if (ref.hash !== hash) continue;
    result.refCount++;
    if (ref.mime !== undefined && (result.mimeType === null || ref.mime > result.mimeType)) result.mimeType = ref.mime;
  }
  return result;
}

// A reused file ID or stale hash alone cannot restore an inline image.
export function hasInlineImage(conn: SqlExecutor, hash: string): boolean {
  const row = conn.get<{ resource_id: string; size: number }>(`SELECT f.resource_id, f.size
    FROM files f JOIN resources r ON r.id = f.resource_id
    WHERE (f.content_hash = ?1 OR (NULLIF(f.content_hash, '') IS NULL AND f.sha256 = ?1))
      AND f.blob_hash IS NULL AND f.mime_type LIKE 'image/%' AND r.storage_mode = 'inline'
      AND r.external_hash IS NULL AND typeof(r.data) = 'text' AND length(r.data) BETWEEN 1 AND ?2
    ORDER BY f.deleted_at IS NULL DESC, f.content_hash = ?1 DESC LIMIT 1`, [hash, 2 * INLINE_SIZE_THRESHOLD]);
  if (!row) return false;
  const data = conn.pluck<string>('SELECT data FROM resources WHERE id = ?1', [row.resource_id]);
  const base64 = data && normalizeAttachmentBase64(data, row.size);
  const bytes = base64 && decodeBase64Standard(base64).bytes;
  return !!bytes && sha256HexSync(bytes) === hash;
}

/** Inline files are the only copy. Serialize the reference check with purge. */
export function retainsInlineImage(conn: SqlExecutor, id: string): boolean {
  conn.run('UPDATE files SET id = id WHERE 0');
  const hash = conn.pluck<string>(`SELECT COALESCE(NULLIF(f.content_hash, ''), f.sha256)
    FROM files f JOIN resources r ON r.id = f.resource_id
    WHERE f.id = ?1 AND f.blob_hash IS NULL AND f.mime_type LIKE 'image/%' AND r.storage_mode = 'inline'`, [id]);
  return !!hash && hasBlobReference(conn, hash.toLowerCase());
}

/** Only newly referenced uploads need a deletion check. Legacy IDs alone do not establish a local upload. */
export function hasDeletedAnswerImage(conn: SqlExecutor, raw: string, previous?: string): boolean {
  if (raw === previous || !raw.trimStart().startsWith('{')) return false;
  const existing = new Set<string>();
  if (previous) for (const ref of answerRefs(previous, 'previous answer')) existing.add(ref.hash);
  for (const { hash, id } of answerRefs(raw, 'answer')) {
    if (existing.has(hash)) continue;
    const local = /^[a-f0-9]{64}$/u.test(hash) && (id?.startsWith('att_') || id?.startsWith('file_'));
    const row = conn.one<{ pending: number; missing: number }>(`SELECT
      EXISTS (SELECT 1 FROM __file_deletion_journal
        WHERE target_kind = 'blob' AND entity_key = ?1 AND state = 'prepared') AS pending,
      ((?2 OR EXISTS (SELECT 1 FROM __file_deletion_journal
          WHERE target_kind = 'blob' AND entity_key = ?1 AND state IN ('ready', 'published'))
        OR EXISTS (SELECT 1 FROM __blob_deletion_queue WHERE hash = ?1))
        AND NOT EXISTS (SELECT 1 FROM blobs WHERE hash = ?1)) AS missing`, [hash, local ? 1 : 0]);
    if (row.pending || (row.missing && !hasInlineImage(conn, hash))) return true;
  }
  return false;
}
