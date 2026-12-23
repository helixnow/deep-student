/**
 * Chat V2 - 上下文类型定义 - 文件附件 (File)
 *
 * 通用文件附件类型，内容以文本形式注入
 * ★ 支持 PDF 多模态注入模式选择（图片/OCR/文本）
 *
 * 优先级: 30
 * XML 标签: <attachment>
 * 关联工具: 无
 */

import type { ContextTypeDefinition, Resource, ContentBlock, FormatOptions } from '../types';
import { createXmlTextBlock, createTextBlock, createImageBlock } from '../types';
import { t } from '@/utils/i18n';
import type { MultimodalContentBlock } from '../vfsRefTypes';

/**
 * 文件元数据类型
 */
export interface FileMetadata {
  /** 文件名 */
  name?: string;
  /** MIME 类型 */
  mimeType?: string;
  /** 文件大小（字节） */
  size?: number;
  /** 文件扩展名 */
  extension?: string;
}

/**
 * 格式化文件大小为可读字符串
 */
function formatFileSize(bytes?: number): string {
  if (!bytes) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let size = bytes;
  let unitIndex = 0;
  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex++;
  }
  return `${size.toFixed(1)} ${units[unitIndex]}`;
}

/**
 * 将多模态内容块转换为 ContentBlock
 */
function convertMultimodalBlock(block: MultimodalContentBlock): ContentBlock {
  if (block.type === 'image') {
    // MultimodalContentBlock (vfsRefTypes) uses a flat shape: { mediaType, base64 }.
    if (block.mediaType && block.base64) {
      // ★ 2026-09 哨兵（PDF bytes as image）：image 块的字节若以 %PDF 开头，说明后端
      // canonical 链路把文件本体当页图返回。降级为文本块，避免整条请求 500。
      const sample = block.base64.slice(0, 32).replace(/\s+/g, '');
      if (block.mediaType.startsWith('image/') && sample.startsWith('JVBERi')) {
        console.error(
          '[FileDef] image block carries PDF bytes (base64 %PDF header) — degrading to text block:',
          { mediaType: block.mediaType, base64Prefix: block.base64.slice(0, 20) },
        );
        return createTextBlock(block.text || '');
      }
      return createImageBlock(block.mediaType, block.base64);
    }
    // Fallback: avoid crashing the prompt builder on malformed blocks.
    return createTextBlock(block.text || '');
  }
  return createTextBlock(block.text || '');
}

/**
 * 检查文件是否为 PDF
 */
function isPdfFile(name: string, mimeType?: string): boolean {
  return mimeType === 'application/pdf' || name.toLowerCase().endsWith('.pdf');
}

const MEDIA_EXTENSION_RE = /\.(mp3|m4a|aac|wav|flac|ogg|oga|opus|mp4|m4v|mov|mkv|webm|avi)$/i;

/**
 * 检查文件是否为音视频（媒体学习：转写段带时间戳，引用格式 `[媒体@id:mm:ss]`）
 */
export function isMediaFile(name: string, mimeType?: string): boolean {
  return /^(audio|video)\//.test(mimeType ?? '') || MEDIA_EXTENSION_RE.test(name);
}

/** 音视频引用说明：时间点引用 + 按时间读转写（文案保持极短，随附件注入） */
function createMediaMetaBlock(name: string, sourceId: string): ContentBlock {
  return createXmlTextBlock(
    'media_meta',
    `引用该音视频的内容请写 [媒体@${sourceId}:mm:ss]（≥1小时用 h:mm:ss）；按时间读转写用 resource_read 的 time_start/time_end（秒）。`,
    { name, source_id: sourceId }
  );
}

function escapeXmlContent(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * ★ 截断显式提示（注入文本头部）：告知模型内容不完整、建议改用检索工具，
 * 避免模型把前 100KB 当成完整文件作答。
 */
function buildTruncationNotice(name: string, size?: number): string {
  const sizeHint = size ? ` (original size: ${formatFileSize(size)})` : '';
  return `<truncation_notice name="${escapeXmlAttr(name)}">[NOTICE: The content of file "${name}" below is truncated to the first 100KB${sizeHint}. Do NOT assume it is complete; use retrieval/search tools to access the full content when needed.]</truncation_notice>`;
}

function buildPdfRefTag(sourceId: string, pageNumber: number): string {
  return `[PDF@${sourceId}:${pageNumber}]`;
}

function buildPdfPageLabel(name: string, sourceId: string, pageNumber: number): string {
  return `${buildPdfRefTag(sourceId, pageNumber)} ${name} 第${pageNumber}页`;
}

function createPdfMetaBlock(name: string, sourceId: string, totalPages?: number): ContentBlock {
  const attrs: Record<string, string | undefined> = { name, source_id: sourceId };
  if (typeof totalPages === 'number' && totalPages > 0) {
    attrs.total_pages = String(totalPages);
  }
  const example = buildPdfRefTag(sourceId, 1);
  return createXmlTextBlock(
    'pdf_meta',
    `引用该 PDF 请使用格式：${example}（示例：${example}）。输出时必须包含页码。`,
    attrs
  );
}

function createPdfPageLabelBlock(name: string, sourceId: string, pageNumber: number): ContentBlock {
  return createXmlTextBlock(
    'pdf_page',
    buildPdfPageLabel(name, sourceId, pageNumber),
    { name, source_id: sourceId, page: String(pageNumber) }
  );
}

function formatPdfPageText(
  name: string,
  sourceId: string,
  pageNumber: number,
  text: string,
  escapeText: boolean
): string {
  const content = escapeText ? escapeXmlContent(text.trim()) : text.trim();
  const label = escapeXmlContent(buildPdfPageLabel(name, sourceId, pageNumber));
  return `<pdf_page name="${escapeXmlAttr(name)}" source_id="${escapeXmlAttr(sourceId)}" page="${pageNumber}">${label}\n${content}</pdf_page>`;
}

export function formatPdfTextWithPageMarkers(name: string, sourceId: string, text: string): string {
  // Physical page boundaries take priority over header-like text in a document.
  const ocrPages = text.includes('\f') ? null : splitPdfTextByOcrHeaders(text);
  if (ocrPages && ocrPages.length > 0) {
    return ocrPages
      .map(page => formatPdfPageText(name, sourceId, page.pageNumber, page.text, true))
      .join('\n\n');
  }
  const parts = text
    .split('\u000C')
    .map((part, idx) => ({ pageNumber: idx + 1, text: part.trim() }))
    .filter(page => page.text.length > 0);
  const pages = parts.length > 0 ? parts : [{ pageNumber: 1, text: text.trim() }];
  return pages
    .map(page => formatPdfPageText(name, sourceId, page.pageNumber, page.text, true))
    .join('\n\n');
}

function splitPdfTextByOcrHeaders(
  text: string
): Array<{ pageNumber: number; text: string }> | null {
  const regex = /^---[ \t]*第[ \t]*(\d+)[ \t]*页[ \t]*---[ \t]*$/gm;
  let match: RegExpExecArray | null;
  const pages: Array<{ pageNumber: number; text: string }> = [];
  let lastContentStart = 0;

  while ((match = regex.exec(text)) !== null) {
    if (!pages.length && text.slice(0, match.index).trim()) return null;
    const pageNumber = Number(match[1]);
    if (!Number.isFinite(pageNumber) || pageNumber <= 0) {
      continue;
    }
    if (pages.length > 0) {
      pages[pages.length - 1].text = text.slice(lastContentStart, match.index).trim();
    }
    pages.push({ pageNumber, text: '' });
    lastContentStart = match.index + match[0].length;
  }

  if (pages.length === 0) return null;

  pages[pages.length - 1].text = text.slice(lastContentStart).trim();
  return pages.filter(page => page.text.length > 0);
}

function parseOcrPageBlock(text: string): { pageNumber: number; text: string } | null {
  const match = text.match(/<page\s+number="(\d+)"\s*>([\s\S]*?)<\/page>/i);
  if (!match) return null;
  const pageNumber = Number(match[1]);
  if (!Number.isFinite(pageNumber) || pageNumber <= 0) return null;
  return { pageNumber, text: match[2] ?? '' };
}

function stripPdfOcrBlocks(text: string): string {
  // Form feeds at either end are physical page boundaries.
  const native = text.replace(/<pdf_ocr[^>]*>[\s\S]*?<\/pdf_ocr>/gi, '');
  return native.trim() ? native : '';
}

function shouldWrapPdfText(text: string): boolean {
  return !/<pdf_(page|ocr|meta)\b/i.test(text);
}

function extractPdfOcrFromContent(content?: string): string | null {
  if (!content) return null;
  const matches = Array.from(content.matchAll(/<pdf_ocr[^>]*>([\s\S]*?)<\/pdf_ocr>/gi))
    .map(match => (match[1] ?? '').trim())
    .filter(Boolean);
  if (matches.length === 0) return null;
  return matches.join('\n\n');
}

/** The host already escapes OCR in <pdf_ocr>. Undo just that layer before formatting. */
function decodeOcrContent(text: string): string {
  return text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
}

/** Older references prefix the whole OCR block. Newer ones place it on its page. */
export function formatMixedPdfPages(
  name: string, sourceId: string, content: string, native = stripPdfOcrBlocks(content),
  displayNative = native,
): string | null {
  const ocr = extractPdfOcrFromContent(content);
  const scans = ocr ? splitPdfTextByOcrHeaders(ocr) : null;
  if (!scans?.length || !native) return null;
  const pages = native.split('\f');
  if (scans.some(page => page.pageNumber > pages.length)) return null;
  const entries = scans.map(({ pageNumber, text }) => ({
    pageNumber,
    text: createXmlTextBlock('pdf_ocr', formatPdfPageText(name, sourceId, pageNumber, decodeOcrContent(text), true),
      { name, source_id: sourceId }).text,
  }));
  // Truncate the native source before adding markup. OCR pages retain their original numbers.
  const displayPages = displayNative === native ? pages : displayNative.split('\f');
  displayPages.forEach((part, index) => {
    if (part.trim()) entries.push({
      pageNumber: index + 1, text: formatPdfPageText(name, sourceId, index + 1, part, true),
    });
  });
  return entries.sort((a, b) => a.pageNumber - b.pageNumber).map(entry => entry.text).join('\n\n');
}

/**
 * 文件附件类型定义
 */
export const fileDefinition: ContextTypeDefinition = {
  typeId: 'file',
  xmlTag: 'attachment',
  get label() { return t('contextDef.file.label', {}, 'chatV2'); },
  labelEn: 'Attachment',
  priority: 30,
  tools: [], // 文件无关联工具

  // System Prompt 中的标签格式说明
  systemPromptHint:
    '<attachment name="..." source_id="..." type="..." size="...">文件内容</attachment> - ' +
    '用户上传的文件附件，source_id 可作为 DOCX 工具的 resource_id 参数',

  formatToBlocks(resource: Resource, options?: FormatOptions): ContentBlock[] {
    const metadata = resource.metadata as FileMetadata | undefined;
    const injectModes = options?.injectModes;

    console.debug('[FileDef] formatToBlocks:', resource.id, { typeId: 'file', hasResolved: !!resource._resolvedResources?.length });

    // ★ VFS 引用模式：优先使用 _resolvedResources
    const resolved = resource._resolvedResources?.[0];
    if (resolved) {
      // 资源已删除
      if (!resolved.found) {
        return [createTextBlock(`<attachment name="${resolved.sourceId}">${t('contextDef.file.deleted', {}, 'chatV2')}</attachment>`)];
      }

      // 使用解析后的内容
      const resolvedMetadata = resolved.metadata as FileMetadata | undefined;
      const name = resolvedMetadata?.name || resolved.name || 'file';
      const mimeType = resolvedMetadata?.mimeType;
      const size = resolvedMetadata?.size;
      const sourceId = resolved.sourceId || resource.sourceId || resource.id;

      // ★ PDF 注入模式处理
      if (isPdfFile(name, mimeType)) {
        const pdfModes = injectModes?.pdf;
        
        // 注入模式是源内容契约，不随当前模型能力变化。
        // ★ P0 契约（2026-07）：ContextRef 创建时已显式写入 injectModes，
        // 此处缺省分支仅覆盖历史消息回放等遗留数据；缺省值与 UI 默认对齐
        // （DEFAULT_PDF_INJECT_MODES = ['text']），不再隐式双开 text+image，
        // 避免「UI 显示只发文本、实际带图」的契约分裂。
        const hasPdfModes = pdfModes && pdfModes.length > 0;
        const isMultimodal = options?.isMultimodal !== false;
        const includeImage = hasPdfModes ? pdfModes.includes('image') : false;
        const includeOcr = hasPdfModes ? pdfModes.includes('ocr') : false;
        const includeText = hasPdfModes ? pdfModes.includes('text') : true; // 默认包含文本
        
        console.debug('[FileDef] PDF:', sourceId, { isMultimodal, includeImage, includeOcr, includeText });
        
        const blocks: ContentBlock[] = [];
        
        // 0. PDF 元信息：用于引用格式与页码说明
        blocks.push(createPdfMetaBlock(name, sourceId));

        // 1. 图片模式：只转换 type === 'image' 的块（排除 OCR 文本块）
        if (includeImage && resolved.multimodalBlocks && resolved.multimodalBlocks.length > 0) {
          const multimodalBlocks = resolved.multimodalBlocks;
          const hasPdfPageLabels = multimodalBlocks.some(
            block => block.type === 'text' && block.text?.trim().startsWith('<pdf_page')
          );
          const imageOnlyBlocks = multimodalBlocks.filter(b => b.type === 'image');
          console.debug('[FileDef] PDF image blocks:', imageOnlyBlocks.length, '/', multimodalBlocks.length);
          if (hasPdfPageLabels) {
            multimodalBlocks.forEach((block) => {
              if (block.type === 'image') {
                blocks.push(convertMultimodalBlock(block));
              } else if (block.type === 'text' && block.text?.trim().startsWith('<pdf_page')) {
                blocks.push(convertMultimodalBlock(block));
              }
            });
          } else if (imageOnlyBlocks.length > 0) {
            imageOnlyBlocks.forEach((block, index) => {
              const pageNumber = index + 1;
              blocks.push(createPdfPageLabelBlock(name, sourceId, pageNumber));
              blocks.push(convertMultimodalBlock(block));
            });
          }
        } else if (includeImage) {
          console.warn('[FileDef] PDF image mode but no multimodal blocks:', sourceId);
        }
        
        const MAX_TEXT_LENGTH = 100 * 1024;
        const raw = resolved.content || '';
        const native = includeOcr ? stripPdfOcrBlocks(raw) : raw;
        const displayContent = native.slice(0, MAX_TEXT_LENGTH);
        const mixed = includeOcr && includeText
          ? formatMixedPdfPages(name, sourceId, raw, native, displayContent) : null;
        // 2. OCR 模式：从 multimodalBlocks 中获取 OCR 文本块
        if (includeOcr && !mixed) {
          const ocrBlocks = resolved.multimodalBlocks?.filter(b =>
            b.type === 'text' && b.text?.trim() && !b.text.trim().startsWith('<pdf_page'));
          if (ocrBlocks && ocrBlocks.length > 0) {
            const ocrPages: string[] = [];
            const nativePages = includeText ? displayContent.split('\f') : [];
            ocrBlocks.forEach((block, index) => {
              const raw = block.text || '';
              if (!raw.trim()) return;
              if (raw.trim().startsWith('<pdf_page')) return;
              const parsed = parseOcrPageBlock(raw);
              const pageNumber = parsed?.pageNumber ?? (index + 1);
              const pageText = parsed?.text ?? raw;
              if (parsed && escapeXmlContent(nativePages[pageNumber - 1]?.trim() ?? '') === pageText.trim()) return;
              const pageContent = formatPdfPageText(
                name,
                sourceId,
                pageNumber,
                pageText,
                !parsed
              );
              ocrPages.push(pageContent);
            });
            const ocrText = ocrPages.join('\n\n').trim();
            if (ocrText) {
              const ocrAttrs: Record<string, string | undefined> = { name, source_id: sourceId };
              if (mimeType) ocrAttrs.type = mimeType;
              blocks.push(createXmlTextBlock('pdf_ocr', ocrText, ocrAttrs));
            }
          } else {
            const fallbackOcr = extractPdfOcrFromContent(resolved.content);
            if (fallbackOcr) {
              const formatted = shouldWrapPdfText(fallbackOcr)
                ? formatPdfTextWithPageMarkers(name, sourceId, decodeOcrContent(fallbackOcr))
                : fallbackOcr;
              const ocrAttrs: Record<string, string | undefined> = { name, source_id: sourceId };
              if (mimeType) ocrAttrs.type = mimeType;
              blocks.push(createXmlTextBlock('pdf_ocr', formatted, ocrAttrs));
            } else if (!includeText || !native || resolved.warning) {
              // ★ N2 修复：OCR 不可用时插入占位提示，不再静默丢弃
              // ★ P1-5 + P1-4 修复（二轮审阅）：
              //   1. 使用 <ocr_status> 标签，避免模型误解为实际 OCR 结果
              //   2. 覆盖 text+image 同时可用的场景
              console.warn('[FileDef] PDF OCR unavailable, adding placeholder:', sourceId);
              const fallbackHint = includeText && includeImage
                ? '已提供解析文本和页面图片作为替代。'
                : includeText
                  ? '已提供解析文本作为替代。'
                  : includeImage
                    ? '已提供页面图片供直接分析。'
                    : '请稍后重试。';
              blocks.push(createTextBlock(
                `<ocr_status name="${name}" source_id="${sourceId}" status="unavailable">[文档「${name}」的 OCR 文字识别尚未完成或失败，暂无 OCR 文本可用。${fallbackHint}]</ocr_status>`
              ));
            }
          }
        }
        
        // 3. 文本模式：使用解析的文本内容
        if (includeText || (!includeImage && !includeOcr)) {
          const content = native;
          if (content) {
            const attrs: Record<string, string | undefined> = { name };
            if (mimeType) attrs.type = mimeType;
            if (size) attrs.size = formatFileSize(size);
            
            const truncated = content.length > MAX_TEXT_LENGTH;
            const formatted = mixed ?? (shouldWrapPdfText(displayContent)
              ? formatPdfTextWithPageMarkers(name, sourceId, displayContent)
              : displayContent);
            if (truncated) blocks.push(createTextBlock(buildTruncationNotice(name, size)));
            blocks.push(createXmlTextBlock('attachment', formatted, attrs));
            if (truncated) {
              blocks.push(createTextBlock(`[Note: File content truncated. Original size: ${formatFileSize(size)}]`));
            }
          }
        }
        
        // 如果没有任何内容，返回占位符
        const hasPdfContent = blocks.length > 1;
        if (!hasPdfContent) {
          console.warn('[FileDef] PDF empty blocks:', sourceId, { includeImage, includeOcr, includeText });
          return [createTextBlock(`<attachment name="${name}">${t('contextDef.file.invalid', {}, 'chatV2')}</attachment>`)];
        }
        
        return blocks;
      }

      const imageBlocks = resolved.multimodalBlocks?.filter(block => block.type === 'image') ?? [];
      if (imageBlocks.length > 0) {
        return [
          createXmlTextBlock('attachment', resolved.content ?? '', { name, source_id: sourceId }),
          ...imageBlocks.map(convertMultimodalBlock),
        ];
      }

      // 非 PDF 文件：使用原有逻辑
      // 构建属性（★ 2026-02 修复：添加 source_id，使 LLM 可通过 DOCX 工具操作文件）
      const attrs: Record<string, string | undefined> = { name, source_id: sourceId };
      if (mimeType) attrs.type = mimeType;
      if (size) attrs.size = formatFileSize(size);

      const content = resolved.content || '';
      const mediaMeta = isMediaFile(name, mimeType) ? [createMediaMetaBlock(name, sourceId)] : [];
      if (!content) {
        return [
          ...mediaMeta,
          createTextBlock(`<attachment name="${name}">${t('contextDef.file.invalid', {}, 'chatV2')}</attachment>`),
        ];
      }

      // 对于特别大的文件，可能需要截断
      const MAX_TEXT_LENGTH = 100 * 1024;
      let displayContent = content;
      let truncated = false;

      if (displayContent.length > MAX_TEXT_LENGTH) {
        displayContent = displayContent.substring(0, MAX_TEXT_LENGTH);
        truncated = true;
      }

      const blocks: ContentBlock[] = [...mediaMeta];
      if (truncated) {
        // ★ 截断提示前置 + 尾部保留原有 Note，模型不会把截断内容当完整文件
        blocks.push(createTextBlock(buildTruncationNotice(name, size)));
      }
      blocks.push(createXmlTextBlock('attachment', displayContent, attrs));
      if (truncated) {
        blocks.push(createTextBlock(`[Note: File content truncated. Original size: ${formatFileSize(size)}]`));
      }
      return blocks;
    }

    // ★ 统一改造：禁止回退到旧格式，必须使用 VFS 引用模式
    // 如果没有 _resolvedResources，说明数据格式错误
    const name = metadata?.name || resource.sourceId || 'file';
    return [createTextBlock(`<attachment name="${name}">${t('contextDef.file.vfsError', {}, 'chatV2')}</attachment>`)];
  },
};

/**
 * 文件类型 ID 常量
 */
export const FILE_TYPE_ID = 'file' as const;

/**
 * 支持的文本文件 MIME 类型
 */
export const SUPPORTED_TEXT_FILE_TYPES = [
  'text/plain',
  'text/markdown',
  'text/html',
  'text/css',
  'text/javascript',
  'application/json',
  'application/xml',
  'text/xml',
  'text/csv',
  'application/rtf',
  'text/rtf',
  'application/epub+zip',
] as const;

/**
 * 检查是否为支持的文本文件类型
 */
export function isSupportedTextFileType(mimeType: string): boolean {
  return (
    SUPPORTED_TEXT_FILE_TYPES.includes(mimeType as typeof SUPPORTED_TEXT_FILE_TYPES[number]) ||
    mimeType.startsWith('text/')
  );
}
