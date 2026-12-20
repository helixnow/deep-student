import { acceptBrowserDrop } from '@/shared/browserFileDrop';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { invoke } from '@tauri-apps/api/core';
import { addTypedEventListener } from '@/events';
import { guardedListen } from '../../utils/guardedListen';
import { getErrorMessage } from '../../utils/errorUtils';
import { showGlobalNotification } from '../UnifiedNotification';
import {
  ensureGlobalDragHandlers,
  markNativeDrop,
  isNativeDropRecent,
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
  onPathsDropped?: (paths: string[]) => void | Promise<void>;
  onDirectoriesDropped?: (paths: string[]) => void | Promise<void>;
  enabled?: boolean;
  acceptedFileTypes?: FileTypeDefinition[];
  maxFiles?: number;
  maxFileSize?: number;
  showOverlay?: boolean;
  customOverlayText?: string;
  className?: string;
  style?: React.CSSProperties;
  children?: React.ReactNode;
  onError?: (error: string) => void;
  onValidationError?: (error: string, rejectedFiles: string[]) => void;
  onDragStateChange?: (isDragging: boolean) => void;
}

interface DragDropPayload {
  type: 'enter' | 'leave' | 'drop' | 'over' | 'cancel';
  paths?: string[];
  entries?: DroppedNativeEntry[];
  position?: { x: number; y: number };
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
  const onFilesDroppedRef = useRef(onFilesDropped);
  const onPathsDroppedRef = useRef(onPathsDropped);
  const onDirectoriesDroppedRef = useRef(onDirectoriesDropped);
  const onErrorRef = useRef(onError);
  const onValidationErrorRef = useRef(onValidationError);

  const lastProcessedRef = useRef<{ paths: string[]; timestamp: number } | null>(null);

  useEffect(() => {
    onFilesDroppedRef.current = onFilesDropped;
    onPathsDroppedRef.current = onPathsDropped;
    onDirectoriesDroppedRef.current = onDirectoriesDropped;
    onErrorRef.current = onError;
    onValidationErrorRef.current = onValidationError;
  }, [onFilesDropped, onPathsDropped, onDirectoriesDropped, onError, onValidationError]);

  const updateDragState = useCallback(
    (dragging: boolean) => {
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

  const isPointInsideDropZone = useCallback((pos?: { x: number; y: number }): boolean => {
    if (!pos || !dropZoneRef.current) return false;
    const rect = dropZoneRef.current.getBoundingClientRect();
    const ratio = window.devicePixelRatio || 1;
    const x = pos.x / ratio;
    const y = pos.y / ratio;
    return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
  }, []);

  const isFileTypeAccepted = useCallback(
    (filename: string): boolean => {
      if (acceptedFileTypes.some((ft) => ft.extensions.includes('*'))) return true;
      const ext = filename.split('.').pop()?.toLowerCase();
      if (!ext) return false;
      return acceptedFileTypes.some((ft) => ft.extensions.includes(ext));
    },
    [acceptedFileTypes],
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

  const validateFileSize = useCallback(
    (size: number, fileName: string) => size <= getAttachmentSizeLimitForFile(fileName, maxFileSize),
    [maxFileSize],
  );

  const processFilePaths = useCallback(
    async (paths: string[], explicitEntries?: readonly DroppedNativeEntry[]) => {
      const startTime = performance.now();
      if (isProcessing) return;

      recordDroppedEntryKinds(explicitEntries);
      const now = Date.now();
      const pathsKey = JSON.stringify([...paths].sort());
      if (lastProcessedRef.current) {
        const timeDiff = now - lastProcessedRef.current.timestamp;
        const lastPathsKey = JSON.stringify([...lastProcessedRef.current.paths].sort());
        if (timeDiff < 100 && pathsKey === lastPathsKey) {
          emitDebugEvent(zoneId, 'drop_received', 'debug', `跳过重复处理 (${timeDiff.toFixed(0)}ms内的重复事件)`, {
            filePaths: paths,
            timeDiff: `${timeDiff.toFixed(0)}ms`,
          });
          return;
        }
      }

      lastProcessedRef.current = { paths: [...paths], timestamp: now };
      setIsProcessing(true);

      emitDebugEvent(zoneId, 'drop_received', 'info', `接收到 ${paths.length} 个文件路径`, {
        filePaths: paths,
        maxFiles,
        maxFileSize: `${(maxFileSize / (1024 * 1024)).toFixed(1)}MB`,
      });

      try {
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

        if (directoryPaths.length > 0) {
          if (onDirectoriesDroppedRef.current) {
            await onDirectoriesDroppedRef.current(directoryPaths);
          } else if (onPathsDroppedRef.current) {
            await onPathsDroppedRef.current(directoryPaths);
          }
          if (fileCandidatePaths.length === 0) {
            return;
          }
        }

        if (fileCandidatePaths.length > maxFiles) {
          const err = String(t('drag_drop:errors.too_many_files', { max: maxFiles }));
          emitDebugEvent(zoneId, 'validation_failed', 'warning', `文件数量超限: ${fileCandidatePaths.length} > ${maxFiles}`, {
            totalFiles: fileCandidatePaths.length,
            maxFiles,
            rejectedCount: fileCandidatePaths.length - maxFiles,
          });
          onValidationErrorRef.current?.(err, fileCandidatePaths.slice(maxFiles));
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
            if (!validateFileSize(fileSize, name)) {
              const sizeMB = (getAttachmentSizeLimitForFile(name, maxFileSize) / (1024 * 1024)).toFixed(1);
              const reason = `${name}: ${String(t('drag_drop:errors.file_too_large', { size: sizeMB }))}`;
              rejected.push(reason);
              emitDebugEvent(zoneId, 'validation_failed', 'warning', `文件过大: ${name}`, {
                fileName: name,
                fileSize: `${(fileSize / (1024 * 1024)).toFixed(2)}MB`,
                maxSize: `${sizeMB}MB`,
              });
              continue;
            }

            const rawBytes = await invoke<ArrayBuffer>('read_file_bytes', { path: p });
            const bytes = new Uint8Array(rawBytes);

            validPaths.push(p);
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

        if (rejected.length) {
          const msg = String(t('drag_drop:errors.some_files_rejected', { count: rejected.length }));
          onValidationErrorRef.current?.(msg, rejected);
          showGlobalNotification('warning', `${msg}\n${rejected.slice(0, 3).join('\n')}${rejected.length > 3 ? '\n...' : ''}`);
          emitDebugEvent(zoneId, 'validation_failed', 'warning', `${rejected.length} 个文件被拒绝`, {
            rejectedCount: rejected.length,
            rejectedFiles: rejected,
          });
        }

        if (validPaths.length > 0 && onPathsDroppedRef.current) {
          try {
            emitDebugEvent(zoneId, 'callback_invoked', 'debug', `调用 onPathsDropped (${validPaths.length} 个文件)`, {
              validPaths,
            });
            await onPathsDroppedRef.current(validPaths);
            emitDebugEvent(zoneId, 'callback_invoked', 'info', 'onPathsDropped 执行成功', {
              fileCount: validPaths.length,
            });
          } catch (e: unknown) {
            const errorMsg = getErrorMessage(e);
            emitDebugEvent(zoneId, 'callback_error', 'error', `onPathsDropped 执行失败: ${errorMsg}`, {
              error: errorMsg,
              validPaths,
            });
            console.warn(`[UnifiedDragDropZone:${zoneId}] onPathsDropped error:`, e);
          }
        }

        if (files.length) {
          emitDebugEvent(zoneId, 'callback_invoked', 'debug', `调用 onFilesDropped (${files.length} 个文件)`, {
            fileNames: files.map((f) => f.name),
          });
          await onFilesDroppedRef.current(files);
          emitDebugEvent(zoneId, 'complete', 'info', `文件处理完成: ${files.length} 个成功, ${rejected.length} 个失败`, {
            successCount: files.length,
            rejectedCount: rejected.length,
            processingTime: `${(performance.now() - startTime).toFixed(2)}ms`,
          });
        } else if (!rejected.length && directoryPaths.length === 0) {
          showGlobalNotification('info', t('drag_drop:errors.no_valid_files'));
          emitDebugEvent(zoneId, 'complete', 'warning', '没有有效文件', {
            processingTime: `${(performance.now() - startTime).toFixed(2)}ms`,
          });
        }
      } catch (e: unknown) {
        const err = String(t('drag_drop:errors.processing_failed', { error: getErrorMessage(e) }));
        onErrorRef.current?.(err);
        showGlobalNotification('error', err);
        emitDebugEvent(zoneId, 'callback_error', 'error', `处理失败: ${getErrorMessage(e)}`, {
          error: getErrorMessage(e),
          processingTime: `${(performance.now() - startTime).toFixed(2)}ms`,
        });
      } finally {
        setIsProcessing(false);
      }
    },
    [isProcessing, maxFiles, maxFileSize, isFileTypeAccepted, getMimeType, validateFileSize, t, zoneId, acceptedFileTypes],
  );

  useEffect(() => {
    if (!enabled) return;

    ensureGlobalDragHandlers();

    let unlisten: undefined | (() => void);
    const unlisteners: Array<() => void> = [];

    const handleGlobalDragEnd = () => {
      if (isDragging) {
        updateDragState(false);
        emitDebugEvent(zoneId, 'drag_leave', 'debug', '全局拖拽结束,清除状态', {
          reason: 'global_dragend',
        });
      }
    };
    const unlistenGlobalDragEnd = addTypedEventListener(
      'dragend',
      () => handleGlobalDragEnd(),
      undefined,
      'document',
    );
    const unlistenGlobalDrop = addTypedEventListener(
      'drop',
      () => handleGlobalDragEnd(),
      undefined,
      'document',
    );

    const setup = async () => {
      try {
        unlisteners.push(
          await guardedListen<{ entries?: DroppedNativeEntry[] }>('tauri://drag-enter', (event) => {
            recordDroppedEntryKinds(event.payload?.entries);
          }),
        );
        unlisteners.push(
          await guardedListen<{ entries?: DroppedNativeEntry[] }>('tauri://drag-drop', (event) => {
            recordDroppedEntryKinds(event.payload?.entries);
          }),
        );
      } catch {
        // Optional metadata listeners.
      }

      try {
        const webview = getCurrentWebview();
        unlisten = await webview.onDragDropEvent((event) => {
          const payload = event.payload as DragDropPayload;
          if (payload.entries) {
            recordDroppedEntryKinds(payload.entries);
          }
          if (!isDropZoneVisible()) return;

          const isEndEvent = payload.type === 'leave' || payload.type === 'cancel' || payload.type === 'drop';
          if (!isEndEvent && !isPointInsideDropZone(payload.position)) return;

          switch (payload.type) {
            case 'enter':
            case 'over':
              updateDragState(true);
              break;
            case 'leave':
            case 'cancel':
              updateDragState(false);
              break;
            case 'drop':
              updateDragState(false);
              markNativeDrop();
              if (isPointInsideDropZone(payload.position) && payload.paths?.length && acceptBrowserDrop()) {
                void processFilePaths(payload.paths, payload.entries);
              }
              break;
          }
        });
      } catch {
        unlisteners.push(
          await guardedListen('tauri://drag-enter', () => {
            if (!isDropZoneVisible()) return;
            updateDragState(true);
          }),
        );
        unlisteners.push(
          await guardedListen('tauri://drag-leave', () => {
            if (!isDropZoneVisible()) return;
            updateDragState(false);
          }),
        );
        unlisteners.push(
          await guardedListen<{ paths?: string[]; entries?: DroppedNativeEntry[] }>('tauri://drag-drop', (event) => {
            if (!isDropZoneVisible()) return;
            const paths = event?.payload?.paths;
            updateDragState(false);
            markNativeDrop();
            if (paths?.length && acceptBrowserDrop()) void processFilePaths(paths, event?.payload?.entries);
          }),
        );
        unlisteners.push(
          await guardedListen('tauri://file-drop-hover', () => {
            if (!isDropZoneVisible()) return;
            updateDragState(true);
          }),
        );
        unlisteners.push(
          await guardedListen('tauri://file-drop-cancelled', () => {
            if (!isDropZoneVisible()) return;
            updateDragState(false);
          }),
        );
        unlisteners.push(
          await guardedListen<string[] | { paths?: string[] }>('tauri://file-drop', (event) => {
            if (!isDropZoneVisible()) return;
            const paths = Array.isArray(event?.payload) ? event.payload : event?.payload?.paths;
            updateDragState(false);
            markNativeDrop();
            if (paths?.length) void processFilePaths(paths);
          }),
        );
      }
    };

    void setup();
    return () => {
      unlistenGlobalDragEnd();
      unlistenGlobalDrop();
      try {
        unlisten?.();
      } catch {
        // Ignore cleanup errors on unmount.
      }
      unlisteners.forEach((fn) => {
        try {
          fn();
        } catch {
          // Ignore cleanup errors on unmount.
        }
      });
    };
  }, [enabled, isDropZoneVisible, isPointInsideDropZone, processFilePaths, updateDragState, isDragging, zoneId]);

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

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      updateDragState(false);
      if (isNativeDropRecent()) return;
      if (enabled && !isProcessing) {
        const incoming = Array.from(e.dataTransfer.files);
        const files: File[] = [];
        const rejected: string[] = [];
        for (const file of incoming) {
          const limit = getAttachmentSizeLimitForFile(file.name, maxFileSize);
          if (file.size > limit) {
            rejected.push(
              `${file.name}: ${String(
                t('drag_drop:errors.file_too_large', {
                  size: (limit / (1024 * 1024)).toFixed(1),
                }),
              )}`,
            );
            continue;
          }
          files.push(file);
        }
        if (rejected.length) {
          const err = String(t('drag_drop:errors.all_files_failed', { reason: rejected.join('; ') }));
          onValidationErrorRef.current?.(err, rejected);
          showGlobalNotification('warning', err);
        }
        if (files.length) {
          void onFilesDroppedRef.current(files);
        }
      }
    },
    [enabled, isProcessing, updateDragState, maxFileSize, t],
  );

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
            className="flex flex-col items-center gap-4 px-8 py-6 rounded-lg shadow-lg pointer-events-none"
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
