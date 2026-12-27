import { getErrorMessage } from '@/utils/errorUtils';
import { bilibiliLinkApi, type BilibiliProbe } from './bilibiliLinkApi';
import { MediaCommandError } from './mediaTranscriptApi';

export interface BilibiliBatchSummary {
  total: number;
  created: number;
  updated: number;
  /** 没有字幕、被跳过的分 P */
  skipped: number[];
  failed: Array<{ page: number; message: string }>;
  /** 停止或被风控提前结束时没处理的分 P 数 */
  remaining: number;
}

export interface BilibiliLinkDialogResult {
  fileId: string;
  /** create：是否新建了条目（false = 复用已有条目、只替换字幕） */
  created: boolean;
  segments: number;
  name: string;
  /** 多 P 批量导入的汇总（单个导入时为空） */
  batch?: BilibiliBatchSummary;
}

export interface BatchProgress {
  index: number;
  total: number;
  page: number;
  part: string;
  stopping?: boolean;
}

/** 一个操作可以包含多次请求。只取消当前仍在途的命令，不能复用前一条命令的 ID。 */
export async function runBilibiliCommand<T>(signal: AbortSignal, send: (taskId: string) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const id = crypto.randomUUID();
  const cancel = () => void bilibiliLinkApi.cancel(id).catch(() => undefined);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    return await send(id);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

function pause(signal: AbortSignal, ms: number): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = window.setTimeout(finish, ms);
    function finish() {
      window.clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    }
    signal.addEventListener('abort', finish, { once: true });
  });
}

interface BatchOptions {
  signal: AbortSignal;
  probe: BilibiliProbe;
  pages: number[];
  lan: string | null;
  batchIntervalMs: number;
  retryDelayMs: number;
  onProgress: (progress: BatchProgress) => void;
}

export async function importBilibiliBatch({
  signal, probe, pages, lan, batchIntervalMs, retryDelayMs, onProgress,
}: BatchOptions): Promise<BilibiliLinkDialogResult> {
  const url = `https://www.bilibili.com/video/${probe.bvid}`;
  const summary: BilibiliBatchSummary = { total: pages.length, created: 0, updated: 0, skipped: [], failed: [], remaining: 0 };
  let firstFileId = '';
  let segments = 0;
  for (const [i, page] of pages.entries()) {
    if (signal.aborted) {
      summary.remaining = pages.length - i;
      break;
    }
    onProgress({ index: i + 1, total: pages.length, page, part: probe.pages.find((p) => p.page === page)?.part ?? '' });
    const create = () => runBilibiliCommand(signal, (id) => bilibiliLinkApi.create(url, page, lan, id));
    try {
      const result = await create().catch(async (err: unknown) => {
        if (!(err instanceof MediaCommandError && err.code === 'bilibili-request-failed')) throw err;
        await pause(signal, retryDelayMs);
        if (signal.aborted) throw err;
        return create();
      });
      if (result.created) summary.created += 1;
      else summary.updated += 1;
      firstFileId ||= result.fileId;
      segments += result.segments;
    } catch (err: unknown) {
      const code = err instanceof MediaCommandError ? err.code : 'unknown';
      if (code === 'bilibili-no-subtitle') {
        summary.skipped.push(page);
      } else {
        summary.failed.push({ page, message: getErrorMessage(err) });
        // 重试后仍是网络错误，保留本页和未处理的分 P。
        if (code === 'bilibili-request-failed') {
          summary.remaining = pages.length - i - 1;
          break;
        }
      }
    }
    if (i < pages.length - 1) await pause(signal, batchIntervalMs);
  }
  return { fileId: firstFileId, created: summary.created > 0, segments, name: probe.title, batch: summary };
}
