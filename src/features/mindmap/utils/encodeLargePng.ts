import type { PngBandResult, PngChunk, PngWorkerRequest } from './encodeLargePng.worker';
import type { PngExportProgress } from './largePngExport';

interface LargePngOptions {
  isCancelled?: () => boolean;
  onProgress?: PngExportProgress;
  sink?: { write(chunk: Uint8Array): Promise<void> };
}

export function canEncodeLargePng(width: number, height: number): boolean {
  return width * height * 4 > 128 * 1024 * 1024 &&
    typeof Worker !== 'undefined' && typeof CompressionStream !== 'undefined';
}

function workerCount(width: number, height: number): number {
  if (!canEncodeLargePng(width, height) || typeof navigator === 'undefined') return 1;
  // 触屏、低内存及小核数设备沿用单线程原生压缩。桌面端至少留下一半逻辑核供交互。
  const { hardwareConcurrency, maxTouchPoints, deviceMemory } = navigator as Navigator & { deviceMemory?: number };
  if (maxTouchPoints || !hardwareConcurrency || hardwareConcurrency < 6 || (deviceMemory && deviceMemory <= 4)) return 1;
  return Math.min(4, Math.floor(hardwareConcurrency / 2));
}

function sendBand(worker: Worker, request: PngWorkerRequest): Promise<PngBandResult> {
  return new Promise(resolve => {
    // 乱序完成时也把错误交回有序消费端，避免队尾任务先失败导致未处理的 rejection。
    worker.onmessage = ({ data }: MessageEvent<PngBandResult>) => resolve(data);
    worker.onerror = event => resolve({ error: event.message || 'PNG worker failed' });
    worker.onmessageerror = () => resolve({ error: 'PNG worker message failed' });
    try {
      worker.postMessage(request, 'pixels' in request ? [request.pixels.buffer] : []);
    } catch (error) {
      resolve({ error: error instanceof Error ? error.message : String(error) });
    }
  });
}

/** 与 zlib adler32_combine 相同，长度包括各行的滤波标记。 */
export function combinePngAdler(previous: number, next: number, length: number): number {
  const mod = 65521;
  const offset = ((previous & 0xffff) + mod - 1) % mod;
  const a = (offset + (next & 0xffff)) % mod;
  const b = ((previous >>> 16) + (next >>> 16) + offset * (length % mod)) % mod;
  return (b << 16) | a;
}

export function encodeLargePng(
  image: HTMLImageElement, width: number, height: number, options: LargePngOptions & Required<Pick<LargePngOptions, 'sink'>>,
): Promise<void>;
export function encodeLargePng(
  image: HTMLImageElement, width: number, height: number, options?: LargePngOptions & { sink?: undefined },
): Promise<Blob>;
export function encodeLargePng(
  image: HTMLImageElement, width: number, height: number, options: LargePngOptions,
): Promise<Blob | void>;
/** 每个 Worker 至多持有一带，按绘制顺序逐带写入。 */
export async function encodeLargePng(
  image: HTMLImageElement, width: number, height: number, options: LargePngOptions = {},
): Promise<Blob | void> {
  const checkCancelled = (proceed?: boolean | void) => {
    if (proceed === false || options.isCancelled?.()) throw new DOMException('PNG export cancelled', 'AbortError');
  };
  checkCancelled();
  const canvas = document.createElement('canvas');
  const concurrency = workerCount(width, height);
  const workers: Worker[] = [];
  try {
    // 画布不超过 16 MiB。相邻带保留上下文，只读取各自的有效行，避免重复或漏行。
    const bandHeight = Math.min(16_384, Math.floor(4 * 1024 * 1024 / width));
    const margin = Math.min(128, Math.floor(bandHeight / 8));
    const step = bandHeight - margin * 2;
    if (step < 1) throw new RangeError('PNG scanline exceeds canvas budget');
    canvas.width = width;
    canvas.height = bandHeight;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('PNG canvas unavailable');
    const parts: PngChunk[] = [];
    const pending: Promise<PngBandResult>[] = [];
    const write = async (result: PngBandResult) => {
      if ('error' in result) throw new Error(result.error);
      for (const chunk of result.chunks) {
        checkCancelled();
        if (options.sink) await options.sink.write(chunk);
        else parts.push(chunk);
      }
    };
    let checksum = 1;
    let nextRow = 0;
    let nextWorker = 0;
    const enqueueBand = () => {
      checkCancelled();
      const worker = workers[nextWorker] ??= new Worker(new URL('./encodeLargePng.worker.ts', import.meta.url), {
        type: 'module', name: 'mindmap-png',
      });
      const rows = Math.min(step, height - nextRow);
      ctx.clearRect(0, 0, width, bandHeight);
      // 始终按整幅目标尺寸绘制，仅做整数平移，避免源图按带裁切引入分数像素缩放。
      ctx.drawImage(image, 0, margin - nextRow, width, height);
      const pixels = ctx.getImageData(0, margin, width, rows).data;
      pending.push(sendBand(worker, { width, height, pixels, startRow: concurrency > 1 ? nextRow : undefined }));
      nextRow += rows;
      nextWorker = (nextWorker + 1) % concurrency;
    };
    for (let y = 0; y < height; y += step) {
      while (nextRow < height && pending.length < concurrency) {
        // 预取时也让出主线程，避免首批多带读回挤在同一帧。
        if (pending.length) await new Promise(resolve => setTimeout(resolve, 0));
        enqueueBand();
      }
      const rows = Math.min(step, height - y);
      const result = await pending.shift()!;
      const written = write(result);
      try {
        // 原生跨桥写入仍未返回时，复用刚空闲的单 Worker 预取一带。仅进入缓冲区的快写无需预取。
        if (concurrency === 1 && options.sink && nextRow < height) {
          const ready = await Promise.race([written.then(() => true), new Promise(resolve => setTimeout(resolve, 0))]);
          if (!ready) enqueueBand();
        }
      } finally {
        // 读取下一带失败也要先等写入结束，避免与上层 abort 竞争。
        await written;
      }
      if ('adler' in result && result.adler !== undefined) {
        checksum = combinePngAdler(checksum, result.adler, rows * (width * 4 + 1));
      }
      checkCancelled(options.onProgress?.(y + rows, height));
    }
    if (concurrency > 1) await write(await sendBand(workers[0], { finish: checksum }));
    checkCancelled();
    if (!options.sink) return new Blob(parts, { type: 'image/png' });
  } finally {
    for (const worker of workers) worker.terminate();
    canvas.width = canvas.height = 0;
  }
}
