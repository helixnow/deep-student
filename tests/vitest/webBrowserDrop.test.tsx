import React, { useRef } from 'react';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { bootstrapWebClient } from '../../web/client/bootstrap';
import { answerDeviceProbe } from '../../web/tests/device-probe-fixture';
import type { BridgeTransport } from '../../electron/preload/bridge';
import type { MainToRenderer } from '../../electron/shell/bridge-messages';
import { UnifiedDragDropZone } from '@/components/shared/UnifiedDragDropZone';
import { useTauriDragAndDrop } from '@/hooks/useTauriDragAndDrop';

type DragListener = (event: { payload: unknown }) => void;
const bridge = vi.hoisted(() => ({
  listeners: new Set<DragListener>(), notify: vi.fn(), invoke: vi.fn(),
  install: vi.fn<(transport: BridgeTransport) => void>(),
}));
vi.mock('../../electron/preload/bridge', () => ({ installTauriBridge: bridge.install }));
vi.mock('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({ onDragDropEvent: async (listener: DragListener) => {
    bridge.listeners.add(listener);
    return () => bridge.listeners.delete(listener);
  } }),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: bridge.invoke }));
vi.mock('@/utils/guardedListen', () => ({ guardedListen: async () => () => {} }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: bridge.notify }));
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

class Socket extends EventTarget {
  static OPEN = 1;
  static CONNECTING = 0;
  static instances: Socket[] = [];
  readyState = 0;
  constructor() {
    super();
    queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new Event('open')); });
    Socket.instances.push(this);
  }
  send(data: unknown) { answerDeviceProbe(this, data); }
  listen(event: string, eventId: number) {
    const frame: MainToRenderer = { type: 'listen-js', event, eventId, handlerId: eventId, target: { kind: 'Any' } };
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) }));
  }
}

const post = vi.fn();
let hit: Element | null;
const emitted = vi.fn();
const stagedId = (hex: string) => hex.repeat(32);
const stagedPath = (hex: string, name: string) => `dstu-staged:${stagedId(hex)}/${name}`;
const stage = (hex = '0') => ({ ok: true, json: async () => ({ stagedUploadId: hex ? stagedId(hex) : '' }) });
function delayedReceipt() {
  let resolve!: (response: ReturnType<typeof stage>) => void;
  const promise = new Promise<ReturnType<typeof stage>>(done => { resolve = done; });
  return { promise, resolve };
}
const fail = { ok: false, status: 503, text: async () => 'unavailable' };
const transfer = () => document.querySelector<HTMLElement>('.ds-webui-transfer')!;
const action = (label: string) => Array.from(transfer().querySelectorAll('button'))
  .find(button => !button.hidden && button.textContent === label)!;

beforeAll(async () => {
  vi.stubGlobal('WebSocket', Socket);
  vi.stubGlobal('fetch', post.mockResolvedValue({ status: 200 }));
  vi.stubGlobal('devicePixelRatio', 2);
  await bootstrapWebClient().connected;
  bridge.install.mock.calls[0]![0].subscribe(message => {
    if (message.type !== 'emit-js' || !message.event.startsWith('tauri://drag-')) return;
    const type = message.event.slice('tauri://drag-'.length);
    const payload = { ...JSON.parse(message.payload), type };
    if (type === 'drop') emitted(payload);
    for (const listener of bridge.listeners) listener({ payload });
  });
  const socket = Socket.instances[0]!;
  ['enter', 'over', 'drop', 'leave'].forEach((kind, index) => socket.listen('tauri://drag-' + kind, 10 + index));
  // A metadata subscription survives even if every writable view is gone.
  socket.listen('tauri://drag-drop', 30);
});

beforeEach(() => {
  document.documentElement.lang = 'en-US';
  document.elementFromPoint = () => hit;
  hit = null;
  post.mockReset().mockImplementation(async () => stage('0'));
  bridge.invoke.mockReset().mockResolvedValue(3);
  bridge.notify.mockClear();
  emitted.mockClear();
});
afterEach(() => {
  cleanup();
  document.querySelectorAll('.ds-webui-pill-stack').forEach(stack => stack.remove());
});
afterAll(() => vi.unstubAllGlobals());

function visible(node: Element) {
  Object.defineProperties(node, { offsetWidth: { value: 240 }, offsetHeight: { value: 240 } });
  node.getBoundingClientRect = () => new DOMRect(0, 0, 240, 240);
  hit = node;
  return node;
}
function finder(target = {}, paths = vi.fn(), files = vi.fn(), children?: React.ReactNode) {
  const onPathsDropped = Object.assign(paths, { library: { target, extensions: new Set<string>() } });
  return <UnifiedDragDropZone zoneId="learning-hub-finder" onPathsDropped={onPathsDropped}
    onFilesDropped={files}>{children}</UnifiedDragDropZone>;
}
const zone = () => visible(document.querySelector('[data-zone-id]')!);
function Chat({ receive = vi.fn(), feedbackOnly = false, files }: {
  receive?: ReturnType<typeof vi.fn>;
  feedbackOnly?: boolean;
  files?: (files: File[]) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const { dropZoneProps } = useTauriDragAndDrop({
    sessionId: 'chat', dropZoneRef: ref, onDropFiles: files ?? vi.fn(), feedbackOnly,
    onDropLibraryImports: files ? undefined : receive,
  });
  return <div className="chat-v2"><article /><div className="unified-input-docked" ref={ref} {...dropZoneProps} /></div>;
}
function drag(node: Element, type: string, files: File[], items: unknown[] = [], types = ['Files']) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  const dataTransfer = { types, files, items };
  Object.defineProperties(event, { dataTransfer: { value: dataTransfer }, clientX: { value: 20 }, clientY: { value: 30 } });
  fireEvent(node, event);
  // The browser protects the drag data store as soon as dispatch returns.
  dataTransfer.items = [];
  dataTransfer.files = [];
  return event;
}
const file = (name: string) => new File(['abc'], name, { lastModified: 10 });
const leaf = (name: string) => ({ isFile: true, name, file: (ok: (f: File) => void) => ok(file(name)) });
const item = (entry: unknown, fallback?: File) => ({ kind: 'file', webkitGetAsEntry: () => entry, getAsFile: () => fallback });
function directory(name: string, ...pages: unknown[][]) {
  const readEntries = vi.fn((ok: (children: unknown[]) => void) => queueMicrotask(() => ok(pages.shift() ?? [])));
  return { name, isDirectory: true, createReader: () => ({ readEntries }), readEntries };
}

it('passes one protected mixed drop through the real Finder reader, including pages beyond 100', async () => {
  const paths = vi.fn(), files = vi.fn();
  render(finder({}, paths, files));
  const target = zone();
  const root = directory('Study', Array.from({ length: 100 }, (_, n) => leaf(n + '.txt')),
    [directory('A', [leaf('same.md')]), directory('B', [leaf('same.md')])]);
  const loose = file('same.md');
  drag(target, 'dragover', []);
  drag(target, 'drop', [new File([], 'Study'), loose, new File([], 'Empty')], [
    item(root), { kind: 'string' }, item(null, loose), item(directory('Empty')),
  ]);
  await act(async () => {});
  expect(post).not.toHaveBeenCalled();
  expect(root.readEntries).toHaveBeenCalledTimes(3);
  expect(paths).not.toHaveBeenCalled();
  expect(files).toHaveBeenCalledTimes(1);
  const received = files.mock.calls[0]![0] as File[];
  expect(received).toHaveLength(103);
  expect(received.slice(-3).map(f => f.webkitRelativePath || f.name)).toEqual(['Study/A/same.md', 'Study/B/same.md', 'same.md']);
  expect(bridge.notify).toHaveBeenCalledWith('warning', expect.stringContaining('Empty'));
  expect(target.getAttribute('data-dragging')).toBe('false');
});

it('delivers directories over the chat history only to the composer in the hit window', async () => {
  const receive = vi.fn(), other = vi.fn();
  render(<><Chat receive={other} /><Chat receive={receive} /></>);
  document.querySelectorAll('.unified-input-docked').forEach(visible);
  const target = document.querySelectorAll('article')[1]!;
  hit = target;
  drag(target, 'drop', [new File([], 'Math')], [item(directory('Math', [leaf('proof.md')]))]);
  await act(async () => {});
  expect(post).not.toHaveBeenCalled();
  expect(receive).toHaveBeenCalledWith([expect.objectContaining({
    source: 'web-directory', dirName: 'Math', files: [expect.objectContaining({ relativePath: 'proof.md' })],
  })]);
  expect(other).not.toHaveBeenCalled();
});

it('does not turn a metadata or feedback listener into an upload target', async () => {
  render(<Chat feedbackOnly />);
  const target = visible(document.querySelector('.unified-input-docked')!);
  drag(target, 'dragover', []);
  drag(target, 'drop', [file('private.txt')]);
  await act(async () => {});
  expect(post).not.toHaveBeenCalled();
  expect(emitted).not.toHaveBeenCalled();
  expect(transfer()).toBeNull();
});

it('leaves a nested file input to the browser, including the target listeners and default action', async () => {
  render(finder({}, vi.fn(), vi.fn(), <input type="file" />));
  zone();
  const input = document.querySelector('input')!;
  hit = input;
  const dropped = vi.fn();
  input.addEventListener('drop', dropped);
  const over = drag(input, 'dragover', []);
  const event = drag(input, 'drop', [file('native.txt')]);
  await act(async () => {});
  expect([over.defaultPrevented, event.defaultPrevented]).toEqual([false, false]);
  expect(dropped).toHaveBeenCalledOnce();
  expect(post).not.toHaveBeenCalled();
});

it('keeps typed text and local drop handlers outside the writable view native', async () => {
  const drop = vi.fn();
  render(<>{finder()}<textarea onDrop={drop} /><div contentEditable onDrop={drop} /></>);
  zone();
  const text = document.querySelector('textarea')!;
  hit = text;
  expect(drag(text, 'drop', [], [], ['text/plain']).defaultPrevented).toBe(false);
  const editor = document.querySelector('[contenteditable]')!;
  hit = editor;
  drag(editor, 'drop', [file('pasted.png')]);
  await act(async () => {});
  expect(drop).toHaveBeenCalledTimes(2);
  expect(post).not.toHaveBeenCalled();
});

it('ends the hover on cancellation and while the server is still staging', async () => {
  render(finder());
  const target = zone();
  drag(target, 'dragover', []);
  expect(target.getAttribute('data-dragging')).toBe('true');
  fireEvent(window, new Event('dragleave'));
  expect(target.getAttribute('data-dragging')).toBe('false');
  const staged = delayedReceipt();
  post.mockReturnValueOnce(staged.promise);
  drag(target, 'dragover', []);
  drag(target, 'drop', [file('slow.txt')]);
  expect(target.getAttribute('data-dragging')).toBe('false');
  await act(async () => { staged.resolve(stage('0')); });
});

it('cancels pending HTTP requests and ignores late responses, even for a partially ready batch', async () => {
  const paths = vi.fn();
  render(finder({}, paths));
  const target = zone();
  const staged = delayedReceipt();
  post.mockResolvedValueOnce(stage('a')).mockReturnValueOnce(staged.promise);
  drag(target, 'drop', [file('a.txt'), file('b.txt')]);
  await act(async () => {});
  const cancel = action('Cancel');
  expect(cancel).toBeDefined();
  fireEvent.click(cancel);
  expect(post.mock.calls[1]![1].signal.aborted).toBe(true);
  await act(async () => { staged.resolve(stage('b')); });
  expect(paths).not.toHaveBeenCalled();
  expect(emitted).not.toHaveBeenCalled();
  expect(transfer().querySelector('[role=status]')?.textContent).toMatch(/cancel/i);
});

it('keeps the original receiver and refuses to re-upload failed files to a replacement folder', async () => {
  const paths = vi.fn();
  const view = render(finder({}, paths));
  const target = zone();
  post.mockResolvedValueOnce(fail);
  drag(target, 'drop', [file('again.txt')]);
  await act(async () => {});
  view.rerender(finder({}, paths));
  fireEvent.click(action('Retry failed'));
  await act(async () => {});
  expect(post).toHaveBeenCalledTimes(1);
  expect(paths).not.toHaveBeenCalled();
  expect(transfer().textContent).toContain('Destination unavailable');
});

it('retries only invalid or failed staging receipts, keeping zero-byte files and input order', async () => {
  const paths = vi.fn();
  render(finder({}, paths));
  const target = zone();
  post.mockResolvedValueOnce(stage('1')).mockResolvedValueOnce(stage(''))
    .mockResolvedValueOnce(fail).mockResolvedValueOnce(stage('2')).mockResolvedValueOnce(stage('3'));
  drag(target, 'drop', [file('same.txt'), file('same.txt'), new File([], 'empty.txt')]);
  await act(async () => {});
  expect(emitted.mock.calls.map(([p]) => p.paths)).toEqual([[stagedPath('1', 'same.txt')]]);
  const retry = action('Retry failed');
  fireEvent.click(retry);
  fireEvent.click(retry);
  await act(async () => {});
  expect(paths.mock.calls.map(([p]) => p)).toEqual([[stagedPath('1', 'same.txt')], [stagedPath('2', 'same.txt'), stagedPath('3', 'empty.txt')]]);
  expect(post).toHaveBeenCalledTimes(5);
});

it('does not let its own progress panel steal the drop position', async () => {
  const paths = vi.fn();
  render(finder({}, paths));
  const target = zone();
  document.elementFromPoint = () => document.querySelector('.ds-webui-pill-stack:not([hidden]) .ds-webui-transfer') ?? target;
  drag(target, 'drop', [file('visible.txt')]);
  await waitFor(() => expect(paths).toHaveBeenCalledWith([stagedPath('0', 'visible.txt')]), { timeout: 300 });
  expect(emitted).toHaveBeenCalledWith(expect.objectContaining({ position: { x: 40, y: 60 } }));
});

it('leaves a text drop in a nested native field editable, without enabling the enclosing importer', async () => {
  render(finder({}, vi.fn(), vi.fn(), <input type="text" />));
  const target = zone();
  const input = document.querySelector('input')!;
  hit = input;
  const over = drag(input, 'dragover', [], [{ kind: 'string' }], ['text/plain']);
  const drop = drag(input, 'drop', [], [{ kind: 'string' }], ['text/plain']);
  await act(async () => {});
  expect([over.defaultPrevented, drop.defaultPrevented]).toEqual([false, false]);
  expect(target.getAttribute('data-dragging')).toBe('false');
  expect(post).not.toHaveBeenCalled();
});

it('keeps the successful page and loose file when a later directory page fails, without placeholders', async () => {
  const files = vi.fn();
  render(finder({}, vi.fn(), files));
  const target = zone();
  const readEntries = vi.fn().mockImplementationOnce(ok => ok([leaf('first.txt')]))
    .mockImplementationOnce((_ok, reject) => reject(new Error('permission expired')));
  const root = { name: 'Large', isDirectory: true, createReader: () => ({ readEntries }) };
  const loose = file('loose.txt');
  drag(target, 'drop', [new File([], 'Large'), loose], [item(root), item(null, loose)]);
  await act(async () => {});
  expect(post).not.toHaveBeenCalled();
  expect(files.mock.calls[0]![0].map((f: File) => f.webkitRelativePath || f.name)).toEqual(['Large/first.txt', 'loose.txt']);
  expect(bridge.notify).toHaveBeenCalledWith('warning', expect.stringContaining('Large: permission expired'));
});

it('preserves a file list with browser-supplied relative paths and no entries', async () => {
  const files = vi.fn();
  render(finder({}, vi.fn(), files));
  const target = zone();
  const nested = file('same.md');
  Object.defineProperty(nested, 'webkitRelativePath', { value: 'Root/A/same.md' });
  drag(target, 'drop', [nested]);
  await act(async () => {});
  expect(files).toHaveBeenCalledWith([nested]);
  expect(post).not.toHaveBeenCalled();
});

it('does not stage a misleading directory name in a file-only view and still handles its loose file', async () => {
  const paths = vi.fn();
  render(<UnifiedDragDropZone zoneId="image" onPathsDropped={paths} onFilesDropped={vi.fn()} />);
  const target = zone();
  const loose = file('ok.png');
  drag(target, 'drop', [new File([], 'album.png'), loose], [item(directory('album.png')), item(null, loose)]);
  await act(async () => {});
  expect(post).toHaveBeenCalledTimes(1);
  expect(paths).toHaveBeenCalledWith([stagedPath('0', 'ok.png')]);
  expect(transfer().querySelector('[role=status]')?.textContent).toMatch(/folders/);
  expect(transfer().querySelector('li:last-child')?.textContent).toContain('album.png');
});

it('requires the original hit window before retry, even when both receivers stay mounted', async () => {
  const a = vi.fn(), b = vi.fn();
  render(<>{finder({}, a)}{finder({}, b)}</>);
  const [front, behind] = Array.from(document.querySelectorAll('[data-zone-id]')).map(visible);
  hit = front!;
  post.mockResolvedValueOnce(fail);
  drag(front!, 'drop', [file('only-a.txt')]);
  await act(async () => {});
  hit = behind!;
  fireEvent.click(action('Retry failed'));
  await act(async () => {});
  expect(post).toHaveBeenCalledTimes(1);
  expect(emitted).not.toHaveBeenCalled();
  expect(a).not.toHaveBeenCalled();
  expect(b).not.toHaveBeenCalled();
  expect(transfer().textContent).toContain('Destination unavailable');
});

it('does not broadcast a slow drop after a different window moves over the original one', async () => {
  const a = vi.fn(), b = vi.fn();
  render(<>{finder({}, a)}{finder({}, b)}</>);
  const [front, behind] = Array.from(document.querySelectorAll('[data-zone-id]')).map(visible);
  hit = front!;
  const deferred = delayedReceipt();
  post.mockReturnValueOnce(deferred.promise);
  drag(front!, 'drop', [file('only-a.txt')]);
  hit = behind!;
  await act(async () => { deferred.resolve(stage('0')); });
  expect(emitted).not.toHaveBeenCalled();
  expect(a).not.toHaveBeenCalled();
  expect(b).not.toHaveBeenCalled();
  expect(transfer().textContent).toContain('Destination unavailable');
});

it('limits concurrent uploads and stops queued work on pagehide', async () => {
  const paths = vi.fn();
  render(finder({}, paths));
  const target = zone();
  const deferred = delayedReceipt();
  post.mockImplementation(() => deferred.promise);
  drag(target, 'drop', Array.from({ length: 26 }, (_, i) => file(i + '.png')));
  const started = post.mock.calls.length;
  expect(started).toBeGreaterThan(0);
  expect(started).toBeLessThan(26);
  fireEvent(window, new Event('pagehide'));
  await act(async () => { deferred.resolve(stage('0')); });
  expect(post).toHaveBeenCalledTimes(started);
  expect(post.mock.calls.every(([, init]) => init.signal.aborted)).toBe(true);
  expect(paths).not.toHaveBeenCalled();
});

it('does not upload one File twice, while accepting distinct instances with identical metadata', async () => {
  const paths = vi.fn();
  render(finder({}, paths));
  const first = file('same.txt'), second = file('same.txt');
  post.mockResolvedValueOnce(stage('a')).mockResolvedValueOnce(stage('b'));
  drag(zone(), 'drop', [first, first, second]);
  await act(async () => {});
  expect(post).toHaveBeenCalledTimes(2);
  expect(paths).toHaveBeenCalledWith([stagedPath('a', 'same.txt'), stagedPath('b', 'same.txt')]);
});

it('shows a specific non-retryable size rejection and retries only transient staging failures', async () => {
  const paths = vi.fn();
  render(finder({}, paths));
  post.mockResolvedValueOnce({ ok: false, status: 413, text: async () => 'too large' })
    .mockRejectedValueOnce(new Error('offline'));
  drag(zone(), 'drop', [file('huge.txt'), file('offline.txt')]);
  await act(async () => {});
  expect(transfer().textContent).toContain('Too large');
  fireEvent.click(action('Retry failed'));
  await act(async () => {});
  expect(post.mock.calls.map(([, init]) => init.body.name)).toEqual(['huge.txt', 'offline.txt', 'offline.txt']);
  expect(paths).toHaveBeenCalledWith([stagedPath('0', 'offline.txt')]);
  expect(action('Retry failed')).toBeUndefined();
  expect(action('Dismiss')).toBeDefined();
});

it.each([
  ['zh-CN', 360, 780], ['en-US', 430, 900], ['zh-CN', 844, 390], ['en-US', 512, 640],
] as const)('keeps long file feedback readable and the original focus in %s at %dx%d', async (lang, width, height) => {
  document.documentElement.lang = lang;
  const en = lang === 'en-US';
  const before = [window.innerWidth, window.innerHeight];
  Object.assign(window, { innerWidth: width, innerHeight: height });
  try {
    render(<><button id="prior">Edit</button>{finder()}</>);
    const prior = document.querySelector<HTMLButtonElement>('#prior')!;
    prior.focus();
    const name = (en ? 'assignment-no-spaces-' : '中文作业名称').repeat(10) + '📖-2.txt';
    const pending = delayedReceipt();
    post.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(fail);
    drag(zone(), 'drop', [file(name), file('b.txt')]);
    const list = transfer().querySelector('ul')!;
    const status = transfer().querySelector('[role=status]')!;
    expect(document.activeElement).toBe(prior);
    expect(list.tabIndex).toBe(0);
    expect(list.getAttribute('aria-label')).toBe(en ? 'File transfers' : '文件传输');
    expect(list.getAttribute('aria-busy')).toBe('true');
    expect(list.querySelector('span')?.textContent).toBe(name);
    expect(getComputedStyle(list.querySelector('span')!).overflowWrap).toBe('anywhere');
    expect(getComputedStyle(list).overflowY).toBe('auto');
    expect(status.textContent).toContain(en ? 'Preparing' : '正在准备文件');
    await act(async () => { pending.resolve(stage('0')); });
    expect(list.getAttribute('aria-busy')).toBe('false');
    expect(status.textContent).toContain(en ? 'Sent 1 of 2' : '已交接 1 / 2');
    expect(status.textContent).toContain(en ? '1 failed' : '1 份上传失败');
    const close = action(en ? 'Dismiss' : '关闭');
    close.focus();
    fireEvent.click(close);
    expect(transfer()).toBeNull();
    expect(document.activeElement).toBe(prior);
  } finally {
    Object.assign(window, { innerWidth: before[0], innerHeight: before[1] });
  }
});

it('never falls back to a hidden or inert DOM receiver when hit testing rejected it', async () => {
  const files = vi.fn(), paths = vi.fn();
  render(finder({}, paths, files));
  const target = zone();
  target.setAttribute('inert', '');
  drag(target, 'drop', [file('hidden.txt')]);
  await act(async () => {});
  expect(post).not.toHaveBeenCalled();
  expect(paths).not.toHaveBeenCalled();
  expect(files).not.toHaveBeenCalled();
});

it('preserves failed items while the first partial handoff is still being imported', async () => {
  const done = delayedReceipt();
  const paths = vi.fn().mockReturnValueOnce(done.promise);
  render(finder({}, paths));
  const target = zone();
  post.mockResolvedValueOnce(stage('1')).mockResolvedValueOnce(fail);
  drag(target, 'drop', [file('ready.txt'), file('retry.txt')]);
  await act(async () => {});
  expect(target.getAttribute('data-processing')).toBe('true');
  fireEvent.click(action('Retry failed'));
  await act(async () => {});
  expect(post).toHaveBeenCalledTimes(2);
  expect(transfer().querySelector('[role=status]')?.textContent).toMatch(/import/i);
  await act(async () => { done.resolve(stage('0')); });
  fireEvent.click(action('Retry failed'));
  await act(async () => {});
  expect(paths.mock.calls.map(([p]) => p)).toEqual([[stagedPath('1', 'ready.txt')], [stagedPath('0', 'retry.txt')]]);
});

it('does not route a folder placeholder if the browser exposes its entry only once', async () => {
  const files = vi.fn();
  render(finder({}, vi.fn(), files));
  const target = zone();
  const root = directory('Single', [leaf('lesson.txt')]);
  const entry = vi.fn().mockReturnValueOnce(root).mockReturnValue(null);
  drag(target, 'drop', [new File([], 'Single')], [{ kind: 'file', webkitGetAsEntry: entry }]);
  await act(async () => {});
  expect(files.mock.calls[0]?.[0]?.[0]?.webkitRelativePath).toBe('Single/lesson.txt');
  expect(entry).toHaveBeenCalledOnce();
});

it('aligns loose FileList fallbacks when directory placeholders are absent', async () => {
  const files = vi.fn();
  render(finder({}, vi.fn(), files));
  const loose = file('independent.txt');
  drag(zone(), 'drop', [loose], [item(directory('Tree', [leaf('child.txt')])), item(null)]);
  await act(async () => {});
  expect(files.mock.calls[0]![0].map((f: File) => f.webkitRelativePath || f.name))
    .toEqual(['Tree/child.txt', 'independent.txt']);
  expect(post).not.toHaveBeenCalled();
});

it('reads a folder from items alone without uploading the empty directory as a file', async () => {
  const files = vi.fn();
  render(finder({}, vi.fn(), files));
  drag(zone(), 'drop', [], [item(directory('Just empty'))]);
  await act(async () => {});
  expect(bridge.notify).toHaveBeenCalledWith('warning', expect.stringContaining('Just empty'));
  expect(post).not.toHaveBeenCalled();
  expect(files).not.toHaveBeenCalled();
});

it('restores keyboard focus after retry completes and does not count a permanent refusal as pending', async () => {
  render(<><button id="prior">Open</button>{finder()}</>);
  const prior = document.querySelector<HTMLButtonElement>('#prior')!;
  prior.focus();
  const pending = delayedReceipt();
  post.mockResolvedValueOnce({ ok: false, status: 413, text: async () => 'too large' })
    .mockResolvedValueOnce(fail).mockReturnValueOnce(pending.promise);
  drag(zone(), 'drop', [file('size.txt'), file('network.txt')]);
  await act(async () => {});
  const retry = action('Retry failed');
  retry.focus();
  fireEvent.click(retry);
  expect(transfer().querySelector('[role=status]')?.textContent).toContain('0 of 1');
  expect(document.activeElement).toBe(action('Cancel'));
  await act(async () => { pending.resolve(stage('0')); });
  expect(document.activeElement).toBe(action('Dismiss'));
  fireEvent.click(action('Dismiss'));
  expect(document.activeElement).toBe(prior);
});

it('does not expose a folder as an empty image to a composer that only accepts attachments', async () => {
  const files = vi.fn();
  render(<Chat files={files} />);
  const target = visible(document.querySelector('.unified-input-docked')!);
  const loose = file('real.png');
  drag(target, 'drop', [new File([], 'photos.png'), loose], [item(directory('photos.png')), item(null, loose)]);
  await act(async () => {});
  expect(post).not.toHaveBeenCalled();
  expect(files.mock.calls.map(([batch]) => batch.map((f: File) => f.name))).toEqual([['real.png']]);
});

it('delivers every independent mixed and staged drop to an attachment-only composer', async () => {
  const files = vi.fn<(batch: File[]) => void>();
  render(<Chat files={files} />);
  const target = visible(document.querySelector('.unified-input-docked')!);
  const loose = file('real.png');
  const mixed = () => drag(target, 'drop', [new File([], 'photos.png'), loose],
    [item(directory('photos.png')), item(null, loose)]);
  post.mockResolvedValueOnce(stage('1')).mockResolvedValueOnce(stage('2'));
  bridge.invoke.mockImplementation(async () => new Uint8Array([1, 2, 3]));

  mixed();
  for (const next of [loose, file('real.png')]) {
    drag(target, 'drop', [next]);
    await act(async () => {});
  }
  mixed();
  expect(emitted.mock.calls.map(([payload]) => payload.paths)).toEqual([[stagedPath('1', 'real.png')], [stagedPath('2', 'real.png')]]);
  expect(files.mock.calls.map(([batch]) => batch.map(f => f.name))).toEqual(Array(4).fill(['real.png']));
  expect(files.mock.calls[0]![0][0]).toBe(loose);
  expect(files.mock.calls[3]![0][0]).toBe(loose);
  expect(bridge.invoke.mock.calls).toEqual([
    ['read_file_bytes', { path: stagedPath('1', 'real.png') }], ['read_file_bytes', { path: stagedPath('2', 'real.png') }],
  ]);
});

it('delivers an earlier staged file that completes after a same-name mixed drop on chat history', async () => {
  const files = vi.fn<(batch: File[]) => void>();
  render(<Chat files={files} />);
  visible(document.querySelector('.unified-input-docked')!);
  const target = document.querySelector('article')!;
  hit = target;
  const receipt = delayedReceipt();
  post.mockReturnValueOnce(receipt.promise);
  drag(target, 'drop', [file('real.png')]);
  const loose = new File(['xyz'], 'real.png', { lastModified: 10 });
  drag(target, 'drop', [loose], [item(directory('Photos')), item(null, loose)]);
  expect(files.mock.calls[0]![0][0]).toBe(loose);
  await act(async () => { receipt.resolve(stage('0')); });
  expect(post).toHaveBeenCalledOnce();
  expect(emitted).toHaveBeenCalledOnce();
  expect(files).toHaveBeenCalledTimes(2);
  expect(files.mock.calls[1]![0][0]).toMatchObject({ name: 'real.png', size: 3 });
});

it('keeps a subsequent standalone gesture distinct from the loose member of a mixed drop', async () => {
  const files = vi.fn(), paths = vi.fn();
  render(finder({}, paths, files));
  const target = zone();
  const loose = file('again.txt');
  drag(target, 'drop', [new File([], 'Tree'), loose], [item(directory('Tree', [leaf('x.txt')])), item(null, loose)]);
  await act(async () => {});
  expect(files).toHaveBeenCalledOnce();
  drag(target, 'drop', [file('again.txt')]);
  await act(async () => {});
  expect(paths).toHaveBeenCalledWith([stagedPath('0', 'again.txt')]);
});
