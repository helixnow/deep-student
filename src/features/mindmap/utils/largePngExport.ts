import { Zip, ZipDeflate } from 'fflate';
import { isAndroidMobileShell } from '@/utils/platform';

// 单片 RGBA 位图最多 32 MiB。分片沿短边尽量放下整张图，避免长图横向断开。
export const MAX_TILE_SIDE = 8192;
export const MAX_TILE_PIXELS = 8 * 1024 * 1024;
// 只有返回完整 Uint8Array 的旧保存接口需要同时持有分块和最终字节。
const MAX_ARCHIVE_INPUT_BYTES = 128 * 1024 * 1024;
const PNG_WRITE_SIZE = 256 * 1024;
const MAX_ZIP_BYTES = 0xffffffff;
// 保留整图一项，并避开读取器用于识别 ZIP64 的 0xffff 条目哨兵。
const MAX_ARCHIVE_IMAGES = 0xffff - 2;

export interface LargePngPlan {
  width: number;
  height: number;
  tileWidth: number;
  tileHeight: number;
  rows: number;
  columns: number;
  total: number;
  overlap: number;
}

/** pixelScale 是单张 PNG 实际可达到的比例，已包含设备像素比。 */
export function planLargePng(width: number, height: number, pixelScale: number): LargePngPlan | null {
  if (pixelScale >= 1 || !Number.isFinite(pixelScale) || pixelScale <= 0 ||
      !Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
    return null;
  }
  const shortSide = Math.min(width, height);
  const shortLimit = shortSide <= MAX_TILE_SIDE ? shortSide : Math.floor(Math.sqrt(MAX_TILE_PIXELS));
  const longLimit = Math.min(MAX_TILE_SIDE, Math.floor(MAX_TILE_PIXELS / shortLimit));
  const maxWidth = width <= height ? shortLimit : longLimit;
  const maxHeight = width <= height ? longLimit : shortLimit;
  // 横向切分时多保留一段标题宽度，纵向切分时保留常见的两行节点高度。
  const overlap = width > maxWidth ? 320 : 96;
  const columns = width <= maxWidth ? 1 : Math.ceil((width - overlap) / (maxWidth - overlap));
  const rows = height <= maxHeight ? 1 : Math.ceil((height - overlap) / (maxHeight - overlap));
  const total = rows * columns;
  if (total <= 1 || total > MAX_ARCHIVE_IMAGES) return null;
  return {
    width, height, columns, rows, total, overlap,
    tileWidth: Math.ceil((width + (columns - 1) * overlap) / columns),
    tileHeight: Math.ceil((height + (rows - 1) * overlap) / rows),
  };
}

// 尾片与前面的片等大，取整误差分摊到相邻片的重叠区，首尾始终贴齐图像边界。
function offset(index: number, count: number, size: number, tileSize: number): number {
  return count === 1 ? 0 : Math.round(index * (size - tileSize) / (count - 1));
}

export type PngExportProgress = (done: number, total: number) => void | boolean;

/** 调用方在导出成功后关闭文件，异常或取消时放弃写入。 */
export interface PngArchiveSink {
  write(chunk: Uint8Array): Promise<void>;
}

/** 合并 PNG 条带或 ZIP 条目。至多暂存一个跨进程写入块，最后不足一块的内容在结束时提交。 */
export function createPngChunkWriter(target: PngArchiveSink, onWrite?: () => void) {
  let buffer: Uint8Array | undefined;
  let used = 0;
  return async (parts: readonly Uint8Array[], final = false) => {
    for (const part of parts) {
      for (let from = 0; from < part.length;) {
        buffer ??= new Uint8Array(PNG_WRITE_SIZE);
        const count = Math.min(part.length - from, PNG_WRITE_SIZE - used);
        buffer.set(part.subarray(from, from + count), used);
        used += count;
        from += count;
        if (used === PNG_WRITE_SIZE) {
          await target.write(buffer);
          onWrite?.();
          buffer = undefined;
          used = 0;
        }
      }
    }
    if (final && buffer && used) {
      await target.write(buffer.subarray(0, used));
      buffer = undefined;
      used = 0;
      onWrite?.();
    }
  };
}

/** 逐块计算 CRC，按输入顺序写出。只有最后的中央目录与文件数成正比。 */
export function createPngArchive(total: number, onProgress?: PngExportProgress, sink?: PngArchiveSink) {
  if (total > MAX_ARCHIVE_IMAGES) throw new RangeError('Too many files for a ZIP archive');
  let completed = 0;
  const progress = (done = completed) => {
    completed = done;
    if (onProgress?.(done, total) === false) throw new DOMException('Export cancelled', 'AbortError');
  };
  progress(0);
  let inputBytes = 0;
  let outputBytes = 0;
  const parts: Uint8Array[] = [];
  // ZipDeflate 的回调同步发出头、数据和描述符。在 push 返回后等待写入，不能在回调里启动异步写。
  const zip = new Zip((error, data) => {
    if (error) throw error;
    outputBytes += data.length;
    if (outputBytes > MAX_ZIP_BYTES) throw new RangeError('Mind map PNG archive too large');
    parts.push(data);
  });
  const drain = sink && createPngChunkWriter(sink, progress);
  const add = async (name: string, blob: Blob) => {
    if (!blob.size) throw new Error('Empty export file');
    inputBytes += blob.size;
    if ((!sink && inputBytes > MAX_ARCHIVE_INPUT_BYTES) || outputBytes + blob.size > MAX_ZIP_BYTES) {
      throw new RangeError('Mind map PNG archive too large');
    }
    // Java ZipInputStream 拒绝带数据描述符的 STORE 条目。level 0 用 DEFLATE 封装原始块，避免重压 PNG。
    const entry = new ZipDeflate(name, { level: 0 });
    zip.add(entry);
    for (let start = 0; start < blob.size; start += PNG_WRITE_SIZE) {
      const piece = blob.size <= PNG_WRITE_SIZE ? blob : blob.slice(start, start + PNG_WRITE_SIZE);
      const data = new Uint8Array(await piece.arrayBuffer());
      if (blob.size > PNG_WRITE_SIZE) progress();
      // 0.8.3 在 65535 字节整倍数处直接标 final 会发出两个结束块，导致顺序解档失败。
      entry.push(data);
      if (start + PNG_WRITE_SIZE >= blob.size) entry.push(new Uint8Array(0), true);
      if (drain) {
        await drain(parts);
        parts.length = 0;
      }
    }
  };
  const finish = async () => {
    progress(total);
    zip.end();
    if (drain) return drain(parts, true);

    // 旧接口仍需要连续字节。限量复制并让出主线程，汇总期间仍可响应取消。
    const output = new Uint8Array(outputBytes);
    let offset = 0;
    let lastYield = 0;
    for (const part of parts) {
      output.set(part, offset);
      offset += part.length;
      if (offset - lastYield >= 4 * 1024 * 1024) {
        lastYield = offset;
        await new Promise(resolve => setTimeout(resolve, 0));
        progress(total);
      }
    }
    return output;
  };
  return { add, progress, finish };
}

/** 与单张导出共享已解码的 SVG。分片原尺寸绘制，完整 SVG 保留跨片内容和连线。 */
export function exportLargePng(
  image: HTMLImageElement, svg: Blob, plan: LargePngPlan, onProgress?: PngExportProgress,
): Promise<Uint8Array>;
export function exportLargePng(
  image: HTMLImageElement, svg: Blob, plan: LargePngPlan, onProgress: PngExportProgress | undefined, sink: PngArchiveSink,
): Promise<void>;
export function exportLargePng(
  image: HTMLImageElement, svg: Blob, plan: LargePngPlan, onProgress?: PngExportProgress, sink?: PngArchiveSink,
): Promise<Uint8Array | void>;
export async function exportLargePng(
  image: HTMLImageElement,
  svg: Blob,
  plan: LargePngPlan,
  onProgress?: PngExportProgress,
  sink?: PngArchiveSink,
): Promise<Uint8Array | void> {
  const { width, height, tileWidth, tileHeight, columns, rows, total } = plan;
  const { add, progress, finish } = createPngArchive(total, onProgress, sink);
  await add('mindmap.svg', svg);
  const canvas = document.createElement('canvas');
  try {
    canvas.width = tileWidth;
    canvas.height = tileHeight;
    const ctx = canvas.getContext('2d', isAndroidMobileShell() ? { willReadFrequently: true } : undefined);
    if (!ctx) throw new Error('Canvas unavailable');
    for (let row = 0; row < rows; row++) {
      const y = offset(row, rows, height, tileHeight);
      for (let column = 0; column < columns; column++) {
        const x = offset(column, columns, width, tileWidth);
        ctx.clearRect(0, 0, tileWidth, tileHeight);
        ctx.drawImage(image, x, y, tileWidth, tileHeight, 0, 0, tileWidth, tileHeight);
        const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
        if (!blob) throw new Error('Failed to encode PNG');
        const r = String(row + 1).padStart(Math.max(3, String(rows).length), '0');
        const c = String(column + 1).padStart(Math.max(3, String(columns).length), '0');
        await add(`mindmap-r${r}-c${c}.png`, blob);
        progress(row * columns + column + 1);
      }
    }
  } finally {
    canvas.width = canvas.height = 0;
  }
  return finish();
}
