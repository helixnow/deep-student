import React, { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { addTypedEventListener } from '@/events';
import { getErrorMessage } from '../../utils/errorUtils';
import { showGlobalNotification } from '../UnifiedNotification';
import {
  useNativeDropEvents,
  readBrowserDrop,
  recordDroppedEntryKinds,
  lookupDroppedPathKind,
  type DroppedNativeEntry,
} from '../../hooks/useTauriDragAndDrop';
import { ATTACHMENT_CODE_TEXT_EXTENSIONS, getAttachmentSizeLimitForFile } from '@/features/chat/core/constants';

const EXTENSION_TO_MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  bmp: 'image/bmp',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  xlsb: 'application/vnd.ms-excel.sheet.binary.macroEnabled.12',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  xml: 'application/xml',
  html: 'text/html',
  htm: 'text/html',
  epub: 'application/epub+zip',
  rtf: 'application/rtf',
  zip: 'application/zip',
  tar: 'application/x-tar',
  gz: 'application/gzip',
  rar: 'application/x-rar-compressed',
  '7z': 'application/x-7z-compressed',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  flac: 'audio/flac',
  aac: 'audio/aac',
  wma: 'audio/x-ms-wma',
  opus: 'audio/opus',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  avi: 'video/x-msvideo',
  mkv: 'video/x-matroska',
  m4v: 'video/x-m4v',
  wmv: 'video/x-ms-wmv',
  flv: 'video/x-flv',
};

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
    console.warn('[UnifiedDragDropZone] Debug event emit failed:', e);
  }
};

export interface FileTypeDefinition {
  extensions: string[];
  mimeTypes: string[];
  description: string;
}

export const FILE_TYPES: Record<string, FileTypeDefinition> = {
  IMAGE: {
    extensions: ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'svg', 'heic', 'heif'],
    mimeTypes: [
      'image/jpeg',
      'image/png',
      'image/gif',
      'image/bmp',
      'image/webp',
      'image/svg+xml',
      'image/heic',
      'image/heif',
    ],
    description: 'Image',
  },
  DOCUMENT: {
    extensions: [
      'pdf', 'docx', 'txt', 'md', 'csv', 'json', 'xml', 'html', 'htm', 'xlsx', 'xls', 'xlsb', 'ods',
      'pptx',
      'epub',
      'rtf',
    ],
    mimeTypes: [
      'application/pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'text/plain',
      'text/markdown',
      'text/csv',
      'application/json',
      'text/html',
      'application/xml',
      'text/xml',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.ms-excel',
      'application/vnd.ms-excel.sheet.binary.macroEnabled.12',
      'application/vnd.oasis.opendocument.spreadsheet',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'application/epub+zip',
      'application/rtf',
      'text/rtf',
    ],
    description: 'Document',
  },
  CODE: {
    extensions: [...ATTACHMENT_CODE_TEXT_EXTENSIONS],
    mimeTypes: ['text/plain'],
    description: 'Code',
  },
  AUDIO: {
    extensions: ['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac', 'wma', 'opus'],
    mimeTypes: ['audio/*'],
    description: 'Audio',
  },
  VIDEO: {
    extensions: ['mp4', 'webm', 'mov', 'avi', 'mkv', 'm4v', 'wmv', 'flv'],
    mimeTypes: ['video/*'],
    description: 'Video',
  },
  ARCHIVE: {
    extensions: ['zip', 'tar', 'gz', 'rar', '7z'],
    mimeTypes: [
      'application/zip',
      'application/x-tar',
      'application/gzip',
      'application/x-rar-compressed',
      'application/x-7z-compressed',
    ],
    description: 'Archive',
  },
  ALL: {
    extensions: ['*'],
    mimeTypes: ['*/*'],
    description: 'All Files',
  },
};

export const DEFAULT_MAX_UPLOAD_FILE_SIZE = 50 * 1024 * 1024;

export interface UnifiedDragDropZoneProps {
  zoneId: string;
  onFilesDropped: (files: File[]) => void | Promise<void>;
  /** Native paths replace the File callback for the same gesture. A library
   * receiver also accepts directory trees and owns the destination key. */
  onPathsDropped?: ((paths: string[]) => void | Promise<void>) & {
    library?: { target: object; extensions: ReadonlySet<string> };
  };
  onDirectoriesDropped?: (paths: string[]) => void | Promise<void>;
  enabled?: boolean;
  acceptedFileTypes?: FileTypeDefinition[];
  maxFiles?: number;
  maxFileSize?: number;
  /** A path-backed library can validate staged files beyond the in-memory limit. */
  validateLibraryFileSize?: (name: string, size: number) => string | null;
  showOverlay?: boolean;
  customOverlayText?: string;
  className?: string;
  style?: React.CSSProperties;
  children?: React.ReactNode;
  onError?: (error: string) => void;
  onValidationError?: (error: string, rejectedFiles: string[]) => void;
  onDragStateChange?: (isDragging: boolean) => void;
}

export const UnifiedDragDropZone: React.FC<UnifiedDragDropZoneProps> = ({
  zoneId,
  onFilesDropped,
  onPathsDropped,
  onDirectoriesDropped,
  enabled = true,
  acceptedFileTypes = [FILE_TYPES.IMAGE, FILE_TYPES.DOCUMENT],
  maxFiles = 10,
  maxFileSize = DEFAULT_MAX_UPLOAD_FILE_SIZE,
  validateLibraryFileSize,
  showOverlay = true,
  customOverlayText,
  className = '',
  style,
  children,
  onError,
  onValidationError,
  onDragStateChange,
}) => {
  const { t } = useTranslation(['drag_drop']);
  const [isDragging, setIsDragging] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const dropZoneRef = useRef<HTMLDivElement>(null);
  const processing = useRef<object | null>(null);
  const draggingRef = useRef(false);
  const onDragChange = useRef(onDragStateChange);
  useLayoutEffect(() => { onDragChange.current = onDragStateChange; });
  const library = onPathsDropped?.library;

  const updateDragState = useCallback(
    (dragging: boolean) => {
      if (draggingRef.current === dragging) return;
      draggingRef.current = dragging;
      setIsDragging(dragging);
      onDragStateChange?.(dragging);
      emitDebugEvent(zoneId, dragging ? 'drag_enter' : 'drag_leave', 'debug', dragging ? '拖拽进入区域' : '拖拽离开区域', {
        enabled,
      });
    },
    [onDragStateChange, zoneId, enabled],
  );

  const isDropZoneVisible = useCallback((): boolean => {
    if (!dropZoneRef.current) return false;
    const el = dropZoneRef.current;
    if (el.offsetWidth === 0 || el.offsetHeight === 0) return false;

    const styleObj = window.getComputedStyle(el);
    if (styleObj.display === 'none' || styleObj.visibility === 'hidden') return false;
    if (styleObj.pointerEvents === 'none') return false;

    let current: HTMLElement | null = el;
    while (current) {
      const computedStyle = window.getComputedStyle(current);
      const opacity = parseFloat(computedStyle.opacity);
      if (opacity === 0) return false;
      const zIndexValue = parseInt(computedStyle.zIndex, 10);
      if (!isNaN(zIndexValue) && zIndexValue < 0) return false;
      current = current.parentElement;
    }

    const rect = el.getBoundingClientRect();
    return (
      rect.top < window.innerHeight
      && rect.bottom > 0
      && rect.left < window.innerWidth
      && rect.right > 0
    );
  }, []);

  const isFileTypeAccepted = useCallback(
    (filename: string): boolean => {
      if (acceptedFileTypes.some((ft) => ft.extensions.includes('*'))) return true;
      const ext = filename.split('.').pop()?.toLowerCase();
      if (!ext) return false;
      return library?.extensions.has(ext) || acceptedFileTypes.some((ft) => ft.extensions.includes(ext));
    },
    [acceptedFileTypes, library],
  );

  const getMimeType = useCallback(
    (filename: string): string => {
      const ext = filename.split('.').pop()?.toLowerCase();
      if (!ext) return 'application/octet-stream';
      const mappedMime = EXTENSION_TO_MIME[ext];
      if (mappedMime) return mappedMime;
      for (const ft of acceptedFileTypes) {
        if (ft.extensions.includes(ext) && ft.mimeTypes.length > 0) {
          return ft.mimeTypes[0];
        }
      }
      return 'application/octet-stream';
    },
    [acceptedFileTypes],
  );

  const librarySizeCheck = library && validateLibraryFileSize;
  const fileSizeError = (name: string, size: number) => {
    if (librarySizeCheck) return librarySizeCheck(name, size);
    const limit = getAttachmentSizeLimitForFile(name, maxFileSize);
    return size <= limit ? null : String(t('drag_drop:errors.file_too_large', {
      size: (limit / (1024 * 1024)).toFixed(1),
    }));
  };

  useLayoutEffect(() => {
    setIsProcessing(false);
    setIsDragging(false);
    if (!enabled) return;
    const end = () => {
      if (draggingRef.current) {
        draggingRef.current = false;
        setIsDragging(false);
        onDragChange.current?.(false);
      }
    };
    const removeEnd = addTypedEventListener('dragend', end, undefined, 'document');
    const removeDrop = addTypedEventListener('drop', end, undefined, 'document');
    return () => {
      processing.current = null;
      if (draggingRef.current) onDragChange.current?.(false);
      draggingRef.current = false;
      removeEnd();
      removeDrop();
    };
  }, [enabled, zoneId]);

  // A state update alone leaves a same-tick re-entry window. Only the owner
  // of this operation can dispatch callbacks or release a later operation.
  const reportError = (error: unknown) => {
    const message = String(t('drag_drop:errors.processing_failed', { error: getErrorMessage(error) }));
    onError?.(message);
    showGlobalNotification('error', message);
    emitDebugEvent(zoneId, 'callback_error', 'error', message);
  };

  const runDrop = async (work: (active: () => boolean) => Promise<void>) => {
    if (!enabled || processing.current) return;
    const token = {};
    processing.current = token;
    const active = () => processing.current === token;
    setIsProcessing(true);
    try {
      await work(active);
    } catch (error) {
      if (active()) reportError(error);
    } finally {
      if (active()) {
        processing.current = null;
        setIsProcessing(false);
      }
    }
  };

  const reportRejected = (rejected: string[]) => {
    if (!rejected.length) return;
    const msg = String(t('drag_drop:errors.some_files_rejected', { count: rejected.length }));
    onValidationError?.(msg, rejected);
    showGlobalNotification('warning', [msg, ...rejected.slice(0, 3), ...(rejected.length > 3 ? ['…'] : [])].join('\n'));
    emitDebugEvent(zoneId, 'validation_failed', 'warning', msg, { rejectedFiles: rejected });
  };

  const processFilePaths = (paths: string[], explicitEntries?: readonly DroppedNativeEntry[]) =>
    runDrop(async active => {
      const startTime = performance.now();
      emitDebugEvent(zoneId, 'drop_received', 'info', `接收到 ${paths.length} 个文件路径`, {
        filePaths: paths,
        maxFiles,
        maxFileSize: librarySizeCheck ? 'per file' : `${(maxFileSize / (1024 * 1024)).toFixed(1)}MB`,
      });

      const uniquePaths = [...new Set(paths)];
      const explicitKindMap = new Map<string, 'file' | 'directory'>();
      explicitEntries?.forEach((entry) => {
        if (entry?.path) explicitKindMap.set(entry.path, entry.kind);
      });

      const directoryPaths: string[] = [];
      const fileCandidatePaths: string[] = [];
      for (const p of uniquePaths) {
        const kind = explicitKindMap.get(p) ?? lookupDroppedPathKind(p);
        if (kind === 'directory') {
          directoryPaths.push(p);
        } else {
          fileCandidatePaths.push(p);
        }
      }

      if (directoryPaths.length && onDirectoriesDropped) {
        try {
          await onDirectoriesDropped(directoryPaths);
        } catch (error) {
          if (active()) reportError(error);
        }
        if (!active()) return;
      }

      if (fileCandidatePaths.length > maxFiles) {
        const err = String(t('drag_drop:errors.too_many_files', { max: maxFiles }));
        emitDebugEvent(zoneId, 'validation_failed', 'warning', `文件数量超限: ${fileCandidatePaths.length} > ${maxFiles}`, {
          totalFiles: fileCandidatePaths.length,
          maxFiles,
          rejectedCount: fileCandidatePaths.length - maxFiles,
        });
        onValidationError?.(err, fileCandidatePaths.slice(maxFiles));
        showGlobalNotification('warning', err);
      }
      const limited = fileCandidatePaths.slice(0, maxFiles);

      emitDebugEvent(zoneId, 'validation_start', 'debug', `开始验证 ${limited.length} 个文件`, {
        acceptedExtensions: acceptedFileTypes.flatMap((ft) => ft.extensions),
      });

      const files: File[] = [];
      const rejected: string[] = [];
      const validPaths: string[] = [];

      for (const p of limited) {
        if (!active()) return;
        const name = p.split(/[/\\]/).pop() || 'file';

        if (!isFileTypeAccepted(name)) {
          const reason = `${name}: ${String(t('drag_drop:errors.unsupported_type'))}`;
          rejected.push(reason);
          emitDebugEvent(zoneId, 'validation_failed', 'warning', `文件类型不支持: ${name}`, {
            fileName: name,
            path: p,
            acceptedExtensions: acceptedFileTypes.flatMap((ft) => ft.extensions),
          });
          continue;
        }

        try {
          const fileSize = await invoke<number>('get_file_size', { path: p });
          const reason = fileSizeError(name, fileSize);
          if (reason) {
            rejected.push(`${name}: ${reason}`);
            emitDebugEvent(zoneId, 'validation_failed', 'warning', reason, {
              fileName: name,
              fileSize: `${(fileSize / (1024 * 1024)).toFixed(2)}MB`,
            });
            continue;
          }

          // Native path importers already stream or stage their input.
          // Reading it into JS a second time can reject an otherwise valid
          // file, and calling both handlers imports a single drop twice.
          if (!active()) return;
          if (onPathsDropped) {
            validPaths.push(p);
            continue;
          }
          const rawBytes = await invoke<ArrayBuffer>('read_file_bytes', { path: p });
          const bytes = new Uint8Array(rawBytes);

          const mime = getMimeType(name);
          files.push(new File([bytes], name, { type: mime }));

          emitDebugEvent(zoneId, 'file_converted', 'debug', `文件转换成功: ${name}`, {
            fileName: name,
            fileSize: `${(bytes.length / (1024 * 1024)).toFixed(2)}MB`,
            mimeType: mime,
          });
        } catch (fileError: unknown) {
          const errMsg = getErrorMessage(fileError);
          rejected.push(`${name}: ${errMsg}`);
          emitDebugEvent(zoneId, 'file_processing', 'error', `文件处理失败: ${name}`, {
            fileName: name,
            path: p,
            error: errMsg,
          });
        }
      }

      if (!active()) return;
      reportRejected(rejected);

      if (onPathsDropped) {
        // The Finder splits this batch itself. Deliver once, with the
        // original destination and the original directory kinds, even
        // when size checks outlive the short-lived metadata cache.
        const batch = onDirectoriesDropped ? validPaths : [...directoryPaths, ...validPaths];
        if (batch.length) {
          recordDroppedEntryKinds([
            ...directoryPaths.map(path => ({ path, kind: 'directory' as const })),
            ...validPaths.map(path => ({ path, kind: 'file' as const })),
          ]);
          await onPathsDropped(batch);
        }
      } else if (files.length) {
        await onFilesDropped(files);
      } else if (!rejected.length && !onDirectoriesDropped) {
        showGlobalNotification('info', t('drag_drop:errors.no_valid_files'));
      }
      if (active()) emitDebugEvent(zoneId, 'complete', 'info', '文件交接完成', {
        successCount: files.length + validPaths.length,
        rejectedCount: rejected.length,
        processingTime: `${(performance.now() - startTime).toFixed(2)}ms`,
      });
    });

  const duplicateWebDrop = useNativeDropEvents({
    zoneId, enabled, element: dropZoneRef, visible: isDropZoneVisible,
    targetKey: library?.target,
    busy: () => processing.current !== null,
    onHover: updateDragState,
    onDrop: processFilePaths,
  });

  const handleDragEnter = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (!enabled || isProcessing) return;
      updateDragState(true);
    },
    [enabled, isProcessing, updateDragState],
  );

  const handleDragLeave = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (!e.currentTarget.contains(e.relatedTarget as Node)) updateDragState(false);
    },
    [updateDragState],
  );

  const handleDragOver = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (enabled && !isProcessing) e.dataTransfer.dropEffect = 'copy';
    },
    [enabled, isProcessing],
  );

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    updateDragState(false);
    const data = e.dataTransfer;
    if (!enabled || !data || duplicateWebDrop(Array.from(data.files))) return;
    if (processing.current) {
      showGlobalNotification('info', t('drag_drop:messages.processing'));
      return;
    }
    void runDrop(async active => {
      const { files: incoming, directories, rejected } = library
        ? await readBrowserDrop(data, active)
        : { files: Array.from(data.files), directories: [], rejected: [] as string[] };
      if (!active()) return;
      const files: File[] = [];
      const fits = (file: File) => {
        const reason = fileSizeError(file.name, file.size);
        if (reason) rejected.push(`${file.name}: ${reason}`);
        return !reason;
      };
      for (const { dirName, files: children } of directories) {
        for (const { file, relativePath } of children) {
          if (librarySizeCheck && !fits(file)) continue;
          // Keep the browser's original File unmodified, including if it was
          // also dropped loose. Blob-backed File construction shares bytes.
          const nested = new File([file], file.name, { type: file.type, lastModified: file.lastModified });
          Object.defineProperty(nested, 'webkitRelativePath', { value: dirName + '/' + relativePath });
          files.push(nested);
        }
      }
      for (const file of incoming) {
        if (fits(file)) files.push(file);
      }
      reportRejected(rejected);
      if (files.length) await onFilesDropped(files);
    });
  };

  const getSupportedFormatsDescription = useCallback(() => {
    if (acceptedFileTypes.some((ft) => ft.extensions.includes('*'))) return t('drag_drop:supported_formats.all');
    const keyOf = (s: string) => s.trim().toLowerCase().replace(/\s+/g, '_');
    return acceptedFileTypes
      .map((ft) => t(`drag_drop:file_types.${keyOf(ft.description)}`))
      .join(', ');
  }, [acceptedFileTypes, t]);

  return (
    <div
      ref={dropZoneRef}
      className={`unified-drag-drop-zone relative ${className}`}
      style={style}
      data-zone-id={zoneId}
      data-dragging={isDragging}
      data-processing={isProcessing}
      onDragEnter={handleDragEnter}
      onDragLeave={handleDragLeave}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
    >
      {children}
      {showOverlay && isDragging && (
        <div
          className="absolute inset-0 z-50 flex items-center justify-center pointer-events-none"
          style={{ backgroundColor: 'hsl(var(--primary) / 0.1)', backdropFilter: 'blur(4px)' }}
        >
          <div
            role="status"
            className="flex min-w-0 max-w-full flex-col items-center gap-4 px-8 py-6 rounded-lg shadow-lg pointer-events-none [overflow-wrap:anywhere]"
            style={{ backgroundColor: 'hsl(var(--background))', border: '2px dashed hsl(var(--primary))' }}
          >
            <div className="text-lg font-medium text-center" style={{ color: 'hsl(var(--foreground))' }}>
              {customOverlayText
                || t('drag_drop:overlay.drop_files_here_with_format', {
                  formats: getSupportedFormatsDescription(),
                })}
            </div>
            {maxFiles > 1 && (
              <div className="text-sm text-center" style={{ color: 'hsl(var(--muted-foreground))' }}>
                {t('drag_drop:overlay.max_files', { max: maxFiles })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export default UnifiedDragDropZone;
