import { randomUUID } from 'node:crypto';
import JSZip from 'jszip';
import { expect, it } from 'vitest';
import type { OfficeFrame, OfficeOpened, OfficeSnapshot, OfficeState } from '../../../../contracts/office-document.ts';
import { createTestHost, type TestHost } from '../../../kernel/testing.ts';
import { image } from '../../../platform/native/image/index.ts';
import { createOfficeWriter } from '../../../platform/native/office/writer.ts';
import media from '../index.ts';
import { unusedStorage } from './helpers/storage-double.ts';

const writer = createOfficeWriter(() => {});
const toBase64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const source = { window: 'main', webview: 'main' };
const command = 'office_document';
type Capabilities = { native: boolean; convert: boolean };
type Pdf = { base64: string; pageCount: number };

// Linux engines support PDF conversion, but do not expose editor sessions.
function workflow(editor: string, conversion: string) {
  return process.platform === 'linux' ? 'Conversion only: ' + conversion : editor;
}

async function createHost() {
  return createTestHost({
    plugins: [media],
    provide: {
      settings: { get: () => null, save: () => undefined },
      storage: unusedStorage(), paths: { appDataDir: process.cwd() }, nativeImage: image,
    },
  });
}

async function fromTab<T>(host: TestHost, tab: string, request: unknown): Promise<T> {
  const outcome = await host.runtime.dispatchInvoke({
    id: randomUUID(), cmd: command, source, args: { request }, headers: { 'x-dstu-office-client': tab },
  });
  if (outcome.kind !== 'ok') throw outcome.error;
  return outcome.value as T;
}

it('denies remote callers and unsafe requests before loading or invoking an engine', async () => {
  const host = await createHost();
  try {
    await expect(host.invoke(command, { request: { op: 'capabilities' } },
      { ...source, origin: 'https://untrusted.invalid' })).rejects.toMatchObject({ message: 'OFFICE_UNAUTHORIZED' });
    const sessionId = randomUUID();
    for (const request of [
      { op: 'open', format: 'docx', base64: 'UEsDBA==', path: 'user.docx' },
      { op: 'open', format: 'docx', base64: 'UEsDBA==', readOnly: 'false' },
      { op: 'open', format: 'docx', base64: 'UEsDBA==', readOnly: null },
      { op: 'open', format: 'docx', base64: 'UEsDBA==', writable: true },
      { op: 'convert', format: 'docx', base64: 'UEsDBA==', readOnly: false },
      { op: 'state', sessionId, readOnly: false },
      { op: 'convert', format: 'pptx', base64: 'not-a-document' },
      { op: 'open', format: 'docm', base64: 'UEsDBA==' },
      { op: 'snapshot', sessionId, outputPath: 'file' },
      { op: 'command', sessionId, command: 'Copy' },
      { op: 'command', sessionId, command: '.uno:Open' },
      { op: 'input', sessionId, events: [{ op: 'paste', text: 'a', mime: 'text/html' }] },
      { op: 'input', sessionId, events: [{ op: 'key', type: 0, character: 0, key: 8192 + 514 }] },
      { op: 'input', sessionId, events: [{ op: 'key', type: 0, character: 0, key: 4096 + 1286 }] },
      { op: 'input', sessionId, events: [{ op: 'paste', text: 'a'.repeat(262145) }] },
      { op: 'render', sessionId, rect: { x: 0, y: 0, width: 20, height: 20 }, pixelWidth: 4096, pixelHeight: 4096 },
      { op: 'presentation', sessionId, control: { action: 'stream', enabled: true } },
      { op: 'presentation', sessionId, control: { action: 'start', part: 0, pixelWidth: 512, pixelHeight: 0 } },
    ]) {
      await expect(host.invoke(command, { request })).rejects.toMatchObject({ message: 'OFFICE_INVALID_REQUEST' });
    }
  } finally { await host.dispose(); }
});

it('cancels work on reload, releases failed opens and leaves the other tab connected', async context => {
  const host = await createHost();
  try {
    const caps = await host.invoke<{ native: boolean; convert: boolean }>(command, { request: { op: 'capabilities' } });
    if (!caps.native && !caps.convert) return context.skip();
    const base64 = toBase64(await writer.generateDocx({ blocks: [{ type: 'paragraph', text: 'Isolation' }] }));
    const request = { op: 'open', format: 'docx', base64 };
    if (!caps.native) {
      const convert = { ...request, op: 'convert' };
      const other = fromTab<Pdf>(host, 'web-2', convert);
      const pending = host.startInvoke(command, { request: convert });
      await new Promise<void>(resolve => setImmediate(resolve));
      host.window(source, 'page-load-started');
      await expect(pending.result).rejects.toMatchObject({ message: 'OFFICE_CANCELLED' });
      await expect(other).resolves.toMatchObject({ pageCount: 1 });
      await Promise.all(Array.from({ length: 5 }, () => expect(host.invoke(command, { request }))
        .rejects.toMatchObject({ message: 'OFFICE_OPERATION_FAILED' })));
      await expect(host.invoke(command, { request: convert })).resolves.toMatchObject({ pageCount: 1 });
      return;
    }
    const resumed = fromTab<OfficeOpened>(host, 'web-2', request);
    const pending = [host.startInvoke(command, { request })];
    if (caps.convert) pending.push(host.startInvoke(command, { request: { ...request, op: 'convert' } }));
    // Let the kernel dispatch each invocation before the native workers finish opening the file.
    await new Promise<void>(resolve => setImmediate(resolve));
    host.window(source, 'page-load-started');
    await Promise.all(pending.map(handle => expect(handle.result).rejects.toMatchObject({ message: 'OFFICE_CANCELLED' })));
    const { sessionId } = await resumed;
    await expect(fromTab(host, 'web-2', { op: 'state', sessionId })).resolves.toMatchObject({
      info: { documentType: 'text' },
    });
    await fromTab(host, 'web-2', { op: 'close', sessionId });
    await Promise.all(Array.from({ length: 5 }, () =>
      expect(host.invoke(command, { request: { ...request, base64: 'UEsDBA==' } }))
        .rejects.toMatchObject({ message: 'OFFICE_OPERATION_FAILED' })));
    await expect(host.invoke(command, { request })).resolves.toMatchObject({ info: { documentType: 'text' } });
  } finally { await host.dispose(); }
});

it(workflow('drains edits and a queued snapshot before concurrent close requests release the document',
  'rejects edits, snapshots and closes after a failed editor open'), async context => {
  const host = await createHost();
  try {
    const run = <T>(request: unknown) => fromTab<T>(host, 'web-3', request);
    const caps = await run<Capabilities>({ op: 'capabilities' });
    if (!caps.native && !caps.convert) return context.skip();
    const base64 = toBase64(await writer.generateDocx({ blocks: [{ type: 'paragraph', text: 'Before' }] }));
    if (!caps.native) {
      await expect(run({ op: 'open', format: 'docx', base64, readOnly: false }))
        .rejects.toMatchObject({ message: 'OFFICE_OPERATION_FAILED' });
      const id = randomUUID();
      await Promise.all([
        { op: 'input', events: [{ op: 'paste', text: 'ONE' }] }, { op: 'snapshot' }, { op: 'close' },
      ].map(action => expect(run({ ...action, sessionId: id }))
        .rejects.toMatchObject({ message: 'OFFICE_SESSION_UNAVAILABLE' })));
      return;
    }
    const { sessionId } = await run<OfficeOpened>({ op: 'open', format: 'docx', base64, readOnly: false });
    await run({ op: 'command', command: 'SelectAll', sessionId });
    const [state, copy] = await Promise.all([
      run<OfficeState>({ op: 'input', sessionId, events: [{ op: 'paste', text: 'ONE' }, { op: 'paste', text: 'TWO' }] }),
      run<OfficeSnapshot>({ op: 'snapshot', sessionId }),
      run({ op: 'close', sessionId }),
      run({ op: 'close', sessionId }),
    ]);
    expect(copy.revision).toBe(state.revision);
    const reopened = await run<OfficeOpened>({ op: 'open', format: 'docx', base64: copy.base64 });
    const selected = await run<OfficeState>({ op: 'command', command: 'SelectAll', sessionId: reopened.sessionId });
    expect(selected.selection.trim()).toBe('ONETWO');
  } finally { await host.dispose(); }
});

it(workflow('preserves native selections in read-only Writer, Calc and Impress without accepting any edits',
  'previews Writer, Calc and Impress documents without issuing writable sessions'), async context => {
  const host = await createHost();
  try {
    const run = <T>(request: unknown) => fromTab<T>(host, 'web-4', request);
    const caps = await run<Capabilities>({ op: 'capabilities' });
    if (!caps.native && !caps.convert) return context.skip();
    const inputs = [
      ['docx', await writer.generateDocx({ blocks: [{ type: 'paragraph', text: 'Original' }] })],
      ['xlsx', await writer.generateXlsx({ sheets: [{ name: 'Test', headers: ['Header'], rows: [['Original']] }] })],
      ['pptx', await writer.generatePptx({ slides: [{ type: 'content', title: 'Original', bullets: ['Text'] }] })],
    ] as const;
    const navigation = { op: 'key', type: 0, character: 0, key: 1027 };
    for (const [format, bytes] of inputs) {
      if (!caps.native) {
        const base64 = toBase64(bytes);
        await expect(run({ op: 'open', format, base64, readOnly: true }))
          .rejects.toMatchObject({ message: 'OFFICE_OPERATION_FAILED' });
        const pdf = await run<Pdf>({ op: 'convert', format, base64 });
        expect(pdf).toEqual({ base64: expect.stringMatching(/^JVBER/), pageCount: 1 });
        continue;
      }
      const { sessionId } = await run<OfficeOpened>({ op: 'open', format, base64: toBase64(bytes), readOnly: true });
      const selected = await run<OfficeState>({ op: 'command', command: 'SelectAll', sessionId });
      if (format === 'pptx') {
        // Impress selects the actual slide objects when no text box is in edit mode.
        expect(selected.events.some(e => e.type === 6 && /^\d+,/.test(e.payload))).toBe(true);
      } else {
        expect(selected.selection).toContain('Original');
      }
      for (const action of [
        { op: 'snapshot' },
        { op: 'command', command: 'Undo' },
        { op: 'input', events: [navigation, { op: 'paste', text: 'No' }] },
        { op: 'input', events: [{ op: 'composition', type: 0, text: '改' }] },
        { op: 'input', events: [{ ...navigation, character: 88 }] },
        { op: 'input', events: [{ ...navigation, key: 1286 }] },
      ]) {
        await expect(run({ ...action, sessionId })).rejects.toMatchObject({ message: 'OFFICE_READ_ONLY' });
      }
      expect(await run({ op: 'state', sessionId })).toMatchObject({
        revision: selected.revision, selection: selected.selection,
      });
      await run({ op: 'input', sessionId, events: [navigation, { ...navigation, type: 1 }] });
      await run({ op: 'close', sessionId });
    }
  } finally { await host.dispose(); }
});

it(workflow('opens private Writer bytes, edits, undoes, renders and reopens the original-format copy',
  'keeps web previews independent of file handles and renderer lifetimes'), async context => {
  const host = await createHost();
  try {
    const caps = await host.invoke<{ native: boolean; convert: boolean }>(command, { request: { op: 'capabilities' } });
    expect(caps).toEqual({ native: expect.any(Boolean), convert: expect.any(Boolean) });
    if (!caps.native && !caps.convert) return context.skip();
    const original = toBase64(await writer.generateDocx({ blocks: [{ type: 'paragraph', text: 'Original' }] }));
    const run = <T>(request: unknown) => fromTab<T>(host, 'web-1', request);
    if (!caps.native) {
      const request = { op: 'convert', format: 'docx', base64: original };
      const preview = await run<Pdf>(request);
      host.window({ window: 'web-1', webview: 'web-1' }, 'destroyed');
      await expect(fromTab(host, 'web-2', request)).resolves.toEqual(preview);
      await expect(run({ op: 'convert', format: 'docx', fileId: 'document' }))
        .rejects.toMatchObject({ message: 'OFFICE_UNAUTHORIZED' });
      return;
    }
    const opened = await run<OfficeOpened>({ op: 'open', format: 'docx', base64: original });
    const { sessionId } = opened;
    expect(opened.info.documentType).toBe('text');
    expect(opened).not.toHaveProperty('processId');
    for (const op of ['close', 'state', 'snapshot']) {
      await expect(fromTab(host, 'web-2', { op, sessionId })).rejects.toMatchObject({ message: 'OFFICE_SESSION_UNAVAILABLE' });
    }
    const render = await run<OfficeFrame>({
      op: 'render', sessionId,
      rect: { x: 0, y: 0, width: opened.info.width, height: opened.info.height },
      pixelWidth: 360, pixelHeight: 480,
    });
    expect(render).toMatchObject({ width: 360, height: 480 });
    expect(Buffer.from(render.png, 'base64').subarray(1, 4).toString()).toBe('PNG');
    const select = (id: string) => run<OfficeState>({ op: 'command', command: 'SelectAll', sessionId: id });
    expect((await select(sessionId)).selection).toContain('Original');
    const edited = await run<OfficeState>({ op: 'input', sessionId, events: [{ op: 'paste', text: '副本' }] });
    expect(edited.revision).toBeGreaterThan(opened.revision);
    await run({ op: 'command', command: 'Undo', sessionId });
    expect((await select(sessionId)).selection).toContain('Original');
    await run({ op: 'command', command: 'Redo', sessionId });
    const copy = await run<OfficeSnapshot>({ op: 'snapshot', sessionId });
    expect(copy.base64).not.toBe(original);
    await run({ op: 'close', sessionId });
    await expect(run({ op: 'state', sessionId })).rejects.toMatchObject({ message: 'OFFICE_SESSION_UNAVAILABLE' });
    const second = await run<OfficeOpened>({ op: 'open', format: 'docx', base64: copy.base64 });
    expect((await select(second.sessionId)).selection).toContain('副本');
    host.window({ window: 'web-1', webview: 'web-1' }, 'destroyed');
    await expect(run({ op: 'state', sessionId: second.sessionId })).rejects.toMatchObject({
      message: expect.stringMatching(/^OFFICE_SESSION_(CLOSED|UNAVAILABLE)$/),
    });
  } finally { await host.dispose(); }
});

it(workflow('repaginates a multiline paste in Writer and preserves its final paragraph break across undo and export',
  'repaginates a long Writer revision and restores the short preview by content'), async context => {
  const host = await createHost();
  try {
    const run = <T>(request: unknown) => fromTab<T>(host, 'web-6', request);
    const caps = await run<Capabilities>({ op: 'capabilities' });
    if (!caps.native && !caps.convert) return context.skip();
    const bytes = await writer.generateDocx({ blocks: [{ type: 'paragraph', text: 'Original' }] });
    if (!caps.native) {
      const short = { op: 'convert', format: 'docx', base64: toBase64(bytes) };
      const first = await run<Pdf>(short);
      const long = await writer.generateDocx({
        blocks: Array.from({ length: 160 }, (_, i) => ({ type: 'paragraph' as const, text: 'Line ' + i })),
      });
      expect((await run<Pdf>({ ...short, base64: toBase64(long) })).pageCount).toBeGreaterThan(first.pageCount);
      await expect(run(short)).resolves.toEqual(first);
      return;
    }
    const opened = await run<OfficeOpened>({ op: 'open', format: 'docx', base64: toBase64(bytes) });
    const { sessionId } = opened;
    const text = Array.from({ length: 160 }, (_, i) => '第 ' + i + ' 行').join('\r\n') + '\r\n\r\n';
    const edited = await run<OfficeState>({ op: 'input', sessionId, events: [{ op: 'paste', text }] });
    expect(edited.info.height).toBeGreaterThan(opened.info.height);
    expect(edited.info.rectangles).not.toBe(opened.info.rectangles);
    const undo = await run<OfficeState>({ op: 'command', sessionId, command: 'Undo' });
    expect(undo.info.rectangles).toBe(opened.info.rectangles);
    const redo = await run<OfficeState>({ op: 'command', sessionId, command: 'Redo' });
    expect(redo.info.rectangles).toBe(edited.info.rectangles);
    const copy = await run<OfficeSnapshot>({ op: 'snapshot', sessionId });
    await run({ op: 'close', sessionId });
    const reopened = await run<OfficeOpened>({ op: 'open', format: 'docx', base64: copy.base64, readOnly: true });
    const state = await run<OfficeState>({ op: 'command', command: 'SelectAll', sessionId: reopened.sessionId });
    expect(state.selection.replace(/\r\n/g, '\n')).toBe(text.replace(/\r\n/g, '\n') + 'Original');
  } finally { await host.dispose(); }
});

it(workflow('tracks active Calc edits even when saving before Enter, without dirtying on navigation',
  'isolates converted Calc revisions and reuses the unchanged workbook'), async context => {
  const host = await createHost();
  try {
    const run = <T>(request: unknown) => fromTab<T>(host, 'web-5', request);
    const caps = await run<Capabilities>({ op: 'capabilities' });
    if (!caps.native && !caps.convert) return context.skip();
    const bytes = await writer.generateXlsx({ sheets: [{ name: 'Data', headers: ['First'], rows: [['Second']] }] });
    if (!caps.native) {
      const request = { op: 'convert', format: 'xlsx', base64: toBase64(bytes) };
      const before = await run<Pdf>(request);
      const update = await writer.generateXlsx({ sheets: [{ name: 'Data', headers: ['First'], rows: [['Changed']] }] });
      expect((await run<Pdf>({ ...request, base64: toBase64(update) })).base64).not.toBe(before.base64);
      await expect(run(request)).resolves.toEqual(before);
      return;
    }
    const { sessionId } = await run<OfficeOpened>({ op: 'open', format: 'xlsx', base64: toBase64(bytes) });
    const key = (key: number, character = 0) => run<OfficeState>({
      op: 'input', sessionId, events: [0, 1].map(type => ({ op: 'key', type, key, character })),
    });
    await run({ op: 'input', sessionId, events: [{ op: 'paste', text: 'Initial' }] });
    const saved = await run<OfficeSnapshot>({ op: 'snapshot', sessionId });
    const edited = await key(0, 'Z'.charCodeAt(0));
    expect(edited.revision).toBeGreaterThan(saved.revision);
    const next = await run<OfficeSnapshot>({ op: 'snapshot', sessionId });
    expect(next.revision).toBe(edited.revision);
    expect((await key(1024)).revision).toBe(next.revision);
    const copy = await run<OfficeOpened>({ op: 'open', format: 'xlsx', base64: next.base64, readOnly: true });
    const selected = await run<OfficeState>({ op: 'command', sessionId: copy.sessionId, command: 'SelectAll' });
    expect(selected.selection.trim().split(/\r?\n/)).toEqual(['Z', 'Second']);
  } finally { await host.dispose(); }
});

it('declines native preview and PDF conversion before either can silently drop a slide equation', async () => {
  const host = await createHost();
  try {
    const bytes = await writer.generatePptx({ slides: [{ type: 'content', title: 'Formula', bullets: ['A'] }] });
    const zip = await JSZip.loadAsync(bytes);
    const path = 'ppt/slides/slide1.xml';
    const slide = await zip.file(path)!.async('string');
    const equation = '<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" ' +
      'xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main" ' +
      'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><mc:Choice Requires="a14">' +
      '<p:sp><p:txBody><a:p><a14:m><m:oMath><m:r><m:t>x</m:t></m:r></m:oMath></a14:m></a:p></p:txBody></p:sp>' +
      '</mc:Choice></mc:AlternateContent>';
    zip.file(path, slide.replace('</p:spTree>', equation + '</p:spTree>'));
    const base64 = await zip.generateAsync({ type: 'base64', compression: 'DEFLATE' });
    for (const action of [{ op: 'open' }, { op: 'open', readOnly: true }, { op: 'convert' }]) {
      await expect(host.invoke(command, { request: { ...action, format: 'pptx', base64 } }))
        .rejects.toMatchObject({ message: 'OFFICE_UNSUPPORTED_CONTENT' });
    }
  } finally { await host.dispose(); }
});

it('runs a real conversion and returns only PDF bytes and page count', async context => {
  const host = await createHost();
  try {
    const caps = await host.invoke<{ convert: boolean }>(command, { request: { op: 'capabilities' } });
    if (!caps.convert) return context.skip();
    const bytes = await writer.generateDocx({ blocks: [{ type: 'paragraph', text: 'Preview' }] });
    const converted = await host.invoke<{ base64: string; pageCount: number }>(command, {
      request: { op: 'convert', format: 'docx', base64: toBase64(bytes) },
    });
    expect(Object.keys(converted).sort()).toEqual(['base64', 'pageCount']);
    expect(converted.pageCount).toBe(1);
    expect(Buffer.from(converted.base64, 'base64').subarray(0, 5).toString()).toBe('%PDF-');
  } finally { await host.dispose(); }
});

it(workflow('renders a background slide without changing focus and releases Impress on stop',
  'preserves both slides in a static preview and exposes no playback session'), async context => {
  const host = await createHost();
  try {
    const caps = await host.invoke<Capabilities>(command, { request: { op: 'capabilities' } });
    if (!caps.native && !caps.convert) return context.skip();
    const bytes = await writer.generatePptx({ slides: [
      { type: 'content', title: 'First slide', bullets: ['Plain text: <m:oMath/>'] },
      { type: 'content', title: 'Second slide', bullets: ['B'] },
    ] });
    if (!caps.native) {
      const preview = await host.invoke<Pdf>(command, {
        request: { op: 'convert', format: 'pptx', base64: toBase64(bytes) },
      });
      expect(preview.pageCount).toBe(2);
      expect(preview).not.toHaveProperty('sessionId');
      await expect(host.invoke(command, { request: {
        op: 'presentation', control: { action: 'start', pixelWidth: 320, pixelHeight: 180, part: 0 },
        sessionId: randomUUID(),
      } })).rejects.toMatchObject({ message: 'OFFICE_SESSION_UNAVAILABLE' });
      return;
    }
    const opened = await host.invoke<OfficeOpened>(command, {
      request: { op: 'open', format: 'pptx', base64: toBase64(bytes) },
    });
    const { sessionId, info } = opened;
    const run = <T>(action: Record<string, unknown>) =>
      host.invoke<T>(command, { request: { ...action, sessionId } });
    const thumb = await run<OfficeFrame>({ op: 'render', pixelWidth: 160, pixelHeight: 90,
      rect: { x: 0, y: 0, width: info.width, height: info.height, part: 1 } });
    expect(thumb.png).toMatch(/^iVBOR/);
    expect((await run<OfficeState>({ op: 'state' })).info.part).toBe(0);
    await run({ op: 'presentation', control: { action: 'start', pixelWidth: 320, pixelHeight: 180, part: 0 } });
    const first = await run<OfficeFrame>({ op: 'frame' });
    expect(first).toMatchObject({ width: 320, height: 180, part: 0 });
    await expect(run({ op: 'presentation', control: { action: 'start', pixelWidth: 320, pixelHeight: 180, part: 12 } }))
      .rejects.toMatchObject({ message: 'OFFICE_PLAYBACK_ACTIVE' });
    expect((await run<OfficeFrame>({ op: 'frame' })).part).toBe(0);
    await expect(run({ op: 'command', command: 'Undo' })).rejects.toMatchObject({ message: 'OFFICE_PLAYBACK_ACTIVE' });
    await run({ op: 'presentation', control: { action: 'goto', part: 1 } });
    expect((await run<OfficeFrame>({ op: 'frame' })).part).toBe(1);
    await run({ op: 'presentation', control: { action: 'stop' } });
    await run({ op: 'presentation', control: { action: 'stop' } });
    await expect(run({ op: 'frame' })).rejects.toMatchObject({ message: 'OFFICE_PLAYBACK_STOPPED' });
    expect((await run<OfficeState>({ op: 'part', part: 1 })).info.part).toBe(1);
    await run({ op: 'close' });
  } finally { await host.dispose(); }
});
