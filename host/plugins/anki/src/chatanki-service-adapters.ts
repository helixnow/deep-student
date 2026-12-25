/**
 * `anki` 服务的子门面构造（卡片/文档仓储、APKG 导入导出、偏好记忆）与
 * 兼容旧测试面的主机服务薄委托（具体适配实现单一收口在 `shared-host-adapters.ts`）。
 */
import type { Context } from '@deepseek-ai/cordis';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import { isVirtualUri } from '../../../platform/storage/file-names.ts';
import type { SettingsStore } from '../../../platform/settings/api.ts';
import type { ChatSessionService } from '../../chat/api.ts';
import type { VfsDatabase } from '../../vfs/api.ts';
import type { VfsReposService } from '../../vfs-repos/api.ts';
import type {
  AnkiApkgExporter,
  AnkiApkgImporter,
  AnkiApkgImportOptions,
  AnkiApkgVfs,
  AnkiCardRepository,
  AnkiChatBlockStore,
  AnkiDocumentTaskRepository,
  AnkiPreferenceMemory,
  AnkiSettingsStore,
} from '../api.ts';
import { exportMultiTemplateApkgReport, FSRS_EXPORT_METADATA_KEY } from './apkg-exporter.ts';
import { ApkgImporterService } from './apkg-importer.ts';
import { sanitizeFilenameWithExtension } from './files.ts';
import type { ApkgImportResult } from './apkg-types.ts';
import { consolidateObservation } from './preference-memory.ts';
import { decodeAnkiCardRow, decodeDocumentTaskRow } from './anki-cards.ts';
import {
  getCardsForDocumentForSession as getCardRowsForDocumentForSession,
  pageCardsForDocumentForSession,
  listCardsForDocument,
  listTasksForDocument,
  loadExportProgress,
  setDocumentSessionSource as setDocumentSessionSourceRow,
} from '../repository/anki-cards.ts';
import { insertDocumentTask as insertDocumentTaskRow } from '../repository/document-processing.ts';
import {
  deleteCardForSession as deleteCardRow,
  getDocumentSessionSource as getDocumentSessionSourceRow,
  getLibraryCardsByIds as getLibraryCardRowsByIds,
  getLiveCardForOwnedDocumentSession,
  getLiveCardForSession,
  getLiveCardWithDocument,
  insertCard as insertCardRow,
  insertCardsForDocument as insertCardsForDocumentRows,
  isDocumentOwnedBySession as isDocumentOwnedBySessionRow,
  retemplateCardsForSession as retemplateCardsRows,
  updateCardIfVersionForSession as updateCardRow,
} from '../repository/chatanki-surface.ts';
import { readVfsBlob, resolveApkgFile } from '../repository/chatanki-vfs.ts';
import { ankiLocalRuntime } from './local-runtime.ts';
import type { AnkiLogger } from './logger.ts';
import type { FsrsTransactionOwner } from './fsrs-owner.ts';
import type { NativeCompression } from '../../../platform/native/api.ts';
import {
  adaptAnkiPreferenceMemory,
  adaptChatSessionBlocks,
  adaptSettingsStore,
} from './shared-host-adapters.ts';

/** L16 service construction values shared by the nested domain adapters. */
export interface AnkiHostAdaptersOptions {
  db(): DatabaseHandle;
  logger: AnkiLogger;
  mediaDir: string | null;
  tempDir: string;
  openDatabase(filePath: string): DatabaseHandle;
  closeDatabase(handle: DatabaseHandle): void;
  /** L15 transaction owner; resolved lazily so the plugin can load before L15 provides it. */
  fsrsOwner(): FsrsTransactionOwner;
  /** F7 `nativeCompression`; null 时异步导入退回同步 zlib 路径。 */
  compression(): NativeCompression | null;
  now?: () => Date;
}

function requireHostService<T>(ctx: Context, name: string): T {
  const service = ctx.get(name as never) as T | undefined;
  if (service === undefined) throw new Error(`${name} service is not available`);
  return service;
}

/** Live mistakes-DB card repository owned by L16. */
export function createAnkiCards(options: AnkiHostAdaptersOptions): AnkiCardRepository {
  const db = (): DatabaseHandle => options.db();
  return {
    isDocumentOwnedBySession: (documentId, sessionId) =>
      isDocumentOwnedBySessionRow(db(), documentId, sessionId),
    getCardsForDocumentForSession: (documentId, sessionId) => {
      const rows = getCardRowsForDocumentForSession(db(), documentId, sessionId);
      return rows === null ? null : rows.map(decodeAnkiCardRow);
    },
    pageCardsForDocumentForSession: (documentId, sessionId, filter, page, pageSize) => {
      const result = pageCardsForDocumentForSession(db(), documentId, sessionId, filter, page, pageSize);
      return result === null ? null : {
        total: result.total,
        items: result.rows.map((row) => ({ card: decodeAnkiCardRow(row), index: row.card_index })),
      };
    },
    getCardsForDocument: (documentId) =>
      listCardsForDocument(db(), documentId).map(decodeAnkiCardRow),
    getCardWithDocument: (cardId) => getLiveCardWithDocument(db(), cardId),
    getCardForSession: (cardId, sessionId) => getLiveCardForSession(db(), cardId, sessionId),
    getLibraryCardsByIds: (cardIds) => getLibraryCardRowsByIds(db(), cardIds),
    loadOwnedCard: (cardId, sessionId) =>
      getLiveCardForOwnedDocumentSession(db(), cardId, sessionId),
    insertCard: (card) => insertCardRow(db(), card),
    insertCardsForDocument: (documentId, sessionId, cards) =>
      insertCardsForDocumentRows(db(), documentId, sessionId, cards),
    updateCardIfVersionForSession: (card, expectedVersion, sessionId) =>
      updateCardRow(db(), card, expectedVersion, sessionId),
    retemplateCardsForSession: (
      selector, target, expectedVersions, sessionId, preflightedDocumentIds,
    ) => retemplateCardsRows(
      db(), selector, target, expectedVersions, sessionId, preflightedDocumentIds,
    ),
    deleteCardForSession: (
      cardId, expectedVersion, expectedReviewVersion, sessionId,
    ) => deleteCardRow(
      db(), options.fsrsOwner(), cardId, expectedVersion, expectedReviewVersion, sessionId,
    ),
  };
}

/** Live mistakes-DB document/task repository owned by L16. */
export function createAnkiDocuments(
  options: AnkiHostAdaptersOptions,
): AnkiDocumentTaskRepository {
  const db = (): DatabaseHandle => options.db();
  return {
    getTasksForDocument: (documentId) =>
      listTasksForDocument(db(), documentId).map(decodeDocumentTaskRow),
    insertDocumentTask: (task) => insertDocumentTaskRow(db(), task),
    getDocumentSessionSource: (documentId) => getDocumentSessionSourceRow(db(), documentId),
    setDocumentSessionSource: (documentId, sessionId) =>
      setDocumentSessionSourceRow(db(), documentId, sessionId),
  };
}

/** Compatibility lazy delegate to F4 `settings` via canonical `adaptSettingsStore`. */
export function createAnkiSettings(ctx: Context): AnkiSettingsStore {
  const resolve = (): AnkiSettingsStore =>
    adaptSettingsStore(requireHostService<SettingsStore>(ctx, 'settings'));
  return {
    getSetting: (key) => resolve().getSetting(key),
    saveSetting: (key, value) => resolve().saveSetting(key, value),
  };
}

/** L16 preference-memory pure functions via canonical `adaptAnkiPreferenceMemory`. */
export function createAnkiPreferenceMemory(): AnkiPreferenceMemory {
  return adaptAnkiPreferenceMemory(consolidateObservation);
}

/** Compatibility lazy delegate to L04 `chatSession` via canonical `adaptChatSessionBlocks`. */
export function createAnkiChatBlocks(ctx: Context): AnkiChatBlockStore {
  const resolve = (): AnkiChatBlockStore =>
    adaptChatSessionBlocks(
      requireHostService<ChatSessionService>(ctx, 'chatSession'),
      (message) => ctx.logger.debug(message),
    );
  return {
    listSessionBlocks: (sessionId) => resolve().listSessionBlocks(sessionId),
    getBlock: (blockId) => resolve().getBlock(blockId),
    updateBlock: (block) => resolve().updateBlock(block),
    upsertBlock: (block) => resolve().upsertBlock(block),
  };
}

/** L16 `ApkgImporterService` bound to the real mistakes DB and `anki_media/`. */
export function createAnkiApkgImporter(options: AnkiHostAdaptersOptions): AnkiApkgImporter {
  const importer = (settings?: AnkiApkgImportOptions): ApkgImporterService => {
    const service = new ApkgImporterService({
      db: options.db(),
      logger: options.logger,
      mediaDir: options.mediaDir,
      tempDir: options.tempDir,
      fsrsOwner: options.fsrsOwner(),
      compression: options.compression(),
      openDatabase: (filePath) => options.openDatabase(filePath),
      closeDatabase: (handle) => options.closeDatabase(handle),
      now: () => (options.now?.() ?? new Date()).getTime(),
    });
    if (settings?.enqueueForReview) service.withReviewEnqueue();
    if (settings?.deduplicateExisting) service.withDeduplicateExisting();
    return service;
  };
  return {
    importBytes: (
      bytes: Uint8Array, sourceName: string | null, sessionId: string | null,
    ): ApkgImportResult => importer().importBytes(new Uint8Array(bytes), sourceName, sessionId),
    importPath: (sourcePath: string, sessionId: string | null): ApkgImportResult =>
      importer().importPath(sourcePath, sessionId),
    importBytesAsync: (
      bytes: Uint8Array, sourceName: string | null, sessionId: string | null, settings?: AnkiApkgImportOptions,
    ): Promise<ApkgImportResult> =>
      importer(settings).importBytesAsync(bytes, sourceName, sessionId),
    importPathAsync: (
      sourcePath: string, sessionId: string | null, settings?: AnkiApkgImportOptions,
    ): Promise<ApkgImportResult> => importer(settings).importPathAsync(sourcePath, sessionId),
  };
}

/** L16 `export_multi_template_apkg_report` bound to the host temp dir, media root, FSRS progress, and storage handles. */
export function createAnkiApkgExporter(options: AnkiHostAdaptersOptions): AnkiApkgExporter {
  return {
    exportMultiTemplateReport: (cards, deckName, outputPath, templateMap) => {
      const exportCards = cards.map((card) => ({
        ...card,
        extra_fields: { ...card.extra_fields },
      }));
      const idsNeedingFsrs = exportCards
        .filter((card) => card.id.trim() !== '' && card.extra_fields[FSRS_EXPORT_METADATA_KEY] === undefined)
        .map((card) => card.id);
      if (idsNeedingFsrs.length > 0) {
        try {
          const progress = loadExportProgress(options.db(), idsNeedingFsrs);
          for (const card of exportCards) {
            const value = progress.get(card.id);
            if (value !== undefined && card.extra_fields[FSRS_EXPORT_METADATA_KEY] === undefined) {
              card.extra_fields[FSRS_EXPORT_METADATA_KEY] = JSON.stringify(value);
            }
          }
        } catch (error) {
          options.logger.warn(
            `[apkg export] failed to load FSRS progress: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      return exportMultiTemplateApkgReport({
        ...(options.mediaDir !== null ? { mediaRoot: options.mediaDir } : {}),
        logger: options.logger,
        openDatabase: (filePath) => options.openDatabase(filePath),
        closeDatabase: (handle) => options.closeDatabase(handle),
        tempDir: options.tempDir,
        now: () => (options.now?.() ?? new Date()).getTime(),
      }, exportCards, deckName, outputPath, templateMap);
    },
    sanitizeFilenameWithExtension,
  };
}

/** L11 `vfsDatabase` + `vfsRepo` APKG lookup bound to `ankiLocalRuntime()`. */
export function createAnkiApkgVfs(ctx: Context): AnkiApkgVfs {
  const readBytes = (filePath: string): Uint8Array => ankiLocalRuntime().readBytes(filePath);
  return {
    resolveApkgFile: (rawResourceId) => {
      const database = requireHostService<VfsDatabase>(ctx, 'vfsDatabase');
      return resolveApkgFile(requireHostService<VfsReposService>(ctx, 'vfsRepo'), database.getConn(), rawResourceId);
    },
    readBlob: (hash) => {
      const database = requireHostService<VfsDatabase>(ctx, 'vfsDatabase');
      return readVfsBlob(
        requireHostService<VfsReposService>(ctx, 'vfsRepo'),
        database.getConn(),
        database.blobsDir(),
        hash,
        readBytes,
      );
    },
    statFile: (filePath) => {
      try {
        const stat = ankiLocalRuntime().stat(filePath);
        return stat.kind === 'file' ? { size: stat.size } : null;
      } catch {
        return null;
      }
    },
    isFile: (filePath) => {
      try {
        return ankiLocalRuntime().stat(filePath).kind === 'file';
      } catch {
        return false;
      }
    },
    isVirtualUri: (filePath) => isVirtualUri(filePath),
    readFile: readBytes,
  };
}
