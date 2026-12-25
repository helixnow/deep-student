// notes_exporter.rs: SQL snapshot & export orchestration for schema 3 ZIPs
// (Markdown + lossless documents). Pure Markdown rendering, folder tree math,
// and local-runtime ZIP I/O live in `./archive/`.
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
  createExportZip,
  readExportAttachmentBytes,
  resolveExportOutputPath,
  resolveVfsBlobOnDisk,
  verifyExportAttachmentsExist,
  writeExportZipFile,
} from './archive/archive-io.ts';
import { buildFolderPathsFlat } from './archive/folder-preferences.ts';
import {
  buildExportReadme,
  buildMarkdownPath,
  hasNoteStructureTokens,
  inferWhitelistedVfsImageExt,
  LARGE_MARKDOWN_AST_THRESHOLD_CHARS,
  MAX_VFS_EXPORT_IMAGE_BYTES,
  plainMarkdown,
  renderMarkdownNote,
  scanLargeMarkdownFormat,
} from './archive/markdown-export.ts';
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
} from './export-common.ts';
import { noteFormatRepository } from './format.ts';
import { decodeJson } from './json.ts';
import { notesLog } from './log.ts';
import { noteRepository } from './notes.ts';
import { noteResourceRepos } from './resource-deps.ts';
import { extractAssetRefs, noteRevisionRepository } from './revisions.ts';

// Re-export so `repository/exporter.ts` preserves its full public surface while
// keeping `repository/export-common.ts` free of Markdown parser dependencies.
export { plainMarkdown };

interface VfsFolderSnapshot {
  noteFolderPaths: Map<string, string>;
  allFolderPaths: string[];
  mountedNoteIds: Set<string>;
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

function resolveExportNoteFormat(conn: SqlExecutor, noteId: string, content: string): NoteFormat {
  const stored = conn.get<{
    content_format: string;
    format_version: number;
    serializer_version: string;
    baseline_version_id: string | null;
  }>(
    'SELECT content_format, format_version, serializer_version, baseline_version_id FROM note_document_formats WHERE note_id=?1',
    [noteId],
  );
  if (stored !== undefined) {
    return {
      note_id: noteId,
      content_format: stored.content_format,
      format_version: stored.format_version,
      serializer_version: stored.serializer_version,
      baseline_version_id: stored.baseline_version_id,
    };
  }
  if (!hasNoteStructureTokens(content)) {
    return {
      note_id: noteId,
      content_format: 'markdown-legacy',
      format_version: 1,
      serializer_version: 'markdown-v1',
      baseline_version_id: null,
    };
  }
  if (content.length > LARGE_MARKDOWN_AST_THRESHOLD_CHARS) {
    const { stable, columns } = scanLargeMarkdownFormat(content);
    return {
      note_id: noteId,
      content_format: stable ? 'markdown-blocks' : 'markdown-legacy',
      format_version: 1,
      serializer_version: noteFormatRepository.serializer(stable, columns),
      baseline_version_id: null,
    };
  }
  return noteFormatRepository.detect(noteId, content);
}

export interface ExportIsolatedItem {
  kind: 'note' | 'relation' | 'revision';
  note_id: string;
  item_id: string;
  reason: string;
}

function collectRelations(
  conn: SqlExecutor,
  noteId: string,
  isolated: ExportIsolatedItem[],
): ExportRelation[] {
  const relationIds = conn.all<{ id: string }>(
    'SELECT id FROM note_learning_relations WHERE note_id=?1 ORDER BY id',
    [noteId],
  );
  const relations: ExportRelation[] = [];
  for (const { id: relationId } of relationIds) {
    const row = conn.get<{
      id: string; block_id: string | null; relation_type: string; resource_id: string;
      locator_json: string; invalidated_at: string | null; created_at: string; updated_at: string;
    }>(
      `SELECT id,block_id,relation_type,resource_id,locator_json,invalidated_at,created_at,updated_at
       FROM note_learning_relations WHERE id=?1`,
      [relationId],
    );
    if (row === undefined) continue;
    let locator: unknown;
    try {
      locator = decodeJson(row.locator_json);
    } catch (error) {
      const reason = message(error);
      notesLog.warn(`[notes] isolating malformed relation locator_json during export (note=${noteId}, relation=${row.id}): ${reason}`);
      isolated.push({ kind: 'relation', note_id: noteId, item_id: row.id, reason });
      continue;
    }
    relations.push({
      id: row.id,
      block_id: row.block_id,
      relation_type: row.relation_type,
      resource_id: row.resource_id,
      locator,
      invalidated_at: row.invalidated_at,
      created_at: row.created_at,
      updated_at: row.updated_at,
    });
  }
  return relations;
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

function listExportCandidateNoteIds(
  conn: SqlExecutor,
  singleNoteId: string | null,
): string[] {
  try {
    if (singleNoteId !== null) {
      const present = conn.get<{ id: string }>(
        'SELECT id FROM notes WHERE deleted_at IS NULL AND id=?1',
        [singleNoteId],
      );
      return present === undefined ? [] : [present.id];
    }
    return conn.all<{ id: string }>(
      'SELECT id FROM notes WHERE deleted_at IS NULL ORDER BY updated_at DESC',
    ).map((row) => row.id);
  } catch (error) {
    database(`VFS 查询笔记失败: ${vfsErrorDisplay(error)}`);
  }
}

interface ExportArchiveState {
  noteCount: number;
  revisionCount: number;
  attachments: AttachmentInternal[];
  preferences: Map<string, unknown>;
  manifestFolders: string[];
  singleMeta: { id: string; title: string } | null;
  isolated: ExportIsolatedItem[];
}

function populateExportZipInSnapshot(
  options: ExportOptions,
  zip: JSZip,
  singleNoteId: string | null,
): ExportArchiveState {
  // Hold a short read transaction while streaming notes key-by-key into the ZIP
  // so autosave cannot swap a resource mid-export without holding all bodies in RAM.
  options.conn.exec('BEGIN');
  try {
    return populateExportZip(options, zip, singleNoteId);
  } finally {
    try {
      options.conn.exec('ROLLBACK');
    } catch (error) {
      notesLog.debugError('[notes] export read snapshot release failed', error);
    }
  }
}

function populateExportZip(
  options: ExportOptions,
  zip: JSZip,
  singleNoteId: string | null,
): ExportArchiveState {
  const candidateIds = listExportCandidateNoteIds(options.conn, singleNoteId);
  if (candidateIds.length === 0) {
    validation(singleNoteId === null ? '没有可导出的笔记' : '未找到要导出的笔记');
  }

  const vfsFolders = collectVfsFolderSnapshot(options.conn);
  const preferences = collectAllPreferences(options.settings);
  const candidateIdSet = new Set(candidateIds);
  const hasVfsHierarchy = vfsFolders.mountedNoteIds.size > 0 || vfsFolders.allFolderPaths.length > 0;
  const legacyFolders = hasVfsHierarchy ? null : buildFolderPathsFlat(candidateIdSet, preferences);
  const folderPaths = new Map<string, string>();
  if (hasVfsHierarchy) {
    for (const noteId of candidateIds) {
      const vfsPath = vfsFolders.noteFolderPaths.get(noteId);
      if (vfsPath !== undefined) folderPaths.set(noteId, vfsPath);
    }
  } else if (legacyFolders !== null) {
    for (const [noteId, path] of legacyFolders.notePaths) {
      folderPaths.set(noteId, path);
    }
  }

  const attachmentsByRelPath = new Map<string, AttachmentInternal>();
  const noteFiles: string[] = [];
  const revisionFiles: string[] = [];
  const exportedFolderSet = new Set<string>();
  const isolated: ExportIsolatedItem[] = [];
  let noteCount = 0;
  let revisionCount = 0;
  let singleMeta: { id: string; title: string } | null = null;
  let firstBatchError: unknown = null;

  for (const noteId of candidateIds) {
    try {
      let noteMeta: VfsNote | null;
      try {
        noteMeta = noteRepository.getNote(noteId, options.conn);
      } catch (error) {
        database(vfsErrorDisplay(error));
      }
      if (noteMeta === null) database('Missing note record');

      let content: string | null;
      try {
        content = noteRepository.getNoteContent(noteId, options.conn);
      } catch (error) {
        database(vfsErrorDisplay(error));
      }
      if (content === null) database('Missing note resource');

      let format: NoteFormat;
      try {
        format = resolveExportNoteFormat(options.conn, noteId, content);
      } catch (error) {
        database(vfsErrorDisplay(error));
      }

      const relations = collectRelations(options.conn, noteId, isolated);
      const exportNote: ExportNote = {
        id: noteMeta.id,
        title: noteMeta.title,
        content_md: content,
        tags: noteMeta.tags,
        created_at: noteMeta.createdAt,
        updated_at: noteMeta.updatedAt,
        is_favorite: noteMeta.isFavorite,
        attachments: [],
        props: noteMeta.props ?? null,
        format,
        resource_id: noteMeta.resourceId,
        relations,
      };

      const noteRevisions: NoteRevision[] = [];
      if (options.includeVersions) {
        let revIds: Array<{ version_id: string }>;
        try {
          revIds = options.conn.all<{ version_id: string }>(
            'SELECT version_id FROM note_document_revisions WHERE note_id=?1 ORDER BY seq',
            [noteId],
          );
        } catch (error) {
          database(vfsErrorDisplay(error));
        }
        for (const row of revIds) {
          try {
            noteRevisions.push(noteRevisionRepository.get(options.conn, noteId, row.version_id));
          } catch (error) {
            if (singleNoteId !== null) database(vfsErrorDisplay(error));
            const reason = vfsErrorDisplay(error);
            notesLog.warn(`[notes] isolating unreadable revision during export (note=${noteId}, revision=${row.version_id}): ${reason}`);
            isolated.push({ kind: 'revision', note_id: noteId, item_id: row.version_id, reason });
          }
        }
      }

      const { noteAssetPaths: referenced, vfsImageUris: referencedVfsUris } =
        collectArchiveReferencedAssets([exportNote], noteRevisions);

      const noteAttachments: AttachmentInternal[] = [];
      if (referencedVfsUris.size > 0) {
        const vfsResolved = resolveExportableVfsImages(options.conn, options.baseDir, referencedVfsUris);
        if (vfsResolved.remap.size > 0) {
          exportNote.content_md = remapAssetText(exportNote.content_md, vfsResolved.remap);
          exportNote.props = remapProps(exportNote.props, vfsResolved.remap);
          for (const revision of noteRevisions) {
            revision.content_md = remapAssetText(revision.content_md, vfsResolved.remap);
            revision.props = remapProps(revision.props, vfsResolved.remap);
            revision.asset_refs = extractAssetRefs(revision.content_md);
          }
          noteAttachments.push(...vfsResolved.attachments);
        }
      }

      noteAttachments.push(...verifyExportAttachmentsExist(options.baseDir, referenced));

      const folderPath = folderPaths.get(exportNote.id);
      const mdPath = buildMarkdownPath(folderPath, sanitizeFilename(exportNote.title), exportNote.id);
      const noteJsonPath = `_versions/notes/${noteCount}.json`;
      const serializedNote: ExportNoteWithFolder = folderPath !== undefined
        ? { ...exportNote, folder_path: folderPath }
        : exportNote;
      const noteJsonBytes = utf8Encode(JSON.stringify(serializedNote));
      if (noteJsonBytes.length > MAX_IMPORT_TEXT_BYTES) {
        validation('A single document exceeds the archive entry size limit');
      }

      const revisionPayloads: Array<{ path: string; bytes: Uint8Array }> = [];
      for (let i = 0; i < noteRevisions.length; i += 1) {
        const revPath = `_versions/history/${revisionCount + i}.json`;
        const revBytes = utf8Encode(JSON.stringify(noteRevisions[i]!));
        if (revBytes.length > MAX_IMPORT_TEXT_BYTES) {
          validation('A single document exceeds the archive entry size limit');
        }
        revisionPayloads.push({ path: revPath, bytes: revBytes });
      }

      zip.file(mdPath, renderMarkdownNote(exportNote, folderPath));
      zip.file(noteJsonPath, noteJsonBytes);
      noteFiles.push(noteJsonPath);
      noteCount += 1;

      for (const rev of revisionPayloads) {
        zip.file(rev.path, rev.bytes);
        revisionFiles.push(rev.path);
        revisionCount += 1;
      }

      for (const attachment of noteAttachments) {
        if (!attachmentsByRelPath.has(attachment.relative_path)) {
          attachmentsByRelPath.set(attachment.relative_path, attachment);
        }
      }
      if (folderPath !== undefined && folderPath.length > 0) exportedFolderSet.add(folderPath);
      if (singleNoteId !== null) singleMeta = { id: exportNote.id, title: exportNote.title };
    } catch (error) {
      if (singleNoteId !== null) throw error;
      if (firstBatchError === null) firstBatchError = error;
      const reason = message(error);
      notesLog.warn(`[notes] isolating unreadable note during batch export (note=${noteId}): ${reason}`);
      isolated.push({ kind: 'note', note_id: noteId, item_id: noteId, reason });
    }
  }

  if (noteCount === 0) {
    if (firstBatchError !== null) throw firstBatchError;
    validation(singleNoteId === null ? '没有可导出的笔记' : '未找到要导出的笔记');
  }

  writeJsonEntry(zip, '_versions/documents.json', {
    note_files: noteFiles,
    revision_files: revisionFiles,
  } satisfies DocumentArchive);

  if (singleNoteId === null) {
    const sourceFolderList = hasVfsHierarchy
      ? vfsFolders.allFolderPaths
      : (legacyFolders?.allFolderPaths ?? []);
    for (const folderPath of sourceFolderList) {
      if (folderPath.length > 0) exportedFolderSet.add(folderPath);
    }
  }

  const attachments = [...attachmentsByRelPath.values()].sort(
    (a, b) => (a.relative_path < b.relative_path ? -1 : a.relative_path > b.relative_path ? 1 : 0),
  );
  return {
    noteCount,
    revisionCount,
    attachments,
    preferences,
    manifestFolders: [...exportedFolderSet].sort(compareUtf8),
    singleMeta,
    isolated,
  };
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
  noteCount: number,
  attachmentCount: number,
  versionCount: number,
  preferences: ManifestPreference[],
  folders: string[],
): ManifestWithFolders {
  return {
    schema_version: SCHEMA_VERSION,
    exported_at: toRfc3339(),
    app_version: options.appVersion,
    note_count: noteCount,
    attachment_count: attachmentCount,
    version_count: versionCount,
    preferences,
    subjects: [],
    folders,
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
  isolated_items?: ExportIsolatedItem[];
}

export async function exportNotes(options: ExportOptions): Promise<ExportSummary> {
  return runExportArchive(options, null);
}

export async function exportSingle(options: ExportOptions, noteId: string): Promise<ExportSummary> {
  return runExportArchive(options, noteId);
}

async function runExportArchive(
  options: ExportOptions,
  singleNoteId: string | null,
): Promise<ExportSummary> {
  const zip = await createExportZip();
  const state = populateExportZipInSnapshot(options, zip, singleNoteId);
  const single = state.singleMeta;
  const outputPath = resolveExportOutputPath(options.outputPath, options.baseDir, options.appDataDir, single);

  const preferenceEntries: ManifestPreference[] = [];
  for (const [key, value] of state.preferences) {
    const file = `_preferences/${sanitizePrefKey(key)}.json`;
    const bytes = utf8Encode(JSON.stringify(value, null, 2));
    zip.file(file, bytes);
    preferenceEntries.push({ key, file, bytes: bytes.length });
  }

  for (const attachment of state.attachments) {
    if (attachment.relative_path.length === 0) continue;
    try {
      const payload = readExportAttachmentBytes(attachment);
      zip.file(`assets/${attachment.relative_path.replaceAll(sep, '/')}`, payload);
    } catch (error) {
      filesystem(`读取附件失败: ${message(error)}`);
    }
  }

  const manifest = buildManifest(
    options,
    state.noteCount,
    state.attachments.length,
    state.revisionCount,
    preferenceEntries,
    state.manifestFolders,
  );
  zip.file('manifest.json', JSON.stringify(manifest, null, 2));

  zip.file('README.md', buildExportReadme(state.noteCount, state.attachments.length, single?.title ?? null));
  await writeExportZipFile(outputPath, zip);
  return {
    output_path: outputPath,
    note_count: state.noteCount,
    attachment_count: state.attachments.length,
    ...(state.isolated.length > 0 ? { isolated_items: state.isolated } : {}),
  };
}
