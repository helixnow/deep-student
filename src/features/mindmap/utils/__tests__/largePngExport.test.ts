import { Blob as NodeBlob, Buffer } from 'node:buffer';
import { createInflateRaw } from 'node:zlib';
import JSZip from 'jszip';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPngArchive, exportLargePng, planLargePng } from '../largePngExport';

function blob(text: string) {
  // jsdom 的 Blob 未实现 arrayBuffer()。
  return Object.assign(new Blob([text]), { arrayBuffer: async () => new TextEncoder().encode(text).buffer });
}

function largeBlob(size: number): Blob {
  return new NodeBlob([new Uint8Array(size).fill(97)]) as unknown as Blob;
}

function mockCanvas() {
  const drawImage = vi.fn();
  const clearRect = vi.fn();
  const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
    .mockReturnValue({ drawImage, clearRect } as unknown as CanvasRenderingContext2D);
  const encode = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob')
    .mockImplementation(callback => callback(blob(`tile-${drawImage.mock.calls.length}`)));
  return { drawImage, clearRect, context, encode };
}

describe('large PNG export', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('keeps a single PNG at native resolution or above and avoids invalid plans', () => {
    expect(planLargePng(30000, 700, 1)).toBeNull();
    expect(planLargePng(700, 30000, 1.05)).toBeNull();
    expect(planLargePng(500, 600, 0.5)).toBeNull();
    expect(planLargePng(0, 90000, 0.1)).toBeNull();
    expect(planLargePng(Number.POSITIVE_INFINITY, 90000, 0.1)).toBeNull();
  });

  it('reserves the whole SVG entry without producing the ZIP64 entry count sentinel', () => {
    const height = (rows: number) => rows * (8192 - 96) + 96;
    expect(planLargePng(100, height(65533), 0.1)?.total).toBe(65533);
    expect(planLargePng(100, height(65534), 0.1)).toBeNull();
    expect(() => createPngArchive(65534)).toThrow(RangeError);
  });

  it.each([
    [533, 540036], [1409, 390638], [390638, 1409], [96, 90000], [35000, 32000],
  ])('covers %i × %i at 1x with bounded bitmaps and overlap', (width, height) => {
    const plan = planLargePng(width, height, 0.1)!;
    const { columns, rows, tileWidth, tileHeight, total, overlap } = plan;
    expect(total).toBe(columns * rows);
    expect(Math.max(tileWidth, tileHeight)).toBeLessThanOrEqual(8192);
    expect(tileWidth * tileHeight).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(tileWidth * columns - overlap * (columns - 1)).toBeGreaterThanOrEqual(width);
    expect(tileHeight * rows - overlap * (rows - 1)).toBeGreaterThanOrEqual(height);
    if (width <= 8192) expect(columns).toBe(1);
    if (height <= 8192) expect(rows).toBe(1);
  });

  it('packs each row in order, clears transparent pixels and aligns all four outer edges', async () => {
    const { drawImage, clearRect, context, encode } = mockCanvas();
    const plan = planLargePng(9004, 10409, 0.5)!;
    const image = new Image();
    const progress = vi.fn();
    const archive = await exportLargePng(image, blob('<svg/>'), plan, progress);
    const zip = await JSZip.loadAsync(archive);
    const { tileWidth, tileHeight, columns, rows, total, overlap } = plan;
    expect(await zip.file('mindmap.svg')?.async('string')).toBe('<svg/>');
    expect(await zip.file('mindmap-r001-c001.png')?.async('string')).toBe('tile-1');
    expect(await zip.file('mindmap-r002-c001.png')?.async('string')).toBe(`tile-${columns + 1}`);
    expect(Object.keys(zip.files)).toHaveLength(total + 1);
    expect(progress).toHaveBeenNthCalledWith(1, 0, total);
    expect(progress).toHaveBeenLastCalledWith(total, total);
    expect(context).toHaveBeenCalledTimes(1);
    expect(context.mock.instances[0]).toMatchObject({ width: 0, height: 0 });
    expect(clearRect).toHaveBeenCalledTimes(total);
    expect(encode).toHaveBeenCalledWith(expect.any(Function), 'image/png');
    const calls = drawImage.mock.calls;
    expect(calls[0]).toEqual([image, 0, 0, tileWidth, tileHeight, 0, 0, tileWidth, tileHeight]);
    expect(calls.at(-1)![1] + tileWidth).toBe(plan.width);
    expect(calls.at(-1)![2] + tileHeight).toBe(plan.height);
    for (let c = 1; c < columns; c++) {
      expect(calls[c - 1]![1] + tileWidth - calls[c]![1]).toBeGreaterThanOrEqual(overlap);
    }
    for (let r = 1; r < rows; r++) {
      expect(calls[(r - 1) * columns]![2] + tileHeight - calls[r * columns]![2]).toBeGreaterThanOrEqual(overlap);
    }
  });

  it('stops encoding on cancellation and releases the bitmap', async () => {
    const { drawImage, context } = mockCanvas();
    const plan = planLargePng(533, 540036, 0.03)!;
    await expect(exportLargePng(new Image(), blob('<svg/>'), plan, done => done < 1))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(context.mock.instances[0]).toMatchObject({ width: 0, height: 0 });
  });

  it('rejects a failed PNG encoder without returning a partial archive', async () => {
    const { encode, context } = mockCanvas();
    encode.mockImplementationOnce(callback => callback(null));
    await expect(exportLargePng(new Image(), blob('<svg/>'), planLargePng(533, 540036, 0.03)!))
      .rejects.toThrow('Failed to encode PNG');
    expect(context.mock.instances[0]).toMatchObject({ width: 0, height: 0 });
  });

  it('stops before copying a tile that would exceed the encoded input budget', async () => {
    const { encode, context } = mockCanvas();
    const large = blob('oversized');
    Object.defineProperty(large, 'size', { value: 128 * 1024 * 1024 });
    const read = vi.spyOn(large, 'arrayBuffer');
    encode.mockImplementationOnce(callback => callback(large));
    await expect(exportLargePng(new Image(), blob('<svg/>'), planLargePng(533, 540036, 0.03)!))
      .rejects.toThrow(RangeError);
    expect(read).not.toHaveBeenCalled();
    expect(context.mock.instances[0]).toMatchObject({ width: 0, height: 0 });
  });

  it('awaits each block before reading more, preserving the full payload and the final directory', async () => {
    const source = largeBlob(1024 * 1024 + 7);
    const read = vi.spyOn(source, 'arrayBuffer');
    const slice = vi.spyOn(source, 'slice');
    const chunks: Uint8Array[] = [];
    let writing = false;
    const archive = createPngArchive(1, undefined, {
      async write(chunk) {
        expect(writing).toBe(false);
        writing = true;
        const reads = slice.mock.calls.length;
        if (!chunks.length) expect(reads).toBe(1);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(slice).toHaveBeenCalledTimes(reads);
        chunks.push(chunk);
        writing = false;
      },
    });
    await archive.add('mindmap.svg', blob('<svg/>'));
    await archive.add('分片🌲.png', source);
    expect(chunks).toHaveLength(4);
    archive.progress(1);
    await expect(archive.finish()).resolves.toBeUndefined();
    expect(writing).toBe(false);
    expect(read).not.toHaveBeenCalled();
    expect(chunks).toHaveLength(5);
    expect(chunks.every(chunk => chunk.length > 0 && chunk.length <= 256 * 1024)).toBe(true);
    // Java ZipInputStream supports the data descriptor flag only with DEFLATE.
    const localHeader = new DataView(chunks[0]!.buffer, chunks[0]!.byteOffset);
    expect(localHeader.getUint16(6, true) & 8).toBe(8);
    expect(localHeader.getUint16(8, true)).toBe(8);
    const zip = await JSZip.loadAsync(Buffer.concat(chunks), { checkCRC32: true });
    expect(Object.keys(zip.files)).toEqual(['mindmap.svg', '分片🌲.png']);
    expect(await zip.file('分片🌲.png')!.async('string')).toBe('a'.repeat(source.size));
  });

  it('stops reading a large payload on cancellation during a write', async () => {
    const source = largeBlob(1024 * 1024);
    const slice = vi.spyOn(source, 'slice');
    let cancelled = false;
    const write = vi.fn(async () => { cancelled = true; });
    const archive = createPngArchive(1, () => !cancelled, { write });
    await expect(archive.add('mindmap.svg', source)).rejects.toMatchObject({ name: 'AbortError' });
    expect(write).toHaveBeenCalledTimes(1);
    expect(slice).toHaveBeenCalledTimes(1);
  });

  it('places the descriptor immediately after the final DEFLATE block for streaming readers', async () => {
    const chunks: Uint8Array[] = [];
    const archive = createPngArchive(1, undefined, { async write(chunk) { chunks.push(chunk); } });
    await archive.add('image.png', largeBlob(65535));
    await archive.finish();
    const zip = Buffer.concat(chunks);
    const start = 30 + zip.readUInt16LE(26) + zip.readUInt16LE(28);
    const decoder = createInflateRaw();
    decoder.end(zip.subarray(start));
    let size = 0;
    for await (const data of decoder) size += data.length;
    expect(size).toBe(65535);
    expect(zip.readUInt32LE(start + decoder.bytesWritten)).toBe(0x08074b50);
  });

  it('propagates an interrupted write before encoding later tiles', async () => {
    const { encode, context } = mockCanvas();
    encode.mockImplementationOnce(callback => callback(largeBlob(1024 * 1024)));
    const write = vi.fn(async () => { throw new Error('disk full'); });
    const plan = planLargePng(533, 540036, 0.03)!;
    await expect(exportLargePng(new Image(), blob('<svg/>'), plan, undefined, { write })).rejects.toThrow('disk full');
    expect(write).toHaveBeenCalledTimes(1);
    expect(encode).toHaveBeenCalledTimes(1);
    expect(context.mock.instances[0]).toMatchObject({ width: 0, height: 0 });
  });

  it('does not report success if the final write fails', async () => {
    const { context } = mockCanvas();
    const write = vi.fn(async () => { throw new Error('file closed'); });
    const plan = planLargePng(533, 10000, 0.8)!;
    await expect(exportLargePng(new Image(), blob('<svg/>'), plan, undefined, { write })).rejects.toThrow('file closed');
    expect(write).toHaveBeenCalledTimes(1);
    expect(context.mock.instances[0]).toMatchObject({ width: 0, height: 0 });
  });

  it('rejects a classic ZIP overflow before reading the overflowing entry', async () => {
    const oversized = blob('oversize');
    Object.defineProperty(oversized, 'size', { value: 0xffffffff });
    const read = vi.spyOn(oversized, 'slice');
    const write = vi.fn(async () => {});
    const archive = createPngArchive(1, undefined, { write });
    await archive.add('mindmap.svg', blob('<svg/>'));
    await expect(archive.add('tile.png', oversized)).rejects.toThrow(RangeError);
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('yields for cancellation while assembling a legacy in-memory result', async () => {
    let cancelled = false;
    const archive = createPngArchive(1, () => !cancelled);
    await archive.add('image.png', largeBlob(5 * 1024 * 1024));
    archive.progress(1);
    setTimeout(() => { cancelled = true; }, 0);
    await expect(archive.finish()).rejects.toMatchObject({ name: 'AbortError' });
  });
});
