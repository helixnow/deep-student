// notes_exporter.rs: export path (schema 3 ZIP: Markdown + lossless documents).
const randomUUID = () => globalThis.crypto.randomUUID();
import { utf8Encode } from '../../../platform/crypto/encoding.ts';
import { decodeBase64Standard } from '../../../platform/util/base64-core.ts';
import { compareUtf8 } from '../../../platform/util/portable.ts';
import { dirname, join, resolve, sep } from '../../../platform/util/path.ts';
import JSZip from 'jszip';
import { fromMarkdown } from 'mdast-util-from-markdown';
import type { NoteFormat, NoteRevision } from '../../../../contracts/ipc/generated/L10-notes.ts';
import type { VfsNote } from '../api.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import type { SettingsStore } from '../../../platform/settings/api.ts';
import { noteRepository } from './notes.ts';
import { notesLog } from './log.ts';
import { notesLocalRuntime } from '../src/local-runtime.ts';
import { noteFormatRepository } from './format.ts';
import { noteRevisionRepository, extractAssetRefs } from './revisions.ts';
import { decodeJson } from './json.ts';
import { vfsErrorDisplay } from './errors.ts';
import { blocks, marker, roots } from '../src/structure.ts';
import {
  civilTime, nowEpochNanos, toRfc3339, ymd,
} from '../../../platform/time/index.ts';
import { isRustWhitespace, rustTrim, truncateUtf8 } from '../../../platform/util/index.ts';
import {
  MAX_IMPORT_TEXT_BYTES, SCHEMA_VERSION, NotesExporterError,
  collectPropsAssets, collectPropsVfsImageUris, database, extractNoteAssetPaths,
  extractVfsImageUris, filesystem, isPathTraversal,
  isUnsafeArchiveRelative, message, plainMarkdown, remapAssetText, remapProps,
  resolveSafePathUnder, sanitizeFilename, sanitizePrefKey, slugifySubject,
  stripNotesAssetsPrefix, stripYamlQuotes, validateDocumentFormat, validation, yamlQuote,
  type AttachmentInternal, type DocumentArchive, type ExportNote, type ExportRelation,
  type Manifest, type ManifestPreference, type SubjectBundle,
} from './export-common.ts';


interface FolderEntry {
  title: string;
  children: string[];
}

interface VfsFolderSnapshot {
  noteFolderPaths: Map<string, string>;
  allFolderPaths: string[];
  mountedNoteIds: Set<string>;
}

interface ExportBundle extends SubjectBundle {
  vfsFolders: VfsFolderSnapshot;
}

interface ExportNoteWithFolder extends ExportNote {
  folder_path?: string;
}

interface ManifestWithFolders extends Manifest {
  folders: string[];
}

function collectVfsFolderSnapshot(conn: SqlExecutor): VfsFolderSnapshot {
  const empty: VfsFolderSnapshot = {
    noteFolderPaths: new Map(),
    allFolderPaths: [],
    mountedNoteIds: new Set(),
  };
  let tablesPresent = 0;
  try {
    tablesPresent = Number(conn.get<{ count: number }>(
      "SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name IN ('folders','folder_items')",
    )?.count ?? 0);
  } catch (error) {
    notesLog.debugError('[notes] skipping VFS folder query on minimal schema', error);
    return empty;
  }
  if (tablesPresent < 2) return empty;

  const activeFolders = new Map<string, { parentId: string | null; title: string }>();
  for (const row of conn.all<{ id: string; parent_id: string | null; title: string }>(
    'SELECT id, parent_id, title FROM folders WHERE deleted_at IS NULL ORDER BY sort_order ASC, created_at ASC',
  )) {
    activeFolders.set(row.id, { parentId: row.parent_id, title: row.title });
  }

  const resolvedPathByFolderId = new Map<string, string | null>();
  const resolveFolderPath = (folderId: string): string | null => {
    if (resolvedPathByFolderId.has(folderId)) return resolvedPathByFolderId.get(folderId) ?? null;
    const segments: string[] = [];
    const visited = new Set<string>();
    let cursor: string | null = folderId;
    while (cursor !== null) {
      if (visited.has(cursor)) {
        resolvedPathByFolderId.set(folderId, null);
        return null;
      }
      visited.add(cursor);
      const folder = activeFolders.get(cursor);
      if (folder === undefined) {
        resolvedPathByFolderId.set(folderId, null);
        return null;
      }
      const safe = sanitizeFilename(folder.title);
      segments.push(safe.length > 0 ? safe : '未命名文件夹');
      cursor = folder.parentId;
    }
    segments.reverse();
    const path = segments.join('/');
    const normalized = path.length > 0 ? path : null;
    resolvedPathByFolderId.set(folderId, normalized);
    return normalized;
  };

  const uniqueFolderPaths = new Set<string>();
  for (const folderId of activeFolders.keys()) {
    const path = resolveFolderPath(folderId);
    if (path !== null) uniqueFolderPaths.add(path);
  }

  const noteFolderPaths = new Map<string, string>();
  const mountedNoteIds = new Set<string>();
  for (const row of conn.all<{ item_id: string; folder_id: string | null }>(
    "SELECT item_id, folder_id FROM folder_items WHERE item_type='note' AND deleted_at IS NULL ORDER BY sort_order ASC, created_at ASC",
  )) {
    mountedNoteIds.add(row.item_id);
    if (row.folder_id !== null && !noteFolderPaths.has(row.item_id)) {
      const path = resolveFolderPath(row.folder_id);
      if (path !== null) noteFolderPaths.set(row.item_id, path);
    }
  }

  return {
    noteFolderPaths,
    allFolderPaths: [...uniqueFolderPaths].sort(compareUtf8),
    mountedNoteIds,
  };
}

function parsePreferenceFolders(preferences: Map<string, unknown>): {
  folders: Map<string, FolderEntry>;
  rootChildren: string[];
} {
  const entry = [...preferences.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .find(([key]) => key.includes('notes_folders') || key.includes('notes.pref'));
  const value = entry?.[1];
  const folders = new Map<string, FolderEntry>();
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { folders, rootChildren: [] };
  }
  const obj = value as Record<string, unknown>;
  const rawFolders = obj.folders;
  const rootChildren = Array.isArray(obj.rootChildren)
    ? obj.rootChildren.filter((item): item is string => typeof item === 'string') : [];
  if (rawFolders !== null && typeof rawFolders === 'object' && !Array.isArray(rawFolders)) {
    for (const [folderId, raw] of Object.entries(rawFolders as Record<string, unknown>)) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const folder = raw as Record<string, unknown>;
      folders.set(folderId, {
        title: typeof folder.title === 'string' ? folder.title : '未命名文件夹',
        children: Array.isArray(folder.children)
          ? folder.children.filter((item): item is string => typeof item === 'string') : [],
      });
    }
  }
  return { folders, rootChildren };
}

function buildFolderPathsFlat(
  noteIds: ReadonlySet<string>,
  preferences: Map<string, unknown>,
): { notePaths: Map<string, string>; allFolderPaths: string[] } {
  const { folders, rootChildren } = parsePreferenceFolders(preferences);
  const notePaths = new Map<string, string>();
  const folderSet = new Set<string>();
  const visited = new Set<string>();
  const visit = (current: string, prefix: string[]) => {
    if (visited.has(current)) return;
    visited.add(current);
    const folder = folders.get(current);
    if (folder !== undefined) {
      const next = [...prefix];
      const safe = sanitizeFilename(folder.title);
      if (safe.length > 0) next.push(safe);
      if (next.length > 0) folderSet.add(next.join('/'));
      for (const child of folder.children) visit(child, next);
    } else if (noteIds.has(current)) {
      const path = prefix.join('/');
      if (path.length > 0) notePaths.set(current, path);
    }
  };
  for (const child of rootChildren) visit(child, []);
  return { notePaths, allFolderPaths: [...folderSet].sort(compareUtf8) };
}

function buildMarkdownPath(folderPath: string | undefined, safeTitle: string, id: string): string {
  const segments = ['notes'];
  if (folderPath !== undefined && folderPath.length > 0) {
    for (const segment of folderPath.split('/')) {
      const safe = sanitizeFilename(segment);
      if (safe.length > 0) segments.push(safe);
    }
  }
  segments.push(safeTitle.length === 0 ? `${id}.md` : `${safeTitle}_${id}.md`);
  return segments.join('/');
}

function renderMarkdownNote(note: ExportNote, folderPath: string | undefined): string {
  let out = '---\n';
  out += `id: ${note.id}\n`;
  out += `title: ${yamlQuote(note.title)}\n`;
  out += `created: ${note.created_at}\n`;
  out += `updated: ${note.updated_at}\n`;
  if (note.is_favorite) out += 'favorite: true\n';
  if (folderPath !== undefined) out += `folder: ${yamlQuote(folderPath)}\n`;
  if (note.tags.length > 0) {
    out += 'tags:\n';
    for (const tag of note.tags) out += `  - ${yamlQuote(tag)}\n`;
  }
  out += '---\n\n';
  out += plainMarkdown(note.content_md);
  return out;
}

function collectRelations(conn: SqlExecutor, noteId: string): ExportRelation[] {
  return conn.all<{
    id: string; block_id: string | null; relation_type: string; resource_id: string;
    locator_json: string; invalidated_at: string | null; created_at: string; updated_at: string;
  }>(`SELECT id,block_id,relation_type,resource_id,locator_json,invalidated_at,created_at,updated_at
        FROM note_learning_relations WHERE note_id=?1 ORDER BY id`, [noteId]).map((row) => ({
    id: row.id,
    block_id: row.block_id,
    relation_type: row.relation_type,
    resource_id: row.resource_id,
    locator: (() => {
      try {
        return decodeJson(row.locator_json);
      } catch (error) {
        // notes_exporter.rs::collect_relations -> AppError::validation(serde msg).
        validation(message(error));
      }
    })(),
    invalidated_at: row.invalidated_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  }));
}

export interface ExportOptions {
  conn: SqlExecutor;
  settings: SettingsStore;
  /** Writable app-data dir used for `notes_assets/` (active slot). */
  baseDir: string;
  /** Tauri `app_data_dir()`, used for the default `exports/` directory. */
  appDataDir?: string;
  appVersion: string;
  includeVersions: boolean;
  outputPath: string | null;
}

function collectAllPreferences(settings: SettingsStore): Map<string, unknown> {
  const preferences = new Map<string, unknown>();
  // Rust collects into a BTreeMap, i.e. UTF-8 byte order, not SQL ordering.
  const rows = [...settings.listByPrefix('notes.pref.')].sort((a, b) => compareUtf8(a.key, b.key));
  for (const row of rows) {
    try {
      preferences.set(row.key, decodeJson(row.value));
    } catch (error) {
      notesLog.debugError('[notes] ignoring malformed preference while exporting', error);
    }
  }
  return preferences;
}

function collectBundle(
  options: ExportOptions,
  noteFilter: ReadonlySet<string> | null,
): ExportBundle {
  // Rust holds `unchecked_transaction()` (BEGIN) while reading current
  // documents and their revision timelines so autosave cannot swap a resource
  // mid-export. Materialize everything before releasing the read snapshot.
  options.conn.exec('BEGIN');
  try {
    return collectBundleSnapshot(options, noteFilter);
  } finally {
    try {
      options.conn.exec('ROLLBACK');
    } catch (error) {
      notesLog.debugError('[notes] export read snapshot release failed', error);
    }
  }
}

function collectBundleSnapshot(
  options: ExportOptions,
  noteFilter: ReadonlySet<string> | null,
): ExportBundle {
  const notes: ExportNote[] = [];
  let listed: VfsNote[];
  try {
    listed = noteRepository.listNotes(null, 1_000_000, 0, options.conn);
  } catch (error) {
    database(`VFS 查询笔记失败: ${vfsErrorDisplay(error)}`);
  }
  for (const note of listed) {
    if (noteFilter !== null && !noteFilter.has(note.id)) continue;
    let content: string | null;
    try {
      content = noteRepository.getNoteContent(note.id, options.conn);
    } catch (error) {
      database(vfsErrorDisplay(error));
    }
    if (content === null) database('Missing note resource');
    let format: NoteFormat;
    try {
      format = noteFormatRepository.get(options.conn, note.id);
    } catch (error) {
      database(vfsErrorDisplay(error));
    }
    notes.push({
      id: note.id,
      title: note.title,
      content_md: content,
      tags: note.tags,
      created_at: note.createdAt,
      updated_at: note.updatedAt,
      is_favorite: note.isFavorite,
      attachments: [],
      props: note.props ?? null,
      format,
      resource_id: note.resourceId,
      relations: collectRelations(options.conn, note.id),
    });
  }
  const vfsFolders = collectVfsFolderSnapshot(options.conn);
  if (notes.length === 0) return { notes, attachments: [], preferences: new Map(), revisions: [], vfsFolders };

  const revisions: NoteRevision[] = [];
  if (options.includeVersions) {
    for (const note of notes) {
      let ids: Array<{ version_id: string }>;
      try {
        ids = options.conn.all<{ version_id: string }>(
          'SELECT version_id FROM note_document_revisions WHERE note_id=?1 ORDER BY seq', [note.id]);
      } catch (error) {
        database(vfsErrorDisplay(error));
      }
      for (const row of ids) {
        try {
          revisions.push(noteRevisionRepository.get(options.conn, note.id, row.version_id));
        } catch (error) {
          database(vfsErrorDisplay(error));
        }
      }
    }
  }

  const referenced = new Set<string>();
  const referencedVfsUris = new Set<string>();
  for (const note of notes) {
    for (const path of extractNoteAssetPaths(note.content_md)) referenced.add(path);
    collectPropsAssets(note.props, referenced);
    for (const uri of extractVfsImageUris(note.content_md)) referencedVfsUris.add(uri);
    collectPropsVfsImageUris(note.props, referencedVfsUris);
  }
  for (const revision of revisions) {
    for (const path of extractNoteAssetPaths(revision.content_md)) referenced.add(path);
    collectPropsAssets(revision.props, referenced);
    for (const uri of extractVfsImageUris(revision.content_md)) referencedVfsUris.add(uri);
    collectPropsVfsImageUris(revision.props, referencedVfsUris);
    for (const ref of revision.asset_refs) {
      if (ref.kind === 'notes_asset') referenced.add(ref.value.replaceAll('\\', '/'));
    }
  }

  const attachments: AttachmentInternal[] = [];
  if (referencedVfsUris.size > 0) {
    const vfsResolved = resolveExportableVfsImages(options.conn, options.baseDir, referencedVfsUris);
    if (vfsResolved.remap.size > 0) {
      for (const note of notes) {
        note.content_md = remapAssetText(note.content_md, vfsResolved.remap);
        note.props = remapProps(note.props, vfsResolved.remap);
      }
      for (const revision of revisions) {
        revision.content_md = remapAssetText(revision.content_md, vfsResolved.remap);
        revision.props = remapProps(revision.props, vfsResolved.remap);
        revision.asset_refs = extractAssetRefs(revision.content_md);
      }
      attachments.push(...vfsResolved.attachments);
    }
  }

  for (const storedPath of [...referenced].sort()) {
    if (isPathTraversal(storedPath)) validation('Unsafe note attachment reference');
    const normalized = stripNotesAssetsPrefix(storedPath);
    if (normalized === null) validation('Unsafe note attachment reference');
    const absolute = join(options.baseDir, storedPath);
    if (!notesLocalRuntime().exists(absolute) || notesLocalRuntime().stat(absolute).kind !== 'file') {
      filesystem('A referenced note/history attachment is missing');
    }
    attachments.push({ relative_path: normalized, absolute_path: absolute });
  }
  attachments.sort((a, b) => (a.relative_path < b.relative_path ? -1 : a.relative_path > b.relative_path ? 1 : 0));
  return { notes, attachments, preferences: collectAllPreferences(options.settings), revisions, vfsFolders };
}

const EXPORTABLE_VFS_IMAGE_EXT_BY_MIME: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
  'image/heic': 'heic',
  'image/heif': 'heif',
};
const EXPORTABLE_VFS_IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'heic', 'heif']);
const MAX_VFS_EXPORT_IMAGE_BYTES = 50 * 1024 * 1024;

function inferWhitelistedVfsImageExt(fileNameOrRel: string, mimeType: string | null): string | null {
  const normalizedMime = typeof mimeType === 'string' ? rustTrim(mimeType).toLowerCase() : '';
  if (EXPORTABLE_VFS_IMAGE_EXT_BY_MIME[normalizedMime] !== undefined) {
    return EXPORTABLE_VFS_IMAGE_EXT_BY_MIME[normalizedMime]!;
  }
  const clean = fileNameOrRel.replaceAll('\\', '/');
  const dot = clean.lastIndexOf('.');
  if (dot <= 0 || dot === clean.length - 1) return null;
  const ext = clean.slice(dot + 1).toLowerCase();
  return EXPORTABLE_VFS_IMAGE_EXTS.has(ext) ? ext : null;
}

function resolveExportableVfsImages(
  conn: SqlExecutor,
  baseDir: string,
  uris: ReadonlySet<string>,
): { remap: Map<string, string>; attachments: AttachmentInternal[] } {
  const remap = new Map<string, string>();
  const attachments: AttachmentInternal[] = [];
  let tablesPresent = 0;
  try {
    tablesPresent = Number(conn.get<{ count: number }>(
      "SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name IN ('files','blobs')",
    )?.count ?? 0);
  } catch {
    return { remap, attachments };
  }
  if (tablesPresent < 2) return { remap, attachments };

  const blobsRoot = join(baseDir, 'vfs_blobs');
  let blobsCanonical: string | null = null;
  try {
    if (notesLocalRuntime().exists(blobsRoot)) {
      blobsCanonical = notesLocalRuntime().realpath(blobsRoot);
    }
  } catch {
    blobsCanonical = null;
  }

  const seenRelativePaths = new Set<string>();
  for (const uri of [...uris].sort()) {
    const fileId = uri.replace(/^vfs:\/\//i, '');
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(fileId)) continue;
    const row = conn.get<{
      id: string;
      resource_id: string | null;
      blob_hash: string | null;
      compressed_blob_hash: string | null;
      file_name: string;
      mime_type: string | null;
    }>(
      `SELECT id, resource_id, blob_hash, compressed_blob_hash, file_name, mime_type
         FROM files
        WHERE (id = ?1 OR resource_id = ?1) AND deleted_at IS NULL
        ORDER BY CASE WHEN id = ?1 THEN 0 ELSE 1 END
        LIMIT 1`,
      [fileId],
    );
    if (row === undefined) continue;

    const hashes = [row.blob_hash, row.compressed_blob_hash].filter(
      (h): h is string => typeof h === 'string' && h.length > 0,
    );
    let blobRel: string | null = null;
    let blobMime: string | null = null;
    for (const hash of hashes) {
      const b = conn.get<{ relative_path: string; mime_type: string | null }>(
        'SELECT relative_path, mime_type FROM blobs WHERE hash = ?1',
        [hash],
      );
      if (b !== undefined && typeof b.relative_path === 'string' && b.relative_path.length > 0) {
        blobRel = b.relative_path;
        blobMime = b.mime_type;
        break;
      }
    }

    const ext = inferWhitelistedVfsImageExt(blobRel ?? row.file_name, row.mime_type ?? blobMime);
    if (ext === null) continue;
    const safeId = fileId.replace(/[^A-Za-z0-9_-]/g, '_');
    const archiveRel = `_global/vfs_export/${safeId}.${ext}`;
    const noteAssetRef = `notes_assets/${archiveRel}`;

    if (blobRel !== null && blobsCanonical !== null) {
      const candidatePath = resolveSafePathUnder(blobsRoot, blobRel);
      if (candidatePath !== null && notesLocalRuntime().exists(candidatePath)) {
        try {
          const realCandidate = notesLocalRuntime().realpath(candidatePath);
          const stat = notesLocalRuntime().stat(realCandidate);
          if (
            realCandidate.startsWith(`${blobsCanonical}${sep}`)
            && stat.kind === 'file'
            && stat.size <= MAX_VFS_EXPORT_IMAGE_BYTES
          ) {
            remap.set(uri, noteAssetRef);
            if (!seenRelativePaths.has(archiveRel)) {
              seenRelativePaths.add(archiveRel);
              attachments.push({ relative_path: archiveRel, absolute_path: realCandidate });
            }
            continue;
          }
          } catch (error) {
            notesLog.debugError('[notes] skipping inaccessible VFS blob during archive export', error);
          }
      }
    }

    if (typeof row.resource_id === 'string' && row.resource_id.length > 0) {
      const resRow = conn.get<{ data: string | null }>(
        'SELECT data FROM resources WHERE id = ?1',
        [row.resource_id],
      );
      const rawData = typeof resRow?.data === 'string' ? rustTrim(resRow.data) : '';
      if (rawData.length > 0 && rawData.length <= Math.ceil(MAX_VFS_EXPORT_IMAGE_BYTES / 3) * 4 + 64) {
        const b64Idx = rawData.indexOf('base64,');
        const payload = rawData.startsWith('data:') && b64Idx >= 0 ? rawData.slice(b64Idx + 7) : rawData;
        const decoded = decodeBase64Standard(payload.replace(/\s+/g, ''));
        if (decoded.error === undefined && decoded.bytes.byteLength > 0 && decoded.bytes.byteLength <= MAX_VFS_EXPORT_IMAGE_BYTES) {
          remap.set(uri, noteAssetRef);
          if (!seenRelativePaths.has(archiveRel)) {
            seenRelativePaths.add(archiveRel);
            attachments.push({
              relative_path: archiveRel,
              absolute_path: '',
              inline_bytes: decoded.bytes,
            });
          }
        }
      }
    }
  }
  return { remap, attachments };
}

function defaultExportName(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, '0');
  return `notes_export_${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}`
    + `_${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}.zip`;
}

function resolveOutputPath(requested: string | null, options: ExportOptions, single: ExportNote | null): string {
  if (requested !== null) {
    if (requested.length === 0) validation('导出路径不能为空');
    if (notesLocalRuntime().exists(requested) && notesLocalRuntime().stat(requested).kind === 'directory') {
      const filename = single === null
        ? defaultExportName()
        : `note_export_${sanitizeFilename(single.title)}_${single.id}.zip`;
      return join(requested, filename);
    }
    return requested;
  }
  const exportsDir = join(options.appDataDir ?? options.baseDir, 'exports');
  if (single === null) return join(exportsDir, defaultExportName());
  return join(exportsDir, `note_export_${sanitizeFilename(single.title)}_${single.id}.zip`);
}

function buildManifest(
  options: ExportOptions,
  notes: ExportNote[],
  attachments: AttachmentInternal[],
  revisions: NoteRevision[],
  preferences: ManifestPreference[],
  folders: string[],
): ManifestWithFolders {
  return {
    schema_version: SCHEMA_VERSION,
    exported_at: toRfc3339(),
    app_version: options.appVersion,
    note_count: notes.length,
    attachment_count: attachments.length,
    version_count: revisions.length,
    preferences,
    subjects: [],
    folders,
  };
}

function documentsIndex(bundle: SubjectBundle): DocumentArchive {
  // serde `skip_serializing_if = "Vec::is_empty"` omits the empty inline
  // arrays; documents live in `_versions/notes|history/*.json` instead.
  return {
    note_files: bundle.notes.map((_, index) => `_versions/notes/${index}.json`),
    revision_files: bundle.revisions.map((_, index) => `_versions/history/${index}.json`),
  };
}

/** notes_exporter.rs::write_documents::write_json (compact JSON + per-entry cap). */
function writeJsonEntry(zip: JSZip, path: string, value: unknown): void {
  const bytes = utf8Encode(JSON.stringify(value));
  if (bytes.length > MAX_IMPORT_TEXT_BYTES) {
    validation('A single document exceeds the archive entry size limit');
  }
  zip.file(path, bytes);
}

export interface ExportSummary {
  output_path: string;
  note_count: number;
  attachment_count: number;
}

export async function exportNotes(options: ExportOptions): Promise<ExportSummary> {
  const bundle = collectBundle(options, null);
  if (bundle.notes.length === 0) validation('没有可导出的笔记');
  return writeArchive(options, bundle, null);
}

export async function exportSingle(options: ExportOptions, noteId: string): Promise<ExportSummary> {
  const bundle = collectBundle(options, new Set([noteId]));
  if (bundle.notes.length === 0) validation('未找到要导出的笔记');
  return writeArchive(options, bundle, bundle.notes[0] as ExportNote);
}

async function writeArchive(
  options: ExportOptions,
  bundle: ExportBundle,
  single: ExportNote | null,
): Promise<ExportSummary> {
  const outputPath = resolveOutputPath(options.outputPath, options, single);
  const parent = dirname(outputPath);
  try {
    notesLocalRuntime().mkdirp(parent);
  } catch (error) {
    filesystem(`创建导出目录失败: ${message(error)} (${parent})`);
  }
  const zip = new JSZip();
  const noteIds = new Set(bundle.notes.map((note) => note.id));
  const hasVfsHierarchy = bundle.vfsFolders.mountedNoteIds.size > 0 || bundle.vfsFolders.allFolderPaths.length > 0;
  const legacyFolders = hasVfsHierarchy ? null : buildFolderPathsFlat(noteIds, bundle.preferences);
  const folderPaths = new Map<string, string>();
  if (hasVfsHierarchy) {
    for (const noteId of noteIds) {
      const vfsPath = bundle.vfsFolders.noteFolderPaths.get(noteId);
      if (vfsPath !== undefined) folderPaths.set(noteId, vfsPath);
    }
  } else if (legacyFolders !== null) {
    for (const [noteId, path] of legacyFolders.notePaths) {
      folderPaths.set(noteId, path);
    }
  }

  const manifestFolderSet = new Set<string>(folderPaths.values());
  if (single === null) {
    const sourceFolderList = hasVfsHierarchy
      ? bundle.vfsFolders.allFolderPaths
      : (legacyFolders?.allFolderPaths ?? []);
    for (const folderPath of sourceFolderList) {
      if (folderPath.length > 0) manifestFolderSet.add(folderPath);
    }
  }
  const manifestFolders = [...manifestFolderSet].sort(compareUtf8);

  for (const note of bundle.notes) {
    const path = buildMarkdownPath(folderPaths.get(note.id), sanitizeFilename(note.title), note.id);
    zip.file(path, renderMarkdownNote(note, folderPaths.get(note.id)));
  }

  const index = documentsIndex(bundle);
  for (const [i, note] of bundle.notes.entries()) {
    const folderPath = folderPaths.get(note.id);
    const serializedNote: ExportNoteWithFolder = folderPath !== undefined
      ? { ...note, folder_path: folderPath }
      : note;
    writeJsonEntry(zip, `_versions/notes/${i}.json`, serializedNote);
  }
  for (const [i, revision] of bundle.revisions.entries()) {
    writeJsonEntry(zip, `_versions/history/${i}.json`, revision);
  }
  writeJsonEntry(zip, '_versions/documents.json', index);

  const preferenceEntries: ManifestPreference[] = [];
  for (const [key, value] of bundle.preferences) {
    const file = `_preferences/${sanitizePrefKey(key)}.json`;
    const bytes = utf8Encode(JSON.stringify(value, null, 2));
    zip.file(file, bytes);
    preferenceEntries.push({ key, file, bytes: bytes.length });
  }

  for (const attachment of bundle.attachments) {
    if (attachment.relative_path.length === 0) continue;
    try {
      const payload = attachment.inline_bytes ?? notesLocalRuntime().readBytes(attachment.absolute_path);
      zip.file(`assets/${attachment.relative_path.replaceAll(sep, '/')}`, payload);
    } catch (error) {
      filesystem(`读取附件失败: ${message(error)}`);
    }
  }

  const manifest = buildManifest(
    options, bundle.notes, bundle.attachments, bundle.revisions, preferenceEntries, manifestFolders,
  );
  zip.file('manifest.json', JSON.stringify(manifest, null, 2));

  const exportedAt = civilTime(nowEpochNanos(), false);
  const two = (value: number): string => String(value).padStart(2, '0');
  const exportedAtText = `${ymd(exportedAt)} ${two(exportedAt.hour)}:${two(exportedAt.minute)}:${two(exportedAt.second)}`;
  const readme = single === null
    ? `# 笔记导出\n\n导出时间：${exportedAtText}\n导出格式：统一 ZIP 格式（Markdown + 元数据）\n`
      + `笔记数量：${bundle.notes.length}\n附件数量：${bundle.attachments.length}\n\n`
      + '## 目录结构\n\n- `notes/` 目录：`.md` 笔记文件（YAML frontmatter + 正文）\n'
      + '- `_preferences/` 目录：偏好设置（可选）\n'
      + '- `_versions/documents.json`：完整文档与所选版本历史\n'
      + '- `assets/` 目录：附件文件（笔记正文中的 `notes_assets/<x>` 对应归档内 `assets/<x>`）\n\n'
      + '## 跨软件兼容性\n\n本备份格式兼容常见 Markdown 编辑器。\n'
      + '解压后即可查看笔记内容。\n以下划线 `_` 开头的目录为应用专用元数据，可安全忽略。\n'
    : `# 笔记导出\n\n导出时间：${exportedAtText}\n导出格式：统一 ZIP 格式（单条笔记）\n`
      + `笔记标题：${single.title}\n附件数量：${bundle.attachments.length}\n\n`
      + '## 目录结构\n\n- `notes/` 目录：笔记文件\n'
      + '- `_versions/documents.json`：完整文档与所选版本历史\n'
      + '- `assets/` 目录：附件文件（笔记正文中的 `notes_assets/<x>` 对应归档内 `assets/<x>`）\n\n'
      + '## 跨软件兼容性\n\n本备份格式兼容常见 Markdown 编辑器。\n';
  zip.file('README.md', readme);

  let bytes: Uint8Array;
  try {
    bytes = await zip.generateAsync({
      type: 'uint8array',
      compression: 'DEFLATE',
      compressionOptions: { level: 6 },
      platform: 'UNIX',
    });
  } catch (error) {
    filesystem(`完成导出文件失败: ${message(error)}`);
  }
  try {
    notesLocalRuntime().writeBytes(outputPath, bytes);
  } catch (error) {
    filesystem(`创建导出文件失败: ${message(error)} (${outputPath})`);
  }
  return {
    output_path: outputPath,
    note_count: bundle.notes.length,
    attachment_count: bundle.attachments.length,
  };
}

// ------------------------------------------------------------------ import
