/** ref_handlers.rs: command validation and context resolution. */
import type { Context } from '@deepseek-ai/cordis';
import { rustTrim, utf8ByteLength } from '../../../platform/util/portable.ts';
import { CommandError } from '../../../kernel/api.ts';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { contextWithConn, VfsError } from '../../vfs/portable.ts';
import { distinctOcrPages, mixedPdfPages, storedPdfPageCount, type VfsFile, type VfsReposService } from '../../vfs-repos/api.ts';
import { extractMindmapText, readPdfText } from '../../vfs-index/api.ts';
import { documentTextFormat, isZipLikeExtension, type DocsService } from '../../media/api.ts';
import type { GetResourceRefsInput, ResolvedResource, VfsContextRefData, VfsResourceRef,
  VfsResourceRef__De } from '../../../../contracts/ipc/generated/L13-vfs-api.ts';
import type { QbankRefReader } from './ref-needs.ts';
import type { NativeImage } from '../../../platform/native/image/api.ts';
import type { NativePdfium } from '../../../platform/native/pdfium/api.ts';
import { prepareChatImage } from '../../../platform/native/image/chat-payload.ts';
import { fromBase64, toBase64 } from '../../../platform/crypto/encoding.ts';
import * as repo from '../repository/refs.ts';

export interface RefDeps {
  conn(): SqlExecutor;
  blobsDir(): string;
  /** `ctx.files.readBytes`：PDF/题目插图 blob 读取（移动端同一套异步接口）。 */
  readBytes(path: string): Promise<Uint8Array>;
  repos: VfsReposService;
  docs?: Pick<DocsService, 'extractTextFromBase64'>;
  pdfium?: Pick<NativePdfium, 'open'>;
  qbank?: QbankRefReader;
  image?: NativeImage;
  log: Context['logger'];
}

function fail(error: unknown): never {
  if (error instanceof CommandError) throw error;
  throw new CommandError(error instanceof VfsError ? error.toString()
    : error instanceof Error ? error.message : String(error));
}

export function getResourceRefs(deps: RefDeps, params: GetResourceRefsInput): VfsContextRefData {
  deps.log.info('[VFS::RefHandlers] vfs_get_resource_refs: source_ids=%s, include_folder_contents=%s, max_items=%d', params.sourceIds, params.includeFolderContents ?? false, params.maxItems ?? 50);
  try {
    const conn = deps.conn();
    const max = Math.min(params.maxItems ?? 50, 50);
    const result: VfsContextRefData = { refs: [], truncated: false, totalCount: 0 };
    for (const id of params.sourceIds) {
      if (result.refs.length >= max) { result.truncated = true; break; }
      if (id.startsWith('fld_') && (params.includeFolderContents ?? false)) {
        let count = 0;
        try { count = repo.getFolderRefCount(conn, deps.repos.folders, id); }
        catch { count = 0; } // Rust unwrap_or(0), without a warning.
        result.totalCount += count;
        if (count > max - result.refs.length) result.truncated = true;
        try { result.refs.push(...repo.getFolderRefs(conn, deps.repos.folders, id, max - result.refs.length)); }
        catch (error) { deps.log.warn('[VFS::RefHandlers] Failed to get folder refs for %s: %s', id, String(error)); }
      } else {
        try {
          const ref = repo.getResourceRef(conn, id, deps.repos.idAlias);
          if (ref !== null) { result.refs.push({ ...ref, sourceId: id }); result.totalCount++; }
        } catch (error) { deps.log.warn('[VFS::RefHandlers] Failed to get resource ref for %s: %s', id, String(error)); }
      }
    }
    if (result.totalCount > max) result.truncated = true;
    deps.log.info('[VFS::RefHandlers] Got %d refs (total_count=%d, truncated=%s)', result.refs.length, result.totalCount, result.truncated);
    return result;
  } catch (error) { return fail(error); }
}

export function getResourceRefCount(deps: RefDeps, id: string): number {
  deps.log.info('[VFS::RefHandlers] vfs_get_resource_ref_count: source_id=%s', id);
  try {
    const conn = deps.conn();
    try {
      const count = repo.getResourceRefCount(conn, id, deps.repos.idAlias);
      deps.log.info('[VFS::RefHandlers] Resource %s has %d refs', id, count);
      return count;
    }
    catch (error) {
      // Rust known-source queries use unwrap_or(0); unknown-source errors propagate.
      if (repo.getSourceIdType(id) === null) throw error;
      deps.log.info('[VFS::RefHandlers] Resource %s has %d refs', id, 0);
      return 0;
    }
  } catch (error) { return fail(error); }
}

/** Rust counts UTF-8 bytes when selecting the longer extracted text. */
export async function extractFileText(deps: RefDeps, id: string, name: string, base64: string | null): Promise<string | null> {
  return extractFileTextWithConn(deps, deps.conn(), id, name, base64);
}

/**
 * ref_handlers.rs:340-412 `extract_file_text_with_strategy(conn, source_id, file_name, base64_content)`
 * on a caller-supplied connection (published as `vfsRefText`).
 */
export async function extractFileTextWithConn(
  deps: Pick<RefDeps, 'docs' | 'log' | 'pdfium'>,
  conn: SqlExecutor,
  sourceId: string,
  fileName: string,
  base64Content: string | null,
): Promise<string | null> {
  // General document extraction picks the richer representation. Explicit PDF
  // injection reads native text and OCR separately so each requested part appears once.
  const ocrText = repo.getOcrPagesText(conn, sourceId, deps.log);
  const result = await extractFileTextDetails(deps, sourceId, fileName, repo.getExtractedText(conn, sourceId), () => base64Content);
  return repo.selectExtractedText(ocrText, result.text, deps.log, sourceId);
}

type FileReferenceKind = 'archive' | 'unverified-archive' | 'zip-document' | 'pdf' | 'pdf-hint' | null;

async function extractFileTextDetails(
  deps: Pick<RefDeps, 'docs' | 'log' | 'pdfium'>,
  sourceId: string,
  fileName: string,
  parsedText: string | null,
  loadBase64: () => string | null | Promise<string | null>,
  kind: FileReferenceKind = fileName.toLowerCase().endsWith('.pdf') ? 'pdf' : null,
): Promise<{ text: string | null; pageCount?: number }> {
  const TEXT_THRESHOLD = 1000;
  let pageCount: number | undefined;
  if (parsedText === null || utf8ByteLength(parsedText) < TEXT_THRESHOLD) {
    const base64Content = await loadBase64();
    if (base64Content) {
      deps.log.debug('[TextExtract] Trying DocumentParser for source_id=%s, base64_len=%d', sourceId, utf8ByteLength(base64Content));
      // Older imports may have lost the original name. Check the Base64
      // prefix for %PDF- only when the bytes were already needed for text.
      const isPdf = kind === 'pdf' || (kind === 'pdf-hint' && /^JVBERi[0-3]/.test(base64Content));
      const docs = deps.docs;
      if (docs === undefined && !isPdf) throw new Error('docs@1 未发布 extractTextFromBase64');
      let text: string | null = null;
      // PDF mode can survive a rename. Never pass its bytes to a text decoder.
      const parserName = isPdf && !fileName.toLowerCase().endsWith('.pdf') ? 'document.pdf' : fileName;
      try { text = await docs?.extractTextFromBase64(parserName, base64Content) ?? null; }
      catch { text = null; } // Rust `if let Ok(text)`: parser errors are dropped without warn/error.
      if (isPdf && (text === null || rustTrim(text) === '')) {
        try {
          const parsed = await readPdfText(fromBase64(base64Content), deps.pdfium, deps.log);
          text = parsed.text;
          pageCount = parsed.pageCount;
        } catch (error) {
          deps.log.warn('[TextExtract] Failed to recover PDF text for %s: %s', sourceId, String(error));
        }
      }
      if (text !== null && rustTrim(text) !== '' && utf8ByteLength(text) > utf8ByteLength(parsedText ?? '')) {
        deps.log.debug('[TextExtract] DocumentParser result: %d chars', utf8ByteLength(text));
        parsedText = text;
      }
    }
  }
  return { text: parsedText, pageCount };
}

async function readPdfReferenceBase64(
  deps: RefDeps, conn: SqlExecutor, id: string, file: VfsFile | null, type: VfsResourceRef['type'],
): Promise<string | null> {
  const blobsDir = deps.blobsDir();
  try {
    if (file?.blobHash !== undefined) {
      const path = deps.repos.blobs.getBlobPath(conn, blobsDir, file.blobHash);
      if (path !== null) return toBase64(await deps.readBytes(path));
    }
    return repo.getRawResourceContent(conn, blobsDir, deps.repos.files, id, type, deps.log);
  } catch (error) {
    deps.log.warn('[TextExtract] Failed to read PDF reference %s: %s', id, String(error));
    return null;
  }
}

function enumValue<T extends string>(value: T | object): T {
  return (typeof value === 'string' ? value : Object.keys(value)[0]) as T;
}

function normalizeRef(ref: VfsResourceRef__De): VfsResourceRef {
  return { ...ref, type: enumValue<VfsResourceRef['type']>(ref.type), injectModes: ref.injectModes == null ? ref.injectModes : {
    image: ref.injectModes.image?.map(mode => enumValue<'image' | 'ocr'>(mode)),
    pdf: ref.injectModes.pdf?.map(mode => enumValue<'image' | 'ocr' | 'text'>(mode)),
  } };
}

function missing(ref: VfsResourceRef): ResolvedResource {
  return { sourceId: ref.sourceId, resourceHash: ref.resourceHash, type: ref.type,
    name: ref.name, path: '', found: false };
}

function sourceIdForRef(deps: RefDeps, conn: SqlExecutor, ref: VfsResourceRef): string | null {
  // Only an alias may choose a different live owner of the same resource.
  if (repo.getSourceIdType(ref.sourceId) !== null) return ref.sourceId;
  const explicit = ref.sourceId.startsWith('res_');
  if (explicit && ref.resourceId && ref.resourceId !== ref.sourceId) return null;
  const resourceId = explicit ? ref.sourceId : ref.resourceId;
  return resourceId ? repo.resolveSourceIdByResourceId(conn, resourceId, ref.type, deps.repos.idAlias) : null;
}

type RefContent = Pick<ResolvedResource, 'content' | 'multimodalBlocks' | 'warning'>;
// Finish synchronously once the entire batch has completed its async reads.
type FinishMedia = (current: VfsResourceRef) => RefContent | null;

function readText(deps: RefDeps, conn: SqlExecutor, ref: VfsResourceRef, id: string): RefContent | null {
  const raw = repo.getRawResourceContent(conn, deps.blobsDir(), deps.repos.files, id, ref.type, deps.log);
  if (typeof raw !== 'string') return null;
  return { content: ref.type === 'mindmap' ? extractMindmapText(raw) || raw : raw };
}

async function prepareExam(deps: RefDeps, conn: SqlExecutor, id: string): Promise<FinishMedia | null> {
  // A sheet can stay live while a question, material or page changes. Compare
  // the actual persisted input, including the transition from scan to questions.
  const readPersisted = () => {
    const document = contextWithConn(conn, id);
    const content = document === null
      ? repo.getRawResourceContent(conn, deps.blobsDir(), deps.repos.files, id, 'exam', deps.log)
      : JSON.stringify(document);
    return { document, content };
  };
  const snapshot = readPersisted();
  const document = deps.qbank ? deps.qbank.contextForRefs(id) : snapshot.document;
  if (document === null && snapshot.document !== null) return null;
  const content = deps.qbank && document !== null ? JSON.stringify(document) : snapshot.content;
  if (typeof content !== 'string') return null;
  const blocks = await repo.getExamMultimodalBlocks(conn, deps.blobsDir(), deps.repos.blobs, id, document, deps.log, deps.readBytes);
  return () => readPersisted().content === snapshot.content
    ? { content, ...(blocks === null ? {} : { multimodalBlocks: blocks }) }
    : null;
}

// The manifest embeds unescaped names. Only a matching import format can
// justify parsing its container as a document after a display rename.
function fileReferenceKind(conn: SqlExecutor, file: VfsFile, mime: string | undefined): FileReferenceKind {
  const manifest = /^(?:\[#archive-manifest\](?:\r?\n|$)|\[压缩包清单\])/.test(file.extractedText ?? '');
  const pdf = file.fileName.toLowerCase().endsWith('.pdf');
  // An archive can lack a listing when the provider supplied the wrong MIME.
  // A display rename must never turn its bytes into PDF or plain text.
  const original = repo.getFileImportExtension(conn, file);
  if (original === 'zip' && !file.previewJson) return 'archive';
  // Older imports have no original suffix. Prefer the visible ZIP name
  // over a MIME hint alone, while keeping existing PDF page evidence.
  if (!manifest && original === null && !file.previewJson && !file.pageCount
    && file.fileName.trimEnd().toLowerCase().endsWith('.zip')) return 'archive';
  if (!manifest && pdf) return 'pdf';
  // An upload can retain the caller's PDF MIME even after a failed preview.
  // Keep the requested PDF modes separate from the choice of byte parser.
  const pdfHint = pdf || mime === 'application/pdf';
  if (pdfHint && (file.previewJson || (manifest && file.pageCount))) return 'pdf';
  const format = manifest && isZipLikeExtension(file.fileName) ? documentTextFormat(file.fileName) : null;
  if (format || pdfHint) {
    if (pdfHint && original === 'pdf') return 'pdf';
    if (format && format === original) return 'zip-document';
    if (format && original === null) return 'unverified-archive';
    if (!manifest) return 'pdf-hint';
  }
  return manifest ? 'archive' : null;
}

async function prepareFile(
  deps: RefDeps, conn: SqlExecutor, ref: VfsResourceRef, source: VfsResourceRef,
): Promise<FinishMedia | null> {
  const { sourceId: id, name: title } = source;
  const file = deps.repos.files.getFile(conn, id);
  if (file === null) return null;
  const mime = file.mimeType?.split(';', 1)[0]?.trim().toLowerCase();
  const kind = fileReferenceKind(conn, file, mime);
  const manifest = kind === 'archive' || kind === 'unverified-archive' || kind === 'zip-document';
  const imageModes = !manifest && (ref.type === 'image' || (ref.type === 'file' && source.type === 'image'))
    ? repo.resolveImageInjectModes(ref.injectModes?.image, true) : null;
  // Honor explicit PDF selections on legacy records with no preview.
  const pdfModes = !imageModes && (kind === 'pdf'
    || (kind === 'pdf-hint' && (file.mimeType === 'application/pdf' || ref.injectModes?.pdf != null)))
    ? repo.resolvePdfInjectModes(ref.injectModes?.pdf, true) : null;
  let readScanOcr = false;
  let recoveredPageCount = 0;
  let imageOcr: string | null | undefined;
  deps.log.info('[PDF_DEBUG] processing content by type: source_id=%s, resource_type=%s, inject_modes=%s', ref.sourceId, ref.type, ref.injectModes ?? null);
  let content: string | null = null;
  let warning: string | undefined;
  let blocks: ResolvedResource['multimodalBlocks'];
  if (imageModes) {
    deps.log.info('[OCR_DIAG] Image branch entered: source_id=%s, inject_modes=%s, image_modes=%s', ref.sourceId, ref.injectModes ?? null, ref.injectModes?.image ?? null);
    const modes = imageModes;
    deps.log.info('[OCR_DIAG] Image: resolved modes: include_image=%s, include_ocr=%s', modes.includeImage, modes.includeOcr);
    deps.log.info('[OCR_DIAG] Image type: include_image=%s, include_ocr=%s, source_id=%s', modes.includeImage, modes.includeOcr, ref.sourceId);
    const parts: string[] = [];
    if (modes.includeImage) {
      const image = deps.image;
      try {
        const candidates = repo.getImageResourceContent(conn, deps.blobsDir(), deps.repos.files,
          deps.repos.blobs, id, deps.log, deps.readBytes, image !== undefined);
        for await (const candidate of candidates) {
          const inline = /^data:image\/[^;]+;base64,/i.exec(candidate);
          const bytes = fromBase64(candidate.slice(inline?.[0].length ?? 0).replace(/\s/g, ''));
          const payload = await prepareChatImage(bytes, image);
          if (payload === null) continue;
          const base64 = toBase64(payload.bytes);
          blocks = [{ type: 'image' as const, mediaType: payload.mimeType, base64 }];
          parts.push(id.startsWith('file_') || payload.bytes !== bytes || inline
            ? `data:${payload.mimeType};base64,${base64}` : base64);
          break;
        }
      } catch (error) {
        deps.log.warn('Failed to prepare chat image %s: %s', id, String(error));
      }
    }
    if (modes.includeOcr) {
      imageOcr = repo.getImageOcrText(conn, id, deps.log);
      if (imageOcr !== null) {
        deps.log.info('[PDF_DEBUG] Image type: adding OCR text, len=%d', utf8ByteLength(imageOcr));
        parts.push(`<image_ocr name="${repo.escapeXmlAttr(title)}">${repo.escapeXmlContent(imageOcr)}</image_ocr>`);
      } else deps.log.info('[PDF_DEBUG] Image type: no OCR text available');
    }
    content = parts.length ? parts.join('\n\n') : !modes.includeImage && modes.includeOcr ? `[图片无 OCR 文本: ${title}]` : null;
  } else if (manifest || ref.type === 'file' || ref.type === 'textbook') {
    if (pdfModes) {
      const modes = pdfModes;
      deps.log.info('[PDF_DEBUG] PDF file: include_text=%s, include_ocr=%s', modes.includeText, modes.includeOcr);
      const parts: string[] = [];
      const automatic = ref.injectModes?.pdf == null;
      readScanOcr = automatic && !file.extractedText?.trim();
      const pages = (modes.includeOcr || readScanOcr) && file.ocrPagesJson
        ? repo.parseOcrPagesJson(file.ocrPagesJson, deps.log) : [];
      const count = storedPdfPageCount(file.pageCount, file.previewJson);
      const hasScanText = readScanOcr && (count
        ? pages.length >= count && pages.slice(0, count).every(Boolean) : pages.some(Boolean));
      if (modes.includeText && !hasScanText) {
        const { text, pageCount } = await extractFileTextDetails(deps, id, title, repo.getExtractedText(conn, id),
          () => readPdfReferenceBase64(deps, conn, id, file, ref.type), kind);
        recoveredPageCount = pageCount ?? 0;
        if (text) {
          deps.log.info('[PDF_DEBUG] PDF: adding extracted text, len=%d', utf8ByteLength(text));
          // Mix only page-aligned sources. An explicit text request must never
          // pick up OCR, even when a page has no native text.
          const native = automatic ? mixedPdfPages(text, Math.max(count ?? 0, recoveredPageCount)) : undefined;
          if (native) {
            const ocr = !readScanOcr && file.ocrPagesJson
              ? repo.parseOcrPagesJson(file.ocrPagesJson, deps.log) : pages;
            readScanOcr = true;
            parts.push(native.map((page, index) => page.trim() ? page : ocr[index] ?? page).join('\f'));
          } else parts.push(text);
        }
      }
      if (modes.includeOcr || (readScanOcr && !parts.length)) {
        const total = Math.max(count ?? 0, recoveredPageCount);
        const distinct = distinctOcrPages(pages, parts[0], total);
        const wrap = (ocr: string) => `<pdf_ocr name="${repo.escapeXmlAttr(title)}">${repo.escapeXmlContent(ocr)}</pdf_ocr>`;
        // Preserve page delimiters even when the cover is entirely scanned.
        const native = parts[0]?.includes('\f') ? parts[0].split('\f') : null;
        if (native && (!total || total === native.length) && distinct.length <= native.length) {
          parts[0] = native.map((text, index) => {
            const page = distinct[index];
            if (!page) return text;
            const ocr = repo.joinOcrPagesText([page], '第', '页', index);
            return ocr ? wrap(ocr) + (text ? '\n\n' + text : '') : text;
          }).join('\f');
        } else {
          const ocr = repo.joinOcrPagesText(distinct);
          if (ocr !== null) parts.unshift(wrap(ocr));
        }
      }
      if (modes.includeImage) {
        blocks = await repo.getFileMultimodalBlocks(conn, deps.blobsDir(), deps.repos.blobs, id, deps.log, deps.readBytes,
          { sourceId: ref.sourceId, includeOcr: modes.includeOcr });
        deps.log.info('[PDF_DEBUG] multimodal_blocks for PDF: source_id=%s, blocks_count=%d', ref.sourceId, blocks?.length ?? 0);
      } else deps.log.info('[PDF_DEBUG] multimodal_blocks skipped for PDF (inject_modes.pdf does not include Image): source_id=%s', ref.sourceId);
      if (parts.length) content = parts.join('\n\n');
    } else {
      deps.log.info('[PDF_DEBUG] File/Textbook (non-PDF): calling extract_file_text_with_strategy');
      const ext = rustTrim(title.split('.').at(-1) ?? '').toLowerCase();
      const zipMime = mime === 'application/zip' || mime === 'application/x-zip-compressed';
      const archive = manifest ? kind !== 'zip-document' || !deps.docs
        : ext === 'zip' || (zipMime && documentTextFormat(title) === null);
      const cached = file.extractedText && rustTrim(file.extractedText) ? file.extractedText : null;
      let parsed = cached;
      if (!archive) {
        // Even a short chapter takes precedence over the container listing.
        const result = await extractFileTextDetails(deps, id, title, manifest ? null : cached,
          () => repo.getRawResourceContent(conn, deps.blobsDir(), deps.repos.files, id, ref.type, deps.log), kind);
        parsed = result.text ?? cached;
      }
      const ocr = file.ocrPagesJson ? repo.joinOcrPagesText(repo.parseOcrPagesJson(file.ocrPagesJson, deps.log)) : null;
      content = repo.selectExtractedText(ocr, parsed, deps.log, id);
      if (kind === 'unverified-archive' && content === cached) {
        warning = `无法确认「${title}」的原始格式，仅提供压缩包清单，文档正文未能送入对话`;
      }
      if (content) deps.log.info('[PDF_DEBUG] extract_file_text_with_strategy returned %d chars', utf8ByteLength(content));
      if (!content) {
        deps.log.warn('[PDF_DEBUG] No text available for source_id=%s, returning filename hint', ref.sourceId);
        if (['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac', 'wma', 'opus'].includes(ext)) {
          content = `[音频文件: ${title}（resourceId: ${ref.sourceId}）。该音频尚未转写，内容不可直接读取。若需要其中的语音内容，可调用 media_transcribe 工具（传入该 resourceId）转写为带 [mm:ss] 时间戳的文本；Opus/WMA 编码需先转为 MP3/M4A]`;
          warning = `「${title}」是音频文件且尚未转写，模型可通过 media_transcribe 工具转写`;
        } else if (['mp4', 'webm', 'mov', 'avi', 'mkv', 'm4v', 'wmv', 'flv'].includes(ext)) {
          content = `[视频文件: ${title}（resourceId: ${ref.sourceId}）。该视频尚未转写，画面内容不可读取。若需要其中的语音内容，可调用 media_transcribe 工具（传入该 resourceId）提取音轨并转写为带 [mm:ss] 时间戳的文本]`;
          warning = `「${title}」是视频文件且尚未转写，模型可通过 media_transcribe 工具转写音轨`;
        } else {
          content = `[文档: ${title}]`;
          warning = `「${title}」文本提取失败，该文档内容未能送入对话`;
        }
      }
    }
  }
  return current => {
    if (id !== current.sourceId || source.resourceHash !== current.resourceHash
      || source.type !== current.type || title !== current.name) return null;
    const latest = deps.repos.files.getFile(conn, id);
    if (latest === null || file.resourceId !== latest.resourceId || file.sha256 !== latest.sha256
      || file.blobHash !== latest.blobHash || file.mimeType !== latest.mimeType
      || file.originalPath !== latest.originalPath) return null;
    // Only recheck derivatives this mode reads. A preview finishing in the
    // background must not invalidate a text-only request.
    if (imageModes) {
      if ((imageModes.includeImage && file.compressedBlobHash !== latest.compressedBlobHash)
        || (imageOcr !== undefined && imageOcr !== repo.getImageOcrText(conn, id, deps.log))) return null;
    } else {
      if ((!pdfModes || pdfModes.includeText) && file.extractedText !== latest.extractedText) return null;
      if ((!pdfModes || pdfModes.includeImage || pdfModes.includeOcr || readScanOcr) && file.ocrPagesJson !== latest.ocrPagesJson) return null;
      if (pdfModes?.includeImage && file.previewJson !== latest.previewJson) return null;
    }
    if (pdfModes && content === null) {
      const hasImage = blocks?.some(block => block.type === 'image');
      const pageCount = Math.max(storedPdfPageCount(latest.pageCount, latest.previewJson) ?? 0, recoveredPageCount);
      const pageHint = !hasImage && pageCount > 0 ? `，共 ${pageCount} 页` : '';
      content = `[文档: ${title}${pageHint}]`;
      if (!hasImage && (!pdfModes.includeImage || latest.processingStatus === 'completed_with_issues')) {
        warning = `「${title}」文本提取失败，该文档内容未能送入对话`;
      }
    }
    return { ...(content === null ? {} : { content }), ...(warning === undefined ? {} : { warning }),
      ...(blocks == null ? {} : { multimodalBlocks: blocks }) };
  };
}

export async function resolveResourceRefs(deps: RefDeps, refs: VfsResourceRef__De[]): Promise<ResolvedResource[]> {
  deps.log.info('[VFS::RefHandlers] vfs_resolve_resource_refs: %d refs', refs.length);
  refs.forEach((ref, index) => deps.log.info('[OCR_DIAG] ref[%d]: source_id=%s, type=%s, name=%s, inject_modes=%s', index, ref.sourceId, ref.type, ref.name, ref.injectModes ?? null));
  if (refs.length > 50) throw new CommandError(`Too many refs to resolve: ${refs.length} (max: 50)`);
  let conn: SqlExecutor;
  try { conn = deps.conn(); } catch (error) { return fail(error); }
  const resolved: ResolvedResource[] = [];
  const pending: { index: number; ref: VfsResourceRef; id: string; finish?: FinishMedia }[] = [];
  for (const input of refs) {
    const ref = normalizeRef(input);
    const index = resolved.length;
    resolved.push(missing(ref));
    try {
      if (ref.type === 'retrieval') {
        // The excerpt is the entire payload, even when the source is live.
        const snippet = rustTrim(ref.snippet ?? '');
        if (snippet) resolved[index] = { ...missing(ref), found: true, content: snippet,
          ...(repo.getSourceIdType(ref.sourceId) ? {} : { warning: 'retrieval snippet fallback' }) };
        continue;
      }
      const id = sourceIdForRef(deps, conn, ref);
      if (id === null) continue;
      const info = repo.getSourceIdType(id);
      if (info === null || (info.type !== ref.type && !(info.table === 'files'
        && (ref.type === 'image' || ref.type === 'file' || ref.type === 'textbook')))) continue;
      if (info.table === 'files' || info.table === 'exam_sheets') {
        const source = repo.getResourceRef(conn, id, deps.repos.idAlias);
        if (source === null) continue;
        const finish = info.table === 'files' ? await prepareFile(deps, conn, ref, source) : await prepareExam(deps, conn, id);
        if (finish !== null) pending.push({ index, ref, id, finish });
      } else {
        pending.push({ index, ref, id });
      }
    } catch (error) {
      deps.log.warn('[VFS::RefHandlers] Failed to resolve ref %s: %s', ref.sourceId, String(error));
    }
  }

  // No awaits from here to return. Read text (including all essay rounds),
  // titles and paths only now, after the last potentially slow media read.
  for (const { index, ref, id, finish } of pending) {
    try {
      if (ref.sourceId !== id && sourceIdForRef(deps, conn, ref) !== id) continue;
      const source = repo.getResourceRef(conn, id, deps.repos.idAlias);
      if (source === null) continue;
      const value = finish ? finish(source) : readText(deps, conn, ref, id);
      if (value === null) continue;
      resolved[index] = { ...missing(ref), found: true, name: source.name,
        path: repo.getResourcePath(conn, source.sourceId, ref.type), ...value };
    } catch (error) {
      deps.log.warn('[VFS::RefHandlers] Failed to finish ref %s: %s', id, String(error));
    }
  }
  deps.log.info('[VFS::RefHandlers] Resolved %d refs, %d found', resolved.length, resolved.filter(r => r.found).length);
  return resolved;
}

export type { GetResourceRefsInput, VfsResourceRef__De };
