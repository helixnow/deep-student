import { invoke } from '@tauri-apps/api/core';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import i18n from '@/i18n';
import { formatFailedImportSummary, resolveImportFormatOptions, summarizeFailedMarkdownFiles } from '../dragDropRouting';
import { folderTitle, RECEIPT_LIMIT, stagedBatches, stagedFolderPath } from '@/shared/directoryImport';
import type { SidebarT } from './sidebarConstants';
import { refreshAfterImport } from './importFeedback';

export interface DroppedDirectoryFile {
  file: File;
  relativePath: string;
  mimeType: string;
}

export type DirectorySource =
  | { name: string; path: string }
  | { name: string; files: DroppedDirectoryFile[] };

interface DirectoryReceipt {
  rootFolderId: string | null;
  entries: Array<{
    kind: string;
    relativePath: string;
    disposition: 'imported' | 'reused' | 'rejected' | 'skipped' | 'failed';
    reason?: string;
  }>;
  hasMore: boolean;
  nextOffset: number | null;
  totalEntries: number;
}

export async function importDirectories(
  sources: DirectorySource[],
  { currentCreatableFolderId, isMountedRef, handleRefresh, setAttachImportProgress, t }: {
    currentCreatableFolderId: string | null;
    isMountedRef: { current: boolean };
    handleRefresh: () => Promise<void>;
    setAttachImportProgress: (progress: { done: number; total: number } | null) => void;
    t: SidebarT;
  },
): Promise<void> {
  if (!isMountedRef.current) return;
  const format = resolveImportFormatOptions(t, i18n.language);
  const failures: { name: string; reason?: string }[] = [];
  const reused: string[] = [];
  let imported = 0;
  let needsRefresh = false;
  const record = (root: string, receipt: DirectoryReceipt) => {
    needsRefresh ||= Boolean(receipt.rootFolderId);
    for (const entry of receipt.entries) {
      const name = `${root}/${entry.relativePath}`;
      if (entry.disposition === 'failed' || entry.disposition === 'rejected') {
        failures.push({ name, reason: entry.reason });
      } else if (entry.disposition === 'skipped') {
        if (entry.reason !== 'system_metadata_ignored') failures.push({ name, reason: entry.reason });
      } else if (entry.kind === 'file') {
        if (entry.disposition === 'imported') imported++;
        else if (entry.disposition === 'reused') reused.push(name);
      }
    }
  };

  const importNative = async (source: { name: string; path: string }) => {
    let offset = 0;
    const title = folderTitle(source.name);
    while (isMountedRef.current) {
      const receipt = await invoke<DirectoryReceipt>('vfs_import_directory', {
        mode: 'import',
        droppedDirectoryPath: source.path,
        ...(title !== source.name ? { folderTitle: title } : {}),
        targetFolderId: currentCreatableFolderId,
        createSubfolder: true,
        limit: RECEIPT_LIMIT,
        offset,
      });
      record(source.name, receipt);
      if (!receipt.hasMore) return;
      const next = receipt.nextOffset;
      if (next === null || !Number.isInteger(next) || next <= offset || next >= receipt.totalEntries) {
        throw new Error(t('finder.dragDrop.importFailed'));
      }
      offset = next;
    }
  };

  const importWeb = async (source: { name: string; files: DroppedDirectoryFile[] }) => {
    const { stageBlobUpload, abortStagedUpload } = await import('@/utils/stagedUpload');
    for (const batch of stagedBatches(source.files)) {
      const stagedEntries = [];
      let consumed = false;
      try {
        for (const { file, relativePath, mimeType } of batch) {
          if (!isMountedRef.current) return;
          try {
            const stagedUploadId = await stageBlobUpload(file, { name: file.name });
            stagedEntries.push({
              relativePath: stagedFolderPath(relativePath),
              stagedUploadId,
              name: file.name,
              mimeType,
              size: file.size,
            });
          } catch (error) {
            failures.push({
              name: `${source.name}/${relativePath}`,
              reason: error instanceof Error ? error.message : t('finder.dragDrop.readFileFailed'),
            });
          }
        }
        if (!isMountedRef.current) return;
        if (stagedEntries.length === 0) continue;
        const receipt = await invoke<DirectoryReceipt>('vfs_import_directory', {
          mode: 'import',
          stagedEntries,
          folderTitle: folderTitle(source.name),
          targetFolderId: currentCreatableFolderId,
          createSubfolder: true,
          limit: RECEIPT_LIMIT,
        });
        // The host owns these one-shot handles once it returns a receipt.
        consumed = true;
        record(source.name, receipt);
      } finally {
        if (!consumed) {
          await Promise.all(stagedEntries.map(entry => abortStagedUpload(entry.stagedUploadId)));
        }
      }
    }
  };

  const total = sources.length;
  setAttachImportProgress({ done: 0, total });
  try {
    for (const [index, source] of sources.entries()) {
      if (!isMountedRef.current) return;
      try {
        if ('path' in source) await importNative(source);
        else await importWeb(source);
      } catch (error) {
        // Folder creation or earlier writes may have committed before an IPC rejection.
        needsRefresh = true;
        failures.push({ name: source.name, reason: error instanceof Error ? error.message : String(error) });
      }
      if (isMountedRef.current) setAttachImportProgress({ done: index + 1, total });
    }
  } finally {
    if (isMountedRef.current) setAttachImportProgress(null);
  }

  if (!isMountedRef.current) return;
  const existing = reused.length
    ? t('finder.dragDrop.alreadyInLibrary', { names: summarizeFailedMarkdownFiles(reused, format.listSeparator) })
    : undefined;
  if (failures.length) {
    const failed = failures.length;
    const details = t('finder.dragDrop.importFailedFiles', { names: formatFailedImportSummary(failures, format) });
    showGlobalNotification(
      imported || reused.length ? 'warning' : 'error',
      t('finder.dragDrop.importPartial', { success: imported, failed }),
      existing ? format.joinMessageWithDetail(details, existing) : details,
    );
  } else if (imported) {
    showGlobalNotification('success', t('finder.dragDrop.importSuccess', { count: imported }), existing);
  } else {
    showGlobalNotification('info', existing || t('finder.dragDrop.importSuccess', { count: 0 }));
  }
  if (needsRefresh) await refreshAfterImport({ t, isMountedRef, handleRefresh });
}
