import { acceptBrowserDrop } from '@/shared/browserFileDrop';
import { useState, useEffect, useCallback, useRef } from 'react';
import { addTypedEventListener } from '@/events';
import { guardedListen } from '../utils/guardedListen';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { showGlobalNotification } from '../components/UnifiedNotification';
import {
  ATTACHMENT_IMAGE_EXTENSIONS,
  ATTACHMENT_ALLOWED_EXTENSIONS,
  getAttachmentSizeLimitForFile,
} from '@/features/chat/core/constants';
import i18n from '@/i18n';

const EXTENSION_TO_MIME: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  bmp: 'image/bmp', webp: 'image/webp', svg: 'image/svg+xml',
  heic: 'image/heic', heif: 'image/heif',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.sheet',
  xls: 'application/vnd.ms-excel',
  xlsb: 'application/vnd.ms-excel.sheet.binary.macroEnabled.12',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain', md: 'text/markdown', csv: 'text/csv',
  json: 'application/json', xml: 'application/xml',
  html: 'text/html', htm: 'text/html',
  epub: 'application/epub+zip', rtf: 'application/rtf',
  zip: 'application/zip', rar: 'application/vnd.rar', '7z': 'application/x-7z-compressed',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg',
  m4a: 'audio/mp4', m4b: 'audio/mp4', flac: 'audio/flac', aac: 'audio/aac',
  opus: 'audio/opus', wma: 'audio/x-ms-wma', aiff: 'audio/aiff', aif: 'audio/aiff',
  caf: 'audio/x-caf', weba: 'audio/webm',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  mkv: 'video/x-matroska', avi: 'video/x-msvideo', wmv: 'video/x-ms-wmv',
  flv: 'video/x-flv', '3gp': 'video/3gpp',
};

const LIBRARY_MEDIA_EXTENSIONS = new Set([
  'mp3', 'wav', 'ogg', 'oga', 'm4a', 'm4b', 'flac', 'aac', 'opus', 'wma', 'aiff', 'aif', 'caf', 'weba',
  'mp4', 'm4v', 'mov', 'mkv', 'webm', 'avi', 'wmv', 'flv', '3gp',
]);

export const LIBRARY_MEDIA_MAX_BYTES = 4 * 1024 * 1024 * 1024;
const ENTRY_KIND_CACHE_TTL_MS = 10_000;

export interface DroppedNativeEntry {
  path: string;
  kind: 'file' | 'directory';
}

export type DroppedLibraryImportItem =
  | { source: 'native-directory'; path: string; name: string }
  | { source: 'native-media'; path: string; name: string; mimeType: string; size: number }
  | { source: 'web-directory'; dirName: string; files: Array<{ file: File; relativePath: string }> }
  | { source: 'web-media'; file: File; name: string; mimeType: string; size: number };

const recentDroppedEntryKinds = new Map<string, { kind: 'file' | 'directory'; ts: number }>();

export function recordDroppedEntryKinds(entries?: readonly DroppedNativeEntry[] | null): void {
  if (!Array.isArray(entries) || entries.length === 0) return;
  const now = Date.now();
  for (const [key, value] of recentDroppedEntryKinds) {
    if (now - value.ts > ENTRY_KIND_CACHE_TTL_MS) {
      recentDroppedEntryKinds.delete(key);
    }
  }
  for (const entry of entries) {
    if (!entry || typeof entry.path !== 'string') continue;
    if (entry.kind === 'file' || entry.kind === 'directory') {
      recentDroppedEntryKinds.set(entry.path, { kind: entry.kind, ts: now });
    }
  }
}

export function lookupDroppedPathKind(targetPath: string): 'file' | 'directory' | undefined {
  const cached = recentDroppedEntryKinds.get(targetPath);
  if (!cached) return undefined;
  if (Date.now() - cached.ts > ENTRY_KIND_CACHE_TTL_MS) {
    recentDroppedEntryKinds.delete(targetPath);
    return undefined;
  }
  return cached.kind;
}

/** 按文件名扩展名推断 MIME（未知扩展名返回 undefined） */
export function mimeTypeFromFileName(name: string | null | undefined): string | undefined {
  const match = /\.([a-z0-9]+)$/i.exec(name ?? '');
  return match ? EXTENSION_TO_MIME[match[1].toLowerCase()] : undefined;
}

function isSupportedLibraryMediaFile(fileName: string, mimeType?: string): boolean {
  const ext = fileName.split('.').pop()?.toLowerCase() ?? '';
  if (LIBRARY_MEDIA_EXTENSIONS.has(ext)) return true;
  const normalized = (mimeType ?? '').trim().toLowerCase();
  return normalized.startsWith('audio/') || normalized.startsWith('video/');
}

let _globalDragHandlersInstalled = false;
export function ensureGlobalDragHandlers() {
  if (_globalDragHandlersInstalled) return;
  _globalDragHandlersInstalled = true;
  addTypedEventListener(
    'dragover',
    (_, rawEvent) => {
      const e = rawEvent as unknown as DragEvent;
      if (e.dataTransfer?.types?.includes('Files')) {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }
    },
    undefined,
    'document',
  );
  addTypedEventListener(
    'drop',
    (_, rawEvent) => {
      const e = rawEvent as unknown as DragEvent;
      if (e.dataTransfer?.types?.includes('Files')) {
        e.preventDefault();
      }
    },
    undefined,
    'document',
  );
}

let _lastNativeDropTs = 0;
let _lastWebDropTs = 0;
export function markNativeDrop() {
  _lastNativeDropTs = Date.now();
}
export function isNativeDropRecent() {
  return Date.now() - _lastNativeDropTs < 500;
}
function markWebDrop() {
  _lastWebDropTs = Date.now();
}
function isWebDropRecent() {
  return Date.now() - _lastWebDropTs < 500;
}

function hasFileDragPayload(dataTransfer?: Pick<DataTransfer, 'types' | 'files'> | null): boolean {
  if (!dataTransfer) return false;
  if (Array.from(dataTransfer.types ?? []).includes('Files')) return true;
  return Array.from(dataTransfer.files ?? []).length > 0;
}

interface WebkitFileSystemEntryLike {
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly name: string;
}

interface WebkitFileEntryLike extends WebkitFileSystemEntryLike {
  readonly isFile: true;
  file(success: (file: File) => void, error?: (err: unknown) => void): void;
}

interface WebkitDirectoryReaderLike {
  readEntries(success: (entries: WebkitFileSystemEntryLike[]) => void, error?: (err: unknown) => void): void;
}

interface WebkitDirectoryEntryLike extends WebkitFileSystemEntryLike {
  readonly isDirectory: true;
  createReader(): WebkitDirectoryReaderLike;
}

async function readAllDirectoryEntries(reader: WebkitDirectoryReaderLike): Promise<WebkitFileSystemEntryLike[]> {
  const all: WebkitFileSystemEntryLike[] = [];
  for (;;) {
    const batch = await new Promise<WebkitFileSystemEntryLike[]>((resolve, reject) => {
      reader.readEntries(resolve, reject);
    });
    if (!batch || batch.length === 0) break;
    all.push(...batch);
  }
  return all;
}

async function collectWebkitDirectoryFiles(
  dirEntry: WebkitDirectoryEntryLike,
  relativePrefix = '',
): Promise<Array<{ file: File; relativePath: string }>> {
  const collected: Array<{ file: File; relativePath: string }> = [];
  const children = await readAllDirectoryEntries(dirEntry.createReader());
  for (const child of children) {
    const relPath = relativePrefix ? `${relativePrefix}/${child.name}` : child.name;
    if (child.isDirectory) {
      const nested = await collectWebkitDirectoryFiles(child as WebkitDirectoryEntryLike, relPath);
      collected.push(...nested);
    } else if (child.isFile) {
      const file = await new Promise<File>((resolve, reject) => {
        (child as WebkitFileEntryLike).file(resolve, reject);
      });
      collected.push({ file, relativePath: relPath });
    }
  }
  return collected;
}

const emitDebugEvent = (
  zoneId: string,
  stage: string,
  level: 'debug' | 'info' | 'warning' | 'error',
  message: string,
  details?: Record<string, unknown>,
) => {
  try {
    const event = new CustomEvent('unified-drag-drop-debug', {
      detail: {
        zoneId,
        stage,
        level,
        message,
        details,
      },
    });
    window.dispatchEvent(event);
  } catch (e: unknown) {
    console.warn('[useTauriDragAndDrop] Debug event emit failed:', e);
  }
};

export interface DroppedPathFile {
  path: string;
  name: string;
  mimeType: string;
  size: number;
}

interface UseTauriDragAndDropProps {
  dropZoneRef: React.RefObject<HTMLElement>;
  onDropFiles: (files: File[]) => void;
  canReuseDroppedPath?: (file: DroppedPathFile) => boolean;
  onDropPaths?: (files: DroppedPathFile[]) => void;
  /**
   * Optional library-import handler for dropped directories and >200 MiB (<= 4 GiB) supported media.
   * Partitioned BEFORE count slicing, extension checks, File buffer reads, and name+size deduplication.
   */
  onDropLibraryImports?: (items: DroppedLibraryImportItem[]) => void | Promise<void>;
  isEnabled?: boolean;
  ignorePointerEventsNoneAncestors?: boolean;
  debugZoneId?: string;
  maxFiles?: number;
  maxFileSize?: number;
  feedbackOnly?: boolean;
  /** Changing sessions invalidates in-flight browser drops, even if React reuses this view. */
  sessionId?: string;
  feedbackExtensions?: string[];
}

export const useTauriDragAndDrop = ({
  dropZoneRef,
  onDropFiles,
  canReuseDroppedPath,
  onDropPaths,
  onDropLibraryImports,
  isEnabled = true,
  ignorePointerEventsNoneAncestors = false,
  debugZoneId,
  maxFiles,
  maxFileSize,
  feedbackOnly = false,
  sessionId,
  feedbackExtensions,
}: UseTauriDragAndDropProps) => {
  const [isDragging, setIsDragging] = useState(false);

  const matchesFeedbackExtensions = useCallback(
    (paths?: string[], entries?: readonly DroppedNativeEntry[]): boolean => {
      if (!feedbackExtensions || feedbackExtensions.length === 0) return true;
      if (!paths?.length) return false;
      const entryMap = new Map<string, 'file' | 'directory'>();
      entries?.forEach((entry) => {
        if (entry?.path) entryMap.set(entry.path, entry.kind);
      });
      return paths.some((p) => {
        if ((entryMap.get(p) ?? lookupDroppedPathKind(p)) === 'directory') return true;
        const ext = p.split('.').pop()?.toLowerCase();
        return Boolean(ext && feedbackExtensions.includes(ext));
      });
    },
    [feedbackExtensions],
  );

  const onDropFilesRef = useRef(onDropFiles);
  const canReuseDroppedPathRef = useRef(canReuseDroppedPath);
  const onDropPathsRef = useRef(onDropPaths);
  const onDropLibraryImportsRef = useRef(onDropLibraryImports);
  const zoneId = debugZoneId || 'chat-input-legacy';

  useEffect(() => {
    onDropFilesRef.current = onDropFiles;
  }, [onDropFiles]);
  useEffect(() => {
    canReuseDroppedPathRef.current = canReuseDroppedPath;
  }, [canReuseDroppedPath]);
  useEffect(() => {
    onDropPathsRef.current = onDropPaths;
  }, [onDropPaths]);
  useEffect(() => {
    onDropLibraryImportsRef.current = onDropLibraryImports;
  }, [onDropLibraryImports]);

  const isDropZoneVisible = useCallback(() => {
    if (!dropZoneRef.current) return false;
    const el = dropZoneRef.current;
    if (el.offsetWidth === 0 || el.offsetHeight === 0) return false;

    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    if (!ignorePointerEventsNoneAncestors && style.pointerEvents === 'none') return false;

    let current: HTMLElement | null = el;
    while (current) {
      const computedStyle = window.getComputedStyle(current);
      const opacity = parseFloat(computedStyle.opacity);
      if (opacity === 0) return false;
      const zIndexValue = parseInt(computedStyle.zIndex, 10);
      if (!isNaN(zIndexValue) && zIndexValue < 0) return false;
      current = current.parentElement;
    }

    return true;
  }, [dropZoneRef, ignorePointerEventsNoneAncestors]);

  const processFilePaths = useCallback(
    async (paths: string[], explicitEntries?: readonly DroppedNativeEntry[]) => {
      const startTime = performance.now();

      try {
        recordDroppedEntryKinds(explicitEntries);
        emitDebugEvent(zoneId, 'drop_received', 'info', `接收到 ${paths.length} 个文件路径`, {
          filePaths: paths,
          maxFiles: maxFiles || '无限制',
          maxFileSize: maxFileSize ? `${(maxFileSize / (1024 * 1024)).toFixed(1)}MB` : '无限制',
        });

        const { invoke } = await import('@tauri-apps/api/core');
        const precheckedSizes = new Map<string, number>();
        let directAttachmentPaths = paths;

        if (onDropLibraryImportsRef.current) {
          const explicitKindMap = new Map<string, 'file' | 'directory'>();
          explicitEntries?.forEach((entry) => {
            if (entry?.path) explicitKindMap.set(entry.path, entry.kind);
          });

          const libraryImports: DroppedLibraryImportItem[] = [];
          const remaining: string[] = [];

          for (const itemPath of paths) {
            const knownKind = explicitKindMap.get(itemPath) ?? lookupDroppedPathKind(itemPath);
            if (knownKind === 'directory') {
              const dirName = itemPath.split(/[/\\]/).filter(Boolean).pop() || 'Folder';
              libraryImports.push({
                source: 'native-directory',
                path: itemPath,
                name: dirName,
              });
              continue;
            }

            const fileName = itemPath.split(/[/\\]/).pop() || 'file';
            const ext = fileName.includes('.') ? (fileName.split('.').pop()?.toLowerCase() ?? '') : '';
            const mimeType = EXTENSION_TO_MIME[ext] || 'application/octet-stream';

            if (maxFileSize && isSupportedLibraryMediaFile(fileName, mimeType)) {
              try {
                const size = await invoke<number>('get_file_size', { path: itemPath });
                precheckedSizes.set(itemPath, size);
                if (size > maxFileSize && size <= LIBRARY_MEDIA_MAX_BYTES) {
                  libraryImports.push({
                    source: 'native-media',
                    path: itemPath,
                    name: fileName,
                    mimeType,
                    size,
                  });
                  continue;
                }
              } catch {
                // Defer error handling to the attachment loop below.
              }
            }

            remaining.push(itemPath);
          }

          if (libraryImports.length > 0) {
            emitDebugEvent(zoneId, 'callback_invoked', 'info', `路由 ${libraryImports.length} 项到资料库流式导入`, {
              count: libraryImports.length,
            });
            void onDropLibraryImportsRef.current(libraryImports);
          }

          directAttachmentPaths = remaining;
          if (directAttachmentPaths.length === 0) {
            return;
          }
        }

        const acceptedFiles: File[] = [];
        const acceptedPaths: DroppedPathFile[] = [];
        const rejectedFiles: string[] = [];
        let oversizeCount = 0;
        let overLimitCount = 0;

        const pathsToProcess =
          maxFiles && directAttachmentPaths.length > maxFiles
            ? ((overLimitCount = directAttachmentPaths.length - maxFiles), directAttachmentPaths.slice(0, maxFiles))
            : directAttachmentPaths;

        if (overLimitCount > 0) {
          emitDebugEvent(zoneId, 'validation_failed', 'warning', `文件数量超限: ${directAttachmentPaths.length} > ${maxFiles}`, {
            totalFiles: directAttachmentPaths.length,
            maxFiles,
            rejectedCount: overLimitCount,
          });
          showGlobalNotification(
            'warning',
            i18n.t('drag_drop:errors.file_count_exceeded', {
              max: maxFiles,
              defaultValue: 'File count exceeds limit. Only processing the first {{max}} files.',
            }),
          );
        }

        const supportedTypesText = ATTACHMENT_ALLOWED_EXTENSIONS.join('/');
        emitDebugEvent(zoneId, 'validation_start', 'debug', `开始验证 ${pathsToProcess.length} 个文件`, {
          supportedTypes: supportedTypesText,
        });

        const imageRegex = new RegExp(`\\.(${ATTACHMENT_IMAGE_EXTENSIONS.join('|')})$`, 'i');
        const allowedRegex = new RegExp(`\\.(${ATTACHMENT_ALLOWED_EXTENSIONS.join('|')})$`, 'i');

        for (const path of pathsToProcess) {
          const fileName = path.split(/[/\\]/).pop() || 'file';
          const isImage = imageRegex.test(path);
          const isAllowed = allowedRegex.test(path);

          if (!isAllowed) {
            rejectedFiles.push(`${fileName}: ${i18n.t('drag_drop:errors.unsupported_type')}`);
            emitDebugEvent(zoneId, 'validation_failed', 'warning', `文件类型不支持: ${fileName}`, {
              fileName,
              path,
            });
            continue;
          }

          try {
            const ext = fileName.split('.').pop()?.toLowerCase() || '';
            const mimeType = EXTENSION_TO_MIME[ext] || 'application/octet-stream';
            let finalFileName = fileName;
            if (!finalFileName.includes('.')) {
              const fallbackExt = isImage ? 'jpg' : 'bin';
              finalFileName = `${finalFileName}.${fallbackExt}`;
            }

            let fileSize = precheckedSizes.get(path);
            if (fileSize === undefined && (maxFileSize || onDropPathsRef.current)) {
              fileSize = await invoke<number>('get_file_size', { path });
            }
            if (maxFileSize && fileSize !== undefined) {
              const effectiveMaxSize = getAttachmentSizeLimitForFile(fileName, maxFileSize);
              if (fileSize > effectiveMaxSize) {
                oversizeCount++;
                const sizeMB = (effectiveMaxSize / (1024 * 1024)).toFixed(1);
                rejectedFiles.push(`${fileName}: ${i18n.t('drag_drop:errors.file_too_large', { size: sizeMB })}`);
                emitDebugEvent(zoneId, 'validation_failed', 'warning', `文件过大: ${fileName}`, {
                  fileName,
                  fileSize: `${(fileSize / (1024 * 1024)).toFixed(2)}MB`,
                  maxSize: `${sizeMB}MB`,
                });
                continue;
              }
            }

            if (onDropPathsRef.current && fileSize !== undefined) {
              const candidate: DroppedPathFile = {
                path,
                name: finalFileName,
                mimeType,
                size: fileSize,
              };
              if (!canReuseDroppedPathRef.current || canReuseDroppedPathRef.current(candidate)) {
                acceptedPaths.push(candidate);
                emitDebugEvent(zoneId, 'file_converted', 'debug', `复用暂存路径: ${finalFileName}`, {
                  fileName: finalFileName,
                  fileSize: `${(fileSize / (1024 * 1024)).toFixed(2)}MB`,
                  mimeType,
                });
                continue;
              }
            }

            const rawBytes = await invoke<ArrayBuffer>('read_file_bytes', { path });
            const bytes = new Uint8Array(rawBytes);

            const file = new File([bytes], finalFileName, {
              type: mimeType,
              lastModified: Date.now(),
            });

            acceptedFiles.push(file);
            emitDebugEvent(zoneId, 'file_converted', 'debug', `文件转换成功: ${finalFileName}`, {
              fileName: finalFileName,
              fileSize: `${(bytes.length / (1024 * 1024)).toFixed(2)}MB`,
              mimeType: file.type,
            });
          } catch (error: unknown) {
            console.error('[useTauriDragAndDrop] 处理拖拽文件失败:', path, error);
            rejectedFiles.push(`${fileName}: ${String(error)}`);
            emitDebugEvent(zoneId, 'file_processing', 'error', `文件处理失败: ${fileName}`, {
              fileName,
              error: String(error),
            });
          }
        }

        if (rejectedFiles.length > 0) {
          emitDebugEvent(zoneId, 'validation_failed', 'warning', `${rejectedFiles.length} 个文件被拒绝`, {
            rejectedCount: rejectedFiles.length,
            rejectedFiles: rejectedFiles.slice(0, 5),
          });
        }

        let uniquePaths: DroppedPathFile[] = [];
        if (acceptedPaths.length > 0 && onDropPathsRef.current) {
          const uniqPathMap = new Map<string, DroppedPathFile>();
          for (const p of acceptedPaths) {
            const k = `${p.name}_${p.size}_${p.mimeType}`;
            if (!uniqPathMap.has(k)) uniqPathMap.set(k, p);
          }
          uniquePaths = Array.from(uniqPathMap.values());
          onDropPathsRef.current(uniquePaths);
        }

        if (acceptedFiles.length > 0) {
          const keyOf = (f: File) => `${f.name}_${f.size}_${f.type}`;
          const uniqMap = new Map<string, File>();
          for (const f of acceptedFiles) {
            const k = keyOf(f);
            if (!uniqMap.has(k)) uniqMap.set(k, f);
          }

          const uniqueFiles = Array.from(uniqMap.values());
          const duplicateCount = acceptedFiles.length - uniqueFiles.length;

          if (duplicateCount > 0) {
            emitDebugEvent(zoneId, 'validation_start', 'debug', `去重：移除 ${duplicateCount} 个重复文件`, {
              totalFiles: acceptedFiles.length,
              uniqueFiles: uniqueFiles.length,
              duplicateCount,
            });
          }

          emitDebugEvent(zoneId, 'callback_invoked', 'debug', `调用 onDropFiles (${uniqueFiles.length} 个文件)`, {
            fileNames: uniqueFiles.map((f) => f.name),
          });

          onDropFilesRef.current(uniqueFiles);

          emitDebugEvent(zoneId, 'complete', 'info', `文件处理完成: ${uniqueFiles.length + uniquePaths.length} 个成功, ${rejectedFiles.length} 个失败`, {
            successCount: uniqueFiles.length + uniquePaths.length,
            rejectedCount: rejectedFiles.length,
            oversizeCount,
            overLimitCount,
            processingTime: `${(performance.now() - startTime).toFixed(2)}ms`,
          });
        } else if (uniquePaths.length > 0) {
          emitDebugEvent(zoneId, 'complete', 'info', `文件处理完成: ${uniquePaths.length} 个成功, ${rejectedFiles.length} 个失败`, {
            successCount: uniquePaths.length,
            rejectedCount: rejectedFiles.length,
            oversizeCount,
            overLimitCount,
            processingTime: `${(performance.now() - startTime).toFixed(2)}ms`,
          });
        } else if (rejectedFiles.length > 0) {
          showGlobalNotification(
            'error',
            i18n.t('drag_drop:errors.all_files_failed', {
              reason: rejectedFiles[0],
            }),
          );
          emitDebugEvent(zoneId, 'complete', 'error', `所有文件处理失败: ${rejectedFiles.length} 个`, {
            rejectedFiles: rejectedFiles.slice(0, 5),
            processingTime: `${(performance.now() - startTime).toFixed(2)}ms`,
          });
        } else {
          emitDebugEvent(zoneId, 'complete', 'warning', '没有可处理的文件', {
            processingTime: `${(performance.now() - startTime).toFixed(2)}ms`,
          });
        }
      } catch (fatalError: unknown) {
        console.error('[useTauriDragAndDrop] processFilePaths fatal error:', fatalError);
        showGlobalNotification(
          'error',
          i18n.t('drag_drop:errors.all_files_failed', {
            reason: String(fatalError),
          }),
        );
        emitDebugEvent(zoneId, 'callback_error', 'error', `processFilePaths 致命错误: ${String(fatalError)}`, {
          error: String(fatalError),
          processingTime: `${(performance.now() - startTime).toFixed(2)}ms`,
        });
      }
    },
    [zoneId, maxFiles, maxFileSize],
  );

  useEffect(() => {
    if (!isEnabled) {
      return;
    }

    ensureGlobalDragHandlers();

    let unlisten: (() => void) | undefined;
    let unlisteners: Array<() => void> = [];
    let disposed = false;
    const registerUnlisten = (fn: () => void) => {
      if (disposed) {
        fn();
        return;
      }
      unlisteners.push(fn);
    };
    const target = () => !disposed && !feedbackOnly && isDropZoneVisible();
    registerUnlisten(addTypedEventListener<Set<typeof target>>('ds:web-drop-targets', (targets) => {
      if (target()) targets.add(target);
    }));

    const setupPassiveMetadataListeners = async () => {
      try {
        registerUnlisten(
          await guardedListen<{ entries?: DroppedNativeEntry[] }>('tauri://drag-enter', (event) => {
            recordDroppedEntryKinds(event.payload?.entries);
          }),
        );
        registerUnlisten(
          await guardedListen<{ entries?: DroppedNativeEntry[] }>('tauri://drag-drop', (event) => {
            recordDroppedEntryKinds(event.payload?.entries);
          }),
        );
      } catch {
        // Optional metadata listeners; webview.onDragDropEvent remains authoritative.
      }
    };

    const setupListeners = async () => {
      void setupPassiveMetadataListeners();
      try {
        const webview = getCurrentWebview();
        const nextUnlisten = await webview.onDragDropEvent((event) => {
          const payloadWithEntries = event.payload as typeof event.payload & {
            entries?: DroppedNativeEntry[];
          };
          if (payloadWithEntries.entries) {
            recordDroppedEntryKinds(payloadWithEntries.entries);
          }
          if (!isEnabled || !isDropZoneVisible()) return;

          const paths = 'paths' in event.payload ? event.payload.paths : undefined;

          switch (event.payload.type) {
            case 'enter':
              if (!paths?.length) {
                return;
              }
              if (feedbackExtensions && !matchesFeedbackExtensions(paths, payloadWithEntries.entries)) {
                return;
              }
              setIsDragging(true);
              emitDebugEvent(zoneId, 'drag_enter', 'debug', '拖拽进入区域', {
                enabled: isEnabled,
              });
              break;
            case 'leave':
              setIsDragging(false);
              emitDebugEvent(zoneId, 'drag_leave', 'debug', '拖拽离开区域', {
                enabled: isEnabled,
              });
              break;
            case 'drop':
              setIsDragging(false);
              markNativeDrop();
              if (isWebDropRecent()) {
                return;
              }
              if (feedbackOnly) {
                emitDebugEvent(zoneId, 'drop_received', 'debug', 'feedbackOnly 模式，跳过文件处理', {});
                return;
              }
              if (paths?.length && acceptBrowserDrop(target)) {
                void processFilePaths(paths, payloadWithEntries.entries);
              }
              break;
          }
        });
        if (disposed) {
          nextUnlisten();
          return;
        }
        unlisten = nextUnlisten;
        emitDebugEvent(zoneId, 'drag_enter', 'debug', '已注册 Tauri v2 拖拽监听器', {
          api: 'getCurrentWebview().onDragDropEvent',
        });
      } catch (e: unknown) {
        emitDebugEvent(zoneId, 'drag_enter', 'debug', 'Tauri v2 API 不可用，使用兼容模式', {
          error: String(e),
        });
        try {
          registerUnlisten(
            await guardedListen('tauri://drag-enter', () => {
              if (!isEnabled || !isDropZoneVisible()) return;
              setIsDragging(true);
              emitDebugEvent(zoneId, 'drag_enter', 'debug', '拖拽进入区域 (兼容模式)', {
                enabled: isEnabled,
              });
            }),
          );
          registerUnlisten(
            await guardedListen('tauri://drag-leave', () => {
              if (!isEnabled || !isDropZoneVisible()) return;
              setIsDragging(false);
              emitDebugEvent(zoneId, 'drag_leave', 'debug', '拖拽离开区域 (兼容模式)', {
                enabled: isEnabled,
              });
            }),
          );
          registerUnlisten(
            await guardedListen<{ paths?: string[]; entries?: DroppedNativeEntry[] }>('tauri://drag-drop', (event) => {
              if (!isEnabled || !isDropZoneVisible()) return;
              const paths = event.payload?.paths;
              setIsDragging(false);
              markNativeDrop();
              if (isWebDropRecent() || feedbackOnly) return;
              if (paths?.length && acceptBrowserDrop(target)) void processFilePaths(paths, event.payload?.entries);
            }),
          );
          registerUnlisten(
            await guardedListen('tauri://file-drop-hover', () => {
              if (!isEnabled || !isDropZoneVisible()) return;
              setIsDragging(true);
              emitDebugEvent(zoneId, 'drag_enter', 'debug', '拖拽进入区域 (file-drop-hover)', {
                enabled: isEnabled,
              });
            }),
          );
          registerUnlisten(
            await guardedListen('tauri://file-drop-cancelled', () => {
              if (!isEnabled || !isDropZoneVisible()) return;
              setIsDragging(false);
              emitDebugEvent(zoneId, 'drag_leave', 'debug', '拖拽离开区域 (file-drop-cancelled)', {
                enabled: isEnabled,
              });
            }),
          );
          registerUnlisten(
            await guardedListen<string[] | { paths?: string[] }>('tauri://file-drop', (event) => {
              if (!isEnabled || !isDropZoneVisible()) return;
              const paths = Array.isArray(event?.payload) ? event.payload : event?.payload?.paths;
              setIsDragging(false);
              markNativeDrop();
              if (isWebDropRecent() || feedbackOnly) return;
              if (paths?.length) {
                void processFilePaths(paths);
              }
            }),
          );
          emitDebugEvent(zoneId, 'drag_enter', 'debug', '已注册兼容模式拖拽监听器', {
            api: 'tauri://drag-* + tauri://file-drop*',
          });
        } catch (error: unknown) {
          emitDebugEvent(zoneId, 'callback_error', 'error', 'Tauri 拖拽监听器注册失败', {
            error: String(error),
          });
        }
      }
    };

    void setupListeners();

    return () => {
      disposed = true;
      unlisten?.();
      unlisteners.forEach((fn) => fn());
      unlisteners = [];
    };
  }, [isEnabled, processFilePaths, isDropZoneVisible, zoneId, sessionId, feedbackOnly, feedbackExtensions, matchesFeedbackExtensions]);

  const handleWebDrop = useCallback(
    async (dataTransfer: DataTransfer) => {
      const libraryHandler = onDropLibraryImportsRef.current;
      const libraryImports: DroppedLibraryImportItem[] = [];
      let candidateFiles: File[] = [];

      const rawItems = Array.from(dataTransfer.items ?? []);
      const webkitEntries = libraryHandler
        ? rawItems
            .map((item) => {
              const withWebkit = item as unknown as {
                webkitGetAsEntry?: () => WebkitFileSystemEntryLike | null;
              };
              return typeof withWebkit.webkitGetAsEntry === 'function' ? withWebkit.webkitGetAsEntry() : null;
            })
            .filter((entry): entry is WebkitFileSystemEntryLike => entry !== null)
        : [];

      if (libraryHandler && webkitEntries.some((entry) => entry.isDirectory)) {
        for (const entry of webkitEntries) {
          if (entry.isDirectory) {
            const nestedFiles = await collectWebkitDirectoryFiles(entry as WebkitDirectoryEntryLike);
            libraryImports.push({
              source: 'web-directory',
              dirName: entry.name || 'Imported Folder',
              files: nestedFiles,
            });
          } else if (entry.isFile) {
            const file = await new Promise<File>((resolve, reject) => {
              (entry as WebkitFileEntryLike).file(resolve, reject);
            });
            candidateFiles.push(file);
          }
        }
      } else {
        candidateFiles = Array.from(dataTransfer.files);
      }

      if (libraryHandler && maxFileSize) {
        const directFiles: File[] = [];
        for (const file of candidateFiles) {
          const mimeType = file.type || mimeTypeFromFileName(file.name) || 'application/octet-stream';
          if (
            isSupportedLibraryMediaFile(file.name, mimeType)
            && file.size > maxFileSize
            && file.size <= LIBRARY_MEDIA_MAX_BYTES
          ) {
            libraryImports.push({
              source: 'web-media',
              file,
              name: file.name,
              mimeType,
              size: file.size,
            });
          } else {
            directFiles.push(file);
          }
        }
        candidateFiles = directFiles;
      }

      if (libraryImports.length > 0 && libraryHandler) {
        void libraryHandler(libraryImports);
      }

      if (candidateFiles.length === 0) {
        return;
      }

      emitDebugEvent(zoneId, 'drop_received', 'info', `接收到 ${candidateFiles.length} 个文件 (Web fallback)`, {
        fileCount: candidateFiles.length,
        fileNames: candidateFiles.map((f) => f.name),
      });

      const allowedRegex = new RegExp(`\\.(${ATTACHMENT_ALLOWED_EXTENSIONS.join('|')})$`, 'i');
      const files = candidateFiles.filter(
        (f) =>
          ATTACHMENT_ALLOWED_EXTENSIONS.some((ext) => f.name.toLowerCase().endsWith(`.${ext}`))
          || allowedRegex.test(f.name),
      );

      const rejectedCount = candidateFiles.length - files.length;
      if (rejectedCount > 0) {
        emitDebugEvent(zoneId, 'validation_failed', 'warning', `${rejectedCount} 个文件类型不支持 (Web fallback)`, {
          rejectedCount,
        });
      }

      if (files.length > 0) {
        emitDebugEvent(zoneId, 'callback_invoked', 'debug', `调用 onDropFiles (${files.length} 个文件, Web fallback)`, {
          fileNames: files.map((f) => f.name),
        });
        onDropFilesRef.current(files);
        emitDebugEvent(zoneId, 'complete', 'info', `文件处理完成 (Web fallback): ${files.length} 个`, {
          successCount: files.length,
        });
      } else if (candidateFiles.length > 0) {
        showGlobalNotification('warning', i18n.t('drag_drop:errors.unsupported_type'));
      }
    },
    [zoneId, maxFileSize],
  );

  const dropZoneProps = {
    onDragEnter: (e: React.DragEvent) => {
      if (!hasFileDragPayload(e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
      if (isEnabled) {
        setIsDragging(true);
        emitDebugEvent(zoneId, 'drag_enter', 'debug', '拖拽进入区域 (Web API)', {
          enabled: isEnabled,
        });
      }
    },
    onDragLeave: (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (!e.currentTarget.contains(e.relatedTarget as Node)) {
        setIsDragging(false);
        emitDebugEvent(zoneId, 'drag_leave', 'debug', '拖拽离开区域 (Web API)', {
          enabled: isEnabled,
        });
      }
    },
    onDragOver: (e: React.DragEvent) => {
      if (!hasFileDragPayload(e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
      if (isEnabled) e.dataTransfer.dropEffect = 'copy';
    },
    onDrop: (e: React.DragEvent) => {
      if (!hasFileDragPayload(e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
      setIsDragging(false);
      if (isNativeDropRecent()) {
        emitDebugEvent(zoneId, 'drop_received', 'debug', '原生 drop 已处理，跳过 Web 后备', {});
        return;
      }
      if (isEnabled && !feedbackOnly) {
        markWebDrop();
        void handleWebDrop(e.dataTransfer);
      }
    },
  };

  return { isDragging, dropZoneProps };
};
