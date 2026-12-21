import { acceptBrowserDrop } from '@/shared/browserFileDrop';
import { useState, useLayoutEffect, useCallback, useRef } from 'react';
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
import { getErrorMessage } from '@/utils/errorUtils';
import { isWebUiShell } from '@/utils/platform';
import { STUDY_SPACE_CHANGED_EVENT } from '@/shared/study-space/types';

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

let globalDragUsers = 0;
let removeGlobalHandlers: (() => void) | undefined;

export function ensureGlobalDragHandlers() {
  if (++globalDragUsers === 1) removeGlobalHandlers = installGlobalDragHandlers();
  return () => {
    if (--globalDragUsers === 0) {
      removeGlobalHandlers?.();
      removeGlobalHandlers = undefined;
    }
  };
}

function installGlobalDragHandlers() {
  const removeOver = addTypedEventListener(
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
  const removeDrop = addTypedEventListener(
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
  return () => { removeOver(); removeDrop(); };
}

type NativeDropPayload = {
  type: 'enter' | 'over' | 'drop' | 'leave' | 'cancel';
  paths?: string[];
  entries?: DroppedNativeEntry[];
  position?: { x: number; y: number };
};

interface NativeDropOptions {
  zoneId: string;
  enabled: boolean;
  element: React.RefObject<HTMLElement | null>;
  visible: () => boolean;
  feedbackOnly?: boolean;
  sessionId?: string;
  targetKey?: unknown;
  busy?: () => boolean;
  onHover: (hover: boolean, payload: NativeDropPayload) => void;
  onDrop: (paths: string[], entries?: DroppedNativeEntry[]) => void;
}

// Old file-drop events have no coordinates. Never broadcast one drop to
// multiple windows or to a hidden target under another window.
const receivers = new Set<() => HTMLElement | null>();

function ownsPosition(element: HTMLElement, position: NativeDropPayload['position']): boolean {
  if (!position) {
    const visible = [...receivers].map(get => get()).filter(Boolean);
    return visible.length === 1 && visible[0] === element;
  }
  const ratio = window.devicePixelRatio || 1;
  const x = position.x / ratio;
  const y = position.y / ratio;
  const hit = element.ownerDocument.elementFromPoint?.(x, y);
  if (hit) {
    // A nested drop zone wins over its parent.
    if (!element.contains(hit)) return false;
    for (const get of receivers) {
      const child = get();
      if (child && child !== element && element.contains(child) && child.contains(hit)) return false;
    }
    return true;
  }
  const rect = element.getBoundingClientRect();
  return x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;
}

type Unlisten = () => void | Promise<void>;

type DropSource = 'dom' | 'drag-drop' | 'file-drop';
type DropReceipt = { items: string[]; loose: string[] };

function matchesHostDrop(host: DropReceipt, dom: string[]) {
  // FileList can omit directory placeholders. Older desktop shells may also
  // expose the full file path, which distinguishes same-name siblings.
  const paths = dom.length === host.items.length ? host.items : host.loose;
  return dom.length > 0 && paths.length === dom.length && dom.every((file, i) =>
    file === paths[i] || file === paths[i].split(/[/\\]/).pop());
}

function disposeListener(fn: Unlisten) {
  try {
    void Promise.resolve(fn()).catch(() => {});
  } catch {
    // One failed unlisten must not prevent the rest of the cleanup.
  }
}

/** One subscription per mounted receiver. Hover, validation and async work
 * never replace bridge listener IDs while Web is staging a drop. */
export function useNativeDropEvents(options: NativeDropOptions) {
  const { enabled, zoneId, sessionId, targetKey } = options;
  const current = useRef(options);
  const pendingEcho = useRef<(DropReceipt & { sources: Set<DropSource> }) | null>(null);
  const hoverHit = useRef<boolean | null>(null);
  const target = useRef<() => boolean>(() => false);
  useLayoutEffect(() => { current.current = options; });

  // Web bootstrap captures this exact function before staging, including for
  // retries. Do not allow another folder/session to acknowledge those paths.
  useLayoutEffect(() => {
    if (!enabled) return;
    const renew = () => {
      pendingEcho.current = null;
      hoverHit.current = null;
      current.current.onHover(false, { type: 'leave' });
      target.current = () => !current.current.feedbackOnly && current.current.visible();
    };
    renew();
    const off = sessionId ? addTypedEventListener(STUDY_SPACE_CHANGED_EVENT, renew) : undefined;
    const removeCollector = addTypedEventListener<Set<() => boolean>>('ds:web-drop-targets', targets => {
      // Web stages files before sending paths. A different visible receiver
      // can move to the old coordinates in the meantime.
      if (hoverHit.current !== false && target.current()) targets.add(target.current);
      hoverHit.current = null;
    });
    return () => { off?.(); removeCollector(); };
  }, [enabled, zoneId, sessionId, targetKey]);

  const duplicate = useCallback((source: DropSource, items: string[]) => {
    // WebUI routes each gesture exclusively to DOM or to staged paths. An
    // asynchronous staging receipt can arrive between unrelated DOM drops.
    if (isWebUiShell()) return false;
    const last = pendingEcho.current;
    const loose = source === 'dom' ? items : items.filter(path => lookupDroppedPathKind(path) !== 'directory');
    const next = { items, loose };
    // A legacy host may publish both event names. Pair each channel once,
    // keeping the full paths when the DOM receipt arrived first.
    if (last && !last.sources.has(source) && (source === 'dom'
      ? matchesHostDrop(last, items) : matchesHostDrop(next, last.items))) {
      last.sources.add(source);
      if (source !== 'dom') pendingEcho.current = { ...next, sources: last.sources };
      return true;
    }
    pendingEcho.current = { ...next, sources: new Set([source]) };
    return false;
  }, []);

  useLayoutEffect(() => {
    if (!enabled) return;
    let disposed = false;
    // A host can report both channels for one gesture. A new drag or a
    // cancellation closes that pair regardless of how much time has passed.
    const reset = () => { pendingEcho.current = null; };
    const end = () => {
      reset();
      hoverHit.current = null;
      current.current.onHover(false, { type: 'leave' });
    };
    const unlisten: Unlisten[] = [
      ensureGlobalDragHandlers(),
      addTypedEventListener('dragenter', reset, true),
      addTypedEventListener('dragover', reset, true),
      addTypedEventListener('dragleave', (_, event) => {
        if (!(event as unknown as DragEvent).relatedTarget) end();
      }, true),
      addTypedEventListener('dragend', end, true),
      addTypedEventListener('blur', end),
      addTypedEventListener('pagehide', end),
    ];
    const register = (fn: Unlisten) => {
      if (disposed) disposeListener(fn);
      else unlisten.push(fn);
    };
    const surface = () => {
      const el = current.current.element.current;
      // A chat accepts files over its messages as well as over the composer.
      return sessionId ? el?.closest<HTMLElement>('.chat-v2') ?? el : el;
    };
    const receiver = () => target.current() ? surface() : null;
    receivers.add(receiver);
    const handle = (payload: NativeDropPayload, source: DropSource = 'drag-drop') => {
      if (disposed) return;
      if (payload.type !== 'drop') reset();
      const { visible, onHover, feedbackOnly, busy, onDrop } = current.current;
      if (payload.entries) recordDroppedEntryKinds(payload.entries);
      const hover = payload.type === 'enter' || payload.type === 'over';
      const area = surface();
      // launchQueue has no pointer, and uses (0, 0) for a file association.
      const launch = sessionId && payload.position?.x === 0 && payload.position.y === 0;
      const hit = !!area && !area.closest('[inert]') && visible()
        && ((feedbackOnly && !payload.position) || ownsPosition(area, launch ? undefined : payload.position));
      hoverHit.current = hover && payload.position ? hit : null;
      onHover(hover && hit && !busy?.(), payload);
      if (!hit || feedbackOnly || payload.type !== 'drop' || !payload.paths?.length) return;
      if (busy?.()) {
        showGlobalNotification('info', i18n.t('drag_drop:messages.processing'));
        return;
      }
      if (!acceptBrowserDrop(target.current)) return;
      if (!duplicate(source, payload.paths)) onDrop(payload.paths, payload.entries);
    };

    const setup = async () => {
      const events = [
        ['drag-enter', 'enter'], ['drag-over', 'over'], ['drag-drop', 'drop'], ['drag-leave', 'leave'],
      ] as const;
      let registered = 0;
      let helperFailed = false;
      try {
        const view = getCurrentWebview();
        if (typeof view.listen === 'function') {
          // Read paths and entry kinds in one dispatch. onDragDropEvent
          // strips entries and can run before a separate metadata listener.
          for (const [name, type] of events) {
            if (disposed) return;
            register(await view.listen<Omit<NativeDropPayload, 'type'> | null>(`tauri://${name}`, event => {
              handle({ ...event.payload, type });
            }));
            registered++;
          }
          return;
        }
        // Compatibility bridges exposing only the drag helper need the
        // optional entry metadata from the global event API.
        for (const name of ['tauri://drag-drop', 'tauri://drag-enter']) {
          void guardedListen<{ entries?: DroppedNativeEntry[] }>(name, event => {
            if (!disposed) recordDroppedEntryKinds(event.payload?.entries);
          }).then(register, () => { /* Optional metadata. */ });
        }
        register(await view.onDragDropEvent(event => {
          if (!helperFailed) handle(event.payload);
        }));
      } catch {
        // Keep any individual subscriptions (and their original IDs). A
        // failed helper, however, can leave callbacks without a disposer.
        helperFailed = true;
        const legacy = [
          ...events.slice(registered),
          ['file-drop-hover', 'enter'], ['file-drop-cancelled', 'cancel'], ['file-drop', 'drop'],
        ] as const;
        for (const [name, type] of legacy) {
          if (disposed) return;
          try {
            register(await guardedListen<string[] | NativeDropPayload | null>(`tauri://${name}`, event => {
              const data = Array.isArray(event.payload) ? { paths: event.payload } : event.payload;
              handle({ ...data, type }, name === 'file-drop' ? name : 'drag-drop');
            }));
          } catch (error) {
            emitDebugEvent(zoneId, 'callback_error', 'error', String(error), { name });
          }
        }
      }
    };
    void setup();
    return () => {
      disposed = true;
      reset();
      receivers.delete(receiver);
      for (const fn of unlisten) disposeListener(fn);
    };
  }, [enabled, zoneId, sessionId, duplicate]);

  return (files: File[]) => duplicate('dom', files.map(file =>
    'path' in file && typeof file.path === 'string' && file.path ? file.path : file.name));
}

function hasFileDragPayload(dataTransfer?: Pick<DataTransfer, 'types' | 'files'> | null): boolean {
  if (!dataTransfer) return false;
  if (Array.from(dataTransfer.types ?? []).includes('Files')) return true;
  return Array.from(dataTransfer.files ?? []).length > 0;
}

type WebDirectory = Extract<DroppedLibraryImportItem, { source: 'web-directory' }>;

function notifyRejectedDrops(rejected: string[]) {
  if (!rejected.length) return;
  const title = i18n.t('drag_drop:errors.some_files_rejected', { count: rejected.length });
  const message = [title, ...rejected.slice(0, 3), ...(rejected.length > 3 ? ['…'] : [])].join('\n');
  showGlobalNotification('warning', message);
}

/** Capture each entry once while the drag data store is still readable. */
function snapshotBrowserDrop(data: DataTransfer) {
  const files = Array.from(data.files ?? []);
  const items = Array.from(data.items ?? []).filter(item => item.kind !== 'string');
  const roots = items.map(item => {
    let entry: FileSystemEntry | null = null;
    try { entry = item.webkitGetAsEntry?.() ?? null; } catch { /* use File fallback */ }
    return entry;
  });
  const folders = roots.filter(entry => entry?.isDirectory).length;
  if (!folders && files.length) return { files: [...new Set(files)], entries: [] };

  // Direct DOM drops can arrive while the bridge is subscribing. FileList
  // may include a placeholder for every folder, or only the loose files.
  const looseOnly = files.length === items.length - folders;
  let nextFile = 0;
  const entries = items.map((item, index) => {
    const entry = roots[index];
    if (entry?.isDirectory) return { entry, file: undefined };
    let file = files[looseOnly ? nextFile++ : index];
    try { file = item.getAsFile?.() ?? file; } catch { /* keep the FileList fallback */ }
    return { entry, file };
  });
  const loose = entries.flatMap(({ file }) => file ? [file] : []);
  return { files: [...new Set(loose)], entries };
}

export async function readBrowserDrop(data: DataTransfer, isActive: () => boolean) {
  const { files, entries } = snapshotBrowserDrop(data);
  const directories: WebDirectory[] = [];
  const rejected: string[] = [];
  if (!entries.length) return { files, directories, rejected };

  const readFile = (entry: FileSystemEntry) =>
    new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
  const collect = async (entry: FileSystemEntry, directory: WebDirectory, prefix = '') => {
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    while (isActive()) {
      const page = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
      if (!page.length) return;
      for (const child of page) {
        if (!isActive()) return;
        const relativePath = prefix + child.name;
        try {
          if (child.isDirectory) await collect(child, directory, relativePath + '/');
          else if (child.isFile) directory.files.push({ file: await readFile(child), relativePath });
        } catch (error) {
          rejected.push(`${directory.dirName}/${relativePath}: ${getErrorMessage(error)}`);
        }
      }
    }
  };

  const loose: File[] = [];
  for (const { entry, file } of entries) {
    if (!isActive()) break;
    if (entry?.isDirectory) {
      const folder: WebDirectory = { source: 'web-directory', dirName: entry.name, files: [] };
      const errors = rejected.length;
      try {
        await collect(entry, folder);
      } catch (error) {
        rejected.push(`${entry.name}: ${getErrorMessage(error)}`);
      }
      if (folder.files.length) directories.push(folder);
      else if (errors === rejected.length) rejected.push(`${entry.name}: ${i18n.t('drag_drop:errors.no_valid_files')}`);
    } else if (file) {
      loose.push(file);
    } else if (entry?.isFile) {
      try { loose.push(await readFile(entry)); }
      catch (error) { rejected.push(`${entry.name}: ${getErrorMessage(error)}`); }
    }
  }
  return { files: [...new Set(loose)], directories, rejected };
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

  useLayoutEffect(() => {
    onDropFilesRef.current = onDropFiles;
    canReuseDroppedPathRef.current = canReuseDroppedPath;
    onDropPathsRef.current = onDropPaths;
    onDropLibraryImportsRef.current = onDropLibraryImports;
  }, [onDropFiles, canReuseDroppedPath, onDropPaths, onDropLibraryImports]);

  // A session change keeps an already accepted read with the old callback.
  // Disabling or unmounting the receiver permanently invalidates that read.
  const readScope = useRef<AbortSignal | null>(null);
  const spaceVersion = useRef(0);
  useLayoutEffect(() => {
    if (!isEnabled) {
      setIsDragging(false);
      return;
    }
    const controller = new AbortController();
    readScope.current = controller.signal;
    const off = addTypedEventListener(STUDY_SPACE_CHANGED_EVENT, () => { spaceVersion.current++; });
    return () => {
      controller.abort();
      off();
    };
  }, [isEnabled, zoneId]);

  const importLibrary = useCallback(async (
    handler: NonNullable<UseTauriDragAndDropProps['onDropLibraryImports']>,
    items: DroppedLibraryImportItem[],
    version: number,
    signal: AbortSignal,
  ) => {
    if (signal.aborted) return;
    // The composer resolves an ungrouped session's folder from the active
    // space when called. Never pass it the previous space's pending reads.
    if (spaceVersion.current !== version) {
      showGlobalNotification('warning', i18n.t('drag_drop:errors.zone_not_visible'));
      return;
    }
    try {
      await handler(items);
    } catch (error) {
      if (!signal.aborted) showGlobalNotification('error', i18n.t('drag_drop:errors.processing_failed', {
        error: getErrorMessage(error),
      }));
    }
  }, []);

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
      // Keep the callbacks that accepted this drop across asynchronous reads.
      const dropFiles = onDropFilesRef.current;
      const dropPaths = onDropPathsRef.current;
      const canReusePath = canReuseDroppedPathRef.current;
      const dropLibraryItems = onDropLibraryImportsRef.current;
      const signal = readScope.current;
      if (!signal || signal.aborted) return;
      const version = spaceVersion.current;
      const startTime = performance.now();

      try {
        recordDroppedEntryKinds(explicitEntries);
        emitDebugEvent(zoneId, 'drop_received', 'info', `接收到 ${paths.length} 个文件路径`, {
          filePaths: paths,
          maxFiles: maxFiles || '无限制',
          maxFileSize: maxFileSize ? `${(maxFileSize / (1024 * 1024)).toFixed(1)}MB` : '无限制',
        });

        // Snapshot the raw event before another path's size check can outlive
        // the metadata cache or a subsequent drop can change its entries.
        const directories = new Set(paths.filter(path => lookupDroppedPathKind(path) === 'directory'));
        const { invoke } = await import('@tauri-apps/api/core');
        if (signal.aborted) return;
        const precheckedSizes = new Map<string, number>();
        // Only the same path is a duplicate. Files from different folders can
        // have the same name, length and MIME type but different contents.
        let directAttachmentPaths = [...new Set(paths)];

        if (dropLibraryItems) {
          const libraryImports: DroppedLibraryImportItem[] = [];
          const remaining: string[] = [];

          for (const itemPath of directAttachmentPaths) {
            if (signal.aborted) return;
            if (directories.has(itemPath)) {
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
            void importLibrary(dropLibraryItems, libraryImports, version, signal);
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
          if (signal.aborted) return;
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
            if (fileSize === undefined && (maxFileSize || dropPaths)) {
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

            if (dropPaths && fileSize !== undefined) {
              const candidate: DroppedPathFile = {
                path,
                name: finalFileName,
                mimeType,
                size: fileSize,
              };
              if (!canReusePath || canReusePath(candidate)) {
                acceptedPaths.push(candidate);
                emitDebugEvent(zoneId, 'file_converted', 'debug', `复用暂存路径: ${finalFileName}`, {
                  fileName: finalFileName,
                  fileSize: `${(fileSize / (1024 * 1024)).toFixed(2)}MB`,
                  mimeType,
                });
                continue;
              }
            }

            if (signal.aborted) return;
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

        if (signal.aborted) return;
        if (rejectedFiles.length > 0) {
          if (acceptedFiles.length || acceptedPaths.length) notifyRejectedDrops(rejectedFiles);
          emitDebugEvent(zoneId, 'validation_failed', 'warning', `${rejectedFiles.length} 个文件被拒绝`, {
            rejectedCount: rejectedFiles.length,
            rejectedFiles: rejectedFiles.slice(0, 5),
          });
        }

        if (acceptedPaths.length > 0) await dropPaths?.(acceptedPaths);
        if (signal.aborted) return;

        if (acceptedFiles.length > 0) {
          emitDebugEvent(zoneId, 'callback_invoked', 'debug', `调用 onDropFiles (${acceptedFiles.length} 个文件)`, {
            fileNames: acceptedFiles.map((f) => f.name),
          });

          await dropFiles(acceptedFiles);

          emitDebugEvent(zoneId, 'complete', 'info', `文件处理完成: ${acceptedFiles.length + acceptedPaths.length} 个成功, ${rejectedFiles.length} 个失败`, {
            successCount: acceptedFiles.length + acceptedPaths.length,
            rejectedCount: rejectedFiles.length,
            oversizeCount,
            overLimitCount,
            processingTime: `${(performance.now() - startTime).toFixed(2)}ms`,
          });
        } else if (acceptedPaths.length > 0) {
          emitDebugEvent(zoneId, 'complete', 'info', `文件处理完成: ${acceptedPaths.length} 个成功, ${rejectedFiles.length} 个失败`, {
            successCount: acceptedPaths.length,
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
        if (signal.aborted) return;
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
    [zoneId, maxFiles, maxFileSize, importLibrary],
  );

  const duplicateWebDrop = useNativeDropEvents({
    zoneId, enabled: isEnabled, element: dropZoneRef, sessionId, feedbackOnly,
    visible: isDropZoneVisible,
    onHover: (hover, payload) => {
      if (hover && (!payload.paths?.length || !matchesFeedbackExtensions(payload.paths, payload.entries))) return;
      setIsDragging(hover);
    },
    onDrop: processFilePaths,
  });

  const handleWebDrop = useCallback(
    async (dataTransfer: DataTransfer) => {
      const libraryHandler = onDropLibraryImportsRef.current;
      const dropFiles = onDropFilesRef.current;
      const signal = readScope.current;
      if (!signal || signal.aborted) return;
      const version = spaceVersion.current;
      const { files: incoming, directories, rejected } = libraryHandler
        ? await readBrowserDrop(dataTransfer, () => !signal.aborted)
        : { files: snapshotBrowserDrop(dataTransfer).files, directories: [], rejected: [] as string[] };
      if (signal.aborted) return;
      const libraryImports: DroppedLibraryImportItem[] = [...directories];
      let candidateFiles = incoming;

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
        void importLibrary(libraryHandler, libraryImports, version, signal);
      }

      notifyRejectedDrops(rejected);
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
        await dropFiles(files);
        emitDebugEvent(zoneId, 'complete', 'info', `文件处理完成 (Web fallback): ${files.length} 个`, {
          successCount: files.length,
        });
      } else if (candidateFiles.length > 0) {
        showGlobalNotification('warning', i18n.t('drag_drop:errors.unsupported_type'));
      }
    },
    [zoneId, maxFileSize, importLibrary],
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
      if (duplicateWebDrop(Array.from(e.dataTransfer.files))) {
        emitDebugEvent(zoneId, 'drop_received', 'debug', '原生 drop 已处理，跳过 Web 后备', {});
        return;
      }
      if (isEnabled && !feedbackOnly) {
        const signal = readScope.current;
        if (!signal || signal.aborted) return;
        void handleWebDrop(e.dataTransfer).catch(error => {
          if (!signal.aborted) showGlobalNotification('error', i18n.t('drag_drop:errors.processing_failed', {
            error: getErrorMessage(error),
          }));
        });
      }
    },
  };

  return { isDragging, dropZoneProps };
};
