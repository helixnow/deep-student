// notes_exporter.rs: SQL snapshot & export orchestration for schema 3 ZIPs
// (Markdown + lossless documents). Pure Markdown rendering, folder tree math,
// and local-runtime ZIP I/O live in `../src/archive/`.
import type JSZip from 'jszip';
import type { NoteFormat, NoteRevision } from '../../../../contracts/ipc/generated/L10-notes.ts';
import { utf8Encode } from '../../../platform/crypto/encoding.ts';
import type { SettingsStore } from '../../../platform/settings/api.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { toRfc3339 } from '../../../platform/time/index.ts';
import { decodeBase64Standard } from '../../../platform/util/base64-core.ts';
import { rustTrim } from '../../../platform/util/index.ts';
import { sep } from '../../../platform/util/path.ts';
import { compareUtf8 } from '../../../platform/util/portable.ts';
import { lookupVfsImageAsset } from '../../vfs-repos/api.ts';
import type { VfsNote } from '../api.ts';
import {
  canonicalizeVfsBlobsRoot,
  readExportAttachmentBytes,
  resolveExportOutputPath,
  resolveVfsBlobOnDisk,
  verifyExportAttachmentsExist,
  writeExportZipFile,
} from '../src/archive/archive-io.ts';
import { buildFolderPathsFlat } from '../src/archive/folder-preferences.ts';
import {
  buildExportReadme,
  buildMarkdownPath,
  inferWhitelistedVfsImageExt,
  MAX_VFS_EXPORT_IMAGE_BYTES,
  plainMarkdown,
  renderMarkdownNote,
} from '../src/archive/markdown-export.ts';
import { vfsErrorDisplay } from './errors.ts';
import {
  collectArchiveReferencedAssets,
  database,
  filesystem,
  MAX_IMPORT_TEXT_BYTES,
  message,
  remapAssetText,
  remapProps,
  sanitizeFilename,
  sanitizePrefKey,
  SCHEMA_VERSION,
  validation,
  type AttachmentInternal,
  type DocumentArchive,
  type ExportNote,
  type ExportRelation,
  type Manifest,
  type ManifestPreference,
  type SubjectBundle,
} from './export-common.ts';
import { noteFormatRepository } from './format.ts';
import { decodeJson } from './json.ts';
import { notesLog } from './log.ts';
import { noteRepository } from './notes.ts';
import { noteResourceRepos } from './resource-deps.ts';
import { extractAssetRefs, noteRevisionRepository } from './revisions.ts';

// Re-export so `repository/exporter.ts` preserves its full public surface while
// keeping `repository/export-common.ts` free of `../src/` reverse imports.
export { plainMarkdown };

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

export interface ExportSummary {
  output_path: string;
  note_count: number;
  attachment_count: number;
}

function collectVfsFolderSnapshot(conn: SqlExecutor): VfsFolderSnapshot {
  const empty: VfsFolderSnapshot = {
    noteFolderPaths: new Map(),
    allFolderPaths: [],
    mountedNoteIds: new Set(),
  };
  let snapshot: ReturnType<NonNullable<ReturnType<typeof noteResourceRepos>['folders']['readActiveFolderTreeSnapshot']>> | undefined;
  try {
    snapshot = noteResourceRepos().folders.readActiveFolderTreeSnapshot?.(conn, 'note');
  } catch (error) {
    notesLog.debugError('[notes] skipping VFS folder query on minimal schema', error);
    return empty;
  }
  if (snapshot === undefined || !snapshot.tablesPresent) return empty;

  const activeFolders = new Map<string, { parentId: string | null; title: string }>();
  for (const row of snapshot.folders) {
    activeFolders.set(row.id, { parentId: row.parentId, title: row.title });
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
  for (const row of snapshot.items) {
    mountedNoteIds.add(row.itemId);
    if (row.folderId !== null && !noteFolderPaths.has(row.itemId)) {
      const path = resolveFolderPath(row.folderId);
      if (path !== null) noteFolderPaths.set(row.itemId, path);
    }
  }

  return {
    noteFolderPaths,
    allFolderPaths: [...uniqueFolderPaths].sort(compareUtf8),
    mountedNoteIds,
  };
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

  const { noteAssetPaths: referenced, vfsImageUris: referencedVfsUris } =
    collectArchiveReferencedAssets(notes, revisions);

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

  attachments.push(...verifyExportAttachmentsExist(options.baseDir, referenced));
  attachments.sort((a, b) => (a.relative_path < b.relative_path ? -1 : a.relative_path > b.relative_path ? 1 : 0));
  return { notes, attachments, preferences: collectAllPreferences(options.settings), revisions, vfsFolders };
}

function resolveExportableVfsImages(
  conn: SqlExecutor,
  baseDir: string,
  uris: ReadonlySet<string>,
): { remap: Map<string, string>; attachments: AttachmentInternal[] } {
  const remap = new Map<string, string>();
  const attachments: AttachmentInternal[] = [];
  if (uris.size === 0) return { remap, attachments };

  let lookupAsset = lookupVfsImageAsset;
  try {
    const repoLookup = noteResourceRepos().files?.lookupVfsImageAsset;
    if (typeof repoLookup === 'function') {
      lookupAsset = repoLookup.bind(noteResourceRepos().files);
    }
  } catch {
    lookupAsset = lookupVfsImageAsset;
  }

  const { blobsRoot, blobsCanonical } = canonicalizeVfsBlobsRoot(baseDir);
  const seenRelativePaths = new Set<string>();
  for (const uri of [...uris].sort()) {
    const fileId = uri.replace(/^vfs:\/\//i, '');
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(fileId)) continue;
    let resolved: ReturnType<typeof lookupVfsImageAsset>;
    try {
      resolved = lookupAsset(conn, fileId, { probeTables: true });
    } catch {
      continue;
    }
    if (resolved === null) continue;

    const blobRel = resolved.blobRelativePath;
    const ext = inferWhitelistedVfsImageExt(blobRel ?? resolved.fileName, resolved.mimeType ?? resolved.blobMimeType);
    if (ext === null) continue;
    const safeId = fileId.replace(/[^A-Za-z0-9_-]/g, '_');
    const archiveRel = `_global/vfs_export/${safeId}.${ext}`;
    const noteAssetRef = `notes_assets/${archiveRel}`;

    const realCandidate = resolveVfsBlobOnDisk(blobsRoot, blobsCanonical, blobRel, MAX_VFS_EXPORT_IMAGE_BYTES);
    if (realCandidate !== null) {
      remap.set(uri, noteAssetRef);
      if (!seenRelativePaths.has(archiveRel)) {
        seenRelativePaths.add(archiveRel);
        attachments.push({ relative_path: archiveRel, absolute_path: realCandidate });
      }
      continue;
    }

    if (typeof resolved.inlineData === 'string' && resolved.inlineData.length > 0) {
      const rawData = rustTrim(resolved.inlineData);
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
  const outputPath = resolveExportOutputPath(options.outputPath, options.baseDir, options.appDataDir, single);
  await writeExportZipFile(outputPath, (zip) => {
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
        const payload = readExportAttachmentBytes(attachment);
        zip.file(`assets/${attachment.relative_path.replaceAll(sep, '/')}`, payload);
      } catch (error) {
        filesystem(`读取附件失败: ${message(error)}`);
      }
    }

    const manifest = buildManifest(
      options, bundle.notes, bundle.attachments, bundle.revisions, preferenceEntries, manifestFolders,
    );
    zip.file('manifest.json', JSON.stringify(manifest, null, 2));
    zip.file('README.md', buildExportReadme(bundle.notes.length, bundle.attachments.length, single?.title ?? null));
  });

  return {
    output_path: outputPath,
    note_count: bundle.notes.length,
    attachment_count: bundle.attachments.length,
  };
}
