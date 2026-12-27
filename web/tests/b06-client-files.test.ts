// @vitest-environment jsdom
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { answerDeviceProbe } from './device-probe-fixture.ts';
import type { BridgeTransport } from '../../electron/preload/bridge.ts';
import type { InvokeMessage, MainToRenderer } from '../../electron/shell/bridge-messages.ts';

const bridge = vi.hoisted(() => ({ transport: null as BridgeTransport | null }));
vi.mock('../../electron/preload/bridge.ts', () => ({
  installTauriBridge: (transport: BridgeTransport) => { bridge.transport = transport; },
}));
import { bootstrapWebClient } from '../client/bootstrap.ts';
import { acceptBrowserDrop } from '../../src/shared/browserFileDrop.ts';

class FakeSocket extends EventTarget {
  static readonly OPEN = 1;
  static readonly CONNECTING = 0;
  static instances: FakeSocket[] = [];
  readyState = 0;
  sent: unknown[] = [];
  constructor(_url: string) { super(); FakeSocket.instances.push(this); }
  send(data: unknown) { if (!answerDeviceProbe(this, data)) this.sent.push(data); }
  open() { this.readyState = 1; this.dispatchEvent(new Event('open')); }
  reply(message: MainToRenderer) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
  }
}

const invoke = (cmd: string, callback: number, args: unknown = {}): InvokeMessage => ({
  type: 'invoke', cmd, callback, error: callback + 1, headers: {},
  payload: { contentType: 'application/json', data: JSON.stringify(args) },
});
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
let removeBootstrapListeners: () => void;
let results: MainToRenderer[];
let socket: FakeSocket;
let receiverActive = false;
let fetchMock: ReturnType<typeof vi.fn>;
let launch: (params: { files: { name: string; getFile: () => Promise<File> }[] }) => void;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const windowEvents = vi.spyOn(window, 'addEventListener');
  const documentEvents = vi.spyOn(document, 'addEventListener');
  removeBootstrapListeners = () => {
    for (const [name, listener, options] of windowEvents.mock.calls) {
      window.removeEventListener(name, listener, options);
    }
    for (const [name, listener, options] of documentEvents.mock.calls) {
      document.removeEventListener(name, listener, options);
    }
  };
  FakeSocket.instances = [];
  vi.stubGlobal('WebSocket', FakeSocket);
  fetchMock = vi.fn().mockResolvedValue({ status: 200 });
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('launchQueue', { setConsumer: (consumer: typeof launch) => { launch = consumer; } });
  const client = bootstrapWebClient();
  await flush();
  socket = FakeSocket.instances[0]!;
  socket.open();
  await client.connected;
  results = [];
  bridge.transport!.subscribe((message) => {
    results.push(message);
    if (receiverActive && message.type === 'emit-js' && message.event === 'tauri://drag-drop') {
      acceptBrowserDrop();
    }
  });
});

beforeEach(() => {
  receiverActive = false;
  results.length = 0;
  socket.sent.length = 0;
  fetchMock.mockReset().mockResolvedValue({ status: 200 });
});

afterAll(() => {
  removeBootstrapListeners();
  document.querySelectorAll('input[type=file]').forEach((input) => input.remove());
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function receipt(hex: string) {
  return { ok: true, json: async () => ({ stagedUploadId: hex.repeat(32) }) };
}

function selectFiles(files: File[]) {
  const input = document.querySelector<HTMLInputElement>('input[type=file]')!;
  Object.defineProperty(input, 'files', { value: files });
  input.dispatchEvent(new Event('change'));
}

it('distinguishes picker cancellation from an upload failure', async () => {
  bridge.transport!.send(invoke('plugin:dialog|open', 10));
  document.querySelector('input[type=file]')!.dispatchEvent(new Event('cancel'));
  await flush();
  expect(results.at(-1)).toMatchObject({ callbackId: 10, body: { data: 'null' } });
  expect(fetchMock).not.toHaveBeenCalled();

  bridge.transport!.send(invoke('plugin:dialog|open', 20));
  fetchMock.mockResolvedValueOnce({ ok: false, status: 413, text: async () => 'File exceeds limit' });
  selectFiles([new File(['pdf'], 'report.pdf', { type: 'application/pdf' })]);
  await flush();
  expect(results.at(-1)).toMatchObject({ callbackId: 21, otherId: 20 });
  expect((results.at(-1) as Extract<MainToRenderer, { type: 'result' }>).body.data).toContain('413');
  expect(document.querySelector('input[type=file]')).toBeNull();
});

it('rejects upload responses containing only a host path or an invalid receipt', async () => {
  for (const response of [{ path: '/private/upload.pdf' }, { stagedUploadId: '../upload.pdf' }]) {
    bridge.transport!.send(invoke('plugin:dialog|open', 22));
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => response });
    selectFiles([new File(['pdf'], 'upload.pdf')]);
    await flush();
    expect(results.at(-1)).toMatchObject({ callbackId: 23, otherId: 22 });
    expect(JSON.stringify(results.at(-1))).not.toContain('upload.pdf');
  }
});

it('stages PDF and audio as one raw HTTP upload each and waits for all uploads', async () => {
  bridge.transport!.send(invoke('plugin:dialog|open', 30, { options: { multiple: true } }));
  const files = [new File(['%PDF'], 'report.pdf', { type: 'application/pdf' }),
    new File(['audio'], 'lecture.mp3', { type: 'audio/mpeg' })];
  let finishAudio!: (value: unknown) => void;
  fetchMock.mockResolvedValueOnce(receipt('1'));
  fetchMock.mockImplementationOnce(() => new Promise((resolve) => { finishAudio = resolve; }));
  selectFiles(files);
  await flush();
  expect(results).toHaveLength(0);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  for (let i = 0; i < files.length; i++) {
    expect(fetchMock.mock.calls[i]![1]).toMatchObject({ method: 'POST', body: files[i] });
    expect(fetchMock.mock.calls[i]![1].body).toBe(files[i]);
  }
  finishAudio(receipt('2'));
  await flush();
  expect(results.at(-1)).toMatchObject({ callbackId: 30,
    body: { data: JSON.stringify([`dstu-staged:${'1'.repeat(32)}/report.pdf`, `dstu-staged:${'2'.repeat(32)}/lecture.mp3`]) } });
  expect(socket.sent).toHaveLength(0);
});

it('does not deliver a slow drop to a different target mounted during upload', async () => {
  socket.reply({ type: 'listen-js', event: 'tauri://drag-drop', eventId: 100,
    target: { kind: 'Any' }, handlerId: 200 });
  let finishUpload!: (value: unknown) => void;
  fetchMock.mockImplementationOnce(() => new Promise((resolve) => { finishUpload = resolve; }));
  const drop = new Event('drop', { cancelable: true });
  Object.defineProperties(drop, { dataTransfer: { value: { files: [new File(['pdf'], 'report.pdf')] } },
    clientX: { value: 20 }, clientY: { value: 30 } });
  window.dispatchEvent(drop);
  expect(drop.defaultPrevented).toBe(true);
  bridge.transport!.send(invoke('plugin:event|unlisten', 40, { event: 'tauri://drag-drop', eventId: 100 }));
  socket.reply({ type: 'listen-js', event: 'tauri://drag-drop', eventId: 101,
    target: { kind: 'Any' }, handlerId: 201 });
  finishUpload(receipt('1'));
  await flush();
  expect(results.filter((message) => message.type === 'emit-js' && message.event === 'tauri://drag-drop')).toEqual([]);
  bridge.transport!.send(invoke('plugin:event|unlisten', 42, { event: 'tauri://drag-drop', eventId: 101 }));
});

it('delivers a drop once to its surviving listener, excluding listeners mounted during upload', async () => {
  receiverActive = true;
  socket.reply({ type: 'listen-js', event: 'tauri://drag-drop', eventId: 103,
    target: { kind: 'Any' }, handlerId: 203 });
  let finishUpload!: (value: unknown) => void;
  fetchMock.mockImplementationOnce(() => new Promise((resolve) => { finishUpload = resolve; }));
  const file = new File(['video'], 'lecture.mp4', { type: 'video/mp4' });
  const drop = new Event('drop', { cancelable: true });
  Object.defineProperties(drop, { dataTransfer: { value: { files: [file] } },
    clientX: { value: 20 }, clientY: { value: 30 } });
  window.dispatchEvent(drop);
  socket.reply({ type: 'listen-js', event: 'tauri://drag-drop', eventId: 102,
    target: { kind: 'Any' }, handlerId: 202 });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0]![1].body).toBe(file);
  finishUpload(receipt('3'));
  await flush();
  const drops = results.filter((message) => message.type === 'emit-js' && message.event === 'tauri://drag-drop');
  expect(drops).toHaveLength(1);
  expect(drops[0]).toMatchObject({ ids: [103] });
});

it('starts one direct HTTP export only after a successful server-side copy', async () => {
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({
    path: '/exports/report.pdf', exportId: 'export-1', fileName: 'report.pdf',
  }) });
  bridge.transport!.send(invoke('plugin:dialog|save', 50, { options: { defaultPath: 'report.pdf' } }));
  await flush();
  bridge.transport!.send(invoke('copy_file', 52, { sourcePath: `dstu-staged:${'1'.repeat(32)}/report.pdf`, destPath: '/exports/report.pdf' }));
  expect(click).not.toHaveBeenCalled();
  socket.reply({ type: 'result', callbackId: 53, otherId: 52, body: { kind: 'json', data: '"failed"' } });
  expect(click).not.toHaveBeenCalled();
  bridge.transport!.send(invoke('copy_file', 54, { sourcePath: `dstu-staged:${'1'.repeat(32)}/report.pdf`, destPath: '/exports/report.pdf' }));
  socket.reply({ type: 'result', callbackId: 54, otherId: 55, body: { kind: 'json', data: 'null' } });
  expect(click).toHaveBeenCalledTimes(1);
  const anchor = click.mock.instances[0] as unknown as HTMLAnchorElement;
  expect(anchor.getAttribute('href')).toBe('/api/files/export?exportId=export-1');
  expect(anchor.download).toBe('report.pdf');
  expect(fetchMock).toHaveBeenCalledTimes(1); // No fetch/blob/base64 round-trip for downloading.
});

it.each([
  ['completed', true, 1],
  ['completed', false, 0],
  ['completed', undefined, 0],
  ['failed', false, 0],
  ['cancelled', false, 0],
] as const)('settles a ZIP export once when a status read precedes a late event (%s, %s)', async (status, success, expected) => {
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  click.mockClear();
  const jobId = `export-${status}-${success}`;
  const path = `/exports/${jobId}.zip`;
  fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({
    path, exportId: jobId, fileName: 'backup.zip',
  }) });
  bridge.transport!.send(invoke('plugin:dialog|save', 70, { options: { defaultPath: 'backup.zip' } }));
  await flush();
  bridge.transport!.send(invoke('data_governance_backup_and_export_zip', 72, { outputPath: path }));
  socket.reply({ type: 'result', callbackId: 72, otherId: 73,
    body: { kind: 'json', data: JSON.stringify({ job_id: jobId }) } });
  expect(click).not.toHaveBeenCalled();
  const payload = JSON.stringify({ job_id: jobId, status, result: { success } });
  bridge.transport!.send(invoke('data_governance_get_backup_job', 74, { jobId }));
  socket.reply({ type: 'result', callbackId: 74, otherId: 75, body: { kind: 'json', data: payload } });
  expect(click).toHaveBeenCalledTimes(expected);
  socket.reply({ type: 'emit-js', event: 'backup-job-progress', ids: [], payload });
  expect(click).toHaveBeenCalledTimes(expected);
  if (expected) {
    const anchor = click.mock.instances[0] as unknown as HTMLAnchorElement;
    expect(anchor.getAttribute('href')).toBe(`/api/files/export?exportId=${jobId}`);
    expect(anchor.download).toBe('backup.zip');
  }
  click.mockRestore();
});

it('triggers browser export download when export_diagnostics_bundle succeeds with nested options.destination', async () => {
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  fetchMock.mockResolvedValueOnce({
    ok: true,
    json: async () => ({
      path: '/exports/Deep-Student-Diagnostics.zip',
      exportId: 'export-diag-1',
      fileName: 'Deep-Student-Diagnostics.zip',
    }),
  });
  bridge.transport!.send(
    invoke('plugin:dialog|save', 60, { options: { defaultPath: 'Deep-Student-Diagnostics.zip' } }),
  );
  await flush();
  bridge.transport!.send(
    invoke('export_diagnostics_bundle', 62, {
      options: {
        destination: '/exports/Deep-Student-Diagnostics.zip',
        includeDebugLogs: false,
        frontendContextJson: '{"schema_version":1}',
      },
    }),
  );
  expect(click).not.toHaveBeenCalled();
  socket.reply({
    type: 'result',
    callbackId: 62,
    otherId: 63,
    body: {
      kind: 'json',
      data: JSON.stringify({
        path: '/exports/Deep-Student-Diagnostics.zip',
        fileCount: 3,
        skippedCount: 0,
        sizeBytes: 1024,
      }),
    },
  });
  expect(click).toHaveBeenCalledTimes(1);
  const anchor = click.mock.instances[0] as unknown as HTMLAnchorElement;
  expect(anchor.getAttribute('href')).toBe('/api/files/export?exportId=export-diag-1');
  expect(anchor.download).toBe('Deep-Student-Diagnostics.zip');
});

it('does not report delivery if a surviving listener only observes metadata', async () => {
  socket.reply({ type: 'listen-js', event: 'tauri://drag-drop', eventId: 107,
    target: { kind: 'Any' }, handlerId: 207 });
  fetchMock.mockResolvedValueOnce(receipt('4'));
  const drop = new Event('drop', { cancelable: true });
  Object.defineProperties(drop, { dataTransfer: { value: { files: [new File(['a'], 'unsent.txt')] } },
    clientX: { value: 21 }, clientY: { value: 30 } });
  window.dispatchEvent(drop);
  await flush();
  const panel = document.querySelector('.ds-webui-transfer')!;
  expect(panel.querySelector('li')?.textContent).toMatch(/未交接|Not sent/);
  expect(panel.querySelector<HTMLButtonElement>('button:last-child')!.hidden).toBe(true);
  bridge.transport!.send(invoke('plugin:event|unlisten', 70, { event: 'tauri://drag-drop', eventId: 107 }));
});

it('hands off successful files once and retries only failed uploads', async () => {
  receiverActive = true;
  socket.reply({ type: 'listen-js', event: 'tauri://drag-drop', eventId: 104,
    target: { kind: 'Any' }, handlerId: 204 });
  fetchMock
    .mockResolvedValueOnce(receipt('a'))
    .mockResolvedValueOnce({ ok: false, status: 503, text: async () => 'busy' })
    .mockResolvedValueOnce(receipt('b'));
  const drop = new Event('drop', { cancelable: true });
  const files = [new File(['1'], 'one.pdf'), new File(['2'], 'two.pdf')];
  Object.defineProperties(drop, { dataTransfer: { value: { files } }, clientX: { value: 21 }, clientY: { value: 30 } });
  window.dispatchEvent(drop);
  await flush();
  const panel = document.querySelector('.ds-webui-transfer')!;
  const handoffs = () => results.flatMap((message) =>
    message.type === 'emit-js' && message.event === 'tauri://drag-drop' ? [JSON.parse(message.payload).paths] : []);
  expect(handoffs()).toEqual([[`dstu-staged:${'a'.repeat(32)}/one.pdf`]]);
  expect(panel.querySelector('[data-failed]')?.parentElement?.textContent).toContain('two.pdf');
  const retry = panel.querySelector<HTMLButtonElement>('button:last-child')!;
  retry.click();
  retry.click();
  await flush();
  expect(handoffs()).toEqual([[`dstu-staged:${'a'.repeat(32)}/one.pdf`], [`dstu-staged:${'b'.repeat(32)}/two.pdf`]]);
  expect(fetchMock.mock.calls.map(([, init]) => init.body.name)).toEqual(['one.pdf', 'two.pdf', 'two.pdf']);
  expect(retry.hidden).toBe(true);
});

it('retains a failed PWA handle for retry without reading the successful file twice', async () => {
  receiverActive = true;
  socket.reply({ type: 'listen-js', event: 'tauri://drag-drop', eventId: 105,
    target: { kind: 'Any' }, handlerId: 205 });
  const getFile = vi.fn().mockResolvedValue(new File(['a'], 'a.pdf'));
  const failed = vi.fn().mockRejectedValueOnce(new Error('cannot read')).mockResolvedValue(new File(['b'], 'b.pdf'));
  fetchMock.mockImplementation(async (_url, init) => receipt(init.body.name[0]));
  launch({ files: [{ name: 'a.pdf', getFile }, { name: 'b.pdf', getFile: failed }] });
  await flush();
  const panel = document.querySelector('.ds-webui-transfer')!;
  expect(panel.querySelector('[data-failed]')?.parentElement?.textContent).toContain('b.pdf');
  panel.querySelector<HTMLButtonElement>('button:last-child')!.click();
  await flush();
  expect(getFile).toHaveBeenCalledTimes(1);
  expect(failed).toHaveBeenCalledTimes(2);
  expect(results.flatMap((message) => message.type === 'emit-js' && message.event === 'tauri://drag-drop'
    ? JSON.parse(message.payload).paths : [])).toEqual([`dstu-staged:${'a'.repeat(32)}/a.pdf`, `dstu-staged:${'b'.repeat(32)}/b.pdf`]);
});
