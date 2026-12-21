import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProcessingStatus } from '../../vfs-index/api.ts';
import { createVfsHost, type VfsHost } from './harness.ts';

interface OcrRequest {
  page: number;
  signal: AbortSignal;
  finish(text: string): void;
  fail(error: Error): void;
}

let vfs: VfsHost;
const requests: OcrRequest[] = [];
const db = () => vfs.storage.database('vfs');
const service = () => vfs.host.ctx.vfsIndex.pdf;
const get = (fileId: string) =>
  vfs.host.invoke('vfs_get_pdf_processing_status', { fileId }) as Promise<ProcessingStatus>;
const start = (fileId: string) => vfs.host.invoke('vfs_start_pdf_processing', { fileId });
const retry = (fileId: string) => vfs.host.invoke('vfs_retry_pdf_processing', { fileId });
const cancel = (fileId: string) => vfs.host.invoke('vfs_cancel_pdf_processing', { fileId });
const waitFor = (check: () => void) => vi.waitFor(check, { interval: 10, timeout: 5_000 });

beforeEach(async () => {
  requests.length = 0;
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('Unexpected network request'); }));
  // Real registered commands, stage runtime and repositories. The recognizer
  // intentionally ignores abort so an old response can arrive after a restart.
  vfs = await createVfsHost({ provide: {
    memoryConfig: new Map<string, string>(),
    llmOcrModels: {
      inspectFreeTextOcrAvailable: async () => true,
      getFreeTextOcrCandidatesByPriority: async () => [],
    },
    llmOcrHedge: {
      prepareCandidates: async (_url: string, _candidates: unknown, bytes: Uint8Array) => bytes[0]!,
      runPrepared: (page: number, signal: AbortSignal) => new Promise<string>((finish, fail) => {
        requests.push({ page, signal, finish, fail });
      }),
    },
  } });
}, 120_000);

afterEach(async () => {
  try {
    for (const request of requests) request.finish('ignored');
    await vfs?.dispose();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

function document(count: number, text: string | null = 'title') {
  const { blobs, files } = vfs.host.ctx.vfsRepo;
  const pages = Array.from({ length: count }, (_, pageIndex) => {
    const bytes = Uint8Array.of(pageIndex, 10, 20);
    const blobHash = blobs.storeBlob(db(), vfs.host.ctx.vfsDatabase.blobsDir(), bytes, 'image/jpeg', 'jpg').hash;
    return { pageIndex, blobHash, compressedBlobHash: blobHash, width: 10, height: 20, mimeType: 'image/jpeg' };
  });
  const preview = JSON.stringify({ pages, renderDpi: 150, totalPages: count, renderedAt: '2026-01-01T00:00:00Z' });
  return files.createFileWithDocDataInFolder(db(), 'pdf-cancel', 'scan.pdf', 10, 'file', 'application/pdf',
    null, null, null, preview, text, count);
}

function cache(fileId: string) {
  const raw = db().pluck<string | null>('SELECT ocr_pages_json FROM files WHERE id = ?1', [fileId]);
  return raw ? JSON.parse(raw) as { coveredPages: number; pages: Array<{ pageIndex: number }> } : null;
}

describe('registered PDF cancellation and recovery', () => {
  it.each(['vfs_upload_file', 'vfs_upload_attachment'])(
    'keeps cancellation when %s reuses a PDF without a preview',
    async command => {
      const params = {
        name: 'cancelled.pdf', mimeType: 'application/pdf',
        base64Content: Buffer.from('%PDF-1.4\n%%EOF').toString('base64'),
      };
      const { vfsRepo, vfsDatabase } = vfs.host.ctx;
      const { sourceId } = await vfsRepo.attachments.uploadWithFolderConn(
        db(), vfsDatabase.blobsDir(), { ...params, type: 'file' }, null,
      );
      db().run(`UPDATE files SET processing_status = 'cancelled', page_count = 3,
        processing_progress = NULL, preview_json = NULL WHERE id = ?1`, [sourceId]);
      const reused = await vfs.host.invoke(command, { params });
      expect(reused).toMatchObject({ sourceId, isNew: false });
      if (command === 'vfs_upload_attachment') expect(reused).toMatchObject({ processingStatus: 'cancelled' });
      expect(service().isRunning(sourceId)).toBe(false);
      expect((await get(sourceId)).stage).toBe('cancelled');
      expect(requests).toHaveLength(0);
    },
  );

  it('persists a cancellation before the first stage runs and accepts one explicit restart', async () => {
    const { id } = document(1);
    await start(id);
    expect(await cancel(id)).toBe(true);
    expect(await cancel(id)).toBe(false);
    const status = await get(id);
    expect(status).toMatchObject({ stage: 'cancelled', progress: { stage: 'cancelled' } });
    expect(await vfs.host.invoke('vfs_get_batch_pdf_processing_status', { fileIds: [id] })).toEqual({ [id]: status });
    expect(service().recoverStuckTasks()).toEqual([]);
    await Promise.all([retry(id), start(id), retry(id)]);
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]!.signal.aborted).toBe(false);
    requests[0]!.finish('restarted');
    await waitFor(() => expect(service().isRunning(id)).toBe(false));
    expect((await get(id)).stage).toBe('completed');
    expect(await cancel(id)).toBe(false);
    await retry(id);
    expect(service().isRunning(id)).toBe(false);
    expect(requests).toHaveLength(1);
    expect(vfs.host.eventsNamed('pdf-processing-completed')).toHaveLength(1);
    expect(vfs.host.eventsNamed('pdf-processing-error')).toEqual([]);
  });

  it.each(['before', 'after'])('saves successful pages and ignores old OCR arriving %s the replacement finishes', async when => {
    const { id, resourceId } = document(4);
    await start(id);
    await waitFor(() => expect(requests).toHaveLength(4));
    const request = (page: number) => requests.find(item => item.page === page)!;
    request(2).finish('keep page three');
    request(3).finish(' ');
    request(1).fail(new Error('offline'));
    await waitFor(() => expect(service().getStatus(id)?.progress.currentPage).toBe(3));
    const before = await get(id);
    expect(await cancel(id)).toBe(true);
    expect(request(0).signal.aborted).toBe(true);
    expect(cache(id)).toMatchObject({
      coveredPages: 0,
      pages: [{ pageIndex: 2, blocks: [{ text: 'keep page three' }] }, { pageIndex: 3, blocks: [] }],
    });
    expect(await get(id)).toMatchObject({
      stage: 'cancelled', progress: { stage: 'cancelled', percent: before.progress.percent, totalPages: 4 },
    });
    expect(vfs.host.eventsNamed('media-processing-error')).toEqual([]);
    expect(vfs.host.eventsNamed('media-processing-completed')).toEqual([]);
    await Promise.all([retry(id), retry(id), start(id)]);
    await waitFor(() => expect(requests).toHaveLength(6));
    expect(requests.slice(4).map(item => item.page).sort()).toEqual([0, 1]);
    expect((await get(id)).progress.currentPage).toBe(2);
    if (when === 'before') {
      request(0).finish('stale text');
      await new Promise(resolve => setImmediate(resolve));
      expect(service().isRunning(id)).toBe(true);
      expect(cache(id)?.pages).toHaveLength(2);
    }
    for (const item of requests.slice(4)) item.finish('new ' + item.page);
    await waitFor(() => expect(service().isRunning(id)).toBe(false));
    if (when === 'after') {
      request(0).fail(new Error('late failure'));
      await new Promise(resolve => setImmediate(resolve));
    }
    expect(cache(id)?.coveredPages).toBe(4);
    expect(db().pluck('SELECT ocr_text FROM resources WHERE id = ?1', [resourceId!]))
      .toBe('第 1 页\nnew 0\n\n第 2 页\nnew 1\n\n第 3 页\nkeep page three');
    expect((await get(id)).stage).toBe('completed');
    expect(vfs.host.eventsNamed('pdf-processing-completed')).toHaveLength(1);
    expect(vfs.host.eventsNamed('pdf-processing-error')).toEqual([]);
    expect(vfs.host.eventsNamed('media-processing-completed')).toHaveLength(1);
    expect(vfs.host.eventsNamed('media-processing-error')).toEqual([]);
  });

  it('clears a previous failure on retry, including when the retry is cancelled and continued', async () => {
    const { id } = document(2);
    await start(id);
    await waitFor(() => expect(requests).toHaveLength(2));
    requests[0]!.finish('cached');
    requests[1]!.fail(new Error('private provider message'));
    await waitFor(() => expect(service().isRunning(id)).toBe(false));
    const failure = await get(id);
    expect(failure.stage).toBe('completed_with_issues');
    expect(failure.error).toContain('1 页 OCR 失败');
    expect(failure.completedAt).toBeDefined();
    await retry(id);
    const active = await get(id);
    expect(active.progress.stage).toBe('ocr_processing');
    expect(active).not.toHaveProperty('error');
    expect(active).not.toHaveProperty('completedAt');
    await waitFor(() => expect(requests).toHaveLength(3));
    expect(await cancel(id)).toBe(true);
    const cancelled = await get(id);
    expect(cancelled.stage).toBe('cancelled');
    expect(cancelled).not.toHaveProperty('error');
    expect(cancelled).not.toHaveProperty('completedAt');
    expect(cancelled.progress.readyModes).toContain('ocr');
    expect(cancelled.progress.failedStages).toBeUndefined();
    const file = await vfs.host.invoke('vfs_get_file', { fileId: id });
    expect(file).toMatchObject({ processingStatus: 'cancelled' });
    expect(file).not.toHaveProperty('processingError');
    expect(file).not.toHaveProperty('processingCompletedAt');
    requests[2]!.finish('late');
    await start(id);
    await waitFor(() => expect(requests).toHaveLength(4));
    expect(requests[3]!.page).toBe(requests[1]!.page);
    requests[3]!.finish('fixed');
    await waitFor(() => expect(service().isRunning(id)).toBe(false));
    expect((await get(id)).stage).toBe('completed');
    expect(requests).toHaveLength(4);
  });

  it('does not reserve a running slot or lose the retry state if the start write fails', async () => {
    const { id } = document(1);
    db().run("UPDATE files SET processing_status = 'cancelled' WHERE id = ?1", [id]);
    db().exec(`CREATE TRIGGER reject_start BEFORE UPDATE OF processing_status ON files
      WHEN NEW.processing_status = 'ocr_processing' BEGIN SELECT RAISE(ABORT, 'start rejected'); END`);
    await expect(retry(id)).rejects.toContain('start rejected');
    expect(service().isRunning(id)).toBe(false);
    expect((await get(id)).stage).toBe('cancelled');
    db().exec('DROP TRIGGER reject_start');
    await retry(id);
    await waitFor(() => expect(requests).toHaveLength(1));
    requests[0]!.finish('ok');
    await waitFor(() => expect(service().isRunning(id)).toBe(false));
    expect((await get(id)).stage).toBe('completed');
  });

  it('stops all in-flight requests even when the cancellation write is rejected', async () => {
    const { id } = document(5);
    await start(id);
    await waitFor(() => expect(requests).toHaveLength(4));
    db().exec(`CREATE TEMP TRIGGER reject_cancel BEFORE UPDATE OF processing_status ON files
      WHEN NEW.processing_status = 'cancelled' BEGIN SELECT RAISE(ABORT, 'cancel rejected'); END`);
    await expect(cancel(id)).rejects.toContain('cancel rejected');
    expect(requests.every(request => request.signal.aborted)).toBe(true);
    for (const request of requests) request.finish('late');
    await new Promise(resolve => setImmediate(resolve));
    expect(requests).toHaveLength(4);
    expect(service().isRunning(id)).toBe(false);
    expect(await get(id)).toMatchObject({ stage: 'error', error: expect.stringContaining('取消状态保存失败') });
    expect(cache(id)).toBeNull();
    expect(vfs.host.eventsNamed('pdf-processing-completed')).toEqual([]);
  });

  it('keeps accepted pages on host shutdown and leaves the interrupted task recoverable', async () => {
    const { id } = document(2);
    await start(id);
    await waitFor(() => expect(requests).toHaveLength(2));
    requests[0]!.finish('saved before shutdown');
    await waitFor(() => expect(service().getStatus(id)?.progress.currentPage).toBe(1));
    const unloading = vfs.host.dispose();
    try {
      await waitFor(() => expect(requests[1]!.signal.aborted).toBe(true));
    } finally {
      requests[1]!.finish('after shutdown');
      await unloading;
    }
    expect(cache(id)?.pages).toMatchObject([
      { pageIndex: requests[0]!.page, blocks: [{ text: 'saved before shutdown' }] },
    ]);
    expect(db().pluck('SELECT processing_status FROM files WHERE id = ?1', [id])).toBe('ocr_processing');
    expect(vfs.host.eventsNamed('pdf-processing-completed')).toEqual([]);
    expect(vfs.host.eventsNamed('pdf-processing-error')).toEqual([]);
  });

  it('does not let index recovery restart active or cancelled recognition', async () => {
    const { id, resourceId } = document(1);
    await start(id);
    await waitFor(() => expect(requests).toHaveLength(1));
    const index = () => vfs.host.ctx.vfsIndex.indexing.indexResource(resourceId!);
    await index();
    expect(await cancel(id)).toBe(true);
    requests[0]!.finish('too late');
    await index();
    expect(requests).toHaveLength(1);
    expect(cache(id)).toBeNull();
    expect((await get(id)).stage).toBe('cancelled');
  });

  it('keeps the newer OCR if a previous indexing pass finishes last', async () => {
    // With no extracted text the resource cache starts empty, so both OCR
    // paths would write it if the delayed index pass were allowed to finish.
    const { id, resourceId } = document(1, null);
    const indexing = vfs.host.ctx.vfsIndex.indexing.indexResource(resourceId!);
    await waitFor(() => expect(requests).toHaveLength(1));
    await start(id);
    await waitFor(() => expect(requests).toHaveLength(2));
    requests[1]!.finish('newer text');
    await waitFor(() => expect(service().isRunning(id)).toBe(false));
    const latest = cache(id);
    const count = vfs.host.eventsNamed('pdf-processing-progress').length;
    requests[0]!.finish('old text');
    await indexing;
    expect(cache(id)).toEqual(latest);
    expect(db().pluck('SELECT ocr_text FROM resources WHERE id = ?1', [resourceId!])).toBe('第 1 页\nnewer text');
    expect(vfs.host.eventsNamed('pdf-processing-progress')).toHaveLength(count);
  });
});
