// notes_exporter.rs: SQL persistence and SAVEPOINT orchestration for schema 3
// document archives and schema 2 / external Markdown ZIP imports. Pure ZIP bomb
// validation, Markdown frontmatter/wikilink/asset rewriting, and disk I/O live
// in `../src/archive/`.
const randomUUID = () => globalThis.crypto.randomUUID();
import type { NoteFormat, NoteRevision } from '../../../../contracts/ipc/generated/L10-notes.ts';
import type { SettingsStore } from '../../../platform/settings/api.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { toRfc3339 } from '../../../platform/time/index.ts';
import { rustTrim } from '../../../platform/util/index.ts';
import { join } from '../../../platform/util/path.ts';
import { decodeUtf8Lossy } from '../../../platform/util/utf8.ts';
import type { FolderRepository, VfsFolder } from '../../vfs-repos/api.ts';
import {
  cleanupRolledBackImportFiles,
  fileExistsOnDisk,
  openImportZip,
  writeEntryToDisk,
} from '../src/archive/archive-io.ts';
import {
  buildExternalAssetIndex,
  extractMarkdownFolderHints,
  planDocumentArchiveAssets,
  planUnifiedZipAssets,
  rewriteExternalMarkdownAssets,
  shouldReportProgress,
  validateDocumentArchivePayload,
} from '../src/archive/asset-rewrite.ts';
import {
  extractLegacyPreferenceFolderHints,
  mergeFolderPref,
  remapPreferenceIds,
} from '../src/archive/folder-preferences.ts';
import {
  deriveArchiveEntryFolderPath,
  isImportableMarkdownEntry,
  isIncomingNotNewer,
  parseMarkdownExport,
  resolveImportedMarkdownTitleAndBody,
  type ParsedMarkdown,
} from '../src/archive/markdown-import.ts';
import {
  AttachmentBudget,
  DEFAULT_ATTACHMENT_LIMITS,
  entriesOf,
  readArchiveJson,
  TextInflationBudget,
  type ArchiveEntry,
  type AttachmentLimits,
} from '../src/archive/zip-security.ts';
import {
  collectArchiveReferencedAssets,
  filesystem,
  MAX_ARCHIVE_ENTRIES,
  MAX_IMPORT_ARCHIVE_FILE_BYTES,
  MAX_IMPORT_TEXT_BYTES,
  MAX_TOTAL_ARCHIVE_TEXT_BYTES,
  message,
  NotesExporterError,
  remapAssetText,
  remapProps,
  resolveImportAttachmentDiskPath,
  SCHEMA_VERSION,
  validation,
  type DocumentArchive,
  type ExportNote,
  type Manifest,
} from './export-common.ts';
import { noteFormatRepository } from './format.ts';
import { notesLog } from './log.ts';
import { noteRepository } from './notes.ts';
import { noteRelationRepository } from './relations.ts';
import { noteResourceRepos, vfsRepoCall } from './resource-deps.ts';
import { noteRevisionRepository } from './revisions.ts';

// Re-export so `repository/exporter.ts` preserves its exact public surface.
export { AttachmentBudget, DEFAULT_ATTACHMENT_LIMITS, parseMarkdownExport, type AttachmentLimits };

export function validateDocumentFormat(noteId: string, content: string, format: NoteFormat | null): void {
  let detected: NoteFormat;
  try {
    detected = noteFormatRepository.detect(noteId, content);
  } catch (error) {
    validation(message(error));
  }
  if (format === null) return;
  try {
    noteFormatRepository.ensureSupported(format);
  } catch (error) {
    validation(message(error));
  }
  if (format.content_format !== detected.content_format) {
    validation('Document envelope does not match declared format');
  }
  if (noteFormatRepository.requiredCapabilities(detected).length > 0
    && noteFormatRepository.requiredCapabilities(format).length === 0) {
    validation('Document envelope lacks required columns capability');
  }
}

export type ImportConflictStrategy = 'skip' | 'overwrite' | 'merge_keep_newer';

export interface ImportProgress {
  stage: 'parsing' | 'importing_notes' | 'importing_attachments' | 'importing_preferences' | 'done';
  progress: number;
  current_item: string | null;
  processed: number;
  total: number;
}

export interface ImportOptions {
  conn: SqlExecutor;
  settings: SettingsStore;
  baseDir: string;
  filePath: string;
  conflictStrategy: ImportConflictStrategy;
  onProgress?: (progress: ImportProgress) => void;
  /** Defaults to {@link DEFAULT_ATTACHMENT_LIMITS}. */
  attachmentLimits?: AttachmentLimits;
  /** Physical archive byte cap before loading into memory (defaults to 512 MiB). */
  maxArchiveFileBytes?: number;
  /** Maximum ZIP central directory entry count (defaults to 20,000). */
  maxArchiveEntries?: number;
  /** Cumulative inflated byte cap across `.md` and `.json` entries (defaults to 256 MiB). */
  maxTotalTextBytes?: number;
}

export interface ImportSummary {
  subject_count: number;
  note_count: number;
  attachment_count: number;
  skipped_count: number;
  overwritten_count: number;
}

interface VfsFolderEnsurer {
  ensurePath(rawPath: string | null | undefined): string | null;
  mountNote(noteId: string, rawPath: string | null | undefined): void;
}

function createVfsFolderEnsurer(conn: SqlExecutor): VfsFolderEnsurer {
  let foldersRepo: Partial<FolderRepository> | null = null;
  try {
    const candidate = noteResourceRepos().folders as Partial<FolderRepository>;
    if (typeof candidate.createFolder === 'function'
      && typeof candidate.listFoldersByParent === 'function'
      && typeof candidate.moveItemToFolder === 'function') {
      foldersRepo = candidate;
    }
  } catch (error) {
    notesLog.debugError('[notes] VFS folder repository unavailable during archive import', error);
    foldersRepo = null;
  }

  const childrenByParent = new Map<string, Map<string, string>>();
  const loadChildren = (parentId: string | null): Map<string, string> => {
    const parentKey = parentId ?? '__root__';
    const cached = childrenByParent.get(parentKey);
    if (cached !== undefined) return cached;
    const map = new Map<string, string>();
    if (foldersRepo !== null) {
      const existing = vfsRepoCall(() => foldersRepo!.listFoldersByParent!(conn, parentId));
      for (const folder of existing) {
        if (!map.has(folder.title)) map.set(folder.title, folder.id);
      }
    }
    childrenByParent.set(parentKey, map);
    return map;
  };

  const ensurePath = (rawPath: string | null | undefined): string | null => {
    if (foldersRepo === null || rawPath === null || rawPath === undefined) return null;
    const rawSegments = rawPath
      .replaceAll('\\', '/')
      .split('/')
      .map((seg) => rustTrim(seg))
      .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
    if (rawSegments.length === 0) return null;
    const segments = rawSegments.length <= 10
      ? rawSegments
      : [...rawSegments.slice(0, 9), rawSegments.slice(9).join('_')];

    let parentId: string | null = null;
    for (const segment of segments) {
      const siblings = loadChildren(parentId);
      const existingId = siblings.get(segment);
      if (existingId !== undefined) {
        parentId = existingId;
        continue;
      }
      const now = Date.now();
      const createdFolder: VfsFolder = {
        id: `fld_${randomUUID().replaceAll('-', '').slice(0, 10)}`,
        ...(parentId !== null ? { parentId } : {}),
        title: segment,
        isExpanded: true,
        isFavorite: false,
        sortOrder: siblings.size,
        createdAt: now,
        updatedAt: now,
      };
      vfsRepoCall(() => foldersRepo!.createFolder!(conn, createdFolder));
      siblings.set(segment, createdFolder.id);
      parentId = createdFolder.id;
    }
    return parentId;
  };

  const mountNote = (noteId: string, rawPath: string | null | undefined): void => {
    if (foldersRepo === null) return;
    const targetFolderId = ensurePath(rawPath);
    vfsRepoCall(() => foldersRepo!.moveItemToFolder!(conn, 'note', noteId, targetFolderId));
  };

  return { ensurePath, mountNote };
}

function ensureManifestFolders(folderEnsurer: VfsFolderEnsurer, manifest: Manifest): void {
  const manifestFolders = (manifest as Manifest & { folders?: unknown }).folders;
  if (!Array.isArray(manifestFolders)) return;
  for (const folderPath of manifestFolders) {
    if (typeof folderPath === 'string' && folderPath.length > 0 && !/[\u0000-\u001f\u007f-\u009f]/.test(folderPath)) {
      folderEnsurer.ensurePath(folderPath);
    }
  }
}

async function validateLegacyDocuments(
  entries: ArchiveEntry[],
  hasManifest: boolean,
  textBudget: TextInflationBudget,
): Promise<Map<ArchiveEntry, ParsedMarkdown>> {
  const parsedByEntry = new Map<ArchiveEntry, ParsedMarkdown>();
  for (const entry of entries) {
    if (!isImportableMarkdownEntry(entry.name, hasManifest)) continue;
    const bytes = await textBudget.read(entry, MAX_IMPORT_TEXT_BYTES, 'Markdown entry exceeds size limit');
    const content = decodeUtf8Lossy(bytes);
    const parsed = parseMarkdownExport(content);
    validateDocumentFormat(parsed.id, parsed.body, null);
    parsedByEntry.set(entry, parsed);
  }
  return parsedByEntry;
}

function report(options: ImportOptions, progress: ImportProgress): void {
  options.onProgress?.(progress);
}

export async function importNotes(options: ImportOptions): Promise<ImportSummary> {
  const zip = await openImportZip(
    options.filePath,
    options.maxArchiveFileBytes ?? MAX_IMPORT_ARCHIVE_FILE_BYTES,
    () => report(options, {
      stage: 'parsing', progress: 0, current_item: '正在解析归档文件...', processed: 0, total: 0,
    }),
  );
  const entries = entriesOf(zip, options.maxArchiveEntries ?? MAX_ARCHIVE_ENTRIES);
  const textBudget = new TextInflationBudget(options.maxTotalTextBytes ?? MAX_TOTAL_ARCHIVE_TEXT_BYTES);
  const manifestEntry = entries.find((entry) => entry.name === 'manifest.json');
  let manifest: Manifest | null = null;
  if (manifestEntry !== undefined) {
    const parsed = await readArchiveJson(manifestEntry, textBudget);
    if (parsed === null || typeof parsed !== 'object') validation('Invalid manifest: missing object');
    manifest = parsed as Manifest;
  }
  if (manifest !== null && manifest.schema_version === SCHEMA_VERSION) {
    return importDocumentArchive(options, entries, manifest, textBudget);
  }
  if (manifest !== null && manifest.schema_version !== 2) {
    validation(`不支持的备份格式版本: ${manifest.schema_version}，请使用新版本导出后重新导入`);
  }
  const hasManifest = manifest !== null;
  const preParsedMarkdown = await validateLegacyDocuments(entries, hasManifest, textBudget);
  const legacyManifest: Manifest = manifest ?? {
    schema_version: 2,
    exported_at: '',
    app_version: '',
    note_count: 0,
    attachment_count: 0,
    version_count: 0,
    preferences: [],
    subjects: [],
  };
  return importUnifiedZip(options, entries, legacyManifest, hasManifest, preParsedMarkdown, textBudget);
}

async function importUnifiedZip(
  options: ImportOptions,
  entries: ArchiveEntry[],
  manifest: Manifest,
  hasManifest: boolean,
  preParsedMarkdown: ReadonlyMap<ArchiveEntry, ParsedMarkdown>,
  textBudget: TextInflationBudget,
): Promise<ImportSummary> {
  const assetNamespace = `_global/import_${randomUUID().replaceAll('-', '')}`;
  const { assetPaths, destByEntryName, plannedAssets } = planUnifiedZipAssets(entries, assetNamespace);

  const preferences = new Map<string, unknown>();
  for (const preference of manifest.preferences) {
    const entry = entries.find((item) => item.name === preference.file);
    if (entry === undefined || entry.size > MAX_IMPORT_TEXT_BYTES) continue;
    try {
      preferences.set(preference.key, await readArchiveJson(entry, textBudget));
    } catch (error) {
      notesLog.debugError('[notes] skipping malformed import preference', error);
    }
  }

  const externalAssetIndex = buildExternalAssetIndex(entries);
  const mappedExternalEntries = new Map<string, ArchiveEntry>();
  const markdown = entries.filter((entry) => isImportableMarkdownEntry(entry.name, hasManifest));
  const total = markdown.length;
  report(options, {
    stage: 'importing_notes', progress: 0,
    current_item: `准备导入 ${total} 条笔记（VFS 模式）...`, processed: 0, total,
  });

  let noteCount = 0;
  let skipped = 0;
  let overwritten = 0;
  let processed = 0;
  let attachmentCount = 0;
  const folderPaths = new Map<string, string | null>();
  const writtenDiskPaths: string[] = [];

  options.conn.exec('SAVEPOINT import_unified_zip');
  try {
    const folderEnsurer = createVfsFolderEnsurer(options.conn);
    ensureManifestFolders(folderEnsurer, manifest);

    for (const entry of markdown) {
      let parsed = preParsedMarkdown.get(entry);
      if (parsed === undefined) {
        if (entry.size > MAX_IMPORT_TEXT_BYTES) {
          notesLog.warn(`[notes] 跳过异常大笔记条目 ${entry.name}（声明 ${entry.size} 字节）`);
          skipped += 1;
          continue;
        }
        let text: string;
        try {
          text = decodeUtf8Lossy(await textBudget.read(entry, MAX_IMPORT_TEXT_BYTES, 'Markdown entry exceeds size limit'));
        } catch (error) {
          if (error instanceof NotesExporterError && error.kind === 'validation') throw error;
          notesLog.warn(`[notes] 读取文件 ${entry.name} 失败: ${message(error)}`);
          continue;
        }
        try {
          parsed = parseMarkdownExport(text);
        } catch (error) {
          validation(message(error));
        }
      }

      const { title: effectiveTitle, body: bodyToMap } =
        resolveImportedMarkdownTitleAndBody(entry.name, parsed, hasManifest);
      const rewrittenExternal = rewriteExternalMarkdownAssets(
        bodyToMap,
        entry.name,
        assetNamespace,
        assetPaths,
        externalAssetIndex,
        mappedExternalEntries,
        destByEntryName,
      );
      const content = remapAssetText(rewrittenExternal, assetPaths);
      const effectiveFolderPath = parsed.folder_path
        ?? deriveArchiveEntryFolderPath(entry.name, hasManifest);

      processed += 1;
      if (shouldReportProgress(processed, total)) {
        report(options, {
          stage: 'importing_notes', progress: Math.floor((processed / Math.max(total, 1)) * 50),
          current_item: effectiveTitle, processed, total,
        });
      }
      const existing = noteRepository.getNote(parsed.id, options.conn);
      const parsedProps = parsed.props !== undefined && Object.keys(parsed.props).length > 0
        ? parsed.props
        : undefined;
      let finalId: string;
      let favoriteSync: boolean | null = null;
      if (existing !== null) {
        if (options.conflictStrategy === 'skip'
          || (options.conflictStrategy === 'merge_keep_newer' && isIncomingNotNewer(parsed.updated_at, existing.updatedAt))) {
          skipped += 1;
          continue;
        }
        let updated;
        try {
          updated = noteRepository.updateNote(parsed.id, {
            title: effectiveTitle, content, tags: parsed.tags, expectedUpdatedAt: null,
          }, options.conn);
          if (parsedProps !== undefined) {
            noteRepository.updateNoteMetadata(updated.id, { props: parsedProps }, options.conn);
          }
        } catch (error) {
          notesLog.warn(`[notes] VFS Import 更新笔记 ${parsed.id} 失败: ${message(error)}`);
          skipped += 1;
          continue;
        }
        overwritten += 1;
        noteCount += 1;
        finalId = updated.id;
        if (existing.isFavorite !== parsed.is_favorite) favoriteSync = parsed.is_favorite;
      } else {
        const requestedId = parsed.explicit_id !== null
          && parsed.explicit_id !== undefined
          && noteRepository.getNoteIncludingDeleted(parsed.explicit_id, options.conn) === null
          ? parsed.explicit_id
          : undefined;
        let created;
        try {
          created = noteRepository.createNoteWithConn(
            options.conn,
            {
              title: effectiveTitle,
              content,
              tags: parsed.tags,
              ...(parsedProps !== undefined ? { props: parsedProps } : {}),
              ...(parsed.is_favorite ? { isFavorite: true } : {}),
            },
            requestedId,
          );
        } catch (error) {
          notesLog.warn(`[notes] VFS Import 创建笔记 ${parsed.id} 失败: ${message(error)}`);
          skipped += 1;
          continue;
        }
        noteCount += 1;
        finalId = created.id;
      }
      if (favoriteSync !== null) {
        try {
          noteRepository.setFavorite(finalId, favoriteSync, options.conn);
        } catch (error) {
          notesLog.warn(`[VFS Import] 同步收藏状态失败 ${finalId}: ${message(error)}`);
        }
      }
      try {
        folderEnsurer.mountNote(finalId, effectiveFolderPath);
      } catch (error) {
        notesLog.warn(`[VFS Import] 同步目录挂载失败 ${finalId}: ${message(error)}`);
      }
      folderPaths.set(finalId, effectiveFolderPath);
    }

    if (noteCount > 0) {
      const assetJobs: Array<{ entry: ArchiveEntry; destination: string; label: string; external: boolean }> = [];
      for (const [entry, planned] of plannedAssets) {
        assetJobs.push({ entry, destination: planned.destination, label: planned.label, external: false });
      }
      for (const [destRel, entry] of mappedExternalEntries) {
        if (!plannedAssets.has(entry)) {
          assetJobs.push({ entry, destination: destRel, label: entry.name, external: true });
        }
      }
      const totalAssetOps = assetJobs.length;
      report(options, {
        stage: 'importing_attachments', progress: 50,
        current_item: `准备导入 ${totalAssetOps} 个附件...`, processed: 0, total: totalAssetOps,
      });
      let processedAttachments = 0;
      const writtenEntries = new Set<ArchiveEntry>();
      const attachmentBudget = new AttachmentBudget(options.attachmentLimits);

      for (const job of assetJobs) {
        if (job.external && writtenEntries.has(job.entry)) continue;
        const diskPath = resolveImportAttachmentDiskPath(options.baseDir, job.destination);
        if (diskPath === null) continue;
        try {
          await writeEntryToDisk(diskPath, await attachmentBudget.read(job.entry));
          writtenDiskPaths.push(diskPath);
          writtenEntries.add(job.entry);
          attachmentCount += 1;
        } catch (error) {
          if (error instanceof NotesExporterError && error.kind === 'filesystem') {
            notesLog.warn(job.external
              ? `[notes] failed to write external vault attachment: ${message(error)}`
              : `[notes] failed to write import attachment: ${message(error)}`);
            skipped += 1;
          } else {
            throw error;
          }
        }
        processedAttachments += 1;
        if (shouldReportProgress(processedAttachments, totalAssetOps)) {
          report(options, {
            stage: 'importing_attachments',
            progress: 50 + Math.floor((processedAttachments / Math.max(totalAssetOps, 1)) * 40),
            current_item: job.label, processed: processedAttachments, total: totalAssetOps,
          });
        }
      }
    }

    options.conn.exec('RELEASE import_unified_zip');
  } catch (error) {
    try {
      options.conn.exec('ROLLBACK TO import_unified_zip; RELEASE import_unified_zip');
    } catch (rollbackError) {
      notesLog.warnError('[notes] import_unified_zip rollback failed', rollbackError);
    }
    const namespaceRoot = join(options.baseDir, 'notes_assets', ...assetNamespace.split('/'));
    cleanupRolledBackImportFiles(writtenDiskPaths, namespaceRoot);
    throw error;
  }

  if (noteCount > 0) {
    for (const [key, value] of preferences) {
      const fullKey = key.startsWith('notes.pref.') ? key : `notes.pref.${key}`;
      if (fullKey === 'notes.pref.notes_folders') continue;
      try {
        options.settings.save(fullKey, JSON.stringify(value));
      } catch (error) {
        notesLog.warn(`[notes] VFS import could not restore preference: ${message(error)}`);
      }
    }
    if (folderPaths.size > 0) {
      try {
        const existingRaw = options.settings.get('notes.pref.notes_folders');
        options.settings.save(
          'notes.pref.notes_folders',
          JSON.stringify(mergeFolderPref(existingRaw, folderPaths)),
        );
      } catch (error) {
        notesLog.warn(`[notes] VFS import could not rebuild folder preferences: ${message(error)}`);
      }
    }
  }
  report(options, {
    stage: 'done', progress: 100, current_item: null, processed: noteCount, total: noteCount,
  });
  return {
    subject_count: 0,
    note_count: noteCount,
    attachment_count: attachmentCount,
    skipped_count: skipped,
    overwritten_count: overwritten,
  };
}

async function importDocumentArchive(
  options: ImportOptions,
  entries: ArchiveEntry[],
  manifest: Manifest,
  textBudget: TextInflationBudget,
): Promise<ImportSummary> {
  const documentsEntry = entries.find((entry) => entry.name === '_versions/documents.json');
  if (documentsEntry === undefined) validation('Missing document archive: file not found');
  const documents = await readArchiveJson(documentsEntry, textBudget) as DocumentArchive;
  documents.notes = documents.notes ?? [];
  documents.revisions = documents.revisions ?? [];
  documents.note_files = documents.note_files ?? [];
  documents.revision_files = documents.revision_files ?? [];
  for (const path of documents.note_files) {
    const entry = entries.find((item) => item.name === path);
    if (entry === undefined) validation(`Missing document archive: ${path}`);
    documents.notes.push(await readArchiveJson(entry, textBudget) as ExportNote);
  }
  for (const path of documents.revision_files) {
    const entry = entries.find((item) => item.name === path);
    if (entry === undefined) validation(`Missing document archive: ${path}`);
    documents.revisions.push(await readArchiveJson(entry, textBudget) as NoteRevision);
  }
  validateDocumentArchivePayload(documents, manifest, validateDocumentFormat);

  const preferences: Array<[string, unknown]> = [];
  for (const preference of manifest.preferences ?? []) {
    const entry = entries.find((item) => item.name === preference.file);
    if (entry === undefined) validation(`Missing document archive: ${preference.file}`);
    preferences.push([preference.key, await readArchiveJson(entry, textBudget)]);
  }

  const assetNamespace = `_global/import_${randomUUID().replaceAll('-', '')}`;
  const namespace = `notes_assets/${assetNamespace}/`;
  const { assets, pathMap } = planDocumentArchiveAssets(entries, namespace);
  const { noteAssetPaths: required } = collectArchiveReferencedAssets(
    documents.notes,
    documents.revisions,
    { includeVfsUris: false },
  );
  for (const path of required) {
    if (!pathMap.has(path)) validation('Archive is missing a referenced current/history attachment');
  }

  const lineage = new Map<string, string>();
  for (const revision of documents.revisions) {
    for (const id of [revision.version_id, revision.parent_version_id, revision.restored_from_version_id]) {
      if (id !== null && !lineage.has(id)) lineage.set(id, `nrev_${randomUUID().replaceAll('-', '')}`);
    }
  }

  const mdFolderHints = extractMarkdownFolderHints(entries);
  const prefFolderHints = extractLegacyPreferenceFolderHints(preferences);

  const written: string[] = [];
  let summary: ImportSummary;
  const imported = new Map<string, string>();
  options.conn.exec('SAVEPOINT import_documents');
  try {
    const folderEnsurer = createVfsFolderEnsurer(options.conn);
    ensureManifestFolders(folderEnsurer, manifest);

    let overwritten = 0;
    let skipped = 0;
    for (const note of documents.notes) {
      const existing = noteRepository.getNote(note.id, options.conn);
      if (existing !== null) {
        if (options.conflictStrategy === 'skip'
          || (options.conflictStrategy === 'merge_keep_newer' && isIncomingNotNewer(note.updated_at, existing.updatedAt))) {
          skipped += 1;
          continue;
        }
      }
      note.content_md = remapAssetText(note.content_md, pathMap);
      note.props = remapProps(note.props, pathMap);
      let id: string;
      if (existing !== null) {
        const currentFormat = noteFormatRepository.get(options.conn, existing.id);
        try {
          noteFormatRepository.ensureSupported(currentFormat);
        } catch (error) {
          validation(message(error));
        }
        const incoming: NoteFormat = note.format ?? noteFormatRepository.detect(existing.id, note.content_md);
        incoming.note_id = existing.id;
        incoming.baseline_version_id = incoming.baseline_version_id === null
          ? null : lineage.get(incoming.baseline_version_id) ?? null;
        const before = noteRevisionRepository.snapshot(options.conn, existing.id, 'before_import');
        options.conn.run('UPDATE note_document_revisions SET pinned=1 WHERE version_id=?1', [before]);
        const updated = noteRepository.updateNoteWithFormat(options.conn, existing.id, {
          title: note.title, content: note.content_md, tags: note.tags,
          expectedUpdatedAt: existing.updatedAt,
        }, incoming);
        overwritten += 1;
        id = updated.id;
      } else {
        const created = noteRepository.createNoteWithConn(options.conn, {
          title: note.title, content: note.content_md, tags: note.tags,
        });
        options.conn.run('DELETE FROM note_document_revisions WHERE note_id=?1', [created.id]);
        noteRevisionRepository.discardUnpublishedHistoryLogs(options.conn);
        id = created.id;
      }
      options.conn.run('UPDATE notes SET props=?2, is_favorite=?3, created_at=?4 WHERE id=?1',
        [id, note.props === null || note.props === undefined ? null : JSON.stringify(note.props),
          note.is_favorite ? 1 : 0, note.created_at]);
      if (note.format !== null && note.format !== undefined) {
        const format = { ...note.format, note_id: id };
        format.baseline_version_id = format.baseline_version_id === null
          ? null : lineage.get(format.baseline_version_id) ?? null;
        noteFormatRepository.insert(options.conn, format);
      }
      const explicitFolderPath = typeof (note as ExportNote & { folder_path?: unknown }).folder_path === 'string'
        ? (note as ExportNote & { folder_path: string }).folder_path
        : null;
      const resolvedFolderPath = (explicitFolderPath !== null && explicitFolderPath.length > 0
        ? explicitFolderPath
        : null) ?? mdFolderHints.get(note.id) ?? prefFolderHints.get(note.id) ?? null;
      folderEnsurer.mountNote(id, resolvedFolderPath);
      imported.set(note.id, id);
    }
    for (const revision of documents.revisions) {
      const id = imported.get(revision.note_id);
      if (id === undefined) continue;
      revision.note_id = id;
      revision.version_id = lineage.get(revision.version_id) as string;
      revision.parent_version_id = revision.parent_version_id === null
        ? null : lineage.get(revision.parent_version_id) ?? null;
      revision.restored_from_version_id = revision.restored_from_version_id === null
        ? null : lineage.get(revision.restored_from_version_id) ?? null;
      revision.content_md = remapAssetText(revision.content_md, pathMap);
      revision.props = remapProps(revision.props, pathMap);
      for (const asset of revision.asset_refs) asset.value = remapAssetText(asset.value, pathMap);
      insertArchiveRevision(options.conn, revision);
    }
    for (const id of imported.values()) noteRevisionRepository.snapshot(options.conn, id, 'import');
    importRelations(options.conn, documents.notes, imported);
    if (imported.size > 0) {
      const attachmentBudget = new AttachmentBudget(options.attachmentLimits);
      for (const value of assets.values()) {
        const diskPath = resolveImportAttachmentDiskPath(options.baseDir, value.relative);
        if (diskPath === null) validation('Unsafe attachment destination');
        if (fileExistsOnDisk(diskPath)) filesystem(`File exists: ${diskPath}`);
        const bytes = await attachmentBudget.read(value.entry);
        await writeEntryToDisk(diskPath, bytes);
        written.push(diskPath);
      }
    }
    options.conn.exec('RELEASE import_documents');
    summary = {
      subject_count: 0,
      note_count: imported.size,
      attachment_count: written.length,
      skipped_count: skipped,
      overwritten_count: overwritten,
    };
  } catch (error) {
    try {
      options.conn.exec('ROLLBACK TO import_documents; RELEASE import_documents');
    } catch (rollbackError) {
      notesLog.warnError('[notes] import_documents rollback failed', rollbackError);
    }
    const namespaceRoot = join(options.baseDir, 'notes_assets', ...assetNamespace.split('/'));
    cleanupRolledBackImportFiles(written, namespaceRoot);
    throw error;
  }

  for (const [key, value] of preferences) {
    const fullKey = key.startsWith('notes.pref.') ? key : `notes.pref.${key}`;
    try {
      options.settings.save(fullKey, JSON.stringify(remapPreferenceIds(value, imported)));
    } catch (error) {
      notesLog.warn(`[notes] Document import committed; preferences could not be restored: ${message(error)}`);
    }
  }
  report(options, {
    stage: 'done', progress: 100, current_item: null,
    processed: summary.note_count, total: summary.note_count,
  });
  return summary;
}

function insertArchiveRevision(conn: SqlExecutor, revision: NoteRevision): void {
  const created = Date.parse(revision.created_at);
  const bucket = Number.isFinite(created) ? Math.trunc(created / 1000 / 300) : 0;
  conn.run(`INSERT INTO note_document_revisions
     (version_id,note_id,parent_version_id,restored_from_version_id,title,content_md,tags_json,props_json,
       asset_refs_json,content_format,format_version,serializer_version,source,created_at,edit_bucket,pinned)
     VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)`, [
    revision.version_id, revision.note_id, revision.parent_version_id, revision.restored_from_version_id,
    revision.title, revision.content_md, JSON.stringify(revision.tags),
    revision.props === null || revision.props === undefined ? null : JSON.stringify(revision.props),
    JSON.stringify(revision.asset_refs), revision.content_format, revision.format_version,
    revision.serializer_version, revision.source, revision.created_at, bucket, revision.pinned ? 1 : 0,
  ]);
}

function importRelations(
  conn: SqlExecutor,
  notes: readonly ExportNote[],
  imported: ReadonlyMap<string, string>,
): void {
  const resources = new Map<string, string>();
  for (const note of notes) {
    if (note.resource_id === null || !imported.has(note.id)) continue;
    const target = imported.get(note.id) as string;
    const row = conn.get<{ resource_id: string }>(
      'SELECT resource_id FROM notes WHERE id=?1', [target]);
    if (row !== undefined) resources.set(note.resource_id, row.resource_id);
  }
  for (const note of notes) {
    const target = imported.get(note.id);
    if (target === undefined) continue;
    for (const relation of note.relations ?? []) {
      const locator = relation.locator as { type: string; value?: unknown };
      const card = locator.type === 'card';
      const resource = card ? relation.resource_id : resources.get(relation.resource_id) ?? relation.resource_id;
      let valid = false;
      if (!card) {
        const status = noteRelationRepository.referenceStatus(
          conn, null, resource, locator as never);
        valid = status.resource_exists && status.locator_exists;
      }
      let ownerValid = true;
      if (relation.block_id !== null && relation.block_id !== undefined) {
        const content = noteRepository.getNoteContent(target, conn) ?? '';
        try {
          ownerValid = noteFormatRepository.blocks(content).some((block) => block.id === relation.block_id);
        } catch {
          ownerValid = false;
        }
      }
      const invalidated = relation.invalidated_at !== null
        ? relation.invalidated_at
        : (!valid || !ownerValid ? toRfc3339() : null);
      conn.run(`INSERT INTO note_learning_relations
        (id,note_id,block_id,relation_type,resource_id,locator_json,revision,invalidated_at,created_at,updated_at)
        VALUES(?1,?2,?3,?4,?5,?6,1,?7,?8,?9)`, [
        `nrel_${randomUUID().replaceAll('-', '')}`, target, relation.block_id,
        relation.relation_type, resource, JSON.stringify(locator), invalidated,
        relation.created_at, relation.updated_at,
      ]);
    }
  }
}
