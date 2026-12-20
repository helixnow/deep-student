/** Offline sync JSON transports records only. New exports must stand on
 * their own. An older package can also use a verified local original. */
import type { SqlExecutor, StorageService } from '../../../platform/storage/api.ts';
import { isJsonObject, stringifyJsonLossless, type DbJson } from '../../../platform/util/lossless-json.ts';
import { join } from '../../../platform/util/path.ts';
import { managedAttachmentPath } from '../../../platform/util/managed-attachments.ts';
import { collectBlobField, collectNoteAssetPaths, matchesInlineImage, VFS_BLOB_FIELDS } from '../../backup/api.ts';
import { ANKI_MEDIA_MAX_BYTES, syncedAnkiMediaPath } from '../../anki/api.ts';
import { calculateFileHash } from '../../sync-providers/api.ts';
import { getRecordData } from './record-data.ts';
import { tableHasColumn } from './sqlite-values.ts';
import { verifyWorkspaceIntegrity } from './workspace-files.ts';
import type { EngineChange } from '../src/change-payload.ts';
import { blobRelativePathProblem } from '../src/file-manifest.ts';
import { fs } from '../src/local-runtime.ts';

type Row = Record<string, DbJson>;
type Local = { db: SqlExecutor; blobsDir: string; storage?: StorageService };

function attachmentStrings(raw: DbJson | undefined, visit: (value: string, field: string) => void): void {
  let value: unknown = raw;
  if (typeof raw === 'string' && /^\s*["[{]/.test(raw)) {
    try { value = JSON.parse(raw); }
    catch { return; }
  }
  const pending: [string, unknown][] = [['', value]];
  while (pending.length) {
    const [key, item] = pending.pop()!;
    if (typeof item === 'string') visit(item, key);
    else if (item && typeof item === 'object') {
      for (const pair of Object.entries(item)) pending.push(pair);
    }
  }
}

/** Never open a path supplied by the sender. All paths below were mapped
 * to the destination slot by the corresponding attachment reader. */
async function checkSlotFile(storage: StorageService, relative: string, metadata?: Row): Promise<void> {
  let path = storage.locations.activeDir;
  for (const segment of relative.split('/')) {
    if (!segment || segment === '.' || segment === '..' || /[\\:\0]/.test(segment)) throw new Error('invalid path');
    path = join(path, segment);
    if (fs.lstatSync(path).isSymbolicLink()) throw new Error('unsafe link');
  }
  const stat = fs.lstatSync(path);
  if (!stat.isFile() || !stat.size) throw new Error('missing original');
  if (relative.startsWith('workspaces/')) {
    verifyWorkspaceIntegrity(storage, path, relative.slice('workspaces/'.length, -3));
    return;
  }
  if (relative.startsWith('anki_media/') && stat.size > ANKI_MEDIA_MAX_BYTES) {
    throw new Error('unsupported media');
  }
  const fd = fs.openSync(path, 'r');
  fs.closeSync(fd);
  if (metadata?.size != null && Number(metadata.size) !== stat.size) throw new Error('size mismatch');
  const hash = metadata?.content_hash;
  if (typeof hash === 'string' && /^[a-f0-9]{64}$/i.test(hash) && await calculateFileHash(path) !== hash.toLowerCase()) {
    throw new Error('content mismatch');
  }
}

function localRow(db: SqlExecutor, table: string, id: string) {
  const data = getRecordData(db, table, id, table === 'blobs' ? 'hash' : 'id');
  return isJsonObject(data) ? data : undefined;
}

function localImage(db: SqlExecutor, hash: string) {
  const content = tableHasColumn(db, 'files', 'content_hash');
  const file = tableHasColumn(db, 'files', 'sha256');
  if (!content && !file) return;
  const where = content && file ? "content_hash=?1 OR (NULLIF(content_hash, '') IS NULL AND sha256=?1)"
    : content ? 'content_hash=?1' : 'sha256=?1';
  const id = db.pluck<string>('SELECT id FROM files WHERE ' + where + ' LIMIT 1', [hash]);
  return id ? localRow(db, 'files', id) : undefined;
}

async function verifiedBlob(root: string, hash: string, metadata: Row | undefined) {
  if (!metadata || metadata.hash !== hash || typeof metadata.relative_path !== 'string'
      || blobRelativePathProblem(hash, metadata.relative_path)) return false;
  const path = join(root, metadata.relative_path);
  try {
    if ([root, join(root, hash.slice(0, 2)), path].some(p => fs.lstatSync(p).isSymbolicLink())) return false;
    const stat = fs.lstatSync(path);
    return stat.isFile() && (metadata.size == null || Number(metadata.size) === stat.size)
      && await calculateFileHash(path) === hash;
  } catch { return false; }
}

export async function checkOfflineAttachments(changes: readonly EngineChange[], local?: Local) {
  const missing = () => new Error('[E_SYNC_OFFLINE_ATTACHMENTS_REQUIRED] 离线同步文件不包含所需的外置附件。'
    + (local ? '本机缺少对应原件或原件校验失败，未导入任何记录。' : '')
    + '请改用包含附件的完整备份或云同步。');
  const originals = new Set<string>();
  const images = new Set<string>();
  const files = new Map<string, Row>();
  const resources = new Map<string, Row>();
  const blobs = new Map<string, Row>();
  const paths = new Set<string>();
  const attachments = new Map<string, Row>();
  const notes: Row[] = [];
  const add = (value: string) => {
    const path = managedAttachmentPath(value);
    if (path) paths.add(path);
    return path;
  };
  const scan = (...fields: (DbJson | undefined)[]) => {
    const text = fields.map(value => value && typeof value === 'object' ? stringifyJsonLossless(value) : value);
    if (!text.some(value => typeof value === 'string' && (value.includes('notes_assets') || value.includes('\\u')))) return;
    try { collectNoteAssetPaths(paths, text); }
    catch { throw missing(); }
  };
  for (const { table_name: table, operation, data, record_id: id } of changes) {
    if (operation === 'Delete' || !isJsonObject(data)) continue;
    if (table === 'blobs') blobs.set(id, data);
    if (table === 'resources') {
      resources.set(id, data);
      if (data.type === 'note') scan(data.data);
      if (data.storage_mode === 'external' && typeof data.external_hash === 'string') originals.add(data.external_hash);
    }
    if (table === 'notes' || table === 'note_learning_relations') notes.push(data);
    if (table === 'note_document_revisions') scan(data.content_md, data.props_json, data.asset_refs_json);
    if (table === 'note_transfer_operations') scan(data.source_before, null, data.asset_refs_json, data.target_before);
    if (table === 'chat_v2_attachments' && typeof data.storage_path === 'string') {
      const path = add(data.storage_path);
      if (path) attachments.set(path, data);
    }
    if (table === 'chat_v2_messages' || table === 'chat_v2_session_state') {
      attachmentStrings(data.attachments_json, (value, key) => {
        if (['storage_path', 'storagePath', 'previewUrl', 'preview_url'].includes(key)) add(value);
      });
    }
    if (table === 'chat_messages' || table === 'review_chat_messages') attachmentStrings(data.image_paths, add);
    if (table === 'mistakes') {
      attachmentStrings(data.question_images, add);
      attachmentStrings(data.analysis_images, add);
    }
    if (table === 'anki_cards') {
      attachmentStrings(data.images_json, value => {
        const media = syncedAnkiMediaPath(value);
        if (media) paths.add(media);
        else add(value);
      });
    }
    if (table === 'workspace_index' && data.deleted_at == null) {
      const owner = data.workspace_id ?? id;
      if (typeof owner !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(owner)) throw missing();
      paths.add('workspaces/ws_' + owner + '.db');
    }
    if (table === 'files') {
      const hash = data.content_hash || data.sha256;
      if (typeof hash === 'string') files.set(hash.toLowerCase(), data);
    }
    if (!Object.hasOwn(VFS_BLOB_FIELDS, table)) continue;
    for (const field of VFS_BLOB_FIELDS[table as keyof typeof VFS_BLOB_FIELDS]) {
      // PDF previews and compressed images are derived from the original.
      // Exam-sheet pages, in contrast, can be the only source images.
      if (table === 'files' && field === 'preview_json') continue;
      const value = data[field];
      if (value == null) continue;
      const raw = typeof value === 'string' ? value : stringifyJsonLossless(value);
      if (!collectBlobField(raw, field, originals, images, false)) throw missing();
    }
  }
  for (const note of notes) {
    const resource = typeof note.resource_id === 'string' ? resources.get(note.resource_id) : undefined;
    scan(resource?.type === 'note' ? null : resource?.data, note.props);
  }
  for (const path of paths) {
    if (!local?.storage) throw missing();
    try { await checkSlotFile(local.storage, path, attachments.get(path)); }
    catch { throw missing(); }
  }
  for (const hash of images) {
    const file = files.get(hash) ?? (local && localImage(local.db, hash));
    if (file && file.blob_hash == null && typeof file.resource_id === 'string') {
      const resource = resources.get(file.resource_id) ?? (local && localRow(local.db, 'resources', file.resource_id));
      if (resource && resource.storage_mode === 'inline' && resource.external_hash == null
          && matchesInlineImage(hash, file.size, resource.data)) continue;
    }
    originals.add(hash);
  }
  for (const hash of originals) {
    if (!local || !await verifiedBlob(local.blobsDir, hash, blobs.get(hash) ?? localRow(local.db, 'blobs', hash))) throw missing();
  }
}
