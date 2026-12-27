import { AsyncSemaphore, abortReasonOf } from '../../../platform/concurrency/api.ts';
import { join } from '../../../platform/util/path.ts';
import { toBase64 } from '../../../platform/crypto/encoding.ts';
import { checkImageHeader, maxImageBytes } from '../../../platform/native/image/header.ts';
import type { NativeImage, RgbaImage } from '../../../platform/native/image/api.ts';
import type { CompressImageCommandArgs, CompressImageResult } from '../../../../contracts/ipc/generated/L18-media-docs.ts';
import { decodeBase64Standard } from './base64.ts';

function text(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class CompressImageError extends Error {
  override readonly name = 'CompressImageError';
}

type CompressImageService = Pick<NativeImage, 'decodeRgba' | 'resizeDimensions' | 'resizeRgba' | 'encode'>;
export interface CompressImageFiles {
  read(path: string, maxBytes: number, signal: AbortSignal): Promise<Uint8Array>;
  write(path: string, data: Uint8Array): Promise<void>;
  remove(path: string): Promise<void>;
  tempDir(): string;
}

interface Compressed {
  encoded: Uint8Array;
  metadata: Omit<CompressImageResult, 'bytesBase64' | 'filePath'>;
  base64?: string;
}

// The decode limit protects the Host. These separate budgets protect legibility
// and transport size after decoding, including very tall pages.
const MIN_PIXELS = 544 * 544;
const DEFAULT_BUDGET = {
  maxPixels: 2048 * 2048,
  softTargetBytes: 2 * 1024 * 1024,
  maxBytes: 5 * 1024 * 1024,
  headroom: 0.9,
};
type CompressionBudget = typeof DEFAULT_BUDGET;

function hasTransparency({ rgba }: RgbaImage): boolean {
  for (let i = 3; i < rgba.length; i += 4) if (rgba[i] !== 255) return true;
  return false;
}

function fitPixels({ width, height }: RgbaImage, pixels: number) {
  const scale = Math.sqrt(pixels / (width * height));
  const round = pixels === MIN_PIXELS ? Math.ceil : Math.floor;
  return { width: Math.max(1, round(width * scale)), height: Math.max(1, round(height * scale)) };
}

class SharedRequest {
  readonly controller = new AbortController();
  readonly result: Promise<Compressed>;
  private waiters = 0;

  constructor(run: (signal: AbortSignal) => Promise<Compressed>) {
    this.result = run(this.controller.signal);
  }

  wait(signal: AbortSignal): Promise<Compressed> {
    this.waiters++;
    return new Promise((resolve, reject) => {
      const cancel = () => {
        reject(abortReasonOf(signal));
        if (--this.waiters === 0) this.controller.abort();
      };
      signal.addEventListener('abort', cancel, { once: true });
      this.result.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
    });
  }
}

/** One limiter per Host. Queue before reading or decoding, and retain no completed image cache. */
export class CompressionLimiter {
  private readonly slots: AsyncSemaphore;
  private readonly requests = new Map<string, SharedRequest>();
  private readonly files: CompressImageFiles;
  private readonly budget: CompressionBudget;
  private readonly nativeImage: () => CompressImageService;
  private readonly shutdown = new AbortController();
  private readonly outputs = new Set<string>();
  private readonly writes = new Set<Promise<string>>();

  constructor(nativeImage: () => CompressImageService, files: CompressImageFiles,
    { concurrency = 2, ...budget }: Partial<CompressionBudget> & { concurrency?: number } = {}) {
    this.slots = new AsyncSemaphore(concurrency);
    this.budget = { ...DEFAULT_BUDGET, ...budget };
    const { maxPixels, softTargetBytes, maxBytes, headroom } = this.budget;
    if (![maxPixels, softTargetBytes, maxBytes].every(value => Number.isSafeInteger(value) && value > 0)
      || !(headroom > 0 && headroom < 1)) throw new RangeError('Invalid image compression budget');
    this.nativeImage = nativeImage;
    this.files = files;
  }

  async compressImage(args: CompressImageCommandArgs, caller: AbortSignal): Promise<CompressImageResult> {
    const signal = AbortSignal.any([caller, this.shutdown.signal]);
    signal.throwIfAborted();
    const source = args.sourcePath ?? args.bytesBase64;
    if (source == null) throw new CompressImageError('必须提供 sourcePath 或 bytesBase64 之一');
    const fromPath = args.sourcePath != null;
    if (!fromPath && source.length > Math.ceil(maxImageBytes / 3) * 4) {
      throw new CompressImageError(`图片超过 ${maxImageBytes} 字节上限`);
    }
    const edge = Math.max(args.maxEdge ?? Infinity, 1);
    const quality = Math.min(Math.max(args.quality ?? 80, 10), 95);
    const key = `${fromPath}:${edge}:${quality}:${source}`;
    let request = this.requests.get(key);
    if (!request || request.controller.signal.aborted) {
      request = new SharedRequest(signal => this.slots.run(
        () => this.encode(source, fromPath, edge, quality, signal), { signal },
      ));
      this.requests.set(key, request);
      const forget = () => {
        if (this.requests.get(key) === request) this.requests.delete(key);
      };
      request.result.then(forget, forget);
    }
    const image = await request.wait(signal);
    signal.throwIfAborted();
    if (args.outputMode !== 'file') {
      image.base64 ??= toBase64(image.encoded);
      return { bytesBase64: image.base64, filePath: null, ...image.metadata };
    }

    // A file belongs to one caller, even if the pixels were shared.
    const write = this.slots.run(() => this.save(image, signal), { signal });
    this.writes.add(write);
    try { return { bytesBase64: null, filePath: await write, ...image.metadata }; }
    finally { this.writes.delete(write); }
  }

  private async save({ encoded, metadata }: Compressed, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    const extension = metadata.format === 'png' ? 'png' : 'jpg';
    const filePath = join(this.files.tempDir(), `dstu_compressed_${globalThis.crypto.randomUUID().replaceAll('-', '')}.${extension}`);
    try {
      await this.files.write(filePath, encoded);
      signal.throwIfAborted();
      this.outputs.add(filePath);
      return filePath;
    } catch (error) {
      const failure = error as { code?: string; kind?: string };
      if (failure?.code !== 'EEXIST' && failure?.kind !== 'AlreadyExists') await this.files.remove(filePath);
      signal.throwIfAborted();
      throw new CompressImageError(`写入临时文件失败: ${text(error)}`);
    }
  }

  async dispose(): Promise<void> {
    this.shutdown.abort();
    await Promise.allSettled(this.writes);
    await Promise.all([...this.outputs].map(path => this.files.remove(path)));
    this.outputs.clear();
  }

  private async encode(source: string, fromPath: boolean, edge: number, quality: number, signal: AbortSignal): Promise<Compressed> {
    signal.throwIfAborted();
    let bytes: Uint8Array;
    if (fromPath) {
      try { bytes = await this.files.read(source, maxImageBytes, signal); }
      catch (error) { throw new CompressImageError(`读取源图片失败 (${source}): ${text(error)}`); }
    } else {
      try { bytes = decodeBase64Standard(source); }
      catch (error) { throw new CompressImageError(`base64 解码失败: ${text(error)}`); }
    }
    signal.throwIfAborted();
    const extension = fromPath && /\.(jpe?g|png|gif|bmp|webp)$/i.exec(source)?.[1]?.toLowerCase();
    try { checkImageHeader(bytes, extension ? `image/${extension}` : undefined); }
    catch (error) { throw new CompressImageError(`图片解码失败: ${text(error)}`); }
    const image = this.nativeImage();
    let decoded: RgbaImage;
    try { decoded = await image.decodeRgba(bytes); }
    catch (error) { throw new CompressImageError(`图片解码失败: ${text(error)}`); }
    signal.throwIfAborted();
    const { width: originalWidth, height: originalHeight } = decoded;
    const { maxPixels, softTargetBytes, maxBytes, headroom } = this.budget;
    const transparent = hasTransparency(decoded);
    const format = transparent ? 'png' : 'jpeg';
    const qualities = transparent ? [quality] : [quality, ...[72, 64, 56].filter(q => q < quality)];
    let size = Math.max(originalWidth, originalHeight) > edge
      ? image.resizeDimensions(originalWidth, originalHeight, edge, edge)
      : { width: originalWidth, height: originalHeight };
    const pixelLimit = Math.max(MIN_PIXELS, maxPixels);
    if (size.width * size.height > pixelLimit) size = fitPixels(decoded, pixelLimit);

    // Re-sample from the original to avoid compounding blur across retries.
    const maxRounds = 6;
    for (let round = 0; round < maxRounds; round++) {
      const { width, height } = size;
      const output = width === originalWidth && height === originalHeight
        ? decoded : image.resizeRgba(decoded, width, height, 'triangle');
      let best: Uint8Array | undefined;
      for (const q of qualities) {
        signal.throwIfAborted();
        let encoded: Uint8Array;
        try { encoded = await image.encode(output, transparent ? { format } : { format, quality: q }); }
        catch (error) { throw new CompressImageError(`${format.toUpperCase()} 编码失败: ${text(error)}`); }
        signal.throwIfAborted();
        if (!best || encoded.length < best.length) best = encoded;
        if (best.length <= Math.min(softTargetBytes, maxBytes)) break;
      }
      if (!best) throw new CompressImageError('图片编码失败');
      if (best.length <= maxBytes) {
        return { encoded: best, metadata: {
          width, height, originalWidth, originalHeight, format,
          originalSize: bytes.length, compressedSize: best.length,
        } };
      }
      const pixels = width * height;
      if (pixels <= MIN_PIXELS) break;
      // Area is proportional to encoded bytes. Leave room for headers and
      // texture changes, with a final attempt at the readability floor.
      const target = round === maxRounds - 2 ? MIN_PIXELS : Math.max(MIN_PIXELS, pixels * headroom * maxBytes / best.length);
      const next = fitPixels(decoded, target);
      if (next.width >= width && next.height >= height) break;
      size = next;
    }
    throw new CompressImageError(`图片压缩后仍超过 ${maxBytes} 字节上限`);
  }
}
