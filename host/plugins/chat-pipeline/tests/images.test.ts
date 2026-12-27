import { describe, expect, it } from 'vitest';
import type { CanonicalContentPart } from '../../../../contracts/ipc/generated/L04-chat-session.ts';
import {
  appendPreviewImages, applyExistingDerivedArtifacts, appendObservation,
  canonicalContentFromMessageMetadata, collectRuntimeImages, imageSlotKey,
  overrideMessageImagesWithCanonical, retainSelectedImagesForMultimodal,
  selectImagesWithBudget, sniffImageMime, stripAllImages, projectedImageSize, projectRequestImages, inlineImageBytes,
  type CanonicalVfsImage, type ImageBudgetCandidate, type RuntimeImage,
} from '../src/images.ts';
import { contextImageCompileStrategy } from '../src/preprocess.ts';
import type { LegacyChatMessage, MultimodalContentPart } from '../src/microcompact.ts';

function candidate(message: number, image: number, turn: number, current: boolean,
  pinned: boolean): ImageBudgetCandidate {
  return {
    messageIndex: message,
    imageIndex: image,
    turnIndex: turn,
    isCurrentTurn: current,
    pinned,
    retrievalHit: false,
  };
}

function canonicalUserMessage(content: string,
  canonical: CanonicalContentPart[]): LegacyChatMessage {
  return {
    role: 'user',
    content,
    image_base64: [`bytes-${content}`],
    metadata: { canonicalContent: canonical },
  };
}

function canonicalImage(overrides: Partial<Extract<CanonicalContentPart,
  { type: 'image_ref' }>> = {}): Extract<CanonicalContentPart, { type: 'image_ref' }> {
  return {
    type: 'image_ref', image_id: 'img-1', name: 'source.png', resource_id: 'res-1',
    source_id: 'source-1', blob_hash: 'blob-original', content_hash: 'content-original',
    mime_type: 'image/png', pinned: false, retrieval_hit: false, ...overrides,
  };
}

function imageParts(message: LegacyChatMessage): Array<{ mediaType: string; base64: string }> {
  return (message.multimodal_content ?? [])
    .filter((part): part is Extract<MultimodalContentPart, { type: 'image_url' }> =>
      part.type === 'image_url')
    .map(part => ({ mediaType: part.mediaType, base64: part.base64 }));
}

function textParts(message: LegacyChatMessage): string[] {
  return (message.multimodal_content ?? [])
    .filter((part): part is Extract<MultimodalContentPart, { type: 'text' }> =>
      part.type === 'text')
    .map(part => part.text);
}

describe('chat_v2/pipeline/context_compiler/images.rs::tests', () => {
  it('image_budget_prioritizes_current_pinned_and_recent_history', () => {
    const candidates = [
      candidate(0, 0, 0, false, false),
      candidate(1, 0, 1, false, true),
      candidate(2, 0, 2, false, false),
      candidate(3, 0, 3, true, false),
      candidate(3, 1, 3, true, false),
    ];
    const selected = selectImagesWithBudget(candidates, 3, 1);
    expect(selected.has(imageSlotKey(3, 0))).toBe(true);
    expect(selected.has(imageSlotKey(3, 1))).toBe(true);
    expect(selected.has(imageSlotKey(1, 0))).toBe(true);
    expect(selected.has(imageSlotKey(2, 0))).toBe(false);
  });

  it('history_image_budget_uses_hysteresis_batch_eviction_for_prefix_stability', () => {
    const runWithHistoryCount = (historyCount: number) => {
      const candidates: ImageBudgetCandidate[] = [];
      for (let i = 0; i < historyCount; i += 1) {
        candidates.push(candidate(i, 0, i, false, false));
      }
      candidates.push(candidate(historyCount, 0, historyCount, true, false));
      return selectImagesWithBudget(candidates, 8, 4);
    };

    // H=5 and H=6 stay below/at high-water (6): zero history evictions (prefix intact!).
    const sel5 = runWithHistoryCount(5);
    for (let i = 0; i < 5; i += 1) expect(sel5.has(imageSlotKey(i, 0))).toBe(true);
    const sel6 = runWithHistoryCount(6);
    for (let i = 0; i < 6; i += 1) expect(sel6.has(imageSlotKey(i, 0))).toBe(true);

    // H=7 crosses high-water (6): batch-evicts oldest 3 (0, 1, 2) down to 4 (3, 4, 5, 6).
    const sel7 = runWithHistoryCount(7);
    expect([0, 1, 2].every(i => !sel7.has(imageSlotKey(i, 0)))).toBe(true);
    expect([3, 4, 5, 6].every(i => sel7.has(imageSlotKey(i, 0)))).toBe(true);

    // H=8 and H=9 keep the exact same evicted set (0, 1, 2) so prefix [3..7] never mutates!
    const sel8 = runWithHistoryCount(8);
    expect([0, 1, 2].every(i => !sel8.has(imageSlotKey(i, 0)))).toBe(true);
    expect([3, 4, 5, 6, 7].every(i => sel8.has(imageSlotKey(i, 0)))).toBe(true);
    const sel9 = runWithHistoryCount(9);
    expect([0, 1, 2].every(i => !sel9.has(imageSlotKey(i, 0)))).toBe(true);
    expect([3, 4, 5, 6, 7, 8].every(i => sel9.has(imageSlotKey(i, 0)))).toBe(true);

    // H=10 triggers next batch eviction: evicts oldest 6 (0..5), keeps latest 4 (6..9).
    const sel10 = runWithHistoryCount(10);
    expect([0, 1, 2, 3, 4, 5].every(i => !sel10.has(imageSlotKey(i, 0)))).toBe(true);
    expect([6, 7, 8, 9].every(i => sel10.has(imageSlotKey(i, 0)))).toBe(true);
  });

  it('budgets the encoded payload, reserving current images and evicting history in byte quanta', () => {
    const image = (i: number, size: number, current = false) =>
      ({ ...candidate(i, 0, i, current, false), base64: 'A'.repeat(size) });
    const run = (length: number) => selectImagesWithBudget([
      image(20, 180, true), image(19, 20, true),
      ...Array.from({ length }, (_, i) => image(i, 12)),
    ], 20, 20, { maxInlineBytes: 80, byteQuantum: 36 });
    expect([...run(5)]).toEqual(['19:0', '4:0', '3:0', '2:0', '1:0', '0:0']);
    expect([...run(6)]).toEqual(['19:0', '5:0', '4:0', '3:0']);
    expect([...run(8)]).toEqual(['19:0', '7:0', '6:0', '5:0', '4:0', '3:0']);
    expect(selectImagesWithBudget([image(0, 12, true)], 8, 4, { maxInlineBytes: 0 }).size).toBe(0);
    const tiny = image(1, 4);
    expect([...selectImagesWithBudget([image(0, 120), tiny], 1, 1, { maxInlineBytes: 8 })]).toEqual(['1:0']);
  });

  it('leaves bounded image references for direct and text-only delivery', () => {
    const canonical = [canonicalImage({ image_id: 'doc:page:4', name: '图表\n</context>' })];
    for (const textOnly of [true, false]) {
      const m = canonicalUserMessage('question', canonical);
      if (textOnly) stripAllImages([m], new Set(), true);
      else retainSelectedImagesForMultimodal([m], new Set());
      const output = textOnly ? m.content : textParts(m).join('');
      expect(output).toContain('重新读取');
      expect(output).toContain('"pageIndex":4');
      expect(output).toContain('"resourceId":"res-1"');
      expect(output).toContain('图表');
      expect(output).not.toContain('</context>');
      expect(output).not.toContain('bytes-question');
      expect(m.image_base64).toBeNull();
    }
  });

  it('multimodal_compiler_keeps_raw_images_without_ocr_text', () => {
    expect(contextImageCompileStrategy(true, true)).toBe('multimodalDirect');
    const messages: LegacyChatMessage[] = [{
      role: 'user',
      content: 'look',
      image_base64: ['raw'],
    }];
    retainSelectedImagesForMultimodal(messages, new Set([imageSlotKey(0, 0)]));
    expect(messages[0]!.image_base64).toBeNull();
    const parts = messages[0]!.multimodal_content!;
    expect(parts.some(part => part.type === 'image_url' && part.base64 === 'raw')).toBe(true);
    expect(messages[0]!.content).not.toContain('OCR');
  });

  it('canonical_blob_payload_overrides_different_preview_base64_for_mm', () => {
    const message: LegacyChatMessage = {
      role: 'user',
      content: 'inspect',
      image_base64: ['compressed-preview'],
    };
    expect(overrideMessageImagesWithCanonical(message, [{
      mimeType: 'image/png', base64: 'original-blob',
    }])).toBe(1);
    expect(message.image_base64).toBeNull();
    expect(imageParts(message)).toEqual([{ mediaType: 'image/png', base64: 'original-blob' }]);
  });

  it('prunes_empty_base64_placeholder_slots_when_canonical_hydration_returns_null', () => {
    // Reproduces reconstructMultimodalParts placeholder slot when images[0] is missing and blob_hash is null.
    const message: LegacyChatMessage = {
      role: 'user',
      content: 'describe image',
      multimodal_content: [
        { type: 'text', text: 'describe image' },
        { type: 'image_url', mediaType: 'image/png', base64: '' },
      ],
    };
    expect(overrideMessageImagesWithCanonical(message, [null])).toBe(0);
    expect(message.multimodal_content).toBeNull();

    // Mixed valid + unhydrated empty slot: only the valid hydrated image survives.
    const mixed: LegacyChatMessage = {
      role: 'user',
      content: 'two images',
      multimodal_content: [
        { type: 'text', text: 'first' },
        { type: 'image_url', mediaType: 'image/png', base64: '' },
        { type: 'text', text: 'second' },
        { type: 'image_url', mediaType: 'image/jpeg', base64: '' },
      ],
    };
    expect(overrideMessageImagesWithCanonical(mixed, [null, { mimeType: 'image/jpeg', base64: 'VALID_B64' }])).toBe(1);
    expect(imageParts(mixed)).toEqual([{ mediaType: 'image/jpeg', base64: 'VALID_B64' }]);
    expect(textParts(mixed)).toEqual(['first', 'second']);

    // Defensive pruning in retainSelectedImagesForMultimodal also strips any lingering empty base64 slots.
    const defensive: LegacyChatMessage = {
      role: 'user',
      content: 'fallback',
      multimodal_content: [
        { type: 'text', text: 'fallback' },
        { type: 'image_url', mediaType: 'image/png', base64: '   ' },
      ],
    };
    retainSelectedImagesForMultimodal([defensive], new Set([imageSlotKey(0, 0)]));
    expect(defensive.multimodal_content).toBeNull();
  });

  it('keeps the source of a hydrated image when its preceding page is unavailable', () => {
    const refs = [canonicalImage({ image_id: 'doc:page:0', name: 'missing' }),
      canonicalImage({ image_id: 'doc:page:3', name: 'fourth' })];
    const message: LegacyChatMessage = { role: 'user', content: 'read', metadata: { canonicalContent: refs } };
    overrideMessageImagesWithCanonical(message, [null, { mimeType: 'image/png', base64: 'YWJjZA==' }]);
    expect(collectRuntimeImages([message], -1, [])[0]?.imageId).toBe('doc:page:3');
    retainSelectedImagesForMultimodal([message], new Set());
    expect(textParts(message).join('')).toContain('"pageIndex":3');
    expect(textParts(message).join('')).not.toContain('missing');
    expect(refs).toHaveLength(2);
  });

  it('tm_mm_alternating_turns_recompile_the_same_original_image', () => {
    const canonical: CanonicalContentPart[] = [canonicalImage()];
    for (const activeMm of [false, true, false, true]) {
      // Each turn starts from persisted canonical metadata and resolves the same
      // Blob payload; it never clones the previous turn's flattened request shape.
      const message: LegacyChatMessage = {
        role: 'user',
        content: 'question',
        image_base64: ['compressed-preview'],
        metadata: { canonicalContent: canonical },
      };
      const recovered = canonicalContentFromMessageMetadata(message)!;
      expect(recovered[0]).toMatchObject({
        type: 'image_ref', blob_hash: 'blob-original',
      });

      overrideMessageImagesWithCanonical(message, [{
        mimeType: 'image/png', base64: 'original-image',
      }]);
      const messages = [message];
      if (activeMm) {
        retainSelectedImagesForMultimodal(messages, new Set([imageSlotKey(0, 0)]));
        expect(imageParts(messages[0]!)).toEqual([
          { mediaType: 'image/png', base64: 'original-image' },
        ]);
        expect(messages[0]!.content).not.toContain('visual observation');
        expect(messages[0]!.content).not.toContain('OCR');
      } else {
        appendObservation(messages[0]!, 'visual observation');
        stripAllImages(messages, new Set([imageSlotKey(0, 0)]), true);
        expect(messages[0]!.image_base64).toBeNull();
        expect(messages[0]!.multimodal_content).toBeNull();
        expect(messages[0]!.content).toContain('visual observation');
      }
    }
  });

  it('repeated_canonical_image_ids_reuse_each_turns_own_artifact', () => {
    const canonicalFor = (artifactId: string, observation: string): CanonicalContentPart[] => [
      canonicalImage({ image_id: 'stable-image-id', name: 'stable.png',
        blob_hash: 'same-blob', content_hash: 'same-content' }),
      {
        type: 'derived_artifact_ref', artifact_id: artifactId,
        artifact_type: 'visual_observation', source_image_ids: ['stable-image-id'],
        producer_model_id: 'observer-mm', content: observation, created_at: 1,
      },
    ];
    const messages = [
      canonicalUserMessage('first', canonicalFor('artifact-first', 'first observation')),
      canonicalUserMessage('second', canonicalFor('artifact-second', 'second observation')),
    ];
    const images: RuntimeImage[] = [
      {
        messageIndex: 0, imageIndex: 0, turnIndex: 0, isCurrentTurn: false,
        imageId: 'stable-image-id', mimeType: 'image/png', base64: 'bytes-first',
        pinned: false, retrievalHit: false,
      },
      {
        messageIndex: 1, imageIndex: 0, turnIndex: 1, isCurrentTurn: true,
        imageId: 'stable-image-id', mimeType: 'image/png', base64: 'bytes-second',
        pinned: false, retrievalHit: false,
      },
    ];

    const reused = applyExistingDerivedArtifacts(messages, images);

    expect(reused.coveredImages).toEqual(new Set([imageSlotKey(0, 0), imageSlotKey(1, 0)]));
    expect(messages[0]!.content).toContain('first observation');
    expect(messages[0]!.content).not.toContain('second observation');
    expect(messages[1]!.content).toContain('second observation');
    expect(messages[1]!.content).not.toContain('first observation');
    expect(reused.usedVisualObservation).toBe(true);
    expect(reused.usedOcr).toBe(false);
  });

  it('legacy_image_without_canonical_ref_still_compiles', () => {
    const message: LegacyChatMessage = {
      role: 'user',
      content: 'legacy',
      image_base64: ['legacy-base64'],
    };
    const images = collectRuntimeImages([message], 0, []);
    expect(images).toHaveLength(1);
    expect(images[0]!.base64).toBe('legacy-base64');
    expect(images[0]!.imageId).toBe('current:image:0');
    expect(images[0]!.mimeType).toBe('image/jpeg');
  });

  it('retains legacy image formats for observation, direct replay and missing canonical blobs', () => {
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwC';
    const webp = 'UklGRiQAAABXRUJQVlA4';
    const legacy = (): LegacyChatMessage => ({ role: 'user', content: 'notes', image_base64: [png, webp] });
    const direct = legacy();
    const images = collectRuntimeImages([direct], 0, []);
    expect(images.map(image => image.mimeType)).toEqual(['image/png', 'image/webp']);
    retainSelectedImagesForMultimodal([direct], selectImagesWithBudget(images, 2, 2));
    expect(imageParts(direct)).toEqual([{ mediaType: 'image/png', base64: png }, { mediaType: 'image/webp', base64: webp }]);
    const restored = legacy();
    overrideMessageImagesWithCanonical(restored, [null, { mimeType: 'image/gif', base64: 'original' }]);
    expect(imageParts(restored)).toEqual([{ mediaType: 'image/png', base64: png }, { mediaType: 'image/gif', base64: 'original' }]);
  });

  // 2026-09 PDF-bytes-as-image regression.
  it('sniff_image_mime_rejects_pdf_bytes', () => {
    expect(sniffImageMime(new TextEncoder().encode('%PDF-1.4\n...'))).toBeNull();
    expect(sniffImageMime(new Uint8Array())).toBeNull();
    expect(sniffImageMime(new TextEncoder().encode('<html></html>'))).toBeNull();
  });

  it('sniff_image_mime_detects_real_image_headers', () => {
    expect(sniffImageMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x4a, 0x46, 0x49, 0x46])))
      .toBe('image/jpeg');
    expect(sniffImageMime(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])))
      .toBe('image/png');
    expect(sniffImageMime(new TextEncoder().encode('GIF89a......'))).toBe('image/gif');
    expect(sniffImageMime(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00,
      0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20]))).toBe('image/webp');
  });

  it('append_preview_images_dedupes_by_blob_and_uses_page_fallbacks', () => {
    const images: CanonicalVfsImage[] = [];
    const seen = new Set<string>();
    const preview = JSON.stringify({
      pages: [
        { blobHash: 'blob_a', pageIndex: 4, mimeType: 'image/jpeg' },
        { blob_hash: 'blob_a', page_index: 5 },
        { blobHash: 'blob_b' },
      ],
    });
    appendPreviewImages(images, seen, 'res_1', 'file_1', '电路基础', 'fallback', preview);
    expect(images.map(image => image.imageId)).toEqual([
      'res_1:file_1:page:4', 'res_1:file_1:page:2',
    ]);
    expect(images[0]!.name).toBe('电路基础 (page 5)');
    expect(images[1]!.mimeType).toBe('image/png');
    expect(images[1]!.contentHash).toBe('blob_b');

    appendPreviewImages(images, seen, 'res_1', 'file_1', '电路基础', 'fallback', 'not-json');
    appendPreviewImages(images, seen, 'res_1', 'file_1', '电路基础', 'fallback', null);
    expect(images).toHaveLength(2);
  });
});


describe('route image dimensions and stable request bytes', () => {
  it('limits the long edge without changing the aspect ratio of a screenshot', () => {
    expect(projectedImageSize(600, 6500, false)).toMatchObject({ width: 185, height: 2000 });
    expect(projectedImageSize(6500, 600, true)).toMatchObject({ width: 4096, height: 378 });
    expect(projectedImageSize(272, 272, true)).toMatchObject({ width: 544, height: 544 });
    expect(projectedImageSize(272, 272, false)).toMatchObject({ width: 272, height: 272 });
    const narrow = projectedImageSize(1, 6000, true);
    expect(narrow.width).toBe(1);
    expect(narrow.paddedWidth * narrow.paddedHeight).toBeGreaterThanOrEqual(544 ** 2);
    expect(narrow.paddedHeight).toBe(4096);
  });

  it('projects once per payload, preserving the first bytes when the sixteenth image arrives', async () => {
    const { image } = await import('../../../platform/native/image/index.ts');
    const bytes = await image.encode({ width: 16, height: 16, rgba: new Uint8Array(16 * 16 * 4).fill(255) }, { format: 'png' });
    const base64 = Buffer.from(bytes).toString('base64');
    const original = { role: 'user', content: 'diagram', image_base64: [base64] };
    const route = { deepseek: true, codec: image };
    const single = await projectRequestImages([original], route);
    const multiple = await projectRequestImages(Array(16).fill(original), route);
    expect(multiple[0]).toEqual(single[0]);
    expect(multiple[15]).toEqual(single[0]);
    expect(original.image_base64).toEqual([base64]);
    const projected = single[0]!.multimodal_content![1]!;
    if (projected.type !== 'image_url') throw new Error('projected image missing');
    expect(projected.mediaType).toBe('image/jpeg');
    const ref = { type: 'image_ref' as const, image_id: 'asset', mime_type: 'image/png', pinned: false, retrieval_hit: false };
    expect(collectRuntimeImages(single, 0, [ref])[0]).toMatchObject({
      imageId: ref.image_id, mimeType: 'image/jpeg', base64: projected.base64,
    });
    expect(collectRuntimeImages([original], 0, [ref])[0]?.mimeType).toBe('image/png');
    const encoded = Buffer.from(projected.base64, 'base64');
    expect(await image.dimensions(encoded)).toEqual({ width: 544, height: 544 });
    expect(inlineImageBytes(single[0]!)).toBe(4 * Math.ceil(encoded.length / 3));
    const controller = new AbortController();
    controller.abort();
    await expect(projectRequestImages([original], route, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });
});
