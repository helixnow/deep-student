import crc32 from 'pako/lib/zlib/crc32';
import adler32 from 'pako/lib/zlib/adler32';
import { Deflate } from 'pako/lib/deflate';
import { Z_FINISH, Z_NO_FLUSH, Z_SYNC_FLUSH } from 'pako/lib/zlib/constants';

export interface PngBand {
  width: number;
  height: number;
  pixels: Uint8ClampedArray;
  /** 独立压缩时指定本带在整幅图中的首行。 */
  startRow?: number;
}

export type PngWorkerRequest = PngBand | { finish: number };
// Uint8Array.of 分配可转移的 ArrayBuffer，兼容不支持泛型 TypedArray 的 TypeScript。
export type PngChunk = ReturnType<typeof Uint8Array.of>;
export type PngBandResult = { chunks: PngChunk[]; adler?: number } | { error: string };

/** 所有 IDAT 共用一条 zlib 流。合并一带内的压缩块，避免逐个 16 KiB 跨宿主写盘。 */
function pngChunk(type: string, parts: Uint8Array[]): PngChunk {
  const length = parts.reduce((n, part) => n + part.byteLength, 0);
  const chunk = new Uint8Array(length + 12);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, length);
  for (let i = 0; i < 4; i++) chunk[4 + i] = type.charCodeAt(i);
  let offset = 8;
  for (const part of parts) {
    chunk.set(part, offset);
    offset += part.byteLength;
  }
  view.setUint32(offset, crc32(0, chunk, length + 4, 4));
  return chunk;
}

function pngHeader(width: number, height: number) {
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = 8;
  header[9] = 6; // 8-bit RGBA，保留透明通道。
  return [Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), pngChunk('IHDR', [header])];
}

/** 过滤器 None：每行前的标记字节保持为 0。 */
function copyRows(input: Uint8ClampedArray, start: number, stride: number, out: Uint8Array) {
  for (let dst = 1; dst < out.length; dst += stride + 1, start += stride) {
    out.set(input.subarray(start, start + stride), dst);
  }
}

/** 独立 DEFLATE 块以字节对齐的同步刷新结束，仅最后一带设置流结束标志。 */
export function deflatePngBand({ width, height, pixels, startRow }: PngBand) {
  const stride = width * 4;
  const rows = pixels.length / stride;
  if (startRow == null || !Number.isInteger(rows) || rows < 1 || startRow + rows > height) {
    throw new Error('Invalid PNG band');
  }
  const first = startRow === 0;
  const last = startRow + rows === height;
  const chunks = first ? pngHeader(width, height) : [];
  // RFC 1950：32 KiB 窗口、快速压缩、无字典。所有 IDAT 共用一个头和一个 Adler-32。
  const parts: Uint8Array[] = first ? [Uint8Array.of(0x78, 0x5e)] : [];
  const deflate = new Deflate({ raw: true, level: 3 });
  deflate.onData = (bytes: Uint8Array) => parts.push(bytes);
  // 按小批行复用暂存区，不为每个并发任务再分配一整带扫描行。
  const batch = Math.min(rows, Math.max(1, Math.floor(524288 / (stride + 1))));
  const block = new Uint8Array(batch * (stride + 1));
  let adler = 1;
  for (let row = 0; row < rows; row += batch) {
    const bytes = block.subarray(0, Math.min(batch, rows - row) * (stride + 1));
    copyRows(pixels, row * stride, stride, bytes);
    adler = adler32(adler, bytes, bytes.length, 0);
    const flush = row + batch < rows ? Z_NO_FLUSH : last ? Z_FINISH : Z_SYNC_FLUSH;
    if (!deflate.push(bytes, flush)) throw new Error(deflate.msg || 'PNG compression failed');
  }
  chunks.push(pngChunk('IDAT', parts));
  return { chunks, adler };
}

export function finishPng(adler: number) {
  const checksum = new Uint8Array(4);
  new DataView(checksum.buffer).setUint32(0, adler);
  return [pngChunk('IDAT', [checksum]), pngChunk('IEND', [])];
}

export function createPngRowEncoder(width: number, height: number) {
  const stream = new CompressionStream('deflate');
  const writer = stream.writable.getWriter();
  const pending: Uint8Array[] = [];
  const drained = stream.readable.pipeTo(new WritableStream({
    write(bytes) { pending.push(bytes); },
  }));
  const stride = width * 4;
  let written = 0;

  return async (pixels: Uint8ClampedArray): Promise<PngChunk[]> => {
    const rows = pixels.length / stride;
    if (!Number.isInteger(rows) || rows < 1 || written + rows > height) {
      throw new Error('Invalid PNG scanlines');
    }
    const chunks = written === 0 ? pngHeader(width, height) : [];
    // 每行首字节默认 0（None）。导图大面积同色，实测比逐像素 Sub/Up 滤波更快、更小。
    const scanlines = new Uint8Array(pixels.length + rows);
    copyRows(pixels, 0, stride, scanlines);
    await writer.write(scanlines);
    written += rows;
    if (written === height) {
      await writer.close();
      await drained;
    }
    if (pending.length) {
      chunks.push(pngChunk('IDAT', pending));
      pending.length = 0;
    }
    if (written === height) chunks.push(pngChunk('IEND', []));
    return chunks;
  };
}

declare const WorkerGlobalScope: (new (...args: never[]) => unknown) | undefined;
if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  let encode: ReturnType<typeof createPngRowEncoder> | undefined;
  self.onmessage = async ({ data }: MessageEvent<PngWorkerRequest>) => {
    try {
      let result;
      if ('finish' in data) result = { chunks: finishPng(data.finish) };
      else if (data.startRow != null) result = deflatePngBand(data);
      else {
        encode ??= createPngRowEncoder(data.width, data.height);
        result = { chunks: await encode(data.pixels) };
      }
      self.postMessage(result, { transfer: result.chunks.map(chunk => chunk.buffer) });
    } catch (error) {
      self.postMessage({ error: error instanceof Error ? error.message : String(error) });
    }
  };
}
