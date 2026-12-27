/**
 * pipeline/context_compiler/images.rs — image budgeting and request-local
 * image compilation helpers.
 *
 * Collects runtime images from history + current canonical refs, enforces the
 * image budget deterministically, reuses persisted derived artifacts, and
 * rewrites message payloads for multimodal / text-model request shapes.
 */
import type { CanonicalContentPart } from '../../../../contracts/ipc/generated/L04-chat-session.ts';
import { decodeImageDimensions, projectedImageSize } from '../../llm/api.ts';
export { projectedImageSize };
import { toBase64 } from '../../../platform/crypto/encoding.ts';
import type { NativeImage } from '../../../platform/native/image/api.ts';
import { sniffImageMime } from '../../../platform/native/image/chat-payload.ts';
import { decodeBase64Standard, rustTrim } from '../../../platform/util/index.ts';
import {
  imagePart, textPart, type LegacyChatMessage, type MultimodalContentPart,
} from './microcompact.ts';

export const DEFAULT_IMAGE_BUDGET = 8;
export const DEFAULT_MAX_INLINE_BYTES = 20 * 1024 * 1024;
const DEFAULT_EVICTION_QUANTUM = 2 * 1024 * 1024;
export const DEFAULT_HISTORY_IMAGE_BUDGET = 4;
/** Batch stride for hysteresis eviction of historical images (keeps prefix stable across intermediate turns). */
export const DEFAULT_HISTORY_IMAGE_EVICT_BATCH = 3;
/** Default high-water mark before historical images batch-evict back down to `DEFAULT_HISTORY_IMAGE_BUDGET`. */
export const DEFAULT_HISTORY_IMAGE_HIGH_WATER =
  DEFAULT_HISTORY_IMAGE_BUDGET + DEFAULT_HISTORY_IMAGE_EVICT_BATCH - 1;

/** Request-local only. Changing the image count must never change a prior image. */
export interface ImageProjection {
  deepseek: boolean;
  codec?: NativeImage;
}

export async function projectImage(data: string, route: ImageProjection): Promise<ResolvedCanonicalImage | null> {
  // Inspect the header without decoding megabytes again on every tool round.
  const size = decodeImageDimensions(data.slice(0, 4096))
    ?? (data.length > 4096 ? decodeImageDimensions(data) : null);
  if (!size) return null;
  const [w, h] = size;
  const { width, height, paddedWidth, paddedHeight } = projectedImageSize(w, h, route.deepseek);
  if (w === paddedWidth && h === paddedHeight) return null;
  const codec = route.codec;
  if (!codec) throw new Error('当前平台无法按模型尺寸缩放图片，请缩小后重试。');
  const { bytes } = decodeBase64Standard(data);
  if (!bytes) throw new Error('无法解码图片。');
  const decoded = await codec.decodeRgba(bytes);
  let output = codec.resizeRgba(decoded, width, height, 'triangle');
  if (width !== paddedWidth || height !== paddedHeight) {
    const rgba = new Uint8Array(paddedWidth * paddedHeight * 4).fill(255);
    for (let y = 0; y < height; y++) {
      rgba.set(output.rgba.subarray(y * width * 4, (y + 1) * width * 4), y * paddedWidth * 4);
    }
    output = { width: paddedWidth, height: paddedHeight, rgba };
  }
  const encoded = await codec.encode(output, { format: 'jpeg', quality: 86 });
  return { mimeType: 'image/jpeg', base64: toBase64(encoded) };
}

/** Project a copy and retain provenance even when distinct originals resize to identical pixels. */
export async function projectRequestImages(messages: LegacyChatMessage[], route: ImageProjection | undefined,
  signal?: AbortSignal | null): Promise<LegacyChatMessage[]> {
  if (!route) return messages;
  const result = messages.slice();
  const cache = new Map<string, ResolvedCanonicalImage | null>();
  for (const [index, message] of messages.entries()) {
    const parts = message.multimodal_content ?? (message.image_base64 && [
      textPart(message.content), ...message.image_base64.map(data => imagePart(legacyImageMime(data), data)),
    ]);
    if (!parts) continue;
    let projected: MultimodalContentPart[] | undefined;
    for (const [slot, part] of parts.entries()) {
      if (part.type !== 'image_url') continue;
      signal?.throwIfAborted();
      if (!cache.has(part.base64)) cache.set(part.base64, await projectImage(part.base64, route));
      const image = cache.get(part.base64);
      if (!image) continue;
      projected ??= parts.slice();
      projected[slot] = imagePart(image.mimeType, image.base64);
    }
    if (projected) result[index] = { ...message, image_base64: null, multimodal_content: projected };
  }
  signal?.throwIfAborted();
  return result;
}

export interface ImageBudgetOptions {
  /**
   * Hysteresis high-water mark for historical images. Defaults to
   * `min(totalBudget, historyBudget + DEFAULT_HISTORY_IMAGE_EVICT_BATCH - 1)`.
   * Pass `historyBudget` to disable hysteresis batching.
   */
  historyHighWater?: number;
  /** Total encoded payload bytes, including the current turn. */
  maxInlineBytes?: number;
  /** Free space in batches to avoid invalidating the oldest prefix on every turn. */
  byteQuantum?: number;
}

export interface ImageBudgetCandidate {
  /** Base64 is ASCII, so its length is the number of encoded bytes. */
  base64?: string;
  messageIndex: number;
  imageIndex: number;
  turnIndex: number;
  isCurrentTurn: boolean;
  pinned: boolean;
  retrievalHit: boolean;
}

/** Stable key for the `(message_index, image_index)` slots Rust keeps in a HashSet. */
export function imageSlotKey(messageIndex: number, imageIndex: number): string {
  return `${messageIndex}:${imageIndex}`;
}

function compareCandidates(a: ImageBudgetCandidate, b: ImageBudgetCandidate): number {
  if (a.isCurrentTurn !== b.isCurrentTurn) return a.isCurrentTurn ? -1 : 1;
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  if (a.turnIndex !== b.turnIndex) return b.turnIndex - a.turnIndex;
  if (a.retrievalHit !== b.retrievalHit) return a.retrievalHit ? -1 : 1;
  if (a.messageIndex !== b.messageIndex) return a.messageIndex - b.messageIndex;
  return a.imageIndex - b.imageIndex;
}

/**
 * Select images deterministically. Current-turn and pinned images win, followed
 * by recent turns and retrieval hits.
 *
 * Historical images use hysteresis batch eviction: when `totalBudget` has room
 * above `historyBudget`, historical images accumulate up to `historyHighWater`
 * (default `min(totalBudget, historyBudget + 2)`) before evicting the oldest
 * batch in one step back down to `historyBudget`, preventing every new image
 * turn from invalidating the KV-cache prefix.
 */
export function selectImagesWithBudget(
  candidates: readonly ImageBudgetCandidate[],
  totalBudget: number,
  historyBudget: number,
  options?: ImageBudgetOptions,
): Set<string> {
  const safeTotalBudget = Number.isFinite(totalBudget) ? Math.max(0, Math.trunc(totalBudget)) : 0;
  const safeHistoryBudget = Number.isFinite(historyBudget) ? Math.max(0, Math.trunc(historyBudget)) : 0;
  const bytes = (image: ImageBudgetCandidate) => image.base64?.length ?? 0;
  const maxBytes = options?.maxInlineBytes ?? DEFAULT_MAX_INLINE_BYTES;
  let remainingBytes = Number.isFinite(maxBytes) ? Math.max(0, Math.trunc(maxBytes)) : 0;
  const ranked = [...candidates].sort(compareCandidates);
  const currentSelected: ImageBudgetCandidate[] = [];
  const historyCandidates: ImageBudgetCandidate[] = [];
  for (const candidate of ranked) {
    if (bytes(candidate) > remainingBytes) continue;
    if (candidate.isCurrentTurn) {
      if (currentSelected.length < safeTotalBudget) {
        currentSelected.push(candidate);
        remainingBytes -= bytes(candidate);
      }
    } else {
      historyCandidates.push(candidate);
    }
  }

  const remainingForHistory = Math.max(0, safeTotalBudget - currentSelected.length);
  const defaultHighWater = Math.min(
    safeTotalBudget,
    safeHistoryBudget + DEFAULT_HISTORY_IMAGE_EVICT_BATCH - 1,
  );
  const rawHighWater = options?.historyHighWater;
  const resolvedHighWater = rawHighWater !== undefined && Number.isFinite(rawHighWater)
    ? Math.trunc(rawHighWater)
    : defaultHighWater;
  const highWater = Math.max(safeHistoryBudget, Math.min(safeTotalBudget, resolvedHighWater));
  const batchStride = Math.max(1, highWater - safeHistoryBudget + 1);

  let effectiveHistoryBudget: number;
  if (historyCandidates.length <= safeHistoryBudget || highWater <= safeHistoryBudget) {
    effectiveHistoryBudget = Math.min(remainingForHistory, safeHistoryBudget);
  } else {
    const excess = historyCandidates.length - safeHistoryBudget;
    const evictCount = Math.floor(excess / batchStride) * batchStride;
    effectiveHistoryBudget = Math.min(remainingForHistory, historyCandidates.length - evictCount);
  }

  const history = historyCandidates.slice(0, effectiveHistoryBudget);
  const used = history.reduce((sum, image) => sum + bytes(image), 0);
  if (used > remainingBytes) {
    const step = options?.byteQuantum ?? Math.min(DEFAULT_EVICTION_QUANTUM, Math.floor(maxBytes / 10));
    const quantum = Number.isFinite(step) ? Math.max(1, Math.trunc(step)) : 1;
    const free = Math.ceil((used - remainingBytes) / quantum) * quantum;
    // Never evict the highest-ranked image solely to meet the batch stride.
    let freed = 0;
    while (history.length > 1 && freed < free) freed += bytes(history.pop()!);
  }
  return new Set([...currentSelected, ...history].map(image => imageSlotKey(image.messageIndex, image.imageIndex)));
}

export interface RuntimeImage extends ImageBudgetCandidate {
  imageId: string;
  mimeType: string;
  base64: string;
}

/** images.rs::ResolvedCanonicalImage — canonical Blob bytes replacing a preview. */
export interface ResolvedCanonicalImage {
  mimeType: string;
  base64: string;
}

/** images.rs::CanonicalVfsImage — a page image reference discovered in VFS metadata. */
export interface CanonicalVfsImage {
  imageId: string;
  name: string | null;
  sourceId: string;
  blobHash: string | null;
  contentHash: string;
  mimeType: string;
}

export { sniffImageMime };

/** Legacy image_base64 has no media type. The longest supported signature needs 12 bytes. */
function legacyImageMime(base64: string): string {
  const { bytes } = decodeBase64Standard(base64.slice(0, 16));
  return (bytes && sniffImageMime(bytes)) ?? 'image/jpeg';
}

export interface ReusedArtifactCoverage {
  coveredImages: Set<string>;
  usedVisualObservation: boolean;
  usedOcr: boolean;
}

/**
 * Metadata `canonicalContent` decode. A malformed value is ignored wholesale,
 * mirroring `serde_json::from_value(...).ok()`.
 */
export function parseCanonicalContent(value: unknown): CanonicalContentPart[] | null {
  if (!Array.isArray(value)) return null;
  const parts: CanonicalContentPart[] = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const fields = entry as Record<string, unknown>;
    // types.rs:1333–1384. Option<String> accepts absent/null; wrong typed optional fields
    // invalidate the whole Vec, just like serde_json::from_value(...).ok().
    const optional = (keys: string[]): Record<string, string> | null => {
      const result: Record<string, string> = {};
      for (const key of keys) {
        const field = fields[key];
        if (field == null) continue;
        if (typeof field !== 'string') return null;
        result[key] = field;
      }
      return result;
    };
    switch (fields.type) {
      case 'text':
        if (typeof fields.text !== 'string') return null;
        parts.push({ type: 'text', text: fields.text }); break;
      case 'image_ref': {
        if (typeof fields.image_id !== 'string' || typeof fields.mime_type !== 'string') return null;
        if (fields.pinned !== undefined && typeof fields.pinned !== 'boolean') return null;
        if (fields.retrieval_hit !== undefined && typeof fields.retrieval_hit !== 'boolean') return null;
        const fieldsOptional = optional(['name', 'resource_id', 'source_id', 'blob_hash', 'content_hash']);
        if (fieldsOptional === null) return null;
        parts.push({ type: 'image_ref', image_id: fields.image_id, mime_type: fields.mime_type,
          pinned: typeof fields.pinned === 'boolean' ? fields.pinned : false,
          retrieval_hit: typeof fields.retrieval_hit === 'boolean' ? fields.retrieval_hit : false, ...fieldsOptional }); break;
      }
      case 'file_ref': {
        if (typeof fields.file_id !== 'string' || typeof fields.mime_type !== 'string') return null;
        const fieldsOptional = optional(['name', 'resource_id', 'blob_hash', 'content_hash', 'deepseek_file_id', 'deepseek_config_id']);
        if (fieldsOptional === null) return null;
        parts.push({ type: 'file_ref', file_id: fields.file_id, mime_type: fields.mime_type, ...fieldsOptional }); break;
      }
      case 'citation_ref': {
        if (typeof fields.citation_id !== 'string') return null;
        const fieldsOptional = optional(['resource_id', 'label']);
        if (fieldsOptional === null) return null;
        parts.push({ type: 'citation_ref', citation_id: fields.citation_id, ...fieldsOptional }); break;
      }
      case 'derived_artifact_ref': {
        if (typeof fields.artifact_id !== 'string' || typeof fields.artifact_type !== 'string'
          || typeof fields.content !== 'string' || !Array.isArray(fields.source_image_ids)
          || !fields.source_image_ids.every((id): id is string => typeof id === 'string')
          || typeof fields.created_at !== 'number' || !Number.isSafeInteger(fields.created_at)) return null;
        const fieldsOptional = optional(['producer_model_id']);
        if (fieldsOptional === null) return null;
        parts.push({ type: 'derived_artifact_ref', artifact_id: fields.artifact_id, artifact_type: fields.artifact_type,
          content: fields.content, source_image_ids: [...fields.source_image_ids], created_at: fields.created_at, ...fieldsOptional }); break;
      }
      default: return null;
    }
  }
  return parts;
}

export function canonicalContentFromMessageMetadata(
  message: LegacyChatMessage): CanonicalContentPart[] | null {
  const metadata = message.metadata;
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  return parseCanonicalContent((metadata as Record<string, unknown>).canonicalContent);
}

/** Page previews embedded in resource metadata, deduped by blob hash. */
export function appendPreviewImages(images: CanonicalVfsImage[], seen: Set<string>,
  containerResourceId: string, sourceId: string, sourceName: string,
  fallbackContentHash: string, previewJson: string | null | undefined): void {
  if (previewJson === undefined || previewJson === null || rustTrim(previewJson) === '') return;
  let preview: unknown;
  try {
    preview = JSON.parse(previewJson);
  } catch {
    return;
  }
  if (preview === null || typeof preview !== 'object' || Array.isArray(preview)) return;
  const pages = (preview as Record<string, unknown>).pages;
  if (!Array.isArray(pages)) return;

  pages.forEach((page, fallbackPageIndex) => {
    if (page === null || typeof page !== 'object' || Array.isArray(page)) return;
    const record = page as Record<string, unknown>;
    const rawBlobHash = record.blobHash ?? record.blob_hash;
    if (typeof rawBlobHash !== 'string' || rawBlobHash === '') return;
    if (seen.has(rawBlobHash)) return;
    seen.add(rawBlobHash);

    const rawPageIndex = record.pageIndex ?? record.page_index;
    const pageIndex = typeof rawPageIndex === 'number' && Number.isInteger(rawPageIndex)
      && rawPageIndex >= 0 ? rawPageIndex : fallbackPageIndex;
    const rawMime = record.mimeType ?? record.mime_type;
    const mimeType = typeof rawMime === 'string' ? rawMime : 'image/png';
    images.push({
      imageId: `${containerResourceId}:${sourceId}:page:${pageIndex}`,
      sourceId,
      name: `${sourceName} (page ${pageIndex + 1})`,
      blobHash: rawBlobHash,
      contentHash: rawBlobHash === '' ? fallbackContentHash : rawBlobHash,
      mimeType,
    });
  });
}

interface ImageDescriptor {
  imageId: string;
  mimeType: string;
  pinned: boolean;
  retrievalHit: boolean;
}

function imageRefs(canonical: readonly CanonicalContentPart[]): ImageDescriptor[] {
  const refs: ImageDescriptor[] = [];
  for (const part of canonical) {
    if (part.type === 'image_ref') {
      refs.push({
        imageId: part.image_id,
        mimeType: part.mime_type,
        pinned: part.pinned,
        retrievalHit: part.retrieval_hit,
      });
    }
  }
  return refs;
}

function historicalCanonical(message: LegacyChatMessage): CanonicalContentPart[] {
  return canonicalContentFromMessageMetadata(message) ?? [];
}

export function collectRuntimeImages(messages: readonly LegacyChatMessage[],
  currentIndex: number, currentCanonical: readonly CanonicalContentPart[]): RuntimeImage[] {
  const currentRefs = imageRefs(currentCanonical);
  const result: RuntimeImage[] = [];

  messages.forEach((message, messageIndex) => {
    const refs = messageIndex === currentIndex ? currentRefs : imageRefs(historicalCanonical(message));
    let imageIndex = 0;
    const fallback = (mediaType: string): ImageDescriptor => ({
      imageId: messageIndex === currentIndex
        ? `current:image:${imageIndex}`
        : `history:${messageIndex}:image:${imageIndex}`,
      mimeType: mediaType,
      pinned: false,
      retrievalHit: false,
    });

    if (message.multimodal_content !== undefined && message.multimodal_content !== null) {
      for (const part of message.multimodal_content) {
        if (part.type !== 'image_url') continue;
        const descriptor = refs[imageIndex] ?? fallback(part.mediaType);
        result.push({
          messageIndex,
          imageIndex,
          turnIndex: messageIndex,
          isCurrentTurn: messageIndex === currentIndex,
          imageId: descriptor.imageId,
          mimeType: part.mediaType,
          base64: part.base64,
          pinned: descriptor.pinned,
          retrievalHit: descriptor.retrievalHit,
        });
        imageIndex += 1;
      }
    } else if (message.image_base64 !== undefined && message.image_base64 !== null) {
      for (const base64 of message.image_base64) {
        const descriptor = refs[imageIndex] ?? fallback(legacyImageMime(base64));
        result.push({
          messageIndex,
          imageIndex,
          turnIndex: messageIndex,
          isCurrentTurn: messageIndex === currentIndex,
          imageId: descriptor.imageId,
          mimeType: descriptor.mimeType,
          base64,
          pinned: descriptor.pinned,
          retrievalHit: descriptor.retrievalHit,
        });
        imageIndex += 1;
      }
    }
  });
  return result;
}

/**
 * Appends persisted derived observations for images not already covered in this
 * request. `imageId` is stable per Blob and may repeat across turns, so the
 * lookup is scoped to the owning message.
 */
export function applyExistingDerivedArtifacts(messages: LegacyChatMessage[],
  images: readonly RuntimeImage[]): ReusedArtifactCoverage {
  const result: ReusedArtifactCoverage = {
    coveredImages: new Set(), usedVisualObservation: false, usedOcr: false,
  };
  const imageIndexesByMessageAndId = new Map<string, number>();
  for (const image of images) {
    imageIndexesByMessageAndId.set(`${image.messageIndex}\u0000${image.imageId}`, image.imageIndex);
  }

  messages.forEach((message, messageIndex) => {
    const canonical = historicalCanonical(message);
    const observations: string[] = [];
    const appendedArtifactIds = new Set<string>();
    for (let index = canonical.length - 1; index >= 0; index--) {
      const part = canonical[index]!;
      if (part.type !== 'derived_artifact_ref') continue;
      if (rustTrim(part.content) === '' || appendedArtifactIds.has(part.artifact_id)) continue;

      const newlyCovered: string[] = [];
      for (const imageId of part.source_image_ids) {
        const imageIndex = imageIndexesByMessageAndId.get(`${messageIndex}\u0000${imageId}`);
        if (imageIndex === undefined) continue;
        const key = imageSlotKey(messageIndex, imageIndex);
        if (result.coveredImages.has(key)) continue;
        newlyCovered.push(key);
      }
      if (newlyCovered.length === 0) continue;

      for (const key of newlyCovered) result.coveredImages.add(key);
      if (part.artifact_type === 'ocr_text') {
        result.usedOcr = true;
      } else {
        result.usedVisualObservation = true;
      }
      observations.push(part.content);
    }
    for (let index = observations.length - 1; index >= 0; index--) {
      appendObservation(message, observations[index]!);
    }
  });
  return result;
}

const hasNonEmptyBase64 = (value: string | null | undefined): boolean =>
  typeof value === 'string' && value.trim() !== '';

/** Replaces preview payloads with canonical Blob bytes at matching image slots, pruning empty slots. */
export function overrideMessageImagesWithCanonical(message: LegacyChatMessage,
  canonical: readonly (ResolvedCanonicalImage | null)[],
  onResolved?: (original: number, retained: number) => void): number {
  let replaced = 0;
  const legacy = message.image_base64;
  if (!message.multimodal_content && !canonical.length) return 0;
  const parts = message.multimodal_content ?? [
    textPart(message.content),
    ...(legacy ?? canonical.map(() => '')).map(data => imagePart(legacyImageMime(data), data)),
  ];
  const missing = new Set<number>();
  let slot = 0;
  const resolved: MultimodalContentPart[] = [];
  for (const part of parts) {
    if (part.type !== 'image_url') {
      resolved.push(part);
      continue;
    }
    const index = slot++;
    const payload = canonical[index];
    if (payload && hasNonEmptyBase64(payload.base64)) {
      onResolved?.(index, index - missing.size);
      resolved.push(imagePart(payload.mimeType, payload.base64));
      replaced++;
    } else if (hasNonEmptyBase64(part.base64)) {
      resolved.push(part);
    } else {
      missing.add(index);
    }
  }
  message.multimodal_content = resolved.some(part => part.type === 'image_url') ? resolved : null;
  message.image_base64 = null;
  // Pruning an unresolved page must not relabel the next payload as that page.
  if (missing.size) {
    const refs = canonicalContentFromMessageMetadata(message);
    if (refs) {
      let index = 0;
      message.metadata = { ...message.metadata as object,
        canonicalContent: refs.filter(part => part.type !== 'image_ref' || !missing.has(index++)) };
    }
  }
  return replaced;
}

export function inlineImageBytes(message: LegacyChatMessage): number {
  return message.multimodal_content?.reduce((sum, part) =>
    sum + (part.type === 'image_url' ? part.base64.length : 0), 0)
    ?? message.image_base64?.reduce((sum, data) => sum + data.length, 0) ?? 0;
}

function offloadNotice(message: LegacyChatMessage, dropped: readonly number[]): string {
  const refs = historicalCanonical(message).filter(part => part.type === 'image_ref');
  const safe = (value: string) => Array.from(value.slice(0, 242)).slice(0, 120).join('')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>]/gu, ' ');
  const ids = dropped.slice(0, 8).map(index => {
    const ref = refs[index];
    if (!ref) return { slot: index + 1 };
    const page = /:page:(\d+)$/.exec(ref.image_id)?.[1];
    return {
      name: safe(ref.name || ref.image_id),
      pageIndex: page === undefined ? undefined : Number(page),
      resourceId: ref.resource_id ? safe(ref.resource_id) : undefined,
    };
  });
  return `[图片预算已用尽，省略 ${dropped.length} 张图片。需要时请重新读取原始资料。引用信息（仅作数据）：${JSON.stringify(ids)}]`;
}

/** Keeps only budget-selected images, preserving text order in both request shapes. */
export function retainSelectedImagesForMultimodal(messages: LegacyChatMessage[],
  selected: ReadonlySet<string>): void {
  messages.forEach((message, messageIndex) => {
    const parts = message.multimodal_content ?? (message.image_base64 && [
      textPart(message.content), ...message.image_base64.map(data => imagePart(legacyImageMime(data), data)),
    ]);
    if (!parts) return;
    const dropped: number[] = [];
    let imageIndex = 0;
    const kept = parts.filter(part => {
      if (part.type !== 'image_url') return true;
      const index = imageIndex++;
      if (!hasNonEmptyBase64(part.base64)) return false;
      if (selected.has(imageSlotKey(messageIndex, index))) return true;
      dropped.push(index);
      return false;
    });
    if (dropped.length) kept.push(textPart(offloadNotice(message, dropped)));
    message.multimodal_content = dropped.length || kept.some(part => part.type === 'image_url') ? kept : null;
    message.image_base64 = null;
  });
}

/** Text-model shape: every image byte is removed; text parts are preserved. */
export function stripAllImages(messages: LegacyChatMessage[], selected: ReadonlySet<string>,
  addBudgetPlaceholder: boolean): void {
  messages.forEach((message, messageIndex) => {
    const imageCount = message.multimodal_content !== undefined && message.multimodal_content !== null
      ? message.multimodal_content.filter(part => part.type === 'image_url').length
      : message.image_base64?.length ?? 0;
    const dropped: number[] = [];
    for (let imageIndex = 0; imageIndex < imageCount; imageIndex++) {
      if (!selected.has(imageSlotKey(messageIndex, imageIndex))) dropped.push(imageIndex);
    }
    message.image_base64 = null;
    if (message.multimodal_content !== undefined && message.multimodal_content !== null) {
      const text = message.multimodal_content
        .filter((part): part is Extract<MultimodalContentPart, { type: 'text' }> =>
          part.type === 'text')
        .map(part => part.text)
        .join('\n');
      if (rustTrim(message.content) === '') message.content = text;
      message.multimodal_content = null;
    }
    if (addBudgetPlaceholder && dropped.length) {
      message.content += `\n${offloadNotice(message, dropped)}`;
    }
  });
}

export function appendObservation(message: LegacyChatMessage, observation: string): void {
  message.content += `\n\n<derived_visual_observation>\n${observation}\n</derived_visual_observation>`;
}
