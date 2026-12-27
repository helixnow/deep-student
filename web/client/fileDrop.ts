import { captureBrowserDrop } from '../shared/browserFileDrop.ts';
import { showFileTransfer, type TransferState } from './connectionBanner.ts';

export interface LaunchQueueFileHandle {
  getFile: () => Promise<File>;
  name?: string;
}

/** Empty paths check whether a failed attempt still has a destination. */
export type FileReceiver = (paths: string[]) => boolean | void;

class StageError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export async function stageBrowserFile(file: File, signal?: AbortSignal): Promise<string> {
  const response = await fetch(`/api/files/stage?name=${encodeURIComponent(file.name)}`, {
    method: 'POST',
    headers: {
      'Content-Type': file.type || 'application/octet-stream',
      'X-File-Name': encodeURIComponent(file.name),
    },
    body: file,
    credentials: 'same-origin',
    signal,
  });
  if (!response.ok) {
    const text = await response.text();
    throw new StageError(response.status, `Failed to stage file "${file.name}" (${response.status}): ${text}`);
  }
  const data = (await response.json()) as { stagedUploadId?: unknown };
  if (typeof data?.stagedUploadId !== 'string' || !/^[a-f0-9]{32}$/.test(data.stagedUploadId)) {
    throw new Error('Invalid file staging receipt');
  }
  // Existing pickers and drag targets classify the final component by extension.
  const leaf = file.name.split(/[\\/]/).pop()?.replace(/[\p{Cc}?]/gu, '_').trim();
  const name = leaf && leaf !== '.' && leaf !== '..' ? leaf : 'file.bin';
  return `dstu-staged:${data.stagedUploadId}/${name}`;
}

export function transferFiles(
  sources: (File | LaunchQueueFileHandle)[],
  receive: FileReceiver,
  { unsupportedFolders = [], busy }: { unsupportedFolders?: string[]; busy?: () => boolean } = {},
): void {
  const states: TransferState[] = [
    ...sources.map(() => 'pending' as const),
    ...unsupportedFolders.map(() => 'folder' as const),
  ];
  let active: AbortController | null = null;
  const panel = showFileTransfer(
    [...sources.map(source => source.name ?? ''), ...unsupportedFolders],
    () => void run(true),
    cancel,
  );

  function cancel() {
    if (!active) return;
    active.abort();
    for (const [i, state] of states.entries()) {
      if (state === 'queued' || state === 'pending' || state === 'ready' || state === 'failed') states[i] = 'cancelled';
    }
    panel.updateBatch(states);
  }

  function handoff(paths: string[]) {
    try {
      return panel.withoutOverlay(() => receive(paths) !== false);
    } catch {
      // A receiver may disappear or throw during synchronous dispatch. Do not
      // offer to resend paths it could already have consumed.
      return false;
    }
  }

  async function run(retry = false) {
    if (active) return;
    const queue = sources.flatMap((source, i) =>
      states[i] === 'pending' || states[i] === 'failed' ? [{ source, i }] : []);
    if (!queue.length || (retry && !handoff([]))) {
      for (const { i } of queue) states[i] = 'expired';
      panel.updateBatch(states);
      return;
    }
    if (retry && busy?.()) {
      panel.waitForImport();
      return;
    }
    const controller = new AbortController();
    active = controller;
    const { signal } = controller;
    window.addEventListener('pagehide', cancel, { once: true });
    for (const { i } of queue) states[i] = 'queued';
    panel.updateBatch(states);
    const paths: string[] = [];
    let next = 0;
    let completed = 0;
    // A large drop should not start hundreds of uploads or file reads at once.
    async function worker() {
      while (!signal.aborted && next < queue.length) {
        const { source, i } = queue[next++]!;
        states[i] = 'pending';
        panel.updateRow(i, states[i]);
        try {
          const file = 'getFile' in source ? await source.getFile() : source;
          if (signal.aborted) return;
          const path = await stageBrowserFile(file, signal);
          if (signal.aborted) return;
          paths[i] = path;
          states[i] = 'ready';
        } catch (error) {
          if (signal.aborted) return;
          states[i] = error instanceof StageError && error.status === 413 ? 'tooLarge' : 'failed';
        }
        panel.updateRow(i, states[i]!);
        panel.updateProgress(++completed, queue.length);
      }
    }
    try {
      await Promise.all(Array.from({ length: Math.min(queue.length, 4) }, worker));
      if (signal.aborted) return;
      // Preserve source order. Retry only failures, never hand off a sent item twice.
      const delivered = handoff(paths.filter(Boolean));
      for (const { i } of queue) {
        if (!delivered && states[i] !== 'tooLarge') states[i] = 'expired';
        else if (states[i] === 'ready') states[i] = 'sent';
      }
    } finally {
      window.removeEventListener('pagehide', cancel);
      active = null;
      if (!signal.aborted) panel.updateBatch(states);
    }
  }
  void run();
}

type DropTarget = () => boolean;
type Emit = (event: string, payload: unknown, ids?: number[]) => boolean;

// Entries and File objects are available only during dispatch. Retain each
// once for the DOM directory reader, including loose files in a mixed drop.
function readDrop(data: DataTransfer) {
  const files = Array.from(data.files ?? []);
  const items = Array.from(data.items ?? []).filter(item => item.kind === 'file');
  const folders: string[] = [];
  const loose: File[] = [];
  const roots = items.map(item => {
    try { return item.webkitGetAsEntry?.() ?? null; } catch { return null; }
  });
  // FileList can either include a placeholder per folder or list loose files
  // only. Match by index within the correct list, never by basename or size.
  const looseOnly = files.length === roots.filter(entry => !entry?.isDirectory).length;
  let fileIndex = 0;
  const entries = items.map((item, index) => {
    const entry = roots[index];
    let file: File | undefined;
    if (entry?.isDirectory) {
      folders.push(entry.name);
    } else {
      file = files[looseOnly ? fileIndex++ : index];
      try { file = item.getAsFile?.() ?? file; } catch { /* Keep the FileList fallback. */ }
      if (file) loose.push(file);
    }
    return { kind: 'file', webkitGetAsEntry: () => entry, getAsFile: () => file };
  });
  // A file-only composer ignores items. Never expose a directory placeholder
  // (which can itself have a supported extension) as a zero-byte attachment.
  const regularFiles = [...new Set(folders.length || !files.length ? loose : files)];
  return {
    files: regularFiles,
    folders,
    relative: regularFiles.some(file => file.webkitRelativePath?.includes('/')),
    snapshot: { types: ['Files'], files: regularFiles, items: entries },
  };
}

function isFileDrag(e: DragEvent) {
  const data = e.dataTransfer;
  return !!data && (Array.from(data.types ?? []).includes('Files') || !!data.files?.length
    || Array.from(data.items ?? []).some(item => item.kind === 'file'));
}

// Keep target listeners and the native default action. An ancestor drop zone
// would otherwise consume text edits, and the global file guard cancels the
// browser's built-in drop on a file input.
function shouldBridge(e: DragEvent) {
  const files = isFileDrag(e);
  const target = e.composedPath()[0];
  if (!(target instanceof Element)) return files;
  const fileInput = target instanceof HTMLInputElement && target.type === 'file';
  const textEdit = !files && target.closest('.unified-drag-drop-zone')
    && target.closest('input, textarea, [contenteditable="true"]');
  if (!fileInput && !textEdit) return files;
  target.addEventListener(e.type, event => event.stopPropagation(), { once: true });
  return false;
}

export function installBrowserFileDrop(emit: Emit, listenerIds: () => number[]) {
  let hovering: { x: number; y: number } | null = null;
  let forwarded: Event | null = null;
  const leave = () => {
    if (hovering) emit('tauri://drag-leave', null);
    hovering = null;
  };
  const positionOf = (e: DragEvent) => {
    const dpr = window.devicePixelRatio || 1;
    return { x: e.clientX * dpr, y: e.clientY * dpr };
  };
  const hover = (e: DragEvent) => {
    if (!shouldBridge(e)) return leave();
    const position = positionOf(e);
    hovering = position;
    if (e.type === 'dragenter') emit('tauri://drag-enter', { paths: [], position });
    else emit('tauri://drag-over', { position });
  };
  window.addEventListener('dragenter', hover, true);
  window.addEventListener('dragover', hover, true);
  window.addEventListener('dragleave', e => { if (!e.relatedTarget) leave(); }, true);
  window.addEventListener('dragend', leave, true);
  window.addEventListener('blur', leave);

  // Observe the same receiver set that captureBrowserDrop uses to validate
  // acknowledgement. Its members are stable per view, folder and session.
  const captureAt = (position: { x: number; y: number }) => {
    const tested = emit('tauri://drag-over', { position });
    let original = new Set<DropTarget>();
    window.addEventListener('ds:web-drop-targets', event => {
      original = (event as CustomEvent<Set<DropTarget>>).detail;
    }, { once: true });
    const deliver = captureBrowserDrop();
    emit('tauri://drag-leave', null);
    return { deliver, tested, receiver: tested && original.size === 1 ? [...original][0] : undefined };
  };

  window.addEventListener('drop', e => {
    if (e === forwarded || !e.dataTransfer) return;
    if (!shouldBridge(e)) return leave();
    const ids = listenerIds();
    if (!ids.length) return leave();
    const position = positionOf(e);
    const target = e.target instanceof Element ? e.target : null;
    hovering = null;
    const { deliver, receiver, tested } = captureAt(position);
    const zone = target?.closest('.unified-drag-drop-zone, .unified-input-docked');

    // A metadata subscription alone must never cause an HTTP upload. Legacy
    // window-level drops have no DOM target and use listener IDs plus acknowledgement.
    if (target && !receiver) {
      // Leave local DOM handlers (including the web editor) alone. Never let
      // a hidden or inert bridge receiver bypass its own hit test via fallback.
      if (tested && zone) {
        e.preventDefault();
        e.stopPropagation();
      }
      return;
    }
    const busy = () => zone?.getAttribute('data-processing') === 'true';
    if (busy()) return; // The zone explains that an import is already running.
    const { files, folders, relative, snapshot } = readDrop(e.dataTransfer);
    if (folders.length || relative) {
      // Each HTTP receipt represents a single file. Only the DOM receiver can
      // preserve the tree and bind mixed files to the same import destination.
      const composers = target?.closest('.chat-v2')?.querySelectorAll('.unified-input-docked');
      const destination = zone?.matches('[data-zone-id="learning-hub-finder"], .unified-input-docked')
        ? zone : !zone && composers?.length === 1 ? composers[0] : null;
      if (destination) {
        // A chat accepts drops on the message history as well as the composer.
        // Dispatch once to its own DOM handler, never to another window.
        e.preventDefault();
        e.stopPropagation();
        forwarded = new Event('drop', { bubbles: true, cancelable: true });
        // In Finder, entries describe the entire gesture. A second flat list
        // of only the loose names looks like a duplicate of the next path drop.
        // Attachment-only composers still need those loose File objects.
        const byEntry = folders.length > 0 && destination.matches('[data-zone-id="learning-hub-finder"]');
        Object.defineProperty(forwarded, 'dataTransfer', { value: byEntry ? { ...snapshot, files: [] } : snapshot });
        try { destination.dispatchEvent(forwarded); } finally { forwarded = null; }
        return;
      }
    }
    if (!files.length && !folders.length) return;
    e.preventDefault();
    e.stopPropagation();
    transferFiles(files, paths => {
      try {
        if (!listenerIds().some(id => ids.includes(id))) return false;
        if (target && captureAt(position).receiver !== receiver) return false;
        if (!paths.length) return true;
        return deliver(() => emit('tauri://drag-drop', { paths, position }, ids));
      } finally {
        // An earlier upload can finish during a new drag.
        if (hovering) emit('tauri://drag-over', { position: hovering });
      }
    }, { unsupportedFolders: folders, busy });
  }, true);
}
