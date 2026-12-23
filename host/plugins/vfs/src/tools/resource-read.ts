/** builtin_resource_executor.rs:380-545,1104-1673 and content_helpers.rs:413-519. */
import { bindPayload } from './resource-payload.ts';
import type { Context } from '@deepseek-ai/cordis';
import { charCount, rustTrim, utf8ByteLength } from '../../../../platform/util/portable.ts';
import { sha256HexSync } from '../../../../platform/crypto/sync.ts';
import {
  attachPagedContentWrapper, checkExpectedHash, optionalExpectedHash, pageUtf8Text, parseMaxBytes, parseOffset,
} from './utf8-paging.ts';
import { getContentByType } from '../dstu-content.ts';
import { parseOcrPages } from '../ocr.ts';
import { joinOcrPagesText, resolveFileIdForReadWithConn } from '../../repository/resources.ts';
import { inspectReadEntityWithConn } from '../../repository/resource-scope.ts';
import { liveResourceHeader, resourceEvidence } from '../../repository/resource-evidence.ts';
import { sourceIdForResource } from '../../repository/resource-tools.ts';
import { storedPdfPageCount, type VfsFile } from '../../../vfs-repos/api.ts';
import { readTranscriptRange, formatMediaTimestamp, mediaCitation, type TranscriptRead } from '../media-index.ts';
import { buildDegradationInfo, collectReadAvailability, fitResourceReadResult, inferTypeFromId, pickResourceReadId,
  sanitizeReadResourceId, type ReadResourceType } from './resource-read-helpers.ts';
import {
  enforceScopedReadTarget,
  resourceReadScope,
  type ResolvedResourceTurnScope,
} from './resource-scope.ts';
import { toolNotes, toolVfsDatabase, toolVfsRepos } from './tool-services.ts';

const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const str = (value: unknown): string | null => typeof value === 'string' ? value : null;
const uint = (value: unknown): number | null => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < 2 ** 64 ? value : null;
const detail = (error: unknown): string => error instanceof Error ? error.message : String(error);
const isImage = (file: { fileType?: unknown; mimeType?: unknown }): boolean =>
  file.fileType === 'image' || str(file.mimeType)?.toLowerCase().startsWith('image/') === true;
export interface ResolvedReadTarget { requestedId: string; readId: string; resourceType: ReadResourceType; resolvedBy: string }
export function resolveReadTarget(ctx: Context, raw: string): ResolvedReadTarget {
  const requestedId = sanitizeReadResourceId(raw), direct = inferTypeFromId(requestedId);
  if (direct !== null) return { requestedId, readId: requestedId, resourceType: direct, resolvedBy: 'direct' };
  if (!requestedId.startsWith('res_')) throw new Error(`Cannot infer resource type from ID: ${requestedId}. 请传入 note_/tb_/file_/exam_/essay_/tr_/mm_ 或 res_ 开头的资源 ID。`);
  let resource;
  try { resource = liveResourceHeader(toolVfsDatabase(ctx).getConnSafe(), requestedId); }
  catch (error) { throw new Error(`Failed to resolve resource '${requestedId}': ${detail(error)}`); }
  if (resource === null) throw new Error(`Resource '${requestedId}' not found. 请先调用 unified_search/resource_list 获取最新 ID。`);
  if (resource.sourceId) {
    const type = inferTypeFromId(resource.sourceId);
    if (type !== null) return { requestedId, readId: resource.sourceId, resourceType: type, resolvedBy: 'resource.source_id' };
  }
  const type = ({ note: 'notes', textbook: 'files', image: 'files', file: 'files', exam: 'exams', essay: 'essays',
    translation: 'translations', mindmap: 'mindmaps' } as Record<string, ReadResourceType>)[resource.type];
  if (type === undefined) throw new Error(`Resource '${resource.id}' type '${resource.type === 'insightcard' ? 'insight_card' : resource.type}' does not support builtin-resource_read.`);
  let source: string | null;
  try { source = sourceIdForResource(toolVfsDatabase(ctx).getConnSafe(), type, resource.id); }
  catch { source = null; }
  if (source !== null) {
    const inferred = inferTypeFromId(source);
    if (inferred !== null) return { requestedId, readId: source, resourceType: inferred, resolvedBy: 'resource_id_lookup' };
  }
  throw new Error(`Resource '${resource.id}' exists, but cannot map it to a readable source ID. 请尝试 resource_list/resource_search 重新定位具体资源。`);
}
function previewImagePath(ctx: Context, blobHash: string): string | null {
  const db = toolVfsDatabase(ctx);
  try { return toolVfsRepos(ctx).blobs.getBlobPath(db.getConnSafe(), db.blobsDir(), blobHash); }
  catch { return null; }
}

interface PageRange { start: number; end: number }
function requestedPageRange(args: Record<string, unknown>): PageRange | null {
  const start = args.page_start ?? args.start_page, end = args.page_end ?? args.end_page;
  if (start == null && end == null) return null;
  const positivePage = (value: unknown): number => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error('页码必须为正整数。');
    return value;
  };
  const first = positivePage(start ?? 1), last = positivePage(end ?? first);
  if (first > last) throw new Error('结束页码必须大于或等于起始页码。');
  return { start: first, end: last };
}

function previewImages(ctx: Context, preview: unknown, range?: PageRange | null): Record<string, unknown>[] {
  const pages = object(preview).pages;
  if (!Array.isArray(pages)) return [];
  const seen = new Set<number>();
  return pages.flatMap((value, index) => {
    const page = object(value);
    const pageIndex = uint(page.pageIndex ?? page.page_index ?? (range ? null : index));
    if (pageIndex === null || seen.has(pageIndex) || (range && (pageIndex + 1 < range.start || pageIndex + 1 > range.end))) return [];
    const blobHash = str(page.compressedBlobHash) ?? str(page.compressed_blob_hash) ?? str(page.blobHash) ?? str(page.blob_hash);
    if (blobHash === null) return [];
    seen.add(pageIndex);
    return [{ pageIndex, blobHash, imagePath: previewImagePath(ctx, blobHash) }];
  }).sort((a, b) => a.pageIndex - b.pageIndex);
}
function filePreview(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {};
  try { return object(JSON.parse(raw)); } catch { return {}; }
}
function resourceReadMetadata(ctx: Context, type: string, id: string, file: VfsFile | null,
  preview: Record<string, unknown>, range: PageRange | null): Record<string, unknown> | null {
  const lookup = <T>(label: string, read: () => T | null, convert: (value: T) => Record<string, unknown>): Record<string, unknown> | null => {
    try {
      const value = read();
      if (value !== null) return convert(value);
      ctx.logger.debug(`[BuiltinResource] get metadata: ${label} not found for %s`, id); return null;
    } catch (error) {
      const message = `${label} query error: ${detail(error)}`;
      ctx.logger.warn('[BuiltinResource] get metadata failed for %s: %s', id, message); throw new Error(message);
    }
  };
  const db = () => toolVfsDatabase(ctx).getConnSafe(), repos = toolVfsRepos(ctx);
  if (type === 'notes') return lookup('note', () => toolNotes(ctx).repository.getNote(id, db()), note => ({ title: note.title, tags: note.tags, createdAt: note.createdAt, updatedAt: note.updatedAt ?? null }));
  if (type === 'exams') return lookup('exam', () => repos.exams.getExamSheet(db(), id), exam => {
    const images = previewImages(ctx, exam.previewJson);
    return { title: exam.examName ?? null, status: exam.status, createdAt: exam.createdAt, updatedAt: exam.updatedAt ?? null, hasPreviewImages: images.length > 0, previewImages: images };
  });
  if (type === 'essays') return lookup('essay session', () => repos.essays.getSession(db(), id), session => ({
    title: session.title, essayType: session.essay_type ?? null, totalRounds: session.total_rounds, createdAt: session.created_at, updatedAt: session.updated_at ?? null }));
  if (type === 'translations') return lookup('translation', () => repos.translations.getTranslation(db(), id), translation => ({
    title: translation.title ?? null, srcLang: translation.srcLang, tgtLang: translation.tgtLang, createdAt: translation.createdAt, updatedAt: translation.updatedAt ?? null }));
  if (type === 'files') return lookup('file', () => file, file => {
    const images = previewImages(ctx, preview, range);
    if (images.length === 0 && isImage(file) && (!range || range.start === 1)) {
      for (const blobHash of new Set([file.blobHash, file.compressedBlobHash])) {
        if (!blobHash?.trim()) continue;
        const imagePath = previewImagePath(ctx, blobHash);
        if (imagePath !== null) {
          images.push({ pageIndex: 0, blobHash, imagePath });
          break;
        }
      }
    }
    return { fileName: file.fileName, fileType: file.fileType, mimeType: file.mimeType ?? null, size: file.size,
      ...(id.startsWith('tb_') ? { title: file.fileName, lastPage: file.lastPage ?? null } : {}),
      pageCount: storedPdfPageCount(file.pageCount, preview), createdAt: file.createdAt, updatedAt: file.updatedAt ?? null,
      hasExtractedText: file.extractedText !== undefined && rustTrim(file.extractedText) !== '',
      hasOcrPages: file.ocrPagesJson !== undefined && rustTrim(file.ocrPagesJson) !== '', hasPreviewImages: images.length > 0, previewImages: images };
  });
  if (type === 'mindmaps') return lookup('mindmap', () => repos.mindmaps.getMindmapWithConn(db(), id), mindmap => ({
    title: mindmap.title, description: mindmap.description ?? null, defaultView: mindmap.defaultView, theme: mindmap.theme ?? null,
    isFavorite: mindmap.isFavorite, createdAt: mindmap.createdAt, updatedAt: mindmap.updatedAt }));
  ctx.logger.warn("[BuiltinResource] get metadata: unsupported resource type '%s' for %s", type, id);
  return null;
}
function pageLabel(start: number, end: number): string {
  return start === end ? String(start) : `${start}–${end}`;
}

function pagedContent(ctx: Context, file: VfsFile, total: number | null, range: PageRange) {
  if (total !== null && range.end > total) throw new Error(`请求的第 ${pageLabel(range.start, range.end)} 页超出文档范围（共 ${total} 页）。`);
  const ocr = file.ocrPagesJson ? parseOcrPages(file.ocrPagesJson, ctx.logger) : [];
  const extracted = file.extractedText;
  const parts = extracted && (total === 1 || extracted.includes('\f')) ? extracted.split('\f') : [];
  const native = total === null || parts.length === total ? parts : [];
  const pages: (string | null)[] = [];
  const missingPageRanges: PageRange[] = [];
  let indexedPageCount = 0, firstIndexed = 0, lastIndexed = 0, next = range.start;
  const length = Math.min(total ?? Infinity, Math.max(ocr.length, native.length));
  for (let i = 0; i < length; i++) {
    const text = rustTrim(native[i] ?? '') || ocr[i] || null;
    if (text === null) continue;
    const page = i + 1;
    indexedPageCount++;
    if (firstIndexed === 0) firstIndexed = page;
    lastIndexed = page;
    if (page < range.start || page > range.end) continue;
    pages[page - range.start] = text;
    if (page > next) missingPageRanges.push({ start: next, end: page - 1 });
    next = page + 1;
  }
  if (next <= range.end) missingPageRanges.push({ start: next, end: range.end });
  const content = joinOcrPagesText(pages, range.start - 1) ?? '';
  const documentSize = total === null ? '文档总页数未知' : `文档共 ${total} 页`;
  let hint = `返回第 ${pageLabel(range.start, range.end)} 页的文字，${documentSize}。`;
  if (missingPageRanges.length > 0) {
    const coverage = indexedPageCount === 0 ? '暂无可定位到具体页码的文字'
      : lastIndexed - firstIndexed + 1 === indexedPageCount ? `当前仅有第 ${pageLabel(firstIndexed, lastIndexed)} 页的逐页文字`
      : `当前有 ${indexedPageCount} 页可按页读取文字`;
    const missing = missingPageRanges.map(r => pageLabel(r.start, r.end)).join('、');
    hint = `第 ${missing} 页暂无可定位的文字。${documentSize}，${coverage}。`;
  }
  return { content, hint, indexedPageCount, missingPageRanges };
}

const TRUST_ORIGIN_WEB_UNTRUSTED = 'web_untrusted';
const FRONTMATTER_BLOCK_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const FRONTMATTER_UNTRUSTED_RE = /^\s*trust_origin\s*:\s*['"]?web_untrusted['"]?\s*$/m;
const FRONTMATTER_URL_RE = /^\s*(?:source_url|source|url)\s*:\s*['"]?([^'"\r\n]+)['"]?\s*$/m;

function randomUntrustedNonce(): string {
  const bytes = new Uint8Array(6);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function escapeXmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function parseExtraRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  return typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function resolveResourceRecordForTrustCheck(
  ctx: Context,
  candidateIds: readonly (string | null | undefined)[],
  resourceType: ReadResourceType,
  readId: string,
): unknown {
  const conn = toolVfsDatabase(ctx).getConnSafe();
  const repos = toolVfsRepos(ctx);
  for (const rawId of candidateIds) {
    if (typeof rawId !== 'string' || rawId === '') continue;
    const direct = repos.resources.getResource(conn, rawId);
    if (direct !== null) return direct;
    const bySource = repos.resources.getBySourceId(conn, rawId);
    if (bySource !== null) return bySource;
  }
  if (resourceType === 'notes' || readId.startsWith('note_')) {
    try {
      const note = toolNotes(ctx).repository.getNote(readId, conn);
      if (note?.resourceId) {
        const noteRes = repos.resources.getResource(conn, note.resourceId);
        if (noteRes !== null) return noteRes;
      }
    } catch (noteErr) {
      ctx.logger.debug('[BuiltinResourceExecutor] note resourceId fallback skipped for %s: %s', readId, detail(noteErr));
    }
  }
  return null;
}

function detectUntrustedWebOrigin(
  ctx: Context,
  candidateIds: readonly (string | null | undefined)[],
  resourceType: ReadResourceType,
  readId: string,
  metadata: Record<string, unknown> | null,
  content: string,
): { untrusted: boolean; source: string } {
  const extraFromDto = parseExtraRecord(metadata?.extra);
  const propsFromDto = parseExtraRecord(metadata?.props);
  const dtoTrust = extraFromDto?.trust_origin
    ?? extraFromDto?.trustOrigin
    ?? propsFromDto?.trust_origin
    ?? propsFromDto?.trustOrigin
    ?? metadata?.trust_origin
    ?? metadata?.trustOrigin;
  let metaRecord: Record<string, unknown> | null = metadata;
  if (dtoTrust !== TRUST_ORIGIN_WEB_UNTRUSTED) {
    try {
      const row = resolveResourceRecordForTrustCheck(ctx, candidateIds, resourceType, readId);
      const rawMeta = row !== null
        ? ((row as { metadataJson?: unknown; metadata?: unknown }).metadataJson
          ?? (row as { metadata?: unknown }).metadata)
        : null;
      const fromRow = parseExtraRecord(rawMeta);
      if (fromRow !== null) metaRecord = fromRow;
    } catch (error) {
      ctx.logger.debug('[BuiltinResourceExecutor] trust_origin metadata lookup skipped for %s: %s', readId, detail(error));
    }
  }
  const extra = parseExtraRecord(metaRecord?.extra);
  const metaTrust = dtoTrust ?? extra?.trust_origin ?? extra?.trustOrigin ?? metaRecord?.trust_origin ?? metaRecord?.trustOrigin;
  const fallbackId = candidateIds.find(id => typeof id === 'string' && id !== '') ?? readId;
  const metaSource = (typeof extra?.sourceUrl === 'string' && extra.sourceUrl)
    || (typeof extra?.source_url === 'string' && extra.source_url)
    || (typeof propsFromDto?.source_url === 'string' && propsFromDto.source_url)
    || (typeof propsFromDto?.sourceUrl === 'string' && propsFromDto.sourceUrl)
    || (typeof metaRecord?.source === 'string' && metaRecord.source)
    || fallbackId
    || 'saved_webpage';
  if (metaTrust === TRUST_ORIGIN_WEB_UNTRUSTED) {
    return { untrusted: true, source: metaSource };
  }
  const fmMatch = FRONTMATTER_BLOCK_RE.exec(content);
  if (fmMatch && FRONTMATTER_UNTRUSTED_RE.test(fmMatch[1]!)) {
    const urlMatch = FRONTMATTER_URL_RE.exec(fmMatch[1]!);
    return { untrusted: true, source: urlMatch?.[1]?.trim() || metaSource };
  }
  return { untrusted: false, source: metaSource };
}

function neutralizeUntrustedTags(text: string): string {
  return text
    .replace(/<\s*untrusted_web_content\b/gi, '&lt;untrusted_web_content')
    .replace(/<\/\s*untrusted_web_content\b/gi, '&lt;/untrusted_web_content');
}

function wrapUntrustedSavedWebpageWithNonce(content: string, source: string, nonce: string): string {
  const safeBody = neutralizeUntrustedTags(content);
  return `<untrusted_web_content nonce="${nonce}" source="${escapeXmlAttr(source)}" kind="saved_webpage">\n`
    + `---UNTRUSTED_BOUNDARY_${nonce}---\n`
    + `${safeBody}\n`
    + `---/UNTRUSTED_BOUNDARY_${nonce}---\n`
    + '</untrusted_web_content>';
}

function sanitizeUntrustedMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  const clampField = (val: unknown, maxLen = 512): unknown => {
    if (typeof val !== 'string') return val;
    const neutralized = neutralizeUntrustedTags(val).replace(/</g, '&lt;').replace(/>/g, '&gt;');
    return neutralized.length > maxLen ? `${neutralized.slice(0, maxLen)}…` : neutralized;
  };
  const next: Record<string, unknown> = { ...metadata };
  if ('title' in next) next.title = clampField(next.title, 256);
  if ('name' in next) next.name = clampField(next.name, 256);
  if ('bibtex' in next) next.bibtex = clampField(next.bibtex, 512);
  const extra = parseExtraRecord(next.extra);
  if (extra !== null) {
    const cleanExtra: Record<string, unknown> = { ...extra };
    if ('title' in cleanExtra) cleanExtra.title = clampField(cleanExtra.title, 256);
    if ('bibtex' in cleanExtra) cleanExtra.bibtex = clampField(cleanExtra.bibtex, 512);
    next.extra = cleanExtra;
  }
  return next;
}

export function executeResourceRead(
  ctx: Context,
  argumentsValue: unknown,
  scope?: ResolvedResourceTurnScope,
): Record<string, unknown> {
  if (!ctx.get('vfsDatabase')) throw new Error('VFS database not available');
  const args = object(argumentsValue);
  const effectiveScope = resourceReadScope(ctx, scope, args.include_unassigned);
  const picked = pickResourceReadId(argumentsValue);
  if (picked === null) throw new Error('Missing resource identifier. 请传入 resource_id/readResourceId/sourceId/resourceId，并可先调用 resource_list 或 unified_search 获取可用 ID。');
  const rawResolved = resolveReadTarget(ctx, picked[0]);
  const resolved = enforceScopedReadTarget(toolVfsDatabase(ctx).getConnSafe(), rawResolved, effectiveScope);
  const range = resolved.resourceType === 'files' ? requestedPageRange(args) : null;
  const includeMetadata = typeof args.include_metadata === 'boolean' ? args.include_metadata : true;
  ctx.logger.debug('[BuiltinResourceExecutor] resource_read: requested_id=%s, resolved_id=%s, type=%s, include_metadata=%s', resolved.requestedId, resolved.readId, resolved.resourceType, includeMetadata);
  const startTime = performance.now();
  let metadata: Record<string, unknown> | null = null, metadataError: string | null = null;
  let file: VfsFile | null = null;
  let preview: Record<string, unknown> = {};
  try {
    if (resolved.resourceType === 'files') {
      const conn = toolVfsDatabase(ctx).getConnSafe();
      const id = resolveFileIdForReadWithConn(conn, resolved.readId);
      if (id) file = toolVfsRepos(ctx).files.getFile(conn, id);
      preview = filePreview(file?.previewJson);
    }
    if (includeMetadata || range) metadata = resourceReadMetadata(ctx, resolved.resourceType, resolved.readId, file, preview, range);
  } catch (error) {
    if (range) throw error;
    metadataError = detail(error);
    ctx.logger.warn('[BuiltinResourceExecutor] get metadata failed for %s: %s', resolved.readId, metadataError);
  }
  if (range && !file) throw new Error(`未找到请求的文件 ${resolved.readId}。`);
  const images = Array.isArray(metadata?.previewImages) ? metadata.previewImages : [];
  const imageWithPreview = resolved.resourceType === 'files' && metadata !== null && isImage(metadata) && images.length > 0;
  const readContent = () => getContentByType({ database: toolVfsDatabase(ctx) }, resolved.resourceType, resolved.readId,
    { imageTextOnly: imageWithPreview });
  const offset = parseOffset(argumentsValue), maxBytes = parseMaxBytes(argumentsValue), expected = optionalExpectedHash(argumentsValue);
  const timeStart = typeof args.time_start === 'number' ? args.time_start : null, timeEnd = typeof args.time_end === 'number' ? args.time_end : null;
  let media: TranscriptRead | null = null;
  if (resolved.resourceType === 'files' && range === null) {
    try { media = readTranscriptRange(toolVfsDatabase(ctx).getConnSafe(), resolved.readId, timeStart, timeEnd); }
    catch (error) { ctx.logger.warn('[BuiltinResourceExecutor] transcript read failed for %s: %s', resolved.readId, detail(error)); }
  }
  const pages = storedPdfPageCount(file?.pageCount, preview);
  const selected = range && file ? pagedContent(ctx, file, pages, range) : null;
  const logical = selected?.content ?? media?.content ?? readContent();
  const hash = sha256HexSync(logical);
  if (expected !== null) checkExpectedHash(expected, hash);
  const trustCheck = detectUntrustedWebOrigin(
    ctx,
    [file?.resourceId, resolved.requestedId, resolved.readId],
    resolved.resourceType,
    resolved.readId,
    metadata,
    logical,
  );
  const wrapperNonce = trustCheck.untrusted ? randomUntrustedNonce() : null;
  const wrapPageFn = wrapperNonce !== null
    ? (rawSlice: string) => wrapUntrustedSavedWebpageWithNonce(rawSlice, trustCheck.source, wrapperNonce)
    : undefined;
  const wrapperByteOverhead = wrapPageFn !== undefined ? utf8ByteLength(wrapPageFn('')) : 0;
  const effectiveMaxBytes = wrapPageFn !== undefined && maxBytes > wrapperByteOverhead
    ? Math.max(1, maxBytes - wrapperByteOverhead)
    : maxBytes;
  let page = pageUtf8Text(logical, offset, effectiveMaxBytes);
  if (wrapPageFn !== undefined && utf8ByteLength(wrapPageFn(page.content)) > maxBytes && maxBytes > wrapperByteOverhead) {
    const escapedOverflow = utf8ByteLength(wrapPageFn(page.content)) - maxBytes;
    const adjustedBudget = Math.max(1, page.returned_bytes - escapedOverflow);
    page = pageUtf8Text(logical, offset, adjustedBudget);
  }
  const count = charCount(logical);
  const safeContent = wrapPageFn !== undefined ? wrapPageFn(page.content) : page.content;
  const availability = collectReadAvailability(resolved.resourceType, logical, metadata);
  const degradation = buildDegradationInfo(resolved.resourceType, logical, availability, metadataError);
  const durationMs = Math.floor(performance.now() - startTime);
  ctx.logger.debug('[BuiltinResourceExecutor] resource_read completed: requested_id=%s, resolved_id=%s, content_len=%d, total_pages=%d, %dms', resolved.requestedId, resolved.readId, utf8ByteLength(safeContent), pages, durationMs);
  const result: Record<string, unknown> = { success: true, resourceId: resolved.requestedId, resolvedResourceId: resolved.readId,
    resolvedBy: resolved.resolvedBy, resolvedFromArg: picked[1], type: resolved.resourceType, content: safeContent,
    contentLength: utf8ByteLength(safeContent), contentTruncated: page.truncated, sha256: hash, offset: page.offset,
    returned_bytes: page.returned_bytes, next_offset: page.next_offset, eof: page.eof, truncated: page.truncated,
    availability, previewImages: images, degradation, durationMs,
    ...(trustCheck.untrusted ? { trustOrigin: TRUST_ORIGIN_WEB_UNTRUSTED } : {}) };
  if (wrapPageFn !== undefined) {
    attachPagedContentWrapper(result, { rawContent: page.content, wrap: wrapPageFn });
  }
  if (resolved.resourceType === 'notes') {
    result.citationGuide = '直读笔记不分配编号。仅当本轮检索中同一笔记、同一版本有 citationTag 时才可照抄该标记，否则用《笔记标题》注明出处，不要编造编号。';
  }
  if (file && !media) result.totalPages = pages;
  if (range && selected) {
    result.pageStart = range.start;
    result.pageEnd = range.end;
    result.indexedPageCount = selected.indexedPageCount;
    result.hint = selected.hint;
    if (selected.missingPageRanges.length) {
      result.pageNotIndexed = true;
      result.missingPageRanges = selected.missingPageRanges;
      result.success = logical !== '';
      result.degradation = { level: logical ? 'partial' : 'fallback', reasonCodes: ['page_not_indexed'], message: selected.hint };
    }
  } else if (pages !== null) {
    result.hint = `本文档共 ${pages} 页。可通过 page_start/page_end 参数按页读取。`;
  }
  if (media !== null) {
    result.timeRange = media.range; result.mediaDurationMs = media.totalMs; result.mediaCitation = mediaCitation(resolved.readId, media.range.startMs);
    let hint = `转写 ${formatMediaTimestamp(media.range.startMs)}–${formatMediaTimestamp(Math.min(media.range.endMs, media.totalMs))}（全长 ${formatMediaTimestamp(media.totalMs)}，单次≤10分钟）。引用格式 [媒体@${resolved.readId}:mm:ss]。`;
    if (media.truncated) hint += '请求超过 10 分钟，已截断。';
    if (media.range.endMs < media.totalMs) hint += `继续读传 time_start=${Math.floor(media.range.endMs / 1000)}。`;
    result.hint = hint;
  } else if (!range && (timeStart !== null || timeEnd !== null)) result.hint = '该资源没有已完成的音视频转写，已忽略 time_start/time_end。';
  if (images.length && logical.trim() === '' && (imageWithPreview || selected)) {
    const reason = selected?.hint ?? '这张图片暂无 OCR 文本。';
    result.hint = reason + '已提交原图视觉候选，见 previewImages。实际送达取决于模型是否支持看图、图片能否读取及本轮剩余额度（最多 4 张）。超额时可分轮读取。';
  }
  if (selected?.missingPageRanges.length && file?.resourceId) {
    const missingPreview = images.find(image => selected.missingPageRanges.some(
      ({ start, end }) => image.pageIndex + 1 >= start && image.pageIndex + 1 <= end,
    ));
    if (missingPreview) {
      result.hint = `${result.hint}可用 builtin-pdf_page_image 核对第 ${missingPreview.pageIndex + 1} 页，resource_id=${file.resourceId}，page_index=${missingPreview.pageIndex}。`;
    }
  }
  if (metadata !== null && includeMetadata) {
    result.metadata = trustCheck.untrusted ? sanitizeUntrustedMetadata(metadata) : metadata;
  }
  if (metadataError !== null) result.metadata_error = `Failed to retrieve metadata for '${resolved.readId}': ${metadataError}. The content is still available.`;
  else if (metadata === null && includeMetadata) result.metadata_error = 'Metadata not found for this resource. The content is still available.';
  const conn = toolVfsDatabase(ctx).getConnSafe();
  const placement = inspectReadEntityWithConn(conn, resolved.resourceType, resolved.readId);
  if (placement.resourceId) {
    const evidence = resourceEvidence(conn, [placement.resourceId]).get(placement.resourceId);
    if (evidence) result.evidence = { ...evidence, payloadHash: '0'.repeat(64) }; // reserve serialized space
  }
  fitResourceReadResult(result, page.offset, utf8ByteLength(logical));
  if (result.truncated === true) {
    const next = uint(result.next_offset) ?? page.next_offset, returned = uint(result.returned_bytes) ?? 0;
    const hint = pages !== null ? `请缩小 page_start/page_end 范围，或用 offset=${next} 继续读取（共 ${pages} 页）。` : `请用 offset=${next} 继续读取剩余内容。`;
    result.truncationNotice = `内容过长已分页：逻辑内容 ${count} 字符，本次返回 ${returned} 字节。${hint}`;
  }
  bindPayload(result);
  return result;
}
