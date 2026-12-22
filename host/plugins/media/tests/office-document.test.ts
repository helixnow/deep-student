import { randomUUID } from 'node:crypto';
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

it('opens private Writer bytes, edits, undoes, renders and reopens the original-format copy', async context => {
  const host = await createHost();
  try {
    const caps = await host.invoke<{ native: boolean; convert: boolean }>(command, { request: { op: 'capabilities' } });
    expect(caps).toEqual({ native: expect.any(Boolean), convert: expect.any(Boolean) });
    if (!caps.native) return context.skip();
    const original = toBase64(await writer.generateDocx({ blocks: [{ type: 'paragraph', text: 'Original' }] }));
    const run = <T>(request: unknown) => fromTab<T>(host, 'web-1', request);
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

it('renders a background slide without changing focus and releases Impress on stop', async context => {
  const host = await createHost();
  try {
    const caps = await host.invoke<{ native: boolean }>(command, { request: { op: 'capabilities' } });
    if (!caps.native) return context.skip();
    const bytes = await writer.generatePptx({ slides: [
      { type: 'content', title: 'First slide', bullets: ['A'] },
      { type: 'content', title: 'Second slide', bullets: ['B'] },
    ] });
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
    await expect(run({ op: 'command', command: 'Undo' })).rejects.toMatchObject({ message: 'OFFICE_PLAYBACK_ACTIVE' });
    await run({ op: 'presentation', control: { action: 'goto', part: 1 } });
    expect((await run<OfficeFrame>({ op: 'frame' })).part).toBe(1);
    await run({ op: 'presentation', control: { action: 'stop' } });
    expect((await run<OfficeState>({ op: 'part', part: 1 })).info.part).toBe(1);
    await run({ op: 'close' });
  } finally { await host.dispose(); }
});
