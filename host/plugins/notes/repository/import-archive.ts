// notes_exporter.rs: Resumable document batches and legacy SAVEPOINT handling for schema 3
// document archives and schema 2 / external Markdown ZIP imports. Pure ZIP bomb
// validation, Markdown frontmatter/wikilink/asset rewriting, and disk I/O live
// in `./archive/`.
const randomUUID = () => globalThis.crypto.randomUUID();
import { nanoid } from 'nanoid';
import type { NoteFormat, NoteLocator__De, NoteRevision } from '../../../../contracts/ipc/generated/L10-notes.ts';
import { createHasherSync } from '../../../platform/crypto/sync.ts';
import {
  BatchItemError, batchDiagnostics, forgetBatch, recordBatchDiagnostic, runKeyedBatch, type BatchDiagnostic,
} from '../../../platform/storage-mobile/batch-cursor.ts';
import type { SettingsStore } from '../../../platform/settings/api.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { toRfc3339 } from '../../../platform/time/index.ts';
import { rustTrim, utf8ByteLength } from '../../../platform/util/index.ts';
import { join } from '../../../platform/util/path.ts';
import { decodeUtf8Lossy } from '../../../platform/util/utf8.ts';
import type { FolderRepository, VfsFolder } from '../../vfs-repos/api.ts';
import { blocks } from '../src/structure.ts';
import {
  cleanupRolledBackImportFiles,
  openImportZip,
  prepareDocumentAssets,
  writeEntryToDisk,
} from './archive/archive-io.ts';
import {
  buildExternalAssetIndex,
  extractMarkdownFolderHints,
  needsStructureParse,
  nonempty,
  optionalString,
  planDocumentArchiveAssets,
  planUnifiedZipAssets,
  remapDocumentText,
  rewriteExternalMarkdownAssets,
  shouldReportProgress,
  validateDocumentArchiveItem,
} from './archive/asset-rewrite.ts';
import {
  extractLegacyPreferenceFolderHints,
  hasNonEmptyFolderPref,
  mergeFolderPref,
  remapPreferenceIds,
} from './archive/folder-preferences.ts';
import {
  deriveArchiveEntryFolderPath,
  isImportableMarkdownEntry,
  isIncomingNotNewer,
  parseMarkdownExport,
  resolveImportedMarkdownTitleAndBody,
  type ParsedMarkdown,
} from './archive/markdown-import.ts';
import {
  AttachmentBudget,
  DEFAULT_ATTACHMENT_LIMITS,
  entriesOf,
  readArchiveJson,
  TextInflationBudget,
  type ArchiveEntry,
  type AttachmentLimits,
} from './archive/zip-security.ts';
import {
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
  type ExportRelation,
  type Manifest,
} from './export-common.ts';
import { NoteDocumentError } from './errors.ts';
import { noteFormatRepository } from './format.ts';
import { decodeJson, NoteSerializationError } from './json.ts';
import { notesLog } from './log.ts';
import { MAX_NOTE_CONTENT_BYTES, noteRepository } from './notes.ts';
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
  /** Reuse an operation ID to deduplicate even after the caller has received the final result. */
  resumeId?: string;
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
  diagnostics?: BatchDiagnostic[];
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
    if (typeof folderPath === 'string' && folderPath.length > 0 && !/\p{Cc}/u.test(folderPath)) {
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

const activeImports = new WeakSet<SqlExecutor>();

export async function importNotes(options: ImportOptions): Promise<ImportSummary> {
  const { zip, bytes } = await openImportZip(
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
    const digest = createHasherSync('SHA-256').update(bytes)
      .update(JSON.stringify([options.baseDir, options.conflictStrategy, options.resumeId ?? null])).digestHex();
    if (activeImports.has(options.conn)) validation('Document import already running');
    activeImports.add(options.conn);
    try {
      return await importDocumentArchive(options, entries, manifest, textBudget, `notes:${digest}`);
    } finally {
      activeImports.delete(options.conn);
    }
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

  interface PreparedUnifiedNote {
    parsed: ParsedMarkdown;
    effectiveTitle: string;
    content: string;
    effectiveFolderPath: string | null;
    parsedProps: ParsedMarkdown['props'] | undefined;
  }

  let noteCount = 0;
  let skipped = 0;
  let overwritten = 0;
  let processed = 0;
  let attachmentCount = 0;
  const folderPaths = new Map<string, string | null>();
  const writtenDiskPaths: string[] = [];
  const namespaceRoot = join(options.baseDir, 'notes_assets', ...assetNamespace.split('/'));

  // Phase 1: Complete all async archive reads, rewrites, attachment budget validation,
  // and durable file writes BEFORE opening a SQLite transaction so no transaction is
  // ever held open across `await`.
  const preparedNotes: PreparedUnifiedNote[] = [];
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
    const parsedProps = parsed.props !== undefined && Object.keys(parsed.props).length > 0
      ? parsed.props
      : undefined;
    preparedNotes.push({
      parsed,
      effectiveTitle,
      content,
      effectiveFolderPath,
      parsedProps,
    });
  }

  const shouldStageAttachments = preparedNotes.some((item) => {
    const existing = noteRepository.getNote(item.parsed.id, options.conn);
    if (existing === null) return true;
    if (options.conflictStrategy === 'skip') return false;
    if (options.conflictStrategy === 'merge_keep_newer'
      && isIncomingNotNewer(item.parsed.updated_at, existing.updatedAt)) {
      return false;
    }
    return true;
  });

  if (shouldStageAttachments) {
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
      stage: 'importing_attachments', progress: 0,
      current_item: `准备导入 ${totalAssetOps} 个附件...`, processed: 0, total: totalAssetOps,
    });
    let processedAttachments = 0;
    const writtenEntries = new Set<ArchiveEntry>();
    const attachmentBudget = new AttachmentBudget(options.attachmentLimits);

    try {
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
            progress: Math.floor((processedAttachments / Math.max(totalAssetOps, 1)) * 50),
            current_item: job.label, processed: processedAttachments, total: totalAssetOps,
          });
        }
      }
    } catch (error) {
      cleanupRolledBackImportFiles(writtenDiskPaths, namespaceRoot);
      throw error;
    }
  }

  // Phase 2: Synchronous SQLite SAVEPOINT commit — zero `await` inside the transaction.
  const noteProgressBase = shouldStageAttachments ? 50 : 0;
  const noteProgressSpan = 95 - noteProgressBase;
  let savepointOpened = false;
  try {
    options.conn.exec('SAVEPOINT import_unified_zip');
    savepointOpened = true;
    const folderEnsurer = createVfsFolderEnsurer(options.conn);

    for (const item of preparedNotes) {
      const { parsed, effectiveTitle, content, effectiveFolderPath, parsedProps } = item;

      processed += 1;
      if (shouldReportProgress(processed, total)) {
        report(options, {
          stage: 'importing_notes',
          progress: noteProgressBase + Math.floor((processed / Math.max(total, 1)) * noteProgressSpan),
          current_item: effectiveTitle, processed, total,
        });
      }
      const existing = noteRepository.getNote(parsed.id, options.conn);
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
      ensureManifestFolders(folderEnsurer, manifest);
    }

    options.conn.exec('RELEASE import_unified_zip');
    savepointOpened = false;
  } catch (error) {
    if (savepointOpened) {
      try {
        options.conn.exec('ROLLBACK TO import_unified_zip; RELEASE import_unified_zip');
      } catch (rollbackError) {
        notesLog.warnError('[notes] import_unified_zip rollback failed', rollbackError);
      }
    }
    cleanupRolledBackImportFiles(writtenDiskPaths, namespaceRoot);
    throw error;
  }

  if (noteCount === 0 && writtenDiskPaths.length > 0) {
    cleanupRolledBackImportFiles(writtenDiskPaths, namespaceRoot);
    attachmentCount = 0;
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

type DocumentSlot = { kind: 'note' | 'revision'; index: number; load: () => Promise<ExportNote | NoteRevision> };

interface ImportItem {
  position: number;
  source_id: string;
  resource_id: string | null;
  target_id: string | null;
  has_relations: number;
  overwritten: number;
  skipped: number;
}

function documentSlots(
  documents: DocumentArchive,
  entries: ReadonlyMap<string, ArchiveEntry>,
  budget: TextInflationBudget,
): DocumentSlot[] {
  const slots: DocumentSlot[] = [];
  function add(kind: DocumentSlot['kind'], inline: (ExportNote | NoteRevision)[], files: string[]) {
    if (!Array.isArray(inline) || !Array.isArray(files)) validation('Invalid document index');
    let index = 0;
    for (const item of inline) slots.push({ kind, index: index++, load: async () => item });
    for (const path of files) {
      const entry = entries.get(path);
      if (entry === undefined) validation(`Missing document archive: ${path}`);
      budget.reserve(entry);
      slots.push({
        kind, index: index++,
        async load() {
          // The directory size was charged once above. Every inflation still verifies actual size and CRC.
          const bytes = await entry.bytes(entry.size, 'Archive JSON exceeds declared size');
          try {
            return decodeJson(decodeUtf8Lossy(bytes)) as ExportNote | NoteRevision;
          } catch (error) {
            if (error instanceof NoteSerializationError || error instanceof SyntaxError) throw new BatchItemError('invalid_json');
            throw error;
          }
        },
      });
    }
  }
  add('note', documents.notes ?? [], documents.note_files ?? []);
  add('revision', documents.revisions ?? [], documents.revision_files ?? []);
  return slots;
}

/** Avoid building a full Markdown tree and a throwaway history copy for a plain document.
 * Keep resource ownership, link resolution, format and indexing on their normal write paths. */
function createPlainDocument(conn: SqlExecutor, note: ExportNote): string {
  if (utf8ByteLength(note.content_md) > MAX_NOTE_CONTENT_BYTES) throw new BatchItemError('invalid_metadata');
  const id = `note_${nanoid(10)}`;
  const { resources, noteOwnerWrites } = noteResourceRepos();
  const hash = vfsRepoCall(() => resources.computeHashWithSalt(note.content_md, id));
  const { resourceId } = vfsRepoCall(() => resources.createOrReuseWithHash(
    conn, 'note', note.content_md, hash, id, 'notes', null));
  conn.run(`INSERT INTO notes(id,resource_id,title,tags,is_favorite,created_at,updated_at,props)
    VALUES(?1,?2,?3,?4,?5,?6,?7,?8)`, [
    id, resourceId, note.title, JSON.stringify(note.tags), note.is_favorite ? 1 : 0, note.created_at,
    new Date().toISOString(), note.props == null ? null : JSON.stringify(note.props),
  ]);
  vfsRepoCall(() => noteOwnerWrites.bindNoteSourceIdWithConn(conn, resourceId, id));
  noteRepository.replaceNoteLinksFromContent(id, note.content_md, conn);
  if (!note.format) noteFormatRepository.insert(conn, noteFormatRepository.detect(id, ''));
  return id;
}

function archiveLocator(relation: ExportRelation & { locator_json?: unknown }): NoteLocator__De | null {
  let locator = relation.locator;
  if (relation.locator_json !== undefined) {
    if (typeof relation.locator_json !== 'string') return null;
    try {
      locator = decodeJson(relation.locator_json);
    } catch (error) {
      if (error instanceof NoteSerializationError || error instanceof SyntaxError) return null;
      throw error;
    }
  }
  if (locator === null || typeof locator !== 'object' || Array.isArray(locator)) return null;
  const { type, value } = locator as { type?: unknown; value?: unknown };
  if (relation.relation_type === 'card' && type !== 'card') return null;
  if (relation.relation_type === 'mistake' && type !== 'question') return null;
  if (type === 'whole'
    || (type === 'page' && typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff)
    || ((type === 'card' || type === 'block' || type === 'question') && typeof value === 'string')) {
    return locator as NoteLocator__De;
  }
  return null;
}

function importRelations(
  conn: SqlExecutor, job: string, index: number, target: string, note: ExportNote, resources: ReadonlyMap<string, string>,
): void {
  const seen = new Set<string>();
  const relations = Array.isArray(note.relations) ? note.relations : [null];
  for (const [i, relation] of relations.entries()) {
    const key = `relation:${index}:${i}`;
    if (!relation || !nonempty(relation.id) || seen.has(relation.id) || !nonempty(relation.resource_id)
      || !['source', 'card', 'mistake'].includes(relation.relation_type)
      || !nonempty(relation.created_at) || !nonempty(relation.updated_at)
      || !optionalString(relation.block_id) || !optionalString(relation.invalidated_at)) {
      recordBatchDiagnostic(conn, job, { key, code: 'invalid_relation', attempts: 1 });
      continue;
    }
    const locator = archiveLocator(relation);
    if (!locator) {
      recordBatchDiagnostic(conn, job, { key, code: 'invalid_locator', attempts: 1 });
      continue;
    }
    seen.add(relation.id);
    const card = locator.type === 'card';
    const resource = card ? relation.resource_id : resources.get(relation.resource_id) ?? relation.resource_id;
    let valid = false;
    if (!card) {
      const status = noteRelationRepository.referenceStatus(conn, null, resource, locator);
      valid = status.resource_exists && status.locator_exists;
    }
    if (valid && relation.block_id != null) {
      const content = noteRepository.getNoteContent(target, conn) ?? '';
      try {
        valid = blocks(content).some(block => block.id === relation.block_id);
      } catch {
        valid = false;
      }
    }
    conn.run(`INSERT INTO note_learning_relations
      (id,note_id,block_id,relation_type,resource_id,locator_json,revision,invalidated_at,created_at,updated_at)
      VALUES(?1,?2,?3,?4,?5,?6,1,?7,?8,?9)`, [
      `nrel_${randomUUID().replaceAll('-', '')}`, target, relation.block_id ?? null,
      relation.relation_type, resource, JSON.stringify(locator), relation.invalidated_at ?? (valid ? null : toRfc3339()),
      relation.created_at, relation.updated_at,
    ]);
  }
}

async function importDocumentArchive(
  options: ImportOptions, entries: ArchiveEntry[], manifest: Manifest, textBudget: TextInflationBudget, job: string,
): Promise<ImportSummary> {
  const { conn } = options;
  const byName = new Map(entries.map(entry => [entry.name, entry]));
  const documentsEntry = byName.get('_versions/documents.json');
  if (documentsEntry === undefined) validation('Missing document archive: file not found');
  const documents = await readArchiveJson(documentsEntry, textBudget) as DocumentArchive;
  if (!documents || typeof documents !== 'object') validation('Invalid document index');
  const slots = documentSlots(documents, byName, textBudget);
  const noteCount = slots.filter(slot => slot.kind === 'note').length;
  if (noteCount !== manifest.note_count || slots.length - noteCount !== manifest.version_count) {
    validation('Document/history count mismatch');
  }
  const preferences: Array<[string, unknown]> = [];
  const issues: BatchDiagnostic[] = [];
  for (const [i, preference] of (manifest.preferences ?? []).entries()) {
    const entry = byName.get(preference?.file);
    if (!entry || !nonempty(preference?.key)) {
      issues.push({ key: `preference:${i}`, code: 'invalid_preference', attempts: 1 });
      continue;
    }
    const bytes = await textBudget.read(entry, MAX_IMPORT_TEXT_BYTES, 'Archive JSON exceeds size limit');
    try {
      preferences.push([preference.key, decodeJson(decodeUtf8Lossy(bytes))]);
    } catch (error) {
      if (!(error instanceof NoteSerializationError || error instanceof SyntaxError)) throw error;
      issues.push({ key: `preference:${i}`, code: 'invalid_json', attempts: 1 });
    }
  }

  if (conn.inTransaction) throw new Error('Document import requires an idle connection');
  conn.exec(`CREATE TABLE IF NOT EXISTS __note_imports(job TEXT PRIMARY KEY, seed TEXT NOT NULL, receipt TEXT);
    CREATE TABLE IF NOT EXISTS __note_import_items(
      job TEXT NOT NULL, position INTEGER NOT NULL, kind TEXT NOT NULL, source_id TEXT NOT NULL,
      resource_id TEXT, has_relations INTEGER NOT NULL, target_id TEXT,
      skipped INTEGER NOT NULL DEFAULT 0, overwritten INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(job,position), UNIQUE(job,kind,source_id)
    )`);
  conn.run('INSERT OR IGNORE INTO __note_imports(job,seed) VALUES(?1,?2)', [job, randomUUID().replaceAll('-', '')]);
  const { seed, receipt } = conn.one<{ seed: string; receipt: string | null }>(
    'SELECT seed,receipt FROM __note_imports WHERE job=?1', [job]);
  if (receipt !== null && options.resumeId !== undefined) return JSON.parse(receipt) as ImportSummary;
  const namespace = `notes_assets/_global/import_${seed}/`;
  const { assets, pathMap } = planDocumentArchiveAssets(entries, namespace);

  const check = `${job}:check`;
  const write = `${job}:write`;
  const finish = `${job}:finish`;
  // The preflight persists only small identifiers. Split documents are inflated individually,
  // and resuming either pass never needs to replay a completed prefix to reconstruct its maps.
  await runKeyedBatch({
    conn, job: check,
    next(after) {
      const position = after === null ? 0 : Number(after) + 1;
      return position < slots.length ? String(position) : undefined;
    },
    read: key => slots[Number(key)]!.load(),
    apply(item, key) {
      const slot = slots[Number(key)]!;
      validateDocumentArchiveItem(slot.kind, item, pathMap, validateDocumentFormat);
      const note = slot.kind === 'note' ? item as ExportNote : null;
      const revision = item as NoteRevision;
      const source = note?.id ?? revision.version_id;
      if (!note && !conn.pluck("SELECT 1 FROM __note_import_items WHERE job=?1 AND kind='note' AND source_id=?2",
        [job, revision.note_id])) throw new BatchItemError('invalid_owner');
      const inserted = conn.run(`INSERT INTO __note_import_items(job,position,kind,source_id,resource_id,has_relations)
        VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(job,kind,source_id) DO NOTHING`,
      [job, Number(key), slot.kind, source, note?.resource_id ?? null,
        note?.relations != null && (!Array.isArray(note.relations) || note.relations.length > 0) ? 1 : 0]);
      if (!inserted.changes) throw new BatchItemError('duplicate_id');
    },
  });

  const items = () => conn.all<ImportItem>(`SELECT position,source_id,resource_id,target_id,has_relations,overwritten,skipped
    FROM __note_import_items WHERE job=?1 ORDER BY position`, [job]);
  const plan = items();
  const lineage = new Map<string, string>();
  for (const row of plan) {
    if (row.position >= noteCount) lineage.set(row.source_id,
      `nrev_${createHasherSync('SHA-256').update(seed).update(row.source_id).digestHex().slice(0, 32)}`);
  }

  const mdFolderHints = extractMarkdownFolderHints(entries);
  const prefFolderHints = extractLegacyPreferenceFolderHints(preferences);

  const folderEnsurer = createVfsFolderEnsurer(conn);
  const shouldCopyAssets = plan.some(item => item.position < noteCount && !item.skipped
    && (item.target_id || options.conflictStrategy !== 'skip' || !noteRepository.getNote(item.source_id, conn)));
  if (shouldCopyAssets) {
    await prepareDocumentAssets(options.baseDir, namespace, assets, options.attachmentLimits);
  }

  function writeNote(note: ExportNote, position: number): void {
    const existing = noteRepository.getNote(note.id, conn);
    if (existing && (options.conflictStrategy === 'skip'
      || (options.conflictStrategy === 'merge_keep_newer' && isIncomingNotNewer(note.updated_at, existing.updatedAt)))) {
      conn.run('UPDATE __note_import_items SET skipped=1 WHERE job=?1 AND position=?2', [job, position]);
      return;
    }
    note.content_md = remapDocumentText(note.content_md, pathMap);
    if (pathMap.size) note.props = remapProps(note.props, pathMap);
    let id: string;
    if (existing !== null) {
      const currentFormat = noteFormatRepository.get(conn, existing.id);
      try {
        noteFormatRepository.ensureSupported(currentFormat);
      } catch (error) {
        validation(message(error));
      }
      const incoming: NoteFormat = note.format ? { ...note.format }
        : noteFormatRepository.detect(existing.id, needsStructureParse(note.content_md) ? note.content_md : '');
      incoming.note_id = existing.id;
      incoming.baseline_version_id = incoming.baseline_version_id === null
        ? null : lineage.get(incoming.baseline_version_id) ?? null;
      const before = noteRevisionRepository.snapshot(conn, existing.id, 'before_import');
      conn.run('UPDATE note_document_revisions SET pinned=1 WHERE version_id=?1', [before]);
      const updated = noteRepository.updateNoteWithFormat(conn, existing.id, {
        title: note.title, content: note.content_md, tags: note.tags,
        expectedUpdatedAt: existing.updatedAt,
      }, incoming);
      id = updated.id;
    } else if (!needsStructureParse(note.content_md)) {
      id = createPlainDocument(conn, note);
    } else {
      const created = noteRepository.createNoteWithConn(conn, {
        title: note.title, content: note.content_md, tags: note.tags,
      });
      conn.run('DELETE FROM note_document_revisions WHERE note_id=?1', [created.id]);
      noteRevisionRepository.discardUnpublishedHistoryLogs(conn);
      id = created.id;
    }
    if (existing || needsStructureParse(note.content_md)) {
      conn.run('UPDATE notes SET props=?2, is_favorite=?3, created_at=?4 WHERE id=?1',
        [id, note.props == null ? null : JSON.stringify(note.props), note.is_favorite ? 1 : 0, note.created_at]);
    }
    if (note.format !== null && note.format !== undefined) {
      const format = { ...note.format, note_id: id };
      format.baseline_version_id = format.baseline_version_id === null
        ? null : lineage.get(format.baseline_version_id) ?? null;
      noteFormatRepository.insert(conn, format);
    }
    const explicitFolderPath = typeof (note as ExportNote & { folder_path?: unknown }).folder_path === 'string'
      ? (note as ExportNote & { folder_path: string }).folder_path
      : null;
    const resolvedFolderPath = (explicitFolderPath !== null && explicitFolderPath.length > 0
      ? explicitFolderPath
      : null) ?? mdFolderHints.get(note.id) ?? prefFolderHints.get(note.id) ?? null;
    folderEnsurer.mountNote(id, resolvedFolderPath);
    conn.run('UPDATE __note_import_items SET target_id=?3,overwritten=?4 WHERE job=?1 AND position=?2',
      [job, position, id, existing ? 1 : 0]);
  }

  const nextItem = (after: string | null) => {
    const pos = conn.pluck<number>(`SELECT position FROM __note_import_items WHERE job=?1 AND position>?2
      ORDER BY position LIMIT 1`, [job, after === null ? -1 : Number(after)]);
    return pos === undefined ? undefined : String(pos);
  };
  await runKeyedBatch({
    conn, job: write, next: nextItem,
    read: key => slots[Number(key)]!.load(),
    apply(item, key) {
      const position = Number(key);
      if (position < noteCount) {
        try {
          writeNote(item as ExportNote, position);
        } catch (error) {
          if (error instanceof NoteSerializationError || (error instanceof NoteDocumentError && error.kind === 'invalid')) {
            throw new BatchItemError('invalid_metadata');
          }
          throw error;
        }
        return;
      }
      const revision = item as NoteRevision;
      const owner = conn.get<ImportItem>(
        "SELECT target_id,skipped FROM __note_import_items WHERE job=?1 AND kind='note' AND source_id=?2",
        [job, revision.note_id]);
      if (owner?.skipped) return;
      if (!owner?.target_id) throw new BatchItemError('invalid_owner');
      insertArchiveRevision(conn, {
        ...revision, note_id: owner.target_id, version_id: lineage.get(revision.version_id)!,
        parent_version_id: revision.parent_version_id ? lineage.get(revision.parent_version_id) ?? null : null,
        restored_from_version_id: revision.restored_from_version_id
          ? lineage.get(revision.restored_from_version_id) ?? null : null,
        content_md: remapDocumentText(revision.content_md, pathMap),
        props: pathMap.size ? remapProps(revision.props, pathMap) : revision.props,
        asset_refs: revision.asset_refs.map(asset => ({ ...asset, value: remapDocumentText(asset.value, pathMap) })),
      });
    },
    onCommitted(key) {
      const position = Number(key);
      if (position < noteCount) report(options, {
        stage: 'importing_notes', progress: Math.floor(90 * (position + 1) / noteCount),
        current_item: null, processed: position + 1, total: noteCount,
      });
    },
  });

  const notes = items().filter(row => row.position < noteCount);
  const imported = new Map<string, string>();
  const resources = new Map<string, string>();
  for (const row of notes) {
    if (!row.target_id) continue;
    imported.set(row.source_id, row.target_id);
    if (row.resource_id) resources.set(row.resource_id,
      conn.one<{ resource_id: string }>('SELECT resource_id FROM notes WHERE id=?1', [row.target_id]).resource_id);
  }
  // Forward references require the complete old-to-new resource map.
  await runKeyedBatch({
    conn, job: finish,
    next(after) {
      const i = after === null ? 0 : Number(after) + 1;
      return i < notes.length ? String(i) : undefined;
    },
    async read(key) {
      const row = notes[Number(key)]!;
      return row.target_id && row.has_relations ? await slots[row.position]!.load() as ExportNote : null;
    },
    apply(note, key) {
      const row = notes[Number(key)]!;
      if (!row.target_id) return;
      noteRevisionRepository.snapshot(conn, row.target_id, 'import');
      if (note) importRelations(conn, finish, row.position, row.target_id, note, resources);
    },
  });

  for (const phase of [check, write, finish]) {
    for (const issue of batchDiagnostics(conn, phase)) {
      if (issue.key.startsWith('relation:')) issues.push(issue);
      else {
        const position = phase === finish ? notes[Number(issue.key)]!.position : Number(issue.key);
        const slot = slots[position]!;
        issues.push({ ...issue, key: `${slot.kind}:${slot.index}` });
      }
    }
  }
  const summary: ImportSummary = {
    subject_count: 0, note_count: imported.size,
    attachment_count: imported.size > 0 ? assets.size : 0,
    skipped_count: noteCount - imported.size,
    overwritten_count: notes.filter(row => row.overwritten).length,
    ...(issues.length ? { diagnostics: issues } : {}),
  };
  for (const issue of issues) notesLog.warn(`[notes] Archive item isolated: ${JSON.stringify(issue)}`);
  if (imported.size === 0 && shouldCopyAssets && assets.size > 0) {
    const stagedDiskPaths: string[] = [];
    for (const { relative } of assets.values()) {
      const diskPath = resolveImportAttachmentDiskPath(options.baseDir, relative);
      if (diskPath !== null) stagedDiskPaths.push(diskPath);
    }
    cleanupRolledBackImportFiles(stagedDiskPaths, join(options.baseDir, namespace));
  }
  if (imported.size > 0) {
    noteRevisionRepository.transaction(conn, () => {
      ensureManifestFolders(createVfsFolderEnsurer(conn), manifest);
    });
    for (const [key, value] of preferences) {
      const fullKey = key.startsWith('notes.pref.') ? key : `notes.pref.${key}`;
      try {
        if (fullKey === 'notes.pref.notes_folders') {
          const existingFoldersRaw = options.settings.get(fullKey);
          if (!hasNonEmptyFolderPref(existingFoldersRaw) && summary.skipped_count === 0) {
            options.settings.save(fullKey, JSON.stringify(remapPreferenceIds(value, imported)));
          } else {
            const valueHints = extractLegacyPreferenceFolderHints([[key, value]]);
            const importedFolderPaths = new Map<string, string | null>();
            for (const [sourceId, targetId] of imported) {
              importedFolderPaths.set(
                targetId,
                valueHints.get(sourceId) ?? mdFolderHints.get(sourceId) ?? null,
              );
            }
            options.settings.save(
              fullKey,
              JSON.stringify(mergeFolderPref(existingFoldersRaw, importedFolderPaths)),
            );
          }
        } else {
          options.settings.save(fullKey, JSON.stringify(remapPreferenceIds(value, imported)));
        }
      } catch (error) {
        notesLog.warn(`[notes] Document import committed; preferences could not be restored: ${message(error)}`);
      }
    }
  }
  report(options, {
    stage: 'done', progress: 100, current_item: null,
    processed: summary.note_count, total: summary.note_count,
  });
  // Keep a compact receipt for explicitly idempotent operations. An ordinary subsequent
  // import is a new user action. A failure in the final progress callback is still resumable.
  noteRevisionRepository.transaction(conn, () => {
    for (const phase of [check, write, finish]) forgetBatch(conn, phase);
    forgetBatch(conn, job);
    for (const issue of issues) recordBatchDiagnostic(conn, job, issue);
    conn.run('DELETE FROM __note_import_items WHERE job=?1', [job]);
    if (options.resumeId !== undefined) {
      conn.run('UPDATE __note_imports SET receipt=?2 WHERE job=?1', [job, JSON.stringify(summary)]);
    } else {
      conn.run('DELETE FROM __note_imports WHERE job=?1', [job]);
    }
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
