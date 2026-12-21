// @vitest-environment node
import { inflateSync } from 'node:zlib';
import { PNG } from 'pngjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canEncodeLargePng, combinePngAdler, encodeLargePng } from '../encodeLargePng';
import { createPngRowEncoder, deflatePngBand, finishPng, type PngWorkerRequest } from '../encodeLargePng.worker';

afterEach(() => vi.unstubAllGlobals());

describe('large PNG encoding', () => {
  it('decodes uneven strips as one RGBA image without losing any row or transparent pixel', async () => {
    const width = 257;
    const height = 157;
    const encode = createPngRowEncoder(width, height);
    const pixels = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < pixels.length; i++) pixels[i] = Math.round(127.5 * (1 + Math.sin(i * 0.769)));
    const parts: Uint8Array[] = [];
    let start = 0;
    for (const end of [2, 49, 136, height]) {
      parts.push(...await encode(pixels.subarray(start * width * 4, end * width * 4)));
      start = end;
    }
    const decoded = PNG.sync.read(Buffer.concat(parts), { checkCRC: true });
    expect([decoded.width, decoded.height]).toEqual([width, height]);
    expect(decoded.data.equals(new Uint8Array(pixels.buffer))).toBe(true);
  });

  it('detects environment support and leaves ordinary canvases on the native encoder', () => {
    vi.stubGlobal('Worker', class {});
    expect(canEncodeLargePng(4096, 8192)).toBe(false);
    expect(canEncodeLargePng(2565, 32600)).toBe(true);
    vi.stubGlobal('CompressionStream', undefined);
    expect(canEncodeLargePng(2565, 32600)).toBe(false);
  });

  it('joins independent deflate bands into one valid zlib stream across partial scanline batches', () => {
    const width = 333;
    const height = 571;
    const pixels = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 13 + (i >>> 9)) & 255;
    const parts: Uint8Array[] = [];
    let startRow = 0;
    let checksum = 1;
    for (const end of [13, 510, height]) {
      const band = deflatePngBand({
        width, height, startRow, pixels: pixels.subarray(startRow * width * 4, end * width * 4),
      });
      parts.push(...band.chunks);
      checksum = combinePngAdler(checksum, band.adler, (end - startRow) * (width * 4 + 1));
      startRow = end;
    }
    parts.push(...finishPng(checksum));
    const idat = parts.slice(2, -1).map(part => part.subarray(8, -4));
    expect(inflateSync(Buffer.concat(idat))).toHaveLength(height * (width * 4 + 1));
    const decoded = PNG.sync.read(Buffer.concat(parts), { checkCRC: true });
    expect(decoded.data.equals(new Uint8Array(pixels.buffer))).toBe(true);
  });
});

function stubBandRendering(schedule = (_order: number, done: () => void) => done()) {
  const terminate = vi.fn();
  const drawImage = vi.fn();
  const context = {
    clearRect: vi.fn(),
    drawImage,
    getImageData: vi.fn(() => ({ data: new Uint8ClampedArray(4) })),
  };
  const canvas = { width: 0, height: 0, getContext: () => context };
  vi.stubGlobal('document', { createElement: () => canvas });
  vi.stubGlobal('Worker', class {
    terminate = terminate;
    onmessage!: (event: { data: { chunks: Uint8Array[] } }) => void;
    postMessage(request: PngWorkerRequest) {
      const order = 'finish' in request ? 255 : drawImage.mock.calls.length;
      schedule(order, () => this.onmessage({ data: { chunks: [Uint8Array.of(order)] } }));
    }
  });
  return { image: {} as HTMLImageElement, terminate, canvas, context };
}

describe('large PNG rendering', () => {
  it('bounds pending work and commits out-of-order results sequentially before the checksum', async () => {
    vi.stubGlobal('navigator', { hardwareConcurrency: 8, maxTouchPoints: 0, deviceMemory: 8 });
    let releaseFirst!: () => void;
    const { image, context, terminate } = stubBandRendering((order, done) => {
      if (order === 1) releaseFirst = done;
      else {
        done();
        if (order === 4) releaseFirst();
      }
    });
    const seen: number[] = [];
    const write = async (bytes: Uint8Array) => {
      const drawn = context.drawImage.mock.calls.length;
      expect(drawn - seen.length).toBeLessThanOrEqual(4);
      await Promise.resolve();
      expect(context.drawImage).toHaveBeenCalledTimes(drawn);
      seen.push(bytes[0]);
    };
    await encodeLargePng(image, 4096, 9000, { sink: { write } });
    expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 255]);
    expect(terminate).toHaveBeenCalledTimes(4);
  });

  it.each([
    { hardwareConcurrency: 4, maxTouchPoints: 0, deviceMemory: 8 },
    { hardwareConcurrency: 8, maxTouchPoints: 5, deviceMemory: 8 },
    { hardwareConcurrency: 8, maxTouchPoints: 0, deviceMemory: 4 },
  ])('uses a single native worker for constrained devices %j', async (device) => {
    vi.stubGlobal('navigator', device);
    const { image, terminate } = stubBandRendering();
    const png = await encodeLargePng(image, 4096, 9000);
    expect(png.size).toBe(12);
    expect(terminate).toHaveBeenCalledOnce();
  });

  it('terminates all prefetched workers on cancellation without writing the remaining bands', async () => {
    vi.stubGlobal('navigator', { hardwareConcurrency: 6, maxTouchPoints: 0, deviceMemory: 8 });
    const { image, context, terminate } = stubBandRendering();
    const write = vi.fn().mockResolvedValue(undefined);
    await expect(encodeLargePng(image, 4096, 9000, { sink: { write }, onProgress: () => false }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(write).toHaveBeenCalledOnce();
    expect(context.drawImage).toHaveBeenCalledTimes(3);
    expect(terminate).toHaveBeenCalledTimes(3);
  });

  it('awaits each write before drawing the next band and releases worker and canvas', async () => {
    const { image, context, canvas, terminate } = stubBandRendering();
    const seen: number[] = [];
    const write = async (bytes: Uint8Array) => {
      await Promise.resolve();
      expect(context.drawImage).toHaveBeenCalledTimes(bytes[0]);
      seen.push(bytes[0]);
    };
    const progress = vi.fn();
    const result = await encodeLargePng(image, 2048, 4100, { sink: { write }, onProgress: progress });
    expect(result).toBeUndefined();
    expect(seen).toEqual([1, 2, 3]);
    expect(context.getImageData.mock.calls).toEqual([
      [0, 128, 2048, 1792], [0, 128, 2048, 1792], [0, 128, 2048, 516],
    ]);
    expect(context.drawImage.mock.calls).toEqual([
      [image, 0, 128, 2048, 4100], [image, 0, -1664, 2048, 4100], [image, 0, -3456, 2048, 4100],
    ]);
    expect(progress).toHaveBeenLastCalledWith(4100, 4100);
    expect(terminate).toHaveBeenCalledOnce();
    expect(canvas.width + canvas.height).toBe(0);
  });

  it('overlaps exactly one band on a slow native write and stops if cancelled before it drains', async () => {
    vi.stubGlobal('navigator', { hardwareConcurrency: 4, maxTouchPoints: 5 });
    const { image, context, terminate } = stubBandRendering();
    let cancelled = false;
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const write = vi.fn(() => blocked);
    const result = encodeLargePng(image, 4096, 9000, { sink: { write }, isCancelled: () => cancelled });
    await vi.waitFor(() => expect(context.drawImage).toHaveBeenCalledTimes(2));
    expect(write).toHaveBeenCalledOnce();
    cancelled = true;
    release();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(write).toHaveBeenCalledOnce();
    expect(context.drawImage).toHaveBeenCalledTimes(2);
    expect(terminate).toHaveBeenCalledOnce();
  });

  it('does not start another band when the fast native buffer cancels the export', async () => {
    vi.stubGlobal('navigator', { hardwareConcurrency: 4, maxTouchPoints: 5 });
    const { image, context, terminate } = stubBandRendering();
    let cancelled = false;
    const write = vi.fn(async () => { cancelled = true; });
    await expect(encodeLargePng(image, 4096, 9000, { sink: { write }, isCancelled: () => cancelled }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(context.drawImage).toHaveBeenCalledOnce();
    expect(terminate).toHaveBeenCalledOnce();
  });

  it('cancels between bands without encoding or saving the rest', async () => {
    const { image, context, terminate } = stubBandRendering();
    await expect(encodeLargePng(image, 2048, 4100, { onProgress: () => false }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(context.drawImage).toHaveBeenCalledOnce();
    expect(terminate).toHaveBeenCalledOnce();
  });

  it('propagates write failures and does not continue drawing or retry a partially written file', async () => {
    const { image, context, terminate } = stubBandRendering();
    const write = vi.fn().mockRejectedValue(new Error('target full'));
    await expect(encodeLargePng(image, 2048, 4100, { sink: { write } })).rejects.toThrow('target full');
    expect(write).toHaveBeenCalledOnce();
    expect(context.drawImage).toHaveBeenCalledOnce();
    expect(terminate).toHaveBeenCalledOnce();
  });
});
