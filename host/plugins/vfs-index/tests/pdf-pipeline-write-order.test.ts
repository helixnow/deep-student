/**
 * G3 `textbooks.add.pdf_render_error_recorded`：损坏 PDF 导入后流水线的写序与事件（Rust A1/A2 轨迹）。
 *
 * Rust `run_pdf_pipeline_internal` 没有文本提取/预览渲染阶段；无预览时跳过压缩与 OCR，只记 OCR issue：
 * 1. `start_pipeline` → `update_processing_status(OcrProcessing)`：files UPDATE
 * 2. `update_processing_status(VectorIndexing)`：files UPDATE
 * 3. `stage_vector_indexing` `emit_progress(75%)`：files UPDATE + 事件
 * 4. `sync_resource_units`（只写 vfs_index_units）后 `emit_progress(85%)`：files UPDATE + 事件
 * 5. `index_resource`：resources UPDATE ×3
 * 6. `emit_progress(95%)`：files UPDATE + 事件
 * 7. `update_processing_status(CompletedWithIssues)`：files UPDATE，随后 completed 事件
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createTestHost, type TestHost } from '../../../kernel/testing.ts';
import { loadStartupProfile, OFFICIAL_PROFILE_PATH } from '../../../kernel/profile.ts';
import { PluginAdmin } from '../../../kernel/plugin-admin.ts';
import { UserProfileStore } from '../../../kernel/profile-store.ts';
import type { ResolvedResource, VfsUploadAttachmentResult, VfsUploadFileResult } from '../../../../contracts/ipc/generated/L13-vfs-api.ts';
import { PDFDocument } from 'pdf-lib';

interface ChangeRow { id: number; table_name: string; record_id: string; operation: string }
interface Step { cmd: string; args: Record<string, unknown> }

const OCR_ISSUE = 'PDF 页面渲染失败且缺少文本层，无法执行 OCR，内容不可检索。可尝试删除后重新导入，或检查 PDF 是否损坏/加密';

let host: TestHost | undefined;
let base: string | undefined;

afterEach(async () => {
  await host?.dispose();
  host = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (base !== undefined) fs.rmSync(base, { recursive: true, force: true });
  base = undefined;
}, 60_000);

function scenarioSteps(): Step[] {
  const file = path.join(import.meta.dirname, '../../media/equivalence/textbooks-files.json');
  const all = JSON.parse(fs.readFileSync(file, 'utf8')) as { scenarios: Array<{ id: string; steps: Step[] }> };
  const found = all.scenarios.find(s => s.id === 'textbooks.add.pdf_render_error_recorded');
  if (found === undefined) throw new Error('scenario textbooks.add.pdf_render_error_recorded missing');
  return found.steps;
}

async function waitFor(check: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the PDF pipeline');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

async function startHost(): Promise<TestHost> {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'w04-pdf-pipeline-'));
  vi.stubEnv('XDG_DATA_HOME', path.join(base, 'data'));
  vi.stubEnv('XDG_CONFIG_HOME', path.join(base, 'config'));
  vi.stubEnv('XDG_CACHE_HOME', path.join(base, 'cache'));
  vi.stubEnv('DEEP_STUDENT_KEY_SEED_FILE_ONLY', '1');
  host = await createTestHost({ app: { dataDir: path.join(base, 'app'), debug: true } });
  new PluginAdmin({ runtime: host.runtime, official: OFFICIAL_PROFILE_PATH,
    store: new UserProfileStore(path.join(host.app.dataDir, 'plugins/user.profile.json'), OFFICIAL_PROFILE_PATH) }).register();
  const loaded = await loadStartupProfile(host.runtime, { official: OFFICIAL_PROFILE_PATH });
  expect(loaded.degraded).toEqual([]);
  return host;
}

it('corrupt PDF textbook import follows the Rust pipeline writes and events', async () => {
  const h = await startHost();

  const [, saveStep] = scenarioSteps();
  if (saveStep === undefined) throw new Error('scenario steps missing');
  const source = path.join(path.dirname(h.app.dataDir), 'w0-src', 'corrupt.pdf');
  await h.invoke('save_text_to_file', { ...saveStep.args, path: source });
  const conn = h.ctx.vfsDatabase.getConnSafe();
  const before = conn.all<ChangeRow>('SELECT id FROM __change_log').length;
  const eventsBefore = h.events.length;

  const [textbook] = await h.invoke('textbooks_add', { sources: [source] }) as Array<{ id: string }>;
  if (textbook === undefined) throw new Error('textbooks_add returned nothing');
  const fileId = textbook.id;
  const status = () => conn.pluck<string | null>('SELECT processing_status FROM files WHERE id = ?1', [fileId]);
  await waitFor(() => status() === 'completed' || status() === 'completed_with_issues', 60_000);
  await waitFor(() => h.events.slice(eventsBefore).some(e => e.event === 'pdf-processing-completed'), 10_000);

  const rows = conn.all<ChangeRow>('SELECT id, table_name, record_id, operation FROM __change_log ORDER BY id')
    .slice(before).map(r => [r.table_name, r.operation]);
  // Local-derived `files.processing_*` and `resources.index_state` transitions suppress
  // phantom `__change_log` UPDATE echoes so only the real synced INSERT rows are logged.
  expect(rows).toEqual([
    ['blobs', 'INSERT'], ['resources', 'INSERT'], ['files', 'INSERT'],
  ]);

  const pipelineEvents = h.events.slice(eventsBefore)
    .filter(e => e.event.startsWith('media-processing-') || e.event.startsWith('pdf-processing-'))
    .map(e => [e.event, e.payload]);
  const progress = (percent: number) => ({
    fileId, status: { stage: 'vector_indexing', totalPages: 0, percent, readyModes: [], mediaType: 'pdf' }, mediaType: 'pdf',
  });
  const completed = { fileId, readyModes: [], stage: 'completed_with_issues', mediaType: 'pdf' };
  expect(pipelineEvents).toEqual([
    ['media-processing-progress', progress(75)], ['pdf-processing-progress', progress(75)],
    ['media-processing-progress', progress(85)], ['pdf-processing-progress', progress(85)],
    ['media-processing-progress', progress(95)], ['pdf-processing-progress', progress(95)],
    ['media-processing-completed', completed], ['pdf-processing-completed', completed],
  ]);

  const row = conn.get<{ processing_progress: string; processing_error: string }>(
    'SELECT processing_progress, processing_error FROM files WHERE id = ?1', [fileId]);
  expect(row?.processing_error).toBe(`ocr_processing: ${OCR_ISSUE}`);
  expect(row?.processing_progress).toBe('{"stage":"completed_with_issues","totalPages":0,"percent":100.0,'
    + `"readyModes":[],"mediaType":"pdf","failedStages":[{"stage":"ocr_processing","message":"${OCR_ISSUE}","retriable":true}]}`);
}, 180_000);

it('completes a large JPEG after empty OCR without another recognition request', async () => {
  const h = await startHost();
  const { llmOcrModels, llmOcrPages, llm, nativeImage, vfsRepo, vfsDatabase, vfsIndex } = h.ctx;
  vi.spyOn(llmOcrModels, 'inspectFreeTextOcrAvailable').mockResolvedValue(true);
  vi.spyOn(llm, 'getModel2Config').mockRejectedValue(new Error('No multimodal model configured'));
  const ocr = vi.spyOn(llmOcrPages, 'callOcrFreeTextWithFallback').mockResolvedValue('');
  const repeatOcr = vi.spyOn(llmOcrModels, 'getFreeTextOcrCandidatesByPriority').mockResolvedValue([]);
  const width = 3200;
  const height = 1800;
  const rgba = new Uint8Array(width * height * 4);
  for (let index = 0, seed = 9; index < rgba.length; index += 4) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    rgba[index] = seed >>> 24;
    rgba[index + 1] = seed >>> 16;
    rgba[index + 2] = seed >>> 8;
    rgba[index + 3] = 255;
  }
  const bytes = await nativeImage.encode({ width, height, rgba }, { format: 'jpeg', quality: 100 });
  expect(bytes.byteLength).toBeGreaterThan(3_000_000);
  const conn = vfsDatabase.getConnSafe();
  const blob = vfsRepo.blobs.storeBlob(conn, vfsDatabase.blobsDir(), bytes, 'image/jpeg', 'jpg');
  const file = vfsRepo.files.createFileWithDocDataInFolder(conn, blob.hash, 'worksheet.jpg', bytes.byteLength,
    'image', 'image/jpeg', blob.hash, null, null, null, null, null);

  await vfsIndex.pdf.startPipeline(file.id);
  const completion = await waitForCompletion(h, file.id);

  expect(ocr).toHaveBeenCalledTimes(1);
  expect(repeatOcr).not.toHaveBeenCalled();
  expect(completion).toMatchObject({ stage: 'completed', readyModes: ['image'], percent: 100 });
});

it('recovers and persists text and page count when the eager preview of a readable PDF is missing', async () => {
  const h = await startHost();
  // The reader normally produces both pages now. Exercise the recovery path separately.
  vi.spyOn(h.ctx.vfsRepo.attachmentProcessing, 'renderPdf').mockResolvedValueOnce({
    previewJson: null, extractedText: null, pageCount: 0,
  });
  const bytes = fs.readFileSync(new URL('./support/empty-user-password-rc4.pdf', import.meta.url));
  const file = await uploadPdf(h, 'owner-protected.pdf', bytes);

  const completion = await waitForCompletion(h, file.id);

  expect(completion).toMatchObject({ stage: 'completed', readyModes: ['text'], totalPages: 2, percent: 100 });
  const conn = h.ctx.vfsDatabase.getConnSafe();
  expect(h.ctx.vfsRepo.files.getFile(conn, file.id)).toMatchObject({
    extractedText: expect.stringMatching(/Page one of the encrypted reference\.[^\f]+\fPage two of the encrypted reference\./),
    pageCount: 2,
  });
  h.ctx.vfsIndex.pdf.backfillMissingPreviews();
  await waitFor(() => h.ctx.vfsRepo.files.getFile(conn, file.id)?.previewJson !== undefined, 15_000);
  const preview = JSON.parse(h.ctx.vfsRepo.files.getFile(conn, file.id)!.previewJson!);
  expect(preview.pages).toHaveLength(2);
});

it('accepts readable owner-protected chat attachments and rejects unreadable ones before storing', async () => {
  const h = await startHost();
  const upload = (name: string, bytes: Buffer) => h.invoke<VfsUploadAttachmentResult>('vfs_upload_attachment', {
    params: { name, mimeType: 'application/pdf', base64Content: bytes.toString('base64') },
  });
  const bytes = fs.readFileSync(new URL('./support/empty-user-password-rc4.pdf', import.meta.url));
  const { sourceId } = await upload('readable.pdf', bytes);
  await waitForCompletion(h, sourceId);
  const conn = h.ctx.vfsDatabase.getConnSafe();
  const file = h.ctx.vfsRepo.files.getFile(conn, sourceId);
  expect(file?.extractedText).toContain('Page two of the encrypted reference.');
  expect(JSON.parse(file!.previewJson!).pages).toHaveLength(2);

  await expect(upload('unreadable.pdf', Buffer.from('%PDF-1.4\n/Encrypt 2 0 R'))).rejects.toThrow('加密');
  expect(conn.pluck("SELECT COUNT(*) FROM files WHERE file_name = 'unreadable.pdf'")).toBe(0);
});

it('does not start OCR after the user cancels an in-flight chat preview', async () => {
  const h = await startHost();
  const pdf = await PDFDocument.create();
  pdf.addPage([200, 200]);
  const base64Content = Buffer.from(await pdf.save()).toString('base64');
  const processing = h.ctx.vfsRepo.attachmentProcessing;
  let finish!: () => void;
  const paused = new Promise<void>(resolve => { finish = resolve; });
  const render = vi.spyOn(processing, 'renderPdf').mockImplementationOnce(async () => {
    await paused;
    return { previewJson: null, extractedText: null, pageCount: 1 };
  });
  const start = vi.spyOn(h.ctx.vfsIndex.pdf, 'startPipeline');
  const { sourceId } = await h.invoke<VfsUploadAttachmentResult>('vfs_upload_attachment', {
    params: { name: 'cancel.pdf', mimeType: 'application/pdf', base64Content },
  });
  try {
    await waitFor(() => render.mock.calls.length > 0, 5_000);
    expect(await h.invoke('vfs_cancel_pdf_processing', { fileId: sourceId })).toBe(true);
  } finally {
    finish();
  }
  await render.mock.results[0]!.value;
  expect(h.ctx.vfsIndex.pdf.getStatus(sourceId)?.stage).toBe('cancelled');
  expect(start).not.toHaveBeenCalled();
});

it('keeps a cancelled scan paused on re-attachment until the user explicitly retries', async () => {
  const h = await startHost();
  const { vfsRepo, vfsDatabase } = h.ctx;
  const db = vfsDatabase.getConnSafe();
  const pdf = await PDFDocument.create();
  pdf.addPage([200, 200]);
  const bytes = await pdf.save();
  const params = { name: 'paused.pdf', mimeType: 'application/pdf', base64Content: Buffer.from(bytes).toString('base64') };
  const { sourceId } = await vfsRepo.attachments.uploadBytesWithConn(db, vfsDatabase.blobsDir(), params, bytes);
  vfsRepo.files.applyProcessingStatus(db, sourceId, 'cancelled',
    JSON.stringify({ stage: 'cancelled', percent: 0, readyModes: [], mediaType: 'pdf' }), null, Date.now(), null);
  const render = vi.spyOn(vfsRepo.attachmentProcessing, 'renderPdf');
  const result = await h.invoke<VfsUploadAttachmentResult>('vfs_upload_attachment', { params });
  expect(result).toMatchObject({ sourceId, isNew: false, processingStatus: 'cancelled' });
  expect(render).not.toHaveBeenCalled();
  expect(h.ctx.vfsIndex.pdf.getStatus(sourceId)?.stage).toBe('cancelled');
  await h.invoke('vfs_retry_pdf_processing', { fileId: sourceId });
  expect(await waitForCompletion(h, sourceId)).toMatchObject({ totalPages: 1, readyModes: ['image'] });
});

it('builds missing page images and supplies OCR to chat on the first pass for an inline scan', async () => {
  const h = await startHost();
  const { llmOcrModels, llmOcrHedge, vfsRepo } = h.ctx;
  vi.spyOn(llmOcrModels, 'inspectFreeTextOcrAvailable').mockResolvedValue(true);
  vi.spyOn(llmOcrModels, 'getFreeTextOcrCandidatesByPriority').mockResolvedValue([{ kind: 'systemOcr' }]);
  vi.spyOn(llmOcrHedge, 'prepareCandidates').mockResolvedValue([]);
  vi.spyOn(llmOcrHedge, 'runPrepared').mockResolvedValue('Scanned example');
  // Simulate a failed eager render. Recovery must use the stored inline original.
  vi.spyOn(vfsRepo.attachmentProcessing, 'renderPdf').mockResolvedValueOnce({
    previewJson: null, extractedText: null, pageCount: 0,
  });
  const pdf = await PDFDocument.create();
  pdf.addPage([200, 200]).drawRectangle({ x: 10, y: 10, width: 100, height: 100 });
  const name = 'scan.pdf';
  const { sourceId, resourceHash, attachment } = await h.invoke<VfsUploadAttachmentResult>('vfs_upload_attachment', {
    params: { name, mimeType: 'application/pdf', base64Content: Buffer.from(await pdf.save()).toString('base64') },
  });
  expect(attachment.blobHash).toBeUndefined();
  expect(await waitForCompletion(h, sourceId)).toMatchObject({
    stage: 'completed', readyModes: ['image', 'ocr'], totalPages: 1,
  });
  const [ocr, image] = await h.invoke<ResolvedResource[]>('vfs_resolve_resource_refs', {
    refs: ['ocr', 'image'].map(mode => ({ sourceId, resourceHash, type: 'file', name, injectModes: { pdf: [mode] } })),
  });
  expect(ocr?.content).toContain('Scanned example');
  expect(image?.multimodalBlocks).toContainEqual(expect.objectContaining({ type: 'image', mediaType: 'image/jpeg' }));
});

it('completes a rendered PDF with issues when OCR returns no text', async () => {
  const h = await startHost();
  const { llmOcrModels, llmOcrHedge } = h.ctx;
  vi.spyOn(llmOcrModels, 'inspectFreeTextOcrAvailable').mockResolvedValue(true);
  const recognize = vi.spyOn(llmOcrHedge, 'runPrepared').mockResolvedValue('');
  vi.spyOn(llmOcrHedge, 'prepareCandidates').mockResolvedValue([]);
  vi.spyOn(llmOcrModels, 'getFreeTextOcrCandidatesByPriority').mockResolvedValue([]);
  const pdf = await PDFDocument.create();
  pdf.addPage([200, 200]);
  const file = await uploadPdf(h, 'blank-page.pdf', await pdf.save());

  const completion = await waitForCompletion(h, file.id);

  expect(recognize).toHaveBeenCalledTimes(1);
  expect(completion).toMatchObject({ stage: 'completed_with_issues', readyModes: ['image'], totalPages: 1, percent: 100 });
});

async function uploadPdf(h: TestHost, name: string, bytes: Uint8Array) {
  const result = await h.invoke('vfs_upload_file', { params: {
    name, mimeType: 'application/pdf', base64Content: Buffer.from(bytes).toString('base64'),
  } }) as VfsUploadFileResult;
  return result.file;
}

async function waitForCompletion(h: TestHost, fileId: string) {
  const pdf = h.ctx.vfsIndex.pdf;
  await waitFor(() => h.events.some(e => e.event === 'media-processing-completed'
    && (e.payload as { fileId: string }).fileId === fileId), 15_000);
  return pdf.getStatus(fileId)?.progress;
}
