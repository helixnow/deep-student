import fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { createPipelineHost } from './chat-host.ts';
import type {} from '../../vfs/api.ts';
import type {} from '../../vfs-repos/api.ts';
import { makeEmptyMessage } from '../src/microcompact.ts';
import type { ToolResultInfo } from '../../chat/api.ts';
import { buildRetrievalPageImageInjection, insertRetrievalPageImageMessage, MAX_RETRIEVAL_PAGE_IMAGE_BYTES } from '../src/retrieval-images.ts';

const result = (hashes: string[]): ToolResultInfo => ({
  toolName: 'builtin-rag_search', toolCallId: 'call_1', input: {}, success: true,
  output: { sources: hashes.map((hash, index) => ({ blob_hash: hash, pageIndex: index, title: `Page-${index}.png` })) },
});

describe('retrieval_images.rs:288–366 production blob resolution', () => {
  it('page_image_message_marks_retrieval_hit_and_carries_labels: resolves real VFS blobs in order', async () => {
    const host = await createPipelineHost({ vfs: true });
    try {
      const { vfs, vfsRepo, chatPipeline: pipeline } = host.ctx;
      const db = vfs.database.getConnSafe();
      const dir = vfs.database.blobsDir();
      const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
      const image = vfsRepo.blobs.storeBlob(db, dir, png, 'application/pdf', null);
      const pdf = vfsRepo.blobs.storeBlob(db, dir, Buffer.from('%PDF-1.7'), 'image/png', null);
      const missing = vfsRepo.blobs.storeBlob(db, dir, Buffer.from('removed'), null, null);
      fs.unlinkSync(vfsRepo.blobs.getBlobPath(db, dir, missing.hash)!);
      const oversized = vfsRepo.blobs.storeBlob(db, dir,
        Buffer.alloc(MAX_RETRIEVAL_PAGE_IMAGE_BYTES + 1), 'image/png', null);
      const warn = vi.spyOn(host.ctx.logger, 'warn');
      const hashes = [pdf.hash, image.hash, 'unknown', missing.hash, oversized.hash];
      const candidates = pipeline.collectRetrievalPageImageCandidates([result(hashes)]);
      expect(pipeline.resolveRetrievalPageImages(candidates)).toEqual([
        null, { mimeType: 'image/png', base64: png.toString('base64') }, null, null, null,
      ]);
      expect(warn).toHaveBeenCalledWith(
        `[ChatV2::ContextCompiler] skipping oversized retrieval page image (${MAX_RETRIEVAL_PAGE_IMAGE_BYTES + 1} bytes, blob hash prefix ${oversized.hash.slice(0, 12)})`);
      const budget = pipeline.createRetrievalPageImageBudget(8, 0, new Set());
      const info = vi.spyOn(host.ctx.logger, 'info');
      const message = (await pipeline.buildRetrievalPageImageInjection([result(hashes)], budget))!;
      expect(message.multimodal_content).toContainEqual({
        type: 'image_url', mediaType: 'image/png', base64: png.toString('base64'),
      });
      expect(message.metadata).toMatchObject({ kind: 'retrieval_page_images', hidden: true,
        canonicalContent: [{ blob_hash: image.hash, retrieval_hit: true }] });
      expect(budget.remaining()).toBe(3);
      expect(info).toHaveBeenCalledWith(
        '[ChatV2::ContextCompiler] injecting 1 retrieval page image(s) for multimodal model (3 remaining in turn budget)');
      expect((await pipeline.buildRetrievalPageImageInjection([result([image.hash])], budget))?.content).toContain('[attached] Page-0.png');
    } finally { await host.dispose(); }
  });

  it('keeps the first ranked page and citation when missing and duplicate blobs share a limited request', async () => {
    const host = await createPipelineHost({ vfs: true });
    try {
      const { vfs, vfsRepo, chatPipeline } = host.ctx;
      const store = (id: number) => vfsRepo.blobs.storeBlob(vfs.database.getConnSafe(), vfs.database.blobsDir(),
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, id]), 'image/png', null).hash;
      const shared = store(1);
      const hit = (blobHash: string, index: number, resourceId: string) => ({
        blobHash, pageIndex: index, title: resourceId, resourceId, sourceId: 'file-' + resourceId,
        citationTag: '[资料-' + (index + 1) + ']',
      });
      const sources = [hit('missing', 0, 'missing'), hit(shared, 3, 'first'), hit(store(2), 4, 'below-limit'),
        hit(shared, 7, 'duplicate')];
      const request = { ...result([]), output: { sources } };
      const budget = chatPipeline.createRetrievalPageImageBudget(1, 0, new Set());
      const sent = await chatPipeline.buildRetrievalPageImageInjection([request], budget);
      expect(sent?.metadata).toMatchObject({
        canonicalContent: [{ resource_id: 'first', source_id: 'file-first', blob_hash: shared }],
        deliveries: [
          { fileName: 'missing', status: 'read_failed' },
          { fileName: 'first', label: '[资料-4] first（第 4 页 / page 4）', status: 'attached' },
          { fileName: 'below-limit', status: 'skipped_budget' },
          { fileName: 'duplicate', label: '[资料-8] duplicate（第 8 页 / page 8）', status: 'attached' },
        ],
      });
      expect(sent?.multimodal_content?.[1]).toMatchObject({ type: 'text', text: '[资料-4] first（第 4 页 / page 4）' });
      expect(sent?.multimodal_content?.filter(part => part.type === 'image_url')).toHaveLength(1);
      expect(budget.remaining()).toBe(0);
    } finally { await host.dispose(); }
  });

  it('names the fifth skipped image and reports all five skips for a text model', async () => {
    const host = await createPipelineHost({ vfs: true });
    try {
      const { vfs, vfsRepo, chatPipeline } = host.ctx;
      const hashes = Array.from({ length: 5 }, (_, i) => vfsRepo.blobs.storeBlob(vfs.database.getConnSafe(),
        vfs.database.blobsDir(), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, i]), 'image/png', null).hash);
      const results = [result(hashes)];
      const visual = await chatPipeline.buildRetrievalPageImageInjection(results,
        chatPipeline.createRetrievalPageImageBudget(8, 0, new Set()));
      expect(visual?.multimodal_content?.filter(part => part.type === 'image_url')).toHaveLength(4);
      for (let i = 0; i < 4; i++) expect(visual?.content).toContain(`[attached] Page-${i}.png`);
      expect(visual?.content).toContain('[skipped_budget] Page-4.png');
      const text = await buildRetrievalPageImageInjection(results, null, host.ctx);
      expect(text?.multimodal_content).toBeNull();
      for (let i = 0; i < 5; i++) expect(text?.content).toContain(`[skipped_non_multimodal] Page-${i}.png`);
      const tool = makeEmptyMessage('tool', '{}');
      tool.tool_result = { call_id: 'call_1', ok: true, data_json: { title: 'Source' } };
      const messages = [tool];
      expect(insertRetrievalPageImageMessage(messages, 'call_1', text!)).toBe(true);
      expect(messages.map(message => message.role)).toEqual(['tool']);
      expect(JSON.parse(tool.content)).toMatchObject({ title: 'Source', imageDelivery: expect.arrayContaining([
        expect.stringContaining('[skipped_non_multimodal] Page-4.png'),
      ]) });
    } finally { await host.dispose(); }
  });

  it('budget_respects_total_image_budget_turn_cap_and_dedupe: probes only twice remaining and commits successes', async () => {
    const host = await createPipelineHost({ vfs: true });
    try {
      const { vfs, vfsRepo, chatPipeline: pipeline } = host.ctx;
      const db = vfs.database.getConnSafe();
      const dir = vfs.database.blobsDir();
      const image = vfsRepo.blobs.storeBlob(db, dir, Buffer.from([255, 216, 255]), null, null);
      const lookup = vi.spyOn(vfsRepo.blobs, 'getBlobPath');
      const budget = pipeline.createRetrievalPageImageBudget(2, 1, new Set());
      const failed = await pipeline.buildRetrievalPageImageInjection([result(['missing1', 'missing2', image.hash])], budget);
      expect(failed?.content).toContain('[read_failed] Page-0.png');
      expect(failed?.content).toContain('[skipped_budget] Page-2.png');
      expect(failed?.multimodal_content).toBeNull();
      expect(lookup.mock.calls.map(call => call[2])).toEqual(['missing1', 'missing2']);
      expect(budget.remaining()).toBe(1);
      expect(await pipeline.buildRetrievalPageImageInjection([result(['missing1', image.hash])], budget)).not.toBeNull();
      expect(budget.remaining()).toBe(0);
      lookup.mockClear();
      expect((await pipeline.buildRetrievalPageImageInjection([result([image.hash])], budget))?.content).toContain('[attached] Page-0.png');
      expect(lookup).not.toHaveBeenCalled();
      const candidates = pipeline.collectRetrievalPageImageCandidates([result([image.hash])]);
      await vfs.database.enterMaintenanceMode();
      try { expect(pipeline.resolveRetrievalPageImages(candidates)).toEqual([null]); }
      finally { await vfs.database.exitMaintenanceMode(); }
    } finally { await host.dispose(); }
  });
});
