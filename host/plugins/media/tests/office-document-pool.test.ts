import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { officeOptions, OfficePreviewPool } from '../src/office-document-pool.ts';

type Render = (files: { inputPath: string; outputPath: string }, signal: AbortSignal) => Promise<{pageCount: number}>;
const engine = vi.hoisted(() => ({
  render: vi.fn<Render>(), create: vi.fn(), dispose: vi.fn(), close: vi.fn(),
}));
vi.mock('../../../platform/native/office/libreoffice-runtime.ts', () => ({
  resolveEnginePackage: vi.fn(),
  loadLibreOfficeKit: async () => ({
    createConverterFactory: async () => ({ create: engine.create, dispose: engine.close }),
  }),
}));

const options = officeOptions({ get: () => null });
const active = new AbortController().signal;
let pool: OfficePreviewPool;
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'office-pool-'));
  pool = new OfficePreviewPool(options, { entries: 2, bytes: 16, aliases: 64 });
  engine.create.mockResolvedValue({ render: engine.render, dispose: engine.dispose });
  engine.render.mockImplementation(async ({ outputPath }) => {
    await writeFile(outputPath, '%PDF-1');
    return { pageCount: 1 };
  });
});
afterEach(async () => {
  await pool.dispose();
  vi.resetAllMocks();
  await rm(root, { recursive: true, force: true });
});

function input(key: string, alias = key) {
  const directory = join(root, randomUUID());
  const inputPath = join(directory, key + '.docx');
  return {
    alias, directory, inputPath,
    prepare: vi.fn(async () => {
      await mkdir(directory);
      await writeFile(inputPath, key);
      return { key, inputPath, directory };
    }),
  };
}

function pauseNext() {
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  engine.render.mockImplementationOnce(async ({ outputPath }) => {
    await gate;
    await writeFile(outputPath, '%PDF-1');
    return { pageCount: 1 };
  });
  return resume;
}

it('reserves a converter for foreground work and promotes an interactive join ahead of background work', async () => {
  const resume = pauseNext();
  const first = pool.convert(input('first'), true, active);
  await vi.waitFor(() => expect(engine.render).toHaveBeenCalledOnce());
  const pending = pool.convert(input('pending'), true, active);
  try {
    await pool.convert(input('interactive'), false, active);
    expect(engine.render.mock.calls.map(([file]) => basename(file.inputPath))).toEqual(['first.docx', 'interactive.docx']);
    const promoted = await pool.convert(input('pending'), false, active);
    expect(await pending).toEqual(promoted);
    expect(engine.render).toHaveBeenCalledTimes(3);
    expect(engine.create).toHaveBeenCalledTimes(2);
  } finally { resume(); }
  await first;
});

it('shares one conversion across waiters without interrupting the remaining consumer', async () => {
  const resume = pauseNext();
  const first = new AbortController();
  const owner = input('source');
  const duplicate = input('source', 'different path');
  const cancelled = pool.convert(owner, false, first.signal);
  await vi.waitFor(() => expect(engine.render).toHaveBeenCalledOnce());
  const remaining = pool.convert(duplicate, false, active);
  try {
    await vi.waitFor(() => {
      expect(duplicate.prepare).toHaveBeenCalledOnce();
      expect(existsSync(duplicate.directory)).toBe(false);
    });
    first.abort();
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    expect(engine.render.mock.calls[0]![1].aborted).toBe(false);
  } finally { resume(); }
  const preview = await remaining;
  expect(existsSync(duplicate.directory)).toBe(false);
  expect(existsSync(owner.inputPath)).toBe(false);
  expect(existsSync(preview.path)).toBe(true);
});

it('discards a late result after the last waiter cancels without overwriting the new generation', async () => {
  const resume = pauseNext();
  const caller = new AbortController();
  const original = input('document');
  const cancelled = pool.convert(original, false, caller.signal);
  await vi.waitFor(() => expect(engine.render).toHaveBeenCalledOnce());
  caller.abort();
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
  expect(engine.render.mock.calls[0]![1].aborted).toBe(true);
  const next = await pool.convert(input('document'), false, active);
  resume();
  await vi.waitFor(() => expect(existsSync(original.directory)).toBe(false));
  expect(await pool.convert(input('document'), false, active)).toEqual(next);
  expect(engine.render).toHaveBeenCalledTimes(2);
});

it('evicts by last access and size and reuses a warm converter even after failed requests', async () => {
  const convert = async (key: string) => pool.convert(input(key), false, active);
  const first = await convert('first');
  const second = await convert('second');
  expect(await convert('first')).toEqual(first);
  const third = await convert('third');
  expect(existsSync(first.path)).toBe(true);
  expect(existsSync(second.path)).toBe(false);
  expect(engine.create).toHaveBeenCalledOnce();
  engine.render.mockImplementationOnce(async ({ outputPath }) => {
    await writeFile(outputPath, '%PDF-1234567');
    return { pageCount: 2 };
  });
  const large = await convert('large');
  expect(existsSync(first.path)).toBe(false);
  expect(existsSync(third.path)).toBe(false);
  const failed = input('failed');
  engine.render.mockRejectedValueOnce(new Error('conversion failed'));
  await expect(pool.convert(failed, false, active)).rejects.toThrow('conversion failed');
  expect(existsSync(failed.directory)).toBe(false);
  expect(engine.dispose).not.toHaveBeenCalled();
  expect(engine.close).not.toHaveBeenCalled();
  const retried = await convert('failed');
  expect(engine.create).toHaveBeenCalledOnce();
  expect(existsSync(large.path)).toBe(false);
  await pool.dispose();
  expect(existsSync(retried.directory)).toBe(false);
  expect(engine.close).toHaveBeenCalledOnce();
});

it('enforces host-configured output limits independently of the converter and cache budgets', async () => {
  const limited = new OfficePreviewPool(officeOptions({
    get: key => key === 'office.maxOutputBytes' ? '5' : null,
  }));
  const source = input('oversize');
  try {
    await expect(limited.convert(source, false, active)).rejects.toThrow('Invalid PDF size');
    expect(existsSync(source.directory)).toBe(false);
    expect(limited.options).toMatchObject({
      maxInputBytes: 256 * 1024 * 1024, maxOutputBytes: 5, maxImageResolution: 192,
    });
    expect(() => officeOptions({ get: () => 'Infinity' })).toThrow('Invalid Office limit');
  } finally { await limited.dispose(); }
});

it('admits metadata first and lets foreground reads overtake pending background reads', async () => {
  const resumeFirst = pauseNext();
  const resumeSecond = pauseNext();
  const first = pool.convert(input('first'), false, active);
  await vi.waitFor(() => expect(engine.render).toHaveBeenCalledOnce());
  const second = pool.convert(input('second'), false, active);
  await vi.waitFor(() => expect(engine.render).toHaveBeenCalledTimes(2));
  const background = input('background');
  const foreground = input('foreground');
  const prefetch = pool.convert(background, true, active);
  const preview = pool.convert(foreground, false, active);
  try {
    expect(background.prepare).not.toHaveBeenCalled();
    expect(foreground.prepare).not.toHaveBeenCalled();
    resumeFirst();
    await first;
    await preview;
    await prefetch;
    expect(engine.render.mock.calls.map(([file]) => basename(file.inputPath)))
      .toEqual(['first.docx', 'second.docx', 'foreground.docx', 'background.docx']);
    expect(engine.create).toHaveBeenCalledTimes(2);
  } finally { resumeSecond(); }
  await second;
});

it('promotes an active prefetch and releases background quota without opening a second copy', async () => {
  const resume = pauseNext();
  const first = pool.convert(input('first'), true, active);
  await vi.waitFor(() => expect(engine.render).toHaveBeenCalledOnce());
  const next = input('next');
  const pending = pool.convert(next, true, active);
  expect(next.prepare).not.toHaveBeenCalled();
  const duplicate = input('first');
  const joined = pool.convert(duplicate, false, active);
  try {
    await vi.waitFor(() => expect(engine.render).toHaveBeenCalledTimes(2));
    expect(duplicate.prepare).not.toHaveBeenCalled();
    await pending;
  } finally { resume(); }
  expect(await joined).toEqual(await first);
});

it('cancels a queued read before opening the file and drains running work on unload', async () => {
  const resume = pauseNext();
  const first = pool.convert(input('first'), true, active);
  await vi.waitFor(() => expect(engine.render).toHaveBeenCalledOnce());
  const caller = new AbortController();
  const queued = input('queued');
  const pending = pool.convert(queued, true, caller.signal);
  caller.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(queued.prepare).not.toHaveBeenCalled();
  const unloading = pool.dispose();
  expect(engine.render.mock.calls[0]![1].aborted).toBe(true);
  expect(engine.close).not.toHaveBeenCalled();
  resume();
  await expect(first).rejects.toMatchObject({ name: 'AbortError' });
  await unloading;
  expect(engine.close).toHaveBeenCalledOnce();
  await expect(pool.convert(input('later'), false, active)).rejects.toThrow('Office converter stopped');
});

it('bounds metadata aliases without dropping work or serving a cached result by name', async () => {
  const resume = pauseNext();
  const first = pool.convert(input('first'), true, active);
  await vi.waitFor(() => expect(engine.render).toHaveBeenCalledOnce());
  const callers = Array.from({ length: 64 }, () => new AbortController());
  const results = Promise.allSettled(callers.map((caller, i) =>
    pool.convert(input('queued-' + i), true, caller.signal)));
  // Cancel all queued work. The oldest alias was already evicted at capacity,
  // so another request must read the bytes before joining the existing render.
  for (const caller of callers) caller.abort();
  expect((await results).every(result => result.status === 'rejected')).toBe(true);
  const duplicate = input('first');
  const joined = pool.convert(duplicate, false, active);
  try {
    await vi.waitFor(() => expect(duplicate.prepare).toHaveBeenCalledOnce());
    expect(engine.render).toHaveBeenCalledOnce();
  } finally { resume(); }
  expect(await joined).toEqual(await first);
  const changed = await pool.convert(input('new-content', 'first'), false, active);
  expect(changed.path).not.toBe((await first).path);
});

it('keeps oversized PDFs readable without admitting them into the reusable cache', async () => {
  engine.render.mockImplementation(async ({ outputPath }) => {
    await writeFile(outputPath, '%PDF-' + 'X'.repeat(20));
    return { pageCount: 1 };
  });
  const first = await pool.convert(input('big'), false, active);
  const second = await pool.convert(input('big'), false, active);
  expect(second.path).not.toBe(first.path);
  expect(existsSync(first.path)).toBe(true);
  const third = await pool.convert(input('another'), false, active);
  expect(existsSync(first.path)).toBe(false);
  expect(existsSync(second.path)).toBe(true);
  await pool.dispose();
  expect(existsSync(second.path)).toBe(false);
  expect(existsSync(third.path)).toBe(false);
});
