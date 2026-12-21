import React, { useRef } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { UnifiedDragDropZone, FILE_TYPES } from '../UnifiedDragDropZone';
import { useTauriDragAndDrop } from '@/hooks/useTauriDragAndDrop';
import { captureBrowserDrop } from '../../../../web/shared/browserFileDrop';
import { STUDY_SPACE_CHANGED_EVENT } from '@/shared/study-space/types';

type Payload = {
  type: 'enter' | 'over' | 'drop' | 'leave';
  position?: { x: number; y: number };
  paths?: string[];
  entries?: { path: string; kind: 'file' | 'directory' }[];
};
type Listener = (event: { payload: Payload }) => void;
const mocks = vi.hoisted(() => ({
  invoke: vi.fn(), notify: vi.fn(), listen: vi.fn(), webview: vi.fn(),
  handlers: new Set<Listener>(), passive: new Map<string, Set<Listener>>(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@tauri-apps/api/webview', () => ({ getCurrentWebview: vi.fn(() => ({ onDragDropEvent: mocks.webview })) }));
vi.mock('@/utils/guardedListen', () => ({ guardedListen: mocks.listen }));
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: mocks.notify }));
vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});

let time = Date.now();
beforeEach(() => {
  vi.clearAllMocks();
  time += 2000;
  vi.spyOn(Date, 'now').mockReturnValue(time);
  mocks.invoke.mockImplementation(async (cmd: string) => cmd === 'get_file_size' ? 3 : new Uint8Array([1, 2, 3]));
  mocks.webview.mockImplementation(async (fn: Listener) => {
    mocks.handlers.add(fn);
    return () => mocks.handlers.delete(fn);
  });
  mocks.listen.mockImplementation(async (event: string, fn: Listener) => {
    const handlers = mocks.passive.get(event) ?? new Set();
    mocks.passive.set(event, handlers);
    handlers.add(fn);
    return () => handlers.delete(fn);
  });
});
afterEach(() => {
  cleanup();
  mocks.handlers.clear();
  mocks.passive.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function geometry(el: HTMLElement, x = 0) {
  Object.defineProperties(el, { offsetWidth: { value: 160 }, offsetHeight: { value: 100 } });
  el.getBoundingClientRect = () => new DOMRect(x, 0, 160, 100);
}
const zone = () => document.querySelector<HTMLElement>('[data-zone-id]')!;
const flush = () => act(async () => { await Promise.resolve(); });
function emit(payload: Payload) {
  for (const fn of Array.from(mocks.handlers)) fn({ payload });
}
const drop = (path = '/test.png', x = 30) => emit({ type: 'drop', paths: [path], position: { x, y: 20 } });
function Chat({ files, library, session = 'main', enabled = true }: {
  files: (files: File[]) => void;
  library?: Parameters<typeof useTauriDragAndDrop>[0]['onDropLibraryImports'];
  session?: string;
  enabled?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const { dropZoneProps, isDragging } = useTauriDragAndDrop({
    dropZoneRef: ref, onDropFiles: files, onDropLibraryImports: library, isEnabled: enabled,
    sessionId: session, maxFileSize: 1024, maxFiles: 2,
  });
  return <div data-testid={session} data-dragging={isDragging} ref={ref} {...dropZoneProps} />;
}

function directory(name: string, pages: unknown[][]) {
  return {
    name, isDirectory: true,
    createReader: () => ({ readEntries: (read: (items: unknown[]) => void) => read(pages.shift() ?? []) }),
  };
}
const item = (entry: unknown, fallback?: File) => ({
  kind: 'file', webkitGetAsEntry: () => entry, getAsFile: () => fallback,
});
const fileEntry = (file: File) => ({ name: file.name, isFile: true, file: (read: (f: File) => void) => read(file) });

describe('native drag listener lifetime', () => {
  it('disposes a listener that resolves after unmount, even under strict effect replay', async () => {
    const deferred = Promise.withResolvers<void>();
    const dispose = vi.fn();
    mocks.webview.mockImplementation(async () => { await deferred.promise; return dispose; });
    const view = render(<React.StrictMode><UnifiedDragDropZone zoneId="one" onFilesDropped={vi.fn()} /></React.StrictMode>);
    await flush();
    view.unmount();
    await act(async () => { deferred.resolve(); });
    expect(mocks.webview).toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledTimes(mocks.webview.mock.calls.length);
    for (const handlers of mocks.passive.values()) expect(handlers.size).toBe(0);
  });

  it('keeps native registrations stable through hover, rerender and metadata delivery', async () => {
    const paths = vi.fn();
    const ui = () => <UnifiedDragDropZone zoneId="one" onPathsDropped={paths}
      acceptedFileTypes={[FILE_TYPES.IMAGE]} onFilesDropped={vi.fn()} />;
    const view = render(ui());
    geometry(zone());
    await flush();
    await act(async () => { emit({ type: 'over', position: { x: 10, y: 10 } }); });
    expect(zone().dataset.dragging).toBe('true');
    view.rerender(ui());
    await act(async () => { emit({ type: 'over', position: { x: 300, y: 10 } }); });
    expect(zone().dataset.dragging).toBe('false');
    expect(mocks.webview).toHaveBeenCalledTimes(1);
    await act(async () => {
      for (const fn of mocks.passive.get('tauri://drag-drop') ?? []) {
        fn({ payload: { type: 'drop', entries: [{ path: '/Folder', kind: 'directory' }] } });
      }
      drop('/Folder');
    });
    expect(paths).toHaveBeenCalledWith(['/Folder']);
  });

  it('uses the accepted callback across file reads and cancels a pending read on unmount', async () => {
    const size = Promise.withResolvers<number>();
    mocks.invoke.mockReturnValueOnce(size.promise);
    const a = vi.fn(), b = vi.fn();
    const view = render(<UnifiedDragDropZone zoneId="one" onFilesDropped={a} />);
    geometry(zone());
    await flush();
    await act(async () => { drop(); });
    view.rerender(<UnifiedDragDropZone zoneId="one" onFilesDropped={b} />);
    await act(async () => { size.resolve(3); });
    expect(a).toHaveBeenCalledOnce();
    expect(b).not.toHaveBeenCalled();
    const wait = Promise.withResolvers<number>();
    mocks.invoke.mockReturnValueOnce(wait.promise);
    await act(async () => { drop('/other.png'); });
    view.unmount();
    await act(async () => { wait.resolve(3); });
    expect(b).not.toHaveBeenCalled();
  });

  it('rejects a staged dispatch while busy and allows a retry after a callback failure', async () => {
    const upload = Promise.withResolvers<void>();
    const paths = vi.fn().mockReturnValueOnce(upload.promise);
    const files = vi.fn(), error = vi.fn();
    render(<UnifiedDragDropZone zoneId="one" onPathsDropped={paths} onFilesDropped={files} onError={error} />);
    geometry(zone());
    await flush();
    await act(async () => { drop(); });
    expect(paths).toHaveBeenCalledOnce();
    await act(async () => { expect(captureBrowserDrop()(() => drop('/second.png'))).toBe(false); });
    await act(async () => { upload.reject(new Error('busy')); });
    expect(files).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledOnce();
    await act(async () => { drop(); });
    expect(paths).toHaveBeenCalledTimes(2);
  });
});

describe('drop ownership across visible surfaces', () => {
  it('only hands off to the topmost target at physical coordinates', async () => {
    vi.stubGlobal('devicePixelRatio', 2);
    const finder = vi.fn(), first = vi.fn(), second = vi.fn();
    render(<>
      <UnifiedDragDropZone zoneId="one" onFilesDropped={finder}><span>content</span></UnifiedDragDropZone>
      <Chat files={first} session="first" /><Chat files={second} session="second" />
    </>);
    geometry(zone());
    geometry(screen.getByTestId('first'));
    geometry(screen.getByTestId('second'), 160);
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => screen.getByText('content') });
    try {
      await flush();
      await act(async () => { drop('/report.png', 200); });
      await waitFor(() => expect(finder).toHaveBeenCalledOnce());
      expect(first).not.toHaveBeenCalled();
      expect(second).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(document, 'elementFromPoint');
    }
  });

  it('does not let a native drop in one zone swallow an unrelated browser drop in another', async () => {
    const first = vi.fn(), second = vi.fn();
    render(<><Chat files={first} session="first" /><Chat files={second} session="second" /></>);
    geometry(screen.getByTestId('first'));
    geometry(screen.getByTestId('second'), 160);
    await flush();
    await act(async () => { drop(); });
    await waitFor(() => expect(first).toHaveBeenCalledOnce());
    const file = new File(['A'], 'next.txt');
    fireEvent.drop(screen.getByTestId('second'), { dataTransfer: { types: ['Files'], files: [file] } });
    await flush();
    expect(second).toHaveBeenCalledTimes(1);
    expect(second.mock.calls[0][0][0]).toBe(file);
  });

  it('ignores delayed callbacks from a disposed session and clears an active hover on disable', async () => {
    const files = vi.fn();
    const view = render(<Chat files={files} />);
    geometry(screen.getByTestId('main'));
    await flush();
    const stale = [...mocks.handlers][0];
    await act(async () => { emit({ type: 'enter', paths: ['/test.png'] }); });
    expect(screen.getByTestId('main').dataset.dragging).toBe('true');
    view.rerender(<Chat files={files} enabled={false} />);
    expect(screen.getByTestId('main').dataset.dragging).toBe('false');
    view.rerender(<Chat files={files} session="next" />);
    await act(async () => { stale({ payload: { type: 'drop', paths: ['/test.png'] } }); });
    expect(files).not.toHaveBeenCalled();
    expect(mocks.invoke).not.toHaveBeenCalled();
  });
});

describe('browser directory traversal', () => {
  it('retains paged nested paths and a loose file with a null entry, skipping an unreadable sibling', async () => {
    const files = vi.fn(), library = vi.fn();
    render(<Chat files={files} library={library} />);
    const loose = new File(['A'], 'loose.txt');
    const child = new File(['B'], 'lesson.txt');
    const bad = { isFile: true, name: 'broken.txt', file: (_: unknown, fail: (e: Error) => void) => fail(new Error('denied')) };
    const folder = directory('Course', [[bad], [directory('Class', [[fileEntry(child)]])]]);
    fireEvent.drop(screen.getByTestId('main'), { dataTransfer: {
      types: ['Files'], files: [new File([], 'Course'), loose], items: [item(folder), item(null, loose)],
    } });
    await flush();
    expect(library).toHaveBeenCalledExactlyOnceWith([{
      source: 'web-directory', dirName: 'Course', files: [{ file: child, relativePath: 'Class/lesson.txt' }],
    }]);
    expect(files).toHaveBeenCalledExactlyOnceWith([loose]);
    expect(mocks.notify).toHaveBeenCalledWith('warning', expect.stringContaining('broken.txt'));
  });

  it('delivers the nested and flat files as one Finder batch without a placeholder', async () => {
    const files = vi.fn();
    const paths = Object.assign(vi.fn(), { library: { target: {}, extensions: new Set<string>() } });
    render(<UnifiedDragDropZone zoneId="learning-hub-finder" onPathsDropped={paths} onFilesDropped={files} />);
    const child = new File(['A'], 'inner.md');
    const loose = new File(['B'], 'flat.csv');
    fireEvent.drop(zone(), { dataTransfer: {
      types: ['Files'], files: [new File([], 'Course'), loose],
      items: [item(directory('Course', [[fileEntry(child)]])), item(fileEntry(loose), loose)],
    } });
    await flush();
    expect(files).toHaveBeenCalledOnce();
    const received = files.mock.calls[0][0] as File[];
    expect(received.map(f => [f.name, f.webkitRelativePath || ''])).toEqual([['inner.md', 'Course/inner.md'], ['flat.csv', '']]);
  });

  it('does not resolve a previous space’s directory into the newly active space', async () => {
    const files = vi.fn(), library = vi.fn();
    render(<Chat files={files} library={library} />);
    const pending = Promise.withResolvers<unknown[]>();
    let first = true;
    const folder = { name: 'work', isDirectory: true, createReader: () => ({
      readEntries: (read: (items: unknown[]) => void) => {
        if (first) { first = false; void pending.promise.then(read); }
        else read([]);
      },
    }) };
    fireEvent.drop(screen.getByTestId('main'), { dataTransfer: {
      types: ['Files'], files: [new File([], 'work')], items: [item(folder)],
    } });
    window.dispatchEvent(new CustomEvent(STUDY_SPACE_CHANGED_EVENT, { detail: { spaceId: 'beta' } }));
    await act(async () => { pending.resolve([fileEntry(new File(['text'], 'chapter.md'))]); });
    expect(library).not.toHaveBeenCalled();
  });
});

describe('bridge compatibility and recovery', () => {
  it('does not accept an old browser attempt after changing study space', async () => {
    const files = vi.fn();
    render(<Chat files={files} library={vi.fn()} />);
    geometry(screen.getByTestId('main'));
    await flush();
    const deliver = captureBrowserDrop();
    act(() => { window.dispatchEvent(new CustomEvent(STUDY_SPACE_CHANGED_EVENT, { detail: { spaceId: 'beta' } })); });
    await act(async () => { expect(deliver(() => drop())).toBe(false); });
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it('keeps the original chat surface droppable above its input, including PWA opens', async () => {
    const files = vi.fn();
    render(<div className="chat-v2"><div>conversation</div><Chat files={files} /></div>);
    geometry(screen.getByTestId('main'), 160);
    geometry(screen.getByText('conversation').parentElement!);
    await flush();
    await act(async () => { drop('/in-chat.txt', 15); });
    await waitFor(() => expect(files).toHaveBeenCalledOnce());
    await act(async () => {
      expect(captureBrowserDrop()(() => emit({ type: 'drop', position: { x: 0, y: 0 }, paths: ['/launched.txt'] }))).toBe(true);
    });
    expect(files).toHaveBeenCalledTimes(2);
  });

  it('keeps independent file callbacks when a directory handler rejects', async () => {
    const directories = vi.fn().mockRejectedValue(new Error('directory failed'));
    const files = vi.fn();
    render(<UnifiedDragDropZone zoneId="mixed" onDirectoriesDropped={directories} onFilesDropped={files} />);
    geometry(zone());
    await flush();
    await act(async () => {
      emit({ type: 'drop', paths: ['/tree', '/ok.png'], entries: [{ path: '/tree', kind: 'directory' }] });
    });
    expect(directories).toHaveBeenCalledOnce();
    expect(files).toHaveBeenCalledOnce();
    expect(mocks.notify).toHaveBeenCalledWith('error', expect.stringContaining('processing_failed'));
  });

  it('uses the legacy target handshake and disposes late fallback subscriptions', async () => {
    mocks.webview.mockRejectedValueOnce(new Error('legacy'));
    const files = vi.fn();
    const view = render(<UnifiedDragDropZone zoneId="legacy" onFilesDropped={files} />);
    geometry(zone());
    await flush();
    const handler = [...mocks.passive.get('tauri://file-drop')!][0];
    expect(handler).toBeTypeOf('function');
    await act(async () => {
      expect(captureBrowserDrop()(() => handler({ payload: { type: 'drop', paths: ['/legacy.png'] } }))).toBe(true);
    });
    expect(files).toHaveBeenCalledOnce();
    view.unmount();
    await act(async () => { handler({ payload: { type: 'drop', paths: ['/late.png'] } }); });
    expect(files).toHaveBeenCalledOnce();
    for (const handlers of mocks.passive.values()) expect(handlers.size).toBe(0);
  });
});

describe('async reads and overlay feedback', () => {
  it('snapshots raw directory kinds before a preceding media size lookup outlives the cache', async () => {
    const size = Promise.withResolvers<number>();
    const library = vi.fn(), files = vi.fn();
    mocks.invoke.mockReturnValueOnce(size.promise);
    render(<Chat files={files} library={library} />);
    geometry(screen.getByTestId('main'));
    await flush();
    await act(async () => {
      for (const fn of mocks.passive.get('tauri://drag-drop') ?? []) {
        fn({ payload: { type: 'drop', entries: [{ path: '/delayed', kind: 'directory' }] } });
      }
      emit({ type: 'drop', paths: ['/video.mp4', '/delayed'] });
    });
    time += 12_000;
    vi.mocked(Date.now).mockReturnValue(time);
    await act(async () => { size.resolve(3); });
    expect(files).toHaveBeenCalledOnce();
    expect(library).toHaveBeenCalledExactlyOnceWith([{ source: 'native-directory', path: '/delayed', name: 'delayed' }]);
  });

  it('does not resume a disabled chat read after re-enabling in a new session', async () => {
    const size = Promise.withResolvers<number>();
    mocks.invoke.mockReturnValueOnce(size.promise);
    const files = vi.fn();
    const view = render(<Chat files={files} />);
    geometry(screen.getByTestId('main'));
    await flush();
    await act(async () => { drop('/slow.png'); });
    view.rerender(<Chat files={files} enabled={false} />);
    view.rerender(<Chat files={files} session="new" />);
    await act(async () => { size.resolve(3); });
    expect(files).not.toHaveBeenCalled();
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
  });

  it('reports one failed library handler without losing the loose files', async () => {
    const files = vi.fn(), library = vi.fn().mockRejectedValue(new Error('offline'));
    render(<Chat files={files} library={library} />);
    geometry(screen.getByTestId('main'));
    await flush();
    await act(async () => {
      emit({ type: 'drop', paths: ['/bad-dir', '/ok.png'], entries: [{ path: '/bad-dir', kind: 'directory' }] });
    });
    expect(mocks.notify).toHaveBeenCalledWith('error', expect.stringContaining('processing_failed'));
    expect(files).toHaveBeenCalledOnce();
  });

  it.each([[360, 780], [430, 900], [844, 390], [512, 640]])('allows a long overlay to wrap without taking focus at %i × %i', (width, height) => {
    vi.stubGlobal('innerWidth', width);
    vi.stubGlobal('innerHeight', height);
    const hint = width === 360 || width === 844 ? '拖入文件到'.repeat(13) : 'AnUnusuallyLongFolderName'.repeat(5);
    render(<UnifiedDragDropZone zoneId="hint" customOverlayText={hint} onFilesDropped={vi.fn()}>
      <button>Choose files</button>
    </UnifiedDragDropZone>);
    const button = screen.getByRole('button');
    button.focus();
    fireEvent.dragEnter(zone(), { dataTransfer: { types: ['Files'] } });
    const overlay = screen.getByRole('status');
    expect(overlay.textContent).toContain(hint);
    expect(overlay.className).toContain('[overflow-wrap:anywhere]');
    expect(overlay.className).toContain('pointer-events-none');
    expect(document.activeElement).toBe(button);
    fireEvent.dragEnd(document);
    expect(screen.queryByRole('status')).toBeNull();
  });
});

describe('staged receiver movement', () => {
  it('does not hand a delayed Web drop to another already-visible zone that moved under the pointer', async () => {
    const a = vi.fn(), b = vi.fn();
    render(<><Chat files={a} session="a" /><Chat files={b} session="b" /></>);
    const first = screen.getByTestId('a');
    const second = screen.getByTestId('b');
    geometry(first);
    geometry(second, 160);
    await flush();
    await act(async () => { emit({ type: 'over', position: { x: 30, y: 20 } }); });
    const deliver = captureBrowserDrop();
    first.getBoundingClientRect = () => new DOMRect(160, 0, 160, 100);
    second.getBoundingClientRect = () => new DOMRect(0, 0, 160, 100);
    await act(async () => { expect(deliver(() => drop())).toBe(false); });
    expect(a).not.toHaveBeenCalled();
    expect(b).not.toHaveBeenCalled();
  });

  it('suppresses a duplicate DOM echo that lacks the native directory placeholder', async () => {
    const files = vi.fn(), library = vi.fn();
    render(<Chat files={files} library={library} />);
    const el = screen.getByTestId('main');
    geometry(el);
    await flush();
    await act(async () => {
      emit({ type: 'drop', paths: ['/folder', '/loose.png'], entries: [{ path: '/folder', kind: 'directory' }] });
      fireEvent.drop(el, { dataTransfer: { types: ['Files'], files: [new File(['abc'], 'loose.png')] } });
    });
    expect(library).toHaveBeenCalledOnce();
    expect(files).toHaveBeenCalledOnce();
  });
});

describe('host drop gestures', () => {
  function mountChat() {
    const files = vi.fn();
    const view = render(<Chat files={files} />);
    const el = screen.getByTestId('main');
    geometry(el);
    const dom = (file = new File(['xyz'], 'test.png')) =>
      fireEvent.drop(el, { dataTransfer: { types: ['Files'], files: [file] } });
    return { el, files, dom, view };
  }

  it.each(['dragenter', 'dragover', 'dragleave', 'dragend', 'blur', 'pagehide', STUDY_SPACE_CHANGED_EVENT])(
    'accepts a fresh same-name DOM drop after %s', async boundary => {
      const { el, files, dom } = mountChat();
      await act(async () => { drop(); });
      const event = new Event(boundary, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: { types: ['Files'] } });
      fireEvent(boundary.startsWith('drag') ? el : window, event);
      const next = new File(['new'], 'test.png');
      dom(next);
      expect(files).toHaveBeenCalledTimes(2);
      expect(files).toHaveBeenLastCalledWith([next]);
    },
  );

  it.each(['enter', 'over', 'leave'] as const)('accepts a fresh same-name path after native %s', async type => {
    const { files, dom } = mountChat();
    dom();
    await act(async () => {
      emit({ type, position: { x: 20, y: 30 } });
      drop('/another/test.png');
    });
    expect(files).toHaveBeenCalledTimes(2);
    expect(mocks.invoke).toHaveBeenCalledWith('read_file_bytes', { path: '/another/test.png' });
  });

  it('ends a visible hover if the host loses the drag without delivering another event', async () => {
    const { el } = mountChat();
    fireEvent.dragEnter(el, { dataTransfer: { types: ['Files'] } });
    expect(el.dataset.dragging).toBe('true');
    fireEvent(window, new Event('blur'));
    expect(el.dataset.dragging).toBe('false');
    await act(async () => { emit({ type: 'enter', paths: ['/test.png'] }); });
    expect(el.dataset.dragging).toBe('true');
    fireEvent.dragEnd(document);
    expect(el.dataset.dragging).toBe('false');
  });

  it.each(['native', 'dom'])('pairs a delayed %s echo only once and accepts the next gesture', async first => {
    const { files, dom } = mountChat();
    const native = () => drop('/one/test.png');
    const [start, echo] = first === 'native' ? [native, dom] : [dom, native];
    await act(async () => { start(); });
    vi.mocked(Date.now).mockReturnValue(time + 2000);
    await act(async () => { echo(); });
    expect(files).toHaveBeenCalledOnce();
    await act(async () => { echo(); });
    expect(files).toHaveBeenCalledTimes(2);
  });

  it('distinguishes equal basenames when the host exposes a File path', async () => {
    const { files, dom } = mountChat();
    await act(async () => { drop('/one/test.png'); });
    dom(Object.assign(new File(['abc'], 'test.png'), { path: '/two/test.png' }));
    expect(files).toHaveBeenCalledTimes(2);
  });

  it('keeps repeat gestures and a new session independent of the previous channel', async () => {
    const { files, dom, view } = mountChat();
    const next = vi.fn();
    await act(async () => { drop(); drop(); await vi.dynamicImportSettled(); });
    expect(files).toHaveBeenCalledTimes(2);
    view.rerender(<Chat files={next} session="next" />);
    dom();
    dom();
    expect(next).toHaveBeenCalledTimes(2);
    expect(files).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])('filters directory placeholders from direct DOM attachments (placeholder %s)', placeholder => {
    const { el, files } = mountChat();
    const a = new File(['one'], 'same.png', { lastModified: 1 });
    const b = new File(['two'], 'same.png', { lastModified: 1 });
    const folder = directory('photos.png', []);
    const reader = vi.spyOn(folder, 'createReader');
    const entries = [item(folder), item(null), item(null), item(null)];
    const loose = [a, a, b];
    fireEvent.drop(el, { dataTransfer: {
      types: ['Files'], files: placeholder ? [new File([], folder.name), ...loose] : loose, items: entries,
    } });
    expect(reader).not.toHaveBeenCalled();
    expect(files).toHaveBeenCalledOnce();
    expect(files.mock.calls[0][0]).toHaveLength(2);
    expect(files.mock.calls[0][0][0]).toBe(a);
    expect(files.mock.calls[0][0][1]).toBe(b);
  });

  it('does not carry a visible hover into a replacement session', () => {
    const { el, view } = mountChat();
    fireEvent.dragEnter(el, { dataTransfer: { types: ['Files'] } });
    expect(el.dataset.dragging).toBe('true');
    view.rerender(<Chat files={vi.fn()} session="next" />);
    expect(el.dataset.dragging).toBe('false');
  });

  it('handles a surviving Webview callback and its fallback delivery once after partial subscription failure', async () => {
    mocks.webview.mockImplementationOnce(async (fn: Listener) => {
      mocks.handlers.add(fn);
      throw new Error('leave registration failed after drop registered');
    });
    const { files } = mountChat();
    await flush();
    const payload: Payload = { type: 'drop', paths: ['/once.png'] };
    await act(async () => {
      emit(payload);
      for (const handler of mocks.passive.get('tauri://drag-drop')!) handler({ payload });
      await vi.dynamicImportSettled();
    });
    expect(files).toHaveBeenCalledOnce();
  });

  it('pairs both legacy event names and the DOM echo, then accepts a new path with the same basename', async () => {
    mocks.webview.mockRejectedValueOnce(new Error('legacy'));
    const { files, dom } = mountChat();
    await flush();
    const send = (event: string, path: string) => {
      for (const handler of mocks.passive.get(event)!) handler({ payload: { type: 'drop', paths: [path] } });
    };
    await act(async () => {
      send('tauri://drag-drop', '/a/test.png');
      dom();
      send('tauri://file-drop', '/a/test.png');
      await vi.dynamicImportSettled();
    });
    expect(files).toHaveBeenCalledOnce();
    await act(async () => {
      send('tauri://file-drop', '/b/test.png');
      send('tauri://drag-drop', '/c/test.png');
      await vi.dynamicImportSettled();
    });
    expect(files).toHaveBeenCalledTimes(3);
  });

  it('receives directory kinds with the paths even when the Webview helper would strip them', async () => {
    const raw = new Map<string, Listener>();
    const listen = async (name: string, handler: Listener) => {
      raw.set(name, handler);
      return () => raw.delete(name);
    };
    vi.mocked(getCurrentWebview).mockReturnValueOnce({
      listen, onDragDropEvent: mocks.webview,
    } as unknown as ReturnType<typeof getCurrentWebview>);
    const files = vi.fn(), library = vi.fn();
    const view = render(<Chat files={files} library={library} />);
    const el = screen.getByTestId('main');
    geometry(el);
    await flush();
    const paths = ['/Study', '/a/test.png'];
    await act(async () => {
      // The helper publishes only paths. Raw entries can arrive after it.
      emit({ type: 'drop', paths });
      const payload: Payload = { type: 'drop', paths, entries: [{ path: '/Study', kind: 'directory' }] };
      raw.get('tauri://drag-drop')?.({ payload });
      for (const handler of mocks.passive.get('tauri://drag-drop') ?? []) handler({ payload });
      fireEvent.drop(el, { dataTransfer: { types: ['Files'], files: [new File(['abc'], 'test.png')] } });
      await vi.dynamicImportSettled();
    });
    expect(library).toHaveBeenCalledExactlyOnceWith([{ source: 'native-directory', path: '/Study', name: 'Study' }]);
    expect(files).toHaveBeenCalledOnce();
    view.unmount();
    expect(raw.size).toBe(0);
  });
});
