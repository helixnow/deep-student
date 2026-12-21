import type React from 'react';
import { useCallback, useLayoutEffect, useRef } from 'react';
import { open as dialogOpen } from '@tauri-apps/plugin-dialog';
import { notesDstuAdapter } from '@/dstu/adapters/notesDstuAdapter';
import { extractDisplayFileName } from '@/utils/fileManager';
import type { DstuNode } from '@/dstu';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { pLimit } from '@/utils/concurrency';
import { isAndroidMobileShell, isWebUiShell } from '@/utils/platform';
import { pickWebViewFiles } from '@/utils/pickWebViewFiles';
import { stageBlobUpload, abortStagedUpload } from '@/utils/stagedUpload';
import i18n from '@/i18n';
import { markdownRetryOptions, refreshAfterImport } from './importFeedback';

import { getFileExtension } from './sidebarConstants';
import { dstuNodeToResourceListItem } from '../types';
import type { LearningHubSidebarProps } from '../types';
import { resolveImportFormatOptions, summarizeFailedMarkdownFiles } from '../dragDropRouting';
import type { SidebarT } from './sidebarConstants';

const hasNativeTauriDialog = (): boolean =>
  typeof window !== 'undefined'
  && Boolean((window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__)
  && !isWebUiShell()
  && !isAndroidMobileShell();

async function readFileAsText(file: File): Promise<string> {
  if (typeof file.text === 'function') {
    return file.text();
  }
  if (typeof FileReader !== 'undefined') {
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
      reader.onerror = () => reject(reader.error ?? new Error('Failed to read file'));
      reader.onabort = () => reject(new DOMException('Aborted', 'AbortError'));
      reader.readAsText(file);
    });
  }
  throw new Error('File text reading is not supported in this runtime');
}

export interface MarkdownResult {
  retry?: () => Promise<MarkdownResult>;
  importedNodes: DstuNode[];
  failedCount: number;
  firstError: string | null;
  failedFiles: string[];
  failedDetails?: { name: string; reason: string }[];
}

class InvalidMarkdownFile extends Error {}

type ProgressCallback = (done: number) => void;
type NoteResult = Awaited<ReturnType<typeof notesDstuAdapter.importMarkdownFile>>;

async function importMarkdownItems<T>(
  items: T[],
  nameOf: (item: T) => string,
  importOne: (item: T) => Promise<NoteResult>,
  t: SidebarT,
  onProgress?: ProgressCallback,
): Promise<MarkdownResult> {
  const limit = pLimit(3);
  let done = 0;
  const results = await Promise.all(items.map(item => limit(async () => {
    const name = nameOf(item);
    try {
      const result = await importOne(item);
      if (result.ok) return { node: result.value };
      return { failure: { name, reason: result.error.toUserMessage() } };
    } catch (error) {
      const reason = error instanceof Error ? error.message : t('finder.markdownImport.failed');
      return { failure: { name, reason }, invalid: error instanceof InvalidMarkdownFile };
    } finally {
      onProgress?.(++done);
    }
  })));
  const importedNodes = results.flatMap(entry => entry.node ? [entry.node] : []);
  const failedDetails = results.flatMap(entry => entry.failure ? [entry.failure] : []);
  const retryItems = items.filter((_, index) => results[index].failure && !results[index].invalid);
  return {
    retry: retryItems.length ? () => importMarkdownItems(retryItems, nameOf, importOne, t) : undefined,
    importedNodes,
    failedDetails,
    failedCount: failedDetails.length,
    failedFiles: failedDetails.map(item => item.name),
    firstError: failedDetails[0]?.reason ?? null,
  };
}

// dstu_create limits names to 256 UTF-8 bytes and content to 1 MiB. The notes
// importer reads the original bytes, including UTF-16/GBK and YAML metadata.
const utf8 = new TextEncoder();
function needsMarkdownParser(file: File, content: string): boolean {
  const start = content.trimStart();
  const heading = start.match(/^#[ \t]+([^\n]*)/)?.[1];
  return utf8.encode(file.name).length > 256
    || content.includes('\uFFFD')
    || /^---[ \t]*\r?\n/.test(start)
    || (heading !== undefined && (utf8.encode(heading).length > 256 || heading.trimEnd().endsWith('#')
      || /^\s*(?:\t| {4})#/.test(content)));
}

// Both dialog and drag/drop use these same hook callbacks. Tie an open
// document picker to its originating folder, including across sidebar renders.
const dialogSignals = new WeakMap<object, AbortSignal>();

/** Markdown → 笔记导入（文件路径 / 浏览器 File 对象）与结果通知 */
export function useMarkdownNoteImport({
  currentCreatableFolderId,
  t,
  onOpenApp,
}: {
  currentCreatableFolderId: string | null;
  t: SidebarT;
  onOpenApp: LearningHubSidebarProps['onOpenApp'];
}) {
  const mounted = useRef(true);
  const activeFolder = useRef(currentCreatableFolderId);
  const importMarkdownPathNotes = useCallback((
    filePaths: string[],
    folderId: string | null = currentCreatableFolderId,
    onProgress?: ProgressCallback,
  ) => importMarkdownItems(filePaths, extractDisplayFileName, async filePath => {
    if (!mounted.current) throw new DOMException('Aborted', 'AbortError');
    // The batch command materializes all paths up front. A missing file must
    // not reject its siblings, and replaying a failed batch can duplicate notes.
    return notesDstuAdapter.importMarkdownFile(filePath, extractDisplayFileName(filePath), folderId);
  }, t, onProgress), [currentCreatableFolderId, t]);

  useLayoutEffect(() => {
    mounted.current = true;
    activeFolder.current = currentCreatableFolderId;
    const controller = new AbortController();
    dialogSignals.set(importMarkdownPathNotes, controller.signal);
    return () => {
      mounted.current = false;
      controller.abort();
      dialogSignals.delete(importMarkdownPathNotes);
    };
  }, [currentCreatableFolderId, importMarkdownPathNotes]);

  const importMarkdownFileObjects = useCallback((
    files: File[],
    folderId: string | null = currentCreatableFolderId,
    onProgress?: ProgressCallback,
  ) => importMarkdownItems(files, file => file.name, async file => {
    if (!mounted.current) throw new DOMException('Aborted', 'AbortError');
    if (!['md', 'markdown'].includes(getFileExtension(file.name))) {
      throw new InvalidMarkdownFile(t('finder.markdownImport.unsupportedFormat', {
        defaultValue: 'Only Markdown (.md, .markdown) files are supported here. Use "Import files…" for other formats.',
      }));
    }
    if (file.size === 0) throw new InvalidMarkdownFile(t('finder.dragDrop.emptyFileReason'));
    if (file.size > 10 * 1024 * 1024) {
      throw new InvalidMarkdownFile(t('finder.markdownImport.tooLarge', {
        defaultValue: 'Markdown files must be smaller than 10 MB.',
      }));
    }
    const content = file.size > 1024 * 1024 ? null : await readFileAsText(file);
    if (!mounted.current) throw new DOMException('Aborted', 'AbortError');
    if (content !== null && !needsMarkdownParser(file, content)) {
      return notesDstuAdapter.importMarkdownContent(file.name, content, folderId);
    }

    const uploadId = await stageBlobUpload(file, { name: file.name });
    try {
      if (!mounted.current) throw new DOMException('Aborted', 'AbortError');
      return await notesDstuAdapter.importMarkdownFile(`dstu-staged:${uploadId}`, file.name, folderId);
    } finally {
      await abortStagedUpload(uploadId);
    }
  }, t, onProgress), [currentCreatableFolderId, t]);

  const notifyMarkdownImportResult = useCallback((
    importedCount: number,
    failedCount: number,
    failedFiles: string[],
    firstError?: string | null,
    retryOptions?: ReturnType<typeof markdownRetryOptions>,
  ) => {
    const format = resolveImportFormatOptions(t, i18n.language);
    const failedFileSummary = summarizeFailedMarkdownFiles(failedFiles, format.listSeparator);
    const failedFilesText = failedFileSummary
      ? t('finder.markdownImport.failedFiles', { names: failedFileSummary })
      : null;

    if (importedCount > 0 && failedCount === 0) {
      showGlobalNotification('success', t('finder.markdownImport.success', { count: importedCount }));
      return;
    }

    if (importedCount > 0) {
      const baseMessage = t('finder.markdownImport.partial', {
        success: importedCount,
        failed: failedCount,
      });
      showGlobalNotification(
        'warning',
        failedFilesText ? format.joinMessageWithDetail(baseMessage, failedFilesText) : baseMessage,
        undefined, retryOptions,
      );
      return;
    }

    const baseError = firstError || t('finder.markdownImport.failed');
    showGlobalNotification(
      'error',
      failedFilesText ? format.joinMessageWithDetail(baseError, failedFilesText) : baseError,
      undefined, retryOptions,
    );
  }, [t]);

  const openImportedMarkdownNote = useCallback((node: DstuNode | null) => {
    if (!node || !onOpenApp || !mounted.current || activeFolder.current !== currentCreatableFolderId) {
      return;
    }
    try {
      onOpenApp(dstuNodeToResourceListItem(node, 'note'));
    } catch {
      showGlobalNotification('warning', t('error.openResourceFailed'));
    }
  }, [currentCreatableFolderId, onOpenApp, t]);

  return { importMarkdownPathNotes, importMarkdownFileObjects, notifyMarkdownImportResult, openImportedMarkdownNote };
}

export type MarkdownNoteImport = ReturnType<typeof useMarkdownNoteImport>;

export interface ImportMarkdownNoteFromDialogContext {
  ensureCreatableView: () => boolean;
  t: SidebarT;
  importMarkdownPathNotes: MarkdownNoteImport['importMarkdownPathNotes'];
  importMarkdownFileObjects: MarkdownNoteImport['importMarkdownFileObjects'];
  isMountedRef: React.MutableRefObject<boolean>;
  handleRefresh: () => Promise<void>;
  openImportedMarkdownNote: MarkdownNoteImport['openImportedMarkdownNote'];
  notifyMarkdownImportResult: MarkdownNoteImport['notifyMarkdownImportResult'];
  openWebMarkdownInput?: (folderId: string | null) => boolean;
}

const inFlightMarkdownDialogImports = new WeakMap<object, boolean>();

/** 「导入 Markdown 为笔记…」：系统文件对话框选择 .md 后导入到 folderId */
export async function importMarkdownNoteFromDialog(
  {
    ensureCreatableView,
    t,
    importMarkdownPathNotes,
    importMarkdownFileObjects,
    isMountedRef,
    handleRefresh,
    openImportedMarkdownNote,
    notifyMarkdownImportResult,
    openWebMarkdownInput,
  }: ImportMarkdownNoteFromDialogContext,
  folderId: string | null,
): Promise<void> {
  if (!isMountedRef.current || !ensureCreatableView()) return;
  if (inFlightMarkdownDialogImports.get(isMountedRef)) return;
  inFlightMarkdownDialogImports.set(isMountedRef, true);
  const signal = dialogSignals.get(importMarkdownPathNotes);
  const isActive = () => isMountedRef.current && !signal?.aborted;

  try {
    let result: Awaited<ReturnType<MarkdownNoteImport['importMarkdownPathNotes']>>;
    if (!hasNativeTauriDialog()) {
      if (openWebMarkdownInput?.(folderId)) {
        return;
      }
      // Some document providers report Markdown as application/octet-stream.
      const files = signal
        ? await pickWebViewFiles(true, undefined, { signal })
        : await pickWebViewFiles(true);
      if (!isActive() || files.length === 0) return;
      result = await importMarkdownFileObjects(files, folderId);
    } else {
      const selected = await dialogOpen({
        multiple: true,
        filters: [{
          name: t('finder.markdownImport.filterName'),
          extensions: ['md', 'markdown'],
        }],
        title: t('finder.markdownImport.selectFiles'),
      });
      if (!isActive() || !selected || (Array.isArray(selected) && selected.length === 0)) return;
      result = await importMarkdownPathNotes(Array.isArray(selected) ? selected : [selected], folderId);
    }
    const { importedNodes, failedCount, firstError, failedFiles } = result;

    if (!isActive()) return;
    notifyMarkdownImportResult(
      importedNodes.length, failedCount, failedFiles, firstError,
      markdownRetryOptions(result.retry, { t, isMountedRef, handleRefresh }),
    );
    if (importedNodes.length > 0) {
      await refreshAfterImport({ t, isMountedRef, handleRefresh });
      if (isActive()) openImportedMarkdownNote(importedNodes[0] ?? null);
    }
  } catch (error) {
    if (!isActive() || (error instanceof Error && error.name === 'AbortError')) return;
    showGlobalNotification('error', error instanceof Error ? error.message : t('finder.markdownImport.failed'));
  } finally {
    inFlightMarkdownDialogImports.delete(isMountedRef);
  }
}
