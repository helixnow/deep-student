import { BaseDirectory, lstat, rename, writeFile } from '@tauri-apps/plugin-fs';
import { readShellPlatform } from '@/ui-kernel/services/shell-platform';
import { fileManager } from '@/utils/fileManager';
import { isWebUiShell } from '@/utils/platform';
import { createPngChunkWriter } from './largePngExport';

interface PngFileOptions {
  title: string;
  defaultFileName: string;
  filters: Array<{ name: string; extensions: string[] }>;
  mimeType: 'application/zip' | 'image/png';
  isCancelled?: () => boolean;
}

/** 调用方逐块等待 write，失败或取消时调用 abort。 */
export interface PngFileSink {
  write(chunk: Uint8Array): Promise<void>;
  close(): Promise<{ saved: boolean }>;
  abort(): Promise<void>;
}

function cancelled() {
  return new DOMException('Export cancelled', 'AbortError');
}

function desktopSink({ title, defaultFileName, filters }: PngFileOptions): PngFileSink {
  // 系统临时目录内独占创建，不使用文档标题。用户确认保存之前不打开目标文件。
  const staged = `mindmap-${crypto.randomUUID()}.part`;
  const baseDir = BaseDirectory.Temp;
  let bytes = 0;
  let aborted = false;
  let closing = false;
  return {
    async write(chunk) {
      if (aborted || closing) throw cancelled();
      if (!chunk.byteLength) return;
      // writeFile 的原始二进制 IPC 避免 FileHandle.write 把每个字节转为 JSON 数字。
      await writeFile(staged, chunk, bytes === 0
        ? { baseDir, createNew: true, mode: 0o600 }
        : { baseDir, append: true, create: false });
      bytes += chunk.byteLength;
    },
    async close() {
      if (aborted || closing) throw cancelled();
      closing = true;
      // Electron 的 write_file 不返回实际写入的字节数。短写时不能把残缺文件交给用户。
      const stat = await lstat(staged, { baseDir });
      if (!stat.isFile || !bytes || stat.size !== bytes) throw new Error('Incomplete image export');
      if (aborted) throw cancelled();
      const dest = await fileManager.pickSavePath({ title, defaultFileName, filters });
      if (!dest || aborted) throw cancelled();
      // 只向对话框授权的路径发布。跨盘或权限错误交给上层报告，不能退回非原子覆盖。
      await rename(staged, dest, { oldPathBaseDir: baseDir });
      return { saved: true };
    },
    async abort() {
      // 每次 writeFile 都已关闭句柄。未发布的 .part 留在系统临时目录，不操作用户文件。
      aborted = true;
    },
  };
}

type SavePicker = (options: {
  suggestedName: string;
  types: Array<{ description: string; accept: Record<string, string[]> }>;
}) => Promise<FileSystemFileHandle>;

/** 无安全流式保存能力时返回 undefined，由调用方继续使用 fileManager。 */
export async function openPngFileSink(options: PngFileOptions, fromBlob = false): Promise<PngFileSink | undefined> {
  const shell = readShellPlatform();
  if (shell?.kind === 'mobile') {
    if (shell.os !== 'android') return undefined;
    const factory = (globalThis as typeof globalThis & {
      __DS_ANDROID_IMAGE_WRITER__?: (
        fileName: string, mimeType: PngFileOptions['mimeType'], isCancelled?: () => boolean,
      ) => Promise<PngFileSink>;
    }).__DS_ANDROID_IMAGE_WRITER__;
    const writer = await factory?.(options.defaultFileName, options.mimeType, options.isCancelled);
    // ZIP 与已编码的 Blob 已按块传入。只有逐带编码的 PNG 会产生大量小块（包括 8 字节文件头）。
    if (!writer || fromBlob || options.mimeType !== 'image/png') return writer;
    const drain = createPngChunkWriter(writer);
    let ended = false;
    const check = () => {
      if (ended || options.isCancelled?.()) throw cancelled();
    };
    return {
      async write(chunk) {
        check();
        await drain([chunk]);
      },
      async close() {
        check();
        ended = true;
        await drain([], true);
        return writer.close();
      },
      async abort() {
        ended = true;
        await writer.abort();
      },
    };
  }
  // 已编码的小图在桌面和浏览器继续使用直接保存，避免跨卷移动及额外的文件选择器。
  if (fromBlob) return undefined;
  if (!isWebUiShell()) return shell?.kind === 'desktop' ? desktopSink(options) : undefined;

  // 生成前的布局、字体等异步工作可能已耗尽浏览器提供的用户激活。
  if (typeof window === 'undefined' || !navigator.userActivation?.isActive) return undefined;
  const picker = (window as Window & { showSaveFilePicker?: SavePicker }).showSaveFilePicker;
  if (!picker) return undefined;
  const extension = options.mimeType === 'image/png' ? '.png' : '.zip';
  const handle = await picker.call(window, {
    suggestedName: options.defaultFileName,
    types: [{ description: options.title, accept: { [options.mimeType]: [extension] } }],
  });
  const writer = await handle.createWritable();
  return {
    // createWritable 在 close 之前只写交换文件。取消不会发布未完成的内容。
    write: chunk => writer.write(chunk),
    async close() {
      await writer.close();
      return { saved: true };
    },
    abort: () => writer.abort(),
  };
}
