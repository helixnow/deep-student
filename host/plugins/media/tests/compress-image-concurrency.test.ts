import { expect, it, vi } from 'vitest';
import { image } from '../../../platform/native/image/index.ts';
import { maxImageBytes } from '../../../platform/native/image/header.ts';
import { CompressionLimiter, type CompressImageFiles } from '../src/compress-image.ts';
import { encodePngRgba } from './helpers/png.ts';

const png = encodePngRgba(1, 1, Uint8Array.of(7, 8, 9, 255));
const source = { sourcePath: 'photo.png' };
const files: CompressImageFiles = {
  read: async () => png,
  write: async () => undefined,
  remove: async () => undefined,
  tempDir: () => 'tmp',
};

function latch() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { open, wait };
}

it('keeps the shared read alive for the remaining caller and drops the result after completion', async () => {
  const started = latch();
  const finish = latch();
  const read = vi.fn(async (_path: string, _limit: number, _signal: AbortSignal) => {
    started.open();
    await finish.wait;
    return png;
  });
  const limiter = new CompressionLimiter(() => image, { ...files, read });
  const first = new AbortController();
  const second = new AbortController();
  const cancelled = limiter.compressImage(source, first.signal);
  await started.wait;
  const remaining = limiter.compressImage({ ...source, quality: 80 }, second.signal);
  first.abort();
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
  expect(read.mock.calls[0]?.[1]).toBe(maxImageBytes);
  expect(read.mock.calls[0]?.[2].aborted).toBe(false);
  finish.open();
  await expect(remaining).resolves.toMatchObject({ format: 'jpeg', width: 1, height: 1 });
  expect(read).toHaveBeenCalledTimes(1);
  await limiter.compressImage(source, second.signal);
  expect(read).toHaveBeenCalledTimes(2);
});

it('aborts the upstream read only after the final waiter leaves and permits an immediate retry', async () => {
  const started = latch();
  const read = vi.fn<CompressImageFiles['read']>().mockImplementationOnce(
    (_path, _limit, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      started.open();
    }),
  ).mockResolvedValue(png);
  const limiter = new CompressionLimiter(() => image, { ...files, read }, { concurrency: 1 });
  const first = new AbortController();
  const second = new AbortController();
  const result = Promise.allSettled([
    limiter.compressImage(source, first.signal),
    limiter.compressImage(source, second.signal),
  ]);
  await started.wait;
  first.abort();
  expect(read.mock.calls[0]?.[2].aborted).toBe(false);
  second.abort();
  expect(read.mock.calls[0]?.[2].aborted).toBe(true);
  const retry = limiter.compressImage(source, new AbortController().signal);
  expect(await result).toMatchObject([
    { status: 'rejected', reason: { name: 'AbortError' } },
    { status: 'rejected', reason: { name: 'AbortError' } },
  ]);
  await expect(retry).resolves.toMatchObject({ format: 'jpeg' });
  expect(read).toHaveBeenCalledTimes(2);
});

it('admits two distinct transforms by default and releases slots after errors and queued cancellation', async () => {
  const started = latch();
  const finish = latch();
  let startedCount = 0;
  const decode = vi.fn(async (bytes: Uint8Array) => {
    if (++startedCount === 2) started.open();
    await finish.wait;
    return image.decodeRgba(bytes);
  });
  const limiter = new CompressionLimiter(() => ({ ...image, decodeRgba: decode }), files);
  const signal = new AbortController().signal;
  const queued = new AbortController();
  const result = Promise.allSettled([
    limiter.compressImage({ ...source, quality: 65 }, signal),
    limiter.compressImage({ ...source, quality: 70 }, signal),
    limiter.compressImage({ ...source, quality: 75 }, queued.signal),
    limiter.compressImage({ bytesBase64: '!!!' }, signal),
    limiter.compressImage({ ...source, quality: 85 }, signal),
  ]);
  await started.wait;
  expect(decode).toHaveBeenCalledTimes(2);
  queued.abort();
  finish.open();
  expect(await result).toMatchObject([
    { status: 'fulfilled' }, { status: 'fulfilled' }, { status: 'rejected', reason: { name: 'AbortError' } },
    { status: 'rejected', reason: { name: 'CompressImageError' } }, { status: 'fulfilled' },
  ]);
  expect(decode).toHaveBeenCalledTimes(3);
});

it.each(['abort', 'write error', 'collision'])('cleans only owned temporary output on %s', async mode => {
  const caller = new AbortController();
  const remove = vi.fn(files.remove);
  const write = vi.fn(async (_path: string) => {
    if (mode === 'abort') caller.abort();
    if (mode === 'write error') throw new Error('disk full');
    if (mode === 'collision') throw Object.assign(new Error('exists'), { code: 'EEXIST' });
  });
  const limiter = new CompressionLimiter(() => image, { ...files, write, remove });
  await expect(limiter.compressImage({ ...source, outputMode: 'file' }, caller.signal)).rejects.toMatchObject({
    name: mode === 'abort' ? 'AbortError' : 'CompressImageError',
  });
  expect(write).toHaveBeenCalledTimes(1);
  expect(remove).toHaveBeenCalledTimes(mode === 'collision' ? 0 : 1);
  if (mode !== 'collision') expect(remove.mock.calls[0]?.[0]).toBe(write.mock.calls[0]?.[0]);
});

it('bounds base64 input before creating a pixel service', async () => {
  const service = vi.fn(() => image);
  const limiter = new CompressionLimiter(service, files);
  await expect(limiter.compressImage({
    bytesBase64: 'A'.repeat(Math.ceil(maxImageBytes / 3) * 4 + 4),
  }, new AbortController().signal)).rejects.toThrow(String(maxImageBytes));
  expect(service).not.toHaveBeenCalled();
});

it('waits for a pending temp write before cleaning up on shutdown', async () => {
  const started = latch();
  const finish = latch();
  const remove = vi.fn(files.remove);
  const write = async () => { started.open(); await finish.wait; };
  const limiter = new CompressionLimiter(() => image, { ...files, write, remove });
  const result = limiter.compressImage({ ...source, outputMode: 'file' }, new AbortController().signal);
  await started.wait;
  const closed = limiter.dispose();
  finish.open();
  await closed;
  expect(remove).toHaveBeenCalledTimes(1);
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
});

function measuredEncoder(width: number, height: number, length: (width: number, quality: number) => number) {
  const decoded = { width, height, rgba: Uint8Array.of(0, 0, 0, 255) };
  const samples: Array<[number, number, number]> = [];
  const service = {
    ...image,
    decodeRgba: async () => decoded,
    resizeRgba(input, width, height) {
      expect(input).toBe(decoded);
      return { ...input, width, height };
    },
    async encode(input, options) {
      const quality = options.quality ?? 0;
      samples.push([input.width, input.height, quality]);
      return new Uint8Array(length(input.width, quality));
    },
  } satisfies Pick<typeof image, 'decodeRgba' | 'resizeRgba' | 'encode' | 'resizeDimensions'>;
  return { service, samples };
}

it('keeps long screenshots legible under an area budget and still respects an explicit edge', async () => {
  const { service } = measuredEncoder(800, 12_800, () => 40);
  const signal = new AbortController().signal;
  const limiter = new CompressionLimiter(() => service, files);
  await expect(limiter.compressImage(source, signal)).resolves.toMatchObject({
    width: 512, height: 8192, originalWidth: 800, originalHeight: 12_800,
  });
  await expect(limiter.compressImage({ ...source, maxEdge: 2048 }, signal))
    .resolves.toMatchObject({ width: 128, height: 2048 });
});

it('keeps a readable pixel floor for small budgets and never upscales thumbnails', async () => {
  for (const [side, expected] of [[1024, 544], [512, 512]] as const) {
    const { service } = measuredEncoder(side, side, () => 40);
    const limiter = new CompressionLimiter(() => service, files, { maxPixels: 512 * 512 });
    await expect(limiter.compressImage(source, new AbortController().signal))
      .resolves.toMatchObject({ width: expected, height: expected });
  }
});

it('steps quality down to the soft target without resizing when the hard limit is met', async () => {
  const { service, samples } = measuredEncoder(1024, 1024, (_width, quality) => quality);
  const signal = new AbortController().signal;
  const limiter = new CompressionLimiter(() => service, files, { softTargetBytes: 65, maxBytes: 75 });
  await expect(limiter.compressImage(source, signal)).resolves.toMatchObject({ compressedSize: 64 });
  expect(samples.map(([, , q]) => q)).toEqual([80, 72, 64]);
  const stricter = new CompressionLimiter(() => service, files, { softTargetBytes: 45, maxBytes: 75 });
  await expect(stricter.compressImage(source, signal))
    .resolves.toMatchObject({ width: 1024, height: 1024, compressedSize: 56 });
  expect(samples.slice(3).map(([, , q]) => q)).toEqual([80, 72, 64, 56]);
});

it('retries over-limit bytes using square-root scaling with headroom and a final readable size', async () => {
  const { service, samples } = measuredEncoder(1200, 1200, width => width === 1200 ? 324 : width === 600 ? 150 : 90);
  const limiter = new CompressionLimiter(() => service, files, { softTargetBytes: 95, maxBytes: 100, headroom: 0.81 });
  await expect(limiter.compressImage(source, new AbortController().signal))
    .resolves.toMatchObject({ width: 544, height: 544, compressedSize: 90 });
  expect(samples.filter(([, , q]) => q === 80)).toEqual([[1200, 1200, 80], [600, 600, 80], [544, 544, 80]]);
});

it('rejects impossible transport limits without producing an oversized file', async () => {
  const { service, samples } = measuredEncoder(1088, 1088, () => 1200);
  const write = vi.fn(files.write);
  const limiter = new CompressionLimiter(() => service, { ...files, write }, { maxBytes: 100 });
  await expect(limiter.compressImage({ ...source, outputMode: 'file' }, new AbortController().signal))
    .rejects.toThrow(/100/);
  expect(samples.at(-1)?.slice(0, 2)).toEqual([544, 544]);
  expect(write).not.toHaveBeenCalled();
});
