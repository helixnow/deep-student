import { managedAttachmentPath } from '../../../platform/util/managed-attachments.ts';
import { collectBlobField, matchesInlineImage, VFS_BLOB_FIELDS } from './blob-fields.ts';
import { documentAssetRefs, extractAssetRefs } from '../../notes/api.ts';
import { syncedAnkiMediaPath } from '../../anki/api.ts';
import { validateSafeRelativePath } from '../src/manifest-model.ts';

export interface BlobReference { path: string; sha256: string; size: number }
type ReadRows = (sql: string, columnCount: number, visit: (row: readonly unknown[]) => void) => void;

/** Existing damage in a source slot can be archived, unlike a failed read or copy. */
export type AttachmentDomain = 'asset-root:vfs_blobs' | 'asset-root:notes_assets' | 'workspaces-root'
  | 'asset-root:anki_media'
  | 'asset-root:images' | 'asset-root:documents' | 'asset-root:audio' | 'asset-root:videos';
export type DatabaseAssetReference = BlobReference | {
  path: string;
  domain: AttachmentDomain;
};

export class VfsAttachmentError extends Error {
  readonly domain: AttachmentDomain;
  constructor(message: string, domain: AttachmentDomain = 'asset-root:vfs_blobs') {
    super(message);
    this.domain = domain;
  }
}

function columnsOf(readRows: ReadRows, table: string): Set<string> {
  const fields = new Set<string>();
  readRows(`PRAGMA table_info("${table}")`, 2, row => { fields.add(String(row[1])); });
  return fields;
}

/** Both current and historical workspace snapshots store the logical ID
 * separately from the ws_ filename prefix. An empty schema is not an owner. */
export function workspaceDatabaseMatches(path: string, readRows: ReadRows): boolean {
  if (!columnsOf(readRows, 'workspace').has('id')) return false;
  const ids: unknown[] = [];
  readRows('SELECT id FROM workspace LIMIT 2', 1, ([id]) => { ids.push(id); });
  return ids.length === 1 && typeof ids[0] === 'string' && path === `workspaces/ws_${ids[0]}.db`;
}

/** Both projecting trash and verifying a full backup need the same nested references. */
export function referencedBlobHashes(readRows: ReadRows, check?: () => void, images?: Set<string>): Set<string> {
  const references = new Set<string>();
  for (const [table, columns] of Object.entries(VFS_BLOB_FIELDS)) {
    const fields = columnsOf(readRows, table);
    const pending = table === 'qbank_import_jobs' && fields.has('status')
      ? " AND status IN ('ready','needs_review','partial')" : '';
    for (const field of columns) {
      if (!fields.has(field)) continue;
      const sql = `SELECT "${field}" FROM "${table}" WHERE "${field}" IS NOT NULL AND trim("${field}") <> ''${pending}`;
      readRows(sql, 1, ([value]) => {
        check?.();
        if (!collectBlobField(value, field, references, images)) {
          throw new VfsAttachmentError(`备份 VFS 数据库包含无法读取的附件预览: ${field}`);
        }
      });
    }
  }
  return references;
}

/** The question editor stores an attachment content hash for both inline and
 * file-backed images. Only verified inline bytes can satisfy that reference.
 * Explicit blob_hash fields still require the original blob and its metadata. */
function excludeInlineImages(readRows: ReadRows, images: Set<string>, check?: () => void): void {
  if (!images.size) return;
  const files = columnsOf(readRows, 'files');
  const resources = columnsOf(readRows, 'resources');
  if (!files.has('resource_id') || !resources.has('id') || !resources.has('data')) return;
  const hashes = ['content_hash', 'sha256'].filter(key => files.has(key)).map(key => `NULLIF(f.${key}, '')`);
  if (!hashes.length) return;
  const hash = hashes.length === 1 ? hashes[0] : `COALESCE(${hashes.join(',')})`;
  const filters = ['r.data IS NOT NULL'];
  if (files.has('blob_hash')) filters.push('f.blob_hash IS NULL');
  if (resources.has('external_hash')) filters.push('r.external_hash IS NULL');
  if (resources.has('storage_mode')) filters.push("r.storage_mode = 'inline'");
  readRows(`SELECT ${hash} AS image_hash, ${files.has('size') ? 'f.size' : 'NULL'} AS image_size, r.data
    FROM files f JOIN resources r ON r.id = f.resource_id WHERE ${filters.join(' AND ')}`, 3, ([rawHash, size, data]) => {
    check?.();
    const key = String(rawHash).toLowerCase();
    if (images.has(key) && matchesInlineImage(key, size, data)) images.delete(key);
  });
}

/** Read the frozen VFS snapshot, including trash and preview references even if ref_count is stale. */
export function vfsBlobReferences(readRows: ReadRows, check?: () => void): BlobReference[] {
  const images = new Set<string>();
  const references = referencedBlobHashes(readRows, check, images);
  excludeInlineImages(readRows, images, check);
  for (const hash of images) references.add(hash);
  let hasBlobs = false;
  readRows('PRAGMA table_info(blobs)', 2, () => { hasBlobs = true; });
  if (!hasBlobs) {
    if (references.size) throw new VfsAttachmentError('备份 VFS 数据库缺少附件元数据表');
    return [];
  }

  const result: BlobReference[] = [];
  readRows('SELECT hash, relative_path, size, ref_count FROM blobs', 4, ([rawHash, relative, size, refCount]) => {
    check?.();
    const hash = String(rawHash).toLowerCase();
    if (!references.delete(hash) && Number(refCount) <= 0) return;
    if (!/^[a-f0-9]{64}$/.test(hash) || typeof relative !== 'string' || !Number.isSafeInteger(Number(size)) || Number(size) < 0) {
      throw new VfsAttachmentError(`备份 VFS 附件元数据无效: ${hash}`);
    }
    const path = relative.replace(/\\/g, '/');
    validateSafeRelativePath(path);
    result.push({ path: `vfs_blobs/${path}`, sha256: hash, size: Number(size) });
  });
  if (references.size) throw new VfsAttachmentError(`备份 VFS 数据库缺少附件元数据: ${references.values().next().value}`);
  return result;
}

/** One note-owned document, including its legacy revision aliases. */
export function collectNoteAssetPaths(paths: Set<string>, [body, props, index, target]: readonly unknown[]): void {
  const add = (raw: string) => {
    const path = raw.replace(/\\/g, '/').replace(/^(?:active\/|\.\/)/, '');
    if (path.startsWith('notes_assets/') && !path.endsWith('/')) paths.add(path);
  };
  const decode = (value: string): unknown => {
    try { return JSON.parse(value); }
    catch { throw new VfsAttachmentError('备份的笔记附件信息无法读取', 'asset-root:notes_assets'); }
  };
  const aliases = new Set<string>();
  const metadata = typeof props === 'string' && props.includes('notes_assets') ? decode(props) : null;
  for (const ref of documentAssetRefs(typeof body === 'string' ? body : '', metadata, aliases)) {
    if (ref.kind === 'notes_asset') add(ref.value);
  }
  if (typeof target === 'string') {
    for (const ref of extractAssetRefs(target, aliases)) {
      if (ref.kind === 'notes_asset') add(ref.value);
    }
  }
  if (typeof index !== 'string' || !index) return;
  const refs = decode(index);
  if (!Array.isArray(refs)) throw new VfsAttachmentError('备份的笔记历史附件索引无法读取', 'asset-root:notes_assets');
  for (const ref of refs) {
    if (ref?.kind === 'notes_asset' && typeof ref.value === 'string' && !aliases.has(ref.value)) add(ref.value);
  }
}

/** Read only note-owned documents, never unrelated resource text or web references.
 * Older databases can lack the history tables or have an incomplete revision index. */
export function referencedNoteAssetPaths(readRows: ReadRows, check?: () => void): Set<string> {
  const paths = new Set<string>();
  const scan = (row: readonly unknown[]) => {
    check?.();
    collectNoteAssetPaths(paths, row);
  };
  const resources = columnsOf(readRows, 'resources');
  for (const table of ['notes', 'note_learning_relations']) {
    const fields = columnsOf(readRows, table);
    const body = fields.has('resource_id') && resources.has('id') && resources.has('data');
    const props = fields.has('props');
    if (!body && !props) continue;
    const join = body ? ' LEFT JOIN resources r ON r.id = n.resource_id' : '';
    const data = body ? 'r.data' : 'NULL';
    const metadata = props ? 'n.props' : 'NULL';
    const query = `SELECT ${data}, ${metadata} FROM ${table} n${join}
      WHERE instr(${data}, 'notes_assets') OR instr(${metadata}, 'notes_assets')`;
    readRows(query, 2, scan);
  }
  for (const [table, names] of [
    ['note_document_revisions', ['content_md', 'props_json', 'asset_refs_json', null]],
    ['note_transfer_operations', ['source_before', null, 'asset_refs_json', 'target_before']],
  ] as const) {
    const fields = columnsOf(readRows, table);
    const known = names.filter((name): name is NonNullable<typeof name> => name !== null && fields.has(name));
    if (!known.length) continue;
    const select = names.map((name, index) => `${name && fields.has(name) ? name : 'NULL'} AS field${index}`);
    const where = known.map(name => `instr(${name}, 'notes_assets') OR instr(${name}, '\\u')`);
    readRows(`SELECT ${select.join(', ')} FROM ${table} WHERE ${where.join(' OR ')}`, names.length, scan);
  }
  return paths;
}

/** Legacy images and imported card media share the images_json field.
 * Inline payloads, arbitrary external files and web URLs are not archive members. */
export function legacyImagePaths(readRows: ReadRows, check?: () => void): Set<string> {
  const paths = new Set<string>();
  for (const [table, field] of [
    ['chat_messages', 'image_paths'], ['review_chat_messages', 'image_paths'],
    ['mistakes', 'question_images'], ['mistakes', 'analysis_images'], ['anki_cards', 'images_json'],
  ] as const) {
    if (!columnsOf(readRows, table).has(field)) continue;
    readRows(`SELECT DISTINCT j.atom AS path FROM ${table} AS t,
       json_tree(CASE WHEN json_valid(t.${field}) THEN t.${field} END) AS j
       WHERE j.type = 'text' AND j.atom NOT LIKE 'data:%'`, 1, ([path]) => {
      check?.();
      if (typeof path !== 'string') return;
      if (table === 'anki_cards') {
        const media = syncedAnkiMediaPath(path);
        if (media) paths.add(media);
      }
      const normalized = managedAttachmentPath(path);
      if (normalized?.startsWith('images/')) paths.add(normalized);
    });
  }
  return paths;
}

function chatAssetReferences(readRows: ReadRows, check?: () => void): DatabaseAssetReference[] {
  const paths = new Map<string, AttachmentDomain>();
  const add = ([value]: readonly unknown[]) => {
    check?.();
    const path = typeof value === 'string' ? managedAttachmentPath(value) : undefined;
    if (!path) return;
    const root = path.split('/', 1)[0];
    if (root === 'images' || root === 'notes_assets' || root === 'documents'
      || root === 'audio' || root === 'videos' || root === 'vfs_blobs') paths.set(path, `asset-root:${root}`);
  };
  if (columnsOf(readRows, 'chat_v2_attachments').has('storage_path')) {
    readRows('SELECT DISTINCT storage_path FROM chat_v2_attachments WHERE storage_path IS NOT NULL', 1, add);
  }
  for (const table of ['chat_v2_messages', 'chat_v2_session_state']) {
    if (!columnsOf(readRows, table).has('attachments_json')) continue;
    readRows(`SELECT DISTINCT j.atom FROM ${table} AS t,
      json_tree(CASE WHEN json_valid(t.attachments_json) THEN t.attachments_json END) AS j
      WHERE j.type = 'text' AND j.key IN ('storage_path','storagePath','previewUrl','preview_url')
      AND j.atom NOT LIKE 'data:%'`, 1, add);
  }
  return [...paths].map(([path, domain]) => ({ path, domain }));
}

export function databaseAssetReferences(
  name: 'chat_v2' | 'vfs' | 'mistakes', readRows: ReadRows, check?: () => void,
): DatabaseAssetReference[] {
  if (name === 'vfs') {
    const result: DatabaseAssetReference[] = vfsBlobReferences(readRows, check);
    for (const path of referencedNoteAssetPaths(readRows, check)) result.push({ path, domain: 'asset-root:notes_assets' });
    return result;
  }
  if (name === 'mistakes') {
    return [...legacyImagePaths(readRows, check)].map(path => ({
      path, domain: path.startsWith('anki_media/') ? 'asset-root:anki_media' : 'asset-root:images',
    }));
  }
  // The workspace index points to separate SQLite files.
  const result = chatAssetReferences(readRows, check);
  const fields = columnsOf(readRows, 'workspace_index');
  if (!fields.has('workspace_id')) return result;
  const live = fields.has('deleted_at') ? ' WHERE deleted_at IS NULL' : '';
  readRows(`SELECT workspace_id FROM workspace_index${live}`, 1, ([id]) => {
    check?.();
    if (typeof id !== 'string' || !id || id.includes('/') || id.includes('\\')) {
      throw new VfsAttachmentError('备份的工作区索引包含无效标识', 'workspaces-root');
    }
    result.push({ path: `workspaces/ws_${id}.db`, domain: 'workspaces-root' });
  });
  return result;
}
