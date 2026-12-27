import { resolveChatPreviewSource } from '@/utils/sourceWindowId';
import React, { useMemo, useEffect, useCallback, useState, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { BookOpen, ImageBroken } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import ReactMarkdown, { type Components } from 'react-markdown';
// ★ 加载性能：katex 改为懒加载（lazyKatex），不再静态导入进 chat chunk；
// KatexOptions 仅作类型使用，type-only import 不引入运行时代码
import type { KatexOptions } from 'katex';
import { getLoadedKatex, ensureKatexLoaded, scheduleKatexIdlePrefetch } from './lazyKatex';
import { CodeBlock } from './CodeBlock';
import { TableBlockShell, useHorizontalScrollCue } from '../ui/TableBlockShell';
import { ensureKatexStyles } from '@/utils/lazyStyles';
import { mapTableRows } from './markdownTableRows';
import { maskMarkdownCode } from './markdownCodeRanges';
import { sanitizeDanglingMarkdown } from './sanitizeDanglingMarkdown';
import { protectShellVariablesFromMath } from './protectShellVariables';
import { openUrl } from '@/utils/urlOpener';
import { ensureCitationPlaceholderStyles } from '../../utils/citationRemarkPlugin';
import { CitationBadgeWithPopover } from '../../plugins/blocks/components/CitationPopover';
import { MindmapCitationCard } from '../MindmapCitationCard';
import { QbankCitationBadge } from '../QbankCitationBadge';
import { MediaCitationBadge } from '../MediaCitationBadge';

import type { RetrievalSourceType } from '../../plugins/blocks/components/types';
import { convertFileSrc } from '@tauri-apps/api/core';
import { getPdfPageImageDataUrl } from '@/api/vfsRagApi';
import { useMessageSearchContext } from '../messageSearchContext';
import { officialRehypeEntries, officialRemarkEntries, resolveMarkdownPlugins } from './markdownPipeline';
import { InlineSmiles } from './InlineSmiles';
import { useRendererCapabilities, type RendererCapabilities } from './rendererCapabilities';
import { useOptionalSlot, useOptionalUiKernel } from '@/ui-kernel/react';
import type { ContentCodeBlockContribution, MarkdownCodeBlockContribution, MarkdownCodeBlockProps } from '@/ui-kernel/contracts/content';
import type { SlotEntry } from '@/ui-kernel/slots';
import { CommunityContentBoundary } from '@/ui-plugins/official/content/CommunityContentBoundary';
import { officialMarkdownEntries } from '@/ui-plugins/official/content/entries';
import { registerMarkdownReader } from '@/shared/selection/selectionMarkdown';
import { extractTextFromReactNode, handleMarkdownCopyEvent, readMarkdownQuote, setQuoteSource } from './markdownCopyFidelity';

// Turn only well-formed app note links into local fragments before sanitizing.
// Keep the default URL policy for external links, images and raw HTML.
function noteLinks() {
  type Node = { type: string; url?: string; children?: Node[] };
  return function visit(node: Node): void {
    if (node.type === 'link' && node.url) {
      const note = /^note:(?:\/\/)?(note_[A-Za-z0-9_-]+)$/.exec(node.url);
      if (note) node.url = '#ds-note-' + note[1];
    }
    node.children?.forEach(visit);
  };
}

// 🔧 P18 优化：PDF 页面图片缓存（避免重复请求）
const pdfPageImageCache = new Map<string, string>();
const PDF_PAGE_CACHE_MAX_SIZE = 12; // 最多缓存 12 个页面（~12MB heap）

/** 清空 PDF 页面图片缓存（用于会话切换时释放内存） */
export function clearPdfPageCache(): void {
  pdfPageImageCache.clear();
}

const POSIX_LOCAL_FILE_PREFIXES = [
  '/Users/',
  '/Volumes/',
  '/private/',
  '/var/',
  '/tmp/',
  '/home/',
  '/mnt/',
  '/media/',
  '/opt/',
];

function isLocalImageFilePath(src: string): boolean {
  if (src.startsWith('file://')) return true;
  if (/^[a-zA-Z]:[\\/]/.test(src)) return true;
  if (/^\\\\[^\\]/.test(src)) return true;
  if (src.startsWith('//')) return false;

  return POSIX_LOCAL_FILE_PREFIXES.some((prefix) => src.startsWith(prefix));
}

function getCachedPdfPageImage(resourceId: string, pageIndex: number): string | undefined {
  const key = `${resourceId}:${pageIndex}`;
  return pdfPageImageCache.get(key);
}

function setCachedPdfPageImage(resourceId: string, pageIndex: number, dataUrl: string): void {
  const key = `${resourceId}:${pageIndex}`;
  // LRU 简化版：超过限制时清空一半
  if (pdfPageImageCache.size >= PDF_PAGE_CACHE_MAX_SIZE) {
    const keysToDelete = Array.from(pdfPageImageCache.keys()).slice(0, PDF_PAGE_CACHE_MAX_SIZE / 2);
    keysToDelete.forEach(k => pdfPageImageCache.delete(k));
  }
  pdfPageImageCache.set(key, dataUrl);
}

/** 引用图片信息（支持直接 URL 或 PDF 页面异步加载） */
export interface CitationImageInfo {
  /** 图片 URL（直接可用或 base64） */
  url?: string;
  /** 图片标题 */
  title?: string;
  /** 资源 ID（用于 PDF 页面异步加载） */
  resourceId?: string;
  /** 页码（0-indexed，用于 PDF 页面异步加载） */
  pageIndex?: number;
  /** 资源类型 */
  resourceType?: string;
}

interface MarkdownRendererProps {
  content: string;
  className?: string;
  // 当处于流式输出时，禁止触发 mermaid 运行
  isStreaming?: boolean;
  // 可选的链接点击处理函数
  onLinkClick?: (url: string) => void;
  extraRemarkPlugins?: any[];
  // 启用引用标记处理（默认根据 onCitationClick/resolveCitationImage 是否传入自动判断）
  enableCitations?: boolean;
  // 引用标记点击回调（type: rag/memory/web_search/multimodal, index: 从1开始的编号）
  onCitationClick?: (type: string, index: number) => void;
  // 引用图片解析器：根据引用类型与序号返回图片信息（支持 URL 或 PDF 页面异步加载）
  resolveCitationImage?: (type: RetrievalSourceType, index: number) => CitationImageInfo | null | undefined;
}

// Component types stay stable while streaming. Values that can change between
// renders travel through context instead of replacing ReactMarkdown renderers.
type MarkdownRendererRuntime = Pick<
  MarkdownRendererProps,
  'onLinkClick' | 'onCitationClick' | 'resolveCitationImage'
> & {
  isStreaming: boolean;
  rendererCapabilities: RendererCapabilities;
  codeBlocks: readonly SlotEntry<ContentCodeBlockContribution>[];
};

const MarkdownRendererContext = React.createContext<MarkdownRendererRuntime | null>(null);

const PDF_IMAGE_CITATION_RESOURCE_TYPES = new Set([
  'pdf',
  'textbook',
  'exam',
  'attachment',
  'image',
  'file',
  'multimodal',
]);

const NON_PDF_CITATION_ID_PREFIXES = ['mm_', 'mindmap_', 'note_', 'essay_', 'tr_'];

/**
 * 仅 PDF/图片类文档才允许调用 `getPdfPageImageDataUrl` 异步拉取页面图；
 * 思维导图（mindmap/mindmaps）、笔记（note/notes）等非分页文档严禁走 PDF 渲染通道。
 */
export function canLoadCitationPdfPage(imageInfo: CitationImageInfo | null | undefined): boolean {
  if (!imageInfo) return false;
  const resourceId = typeof imageInfo.resourceId === 'string' ? imageInfo.resourceId.trim() : '';
  if (!resourceId) return false;
  if (typeof imageInfo.pageIndex !== 'number' || !Number.isFinite(imageInfo.pageIndex) || imageInfo.pageIndex < 0) {
    return false;
  }
  const lowerId = resourceId.toLowerCase();
  if (NON_PDF_CITATION_ID_PREFIXES.some((prefix) => lowerId.startsWith(prefix))) {
    return false;
  }
  if (typeof imageInfo.resourceType === 'string' && imageInfo.resourceType.trim().length > 0) {
    const normalizedType = imageInfo.resourceType.trim().toLowerCase();
    return PDF_IMAGE_CITATION_RESOURCE_TYPES.has(normalizedType);
  }
  return true;
}

/**
 * 异步加载的引用图片组件
 * 支持：1) 直接 URL 2) PDF 页面异步加载
 */
const AsyncCitationImage: React.FC<{
  imageInfo: CitationImageInfo;
  citationIndex: number;
  resolveImageSrc: (src: string) => string;
  onLoadError?: () => void;
}> = ({ imageInfo, citationIndex, resolveImageSrc, onLoadError }) => {
  const canLoadPdf = canLoadCitationPdfPage(imageInfo);
  const [imageUrl, setImageUrl] = useState<string | null>(
    imageInfo.url ? resolveImageSrc(imageInfo.url) : null
  );
  const [loading, setLoading] = useState(!imageInfo.url && canLoadPdf);
  const [error, setError] = useState(!imageInfo.url && !canLoadPdf);
  const onLoadErrorRef = useRef(onLoadError);
  onLoadErrorRef.current = onLoadError;

  useEffect(() => {
    // 🔧 修复：添加 cancelled 标志防止竞态条件
    let cancelled = false;

    // 如果已有 URL，不需要异步加载
    if (imageInfo.url) {
      setImageUrl(resolveImageSrc(imageInfo.url));
      setLoading(false);
      setError(false);
      return;
    }

    // 仅 PDF/图片类文档才允许异步拉取页面图片
    if (canLoadPdf && imageInfo.resourceId && imageInfo.pageIndex !== undefined && imageInfo.pageIndex !== null) {
      // 🔧 P18 优化：先检查缓存
      const cached = getCachedPdfPageImage(imageInfo.resourceId, imageInfo.pageIndex);
      if (cached) {
        setImageUrl(cached);
        setLoading(false);
        setError(false);
        return;
      }

      setLoading(true);
      setError(false);

      getPdfPageImageDataUrl(imageInfo.resourceId, imageInfo.pageIndex)
        .then((dataUrl) => {
          if (!cancelled) {
            if (!dataUrl) {
              setError(true);
              setLoading(false);
              onLoadErrorRef.current?.();
              return;
            }
            // 🔧 P18 优化：存入缓存
            setCachedPdfPageImage(imageInfo.resourceId!, imageInfo.pageIndex!, dataUrl);
            setImageUrl(dataUrl);
            setLoading(false);
          }
        })
        .catch((err) => {
          if (!cancelled) {
            console.warn('[AsyncCitationImage] Failed to load PDF page image:', err);
            setError(true);
            setLoading(false);
            onLoadErrorRef.current?.();
          }
        });
    } else {
      setImageUrl(null);
      setLoading(false);
      setError(true);
      onLoadErrorRef.current?.();
    }

    // 🔧 修复：cleanup 函数设置 cancelled 标志
    return () => {
      cancelled = true;
    };
  }, [imageInfo.url, imageInfo.resourceId, imageInfo.pageIndex, canLoadPdf, resolveImageSrc]);

  if (loading) {
    return (
      <span className="citation-inline-image-loading" />
    );
  }

  if (error || !imageUrl) {
    return null;
  }

  return (
    <img
      src={imageUrl}
      alt={imageInfo.title || `image-${citationIndex}`}
      className="citation-inline-image"
      onError={() => {
        console.warn('[MarkdownRenderer] Citation image load failed:', imageUrl);
        setError(true);
        onLoadErrorRef.current?.();
      }}
    />
  );
};

/**
 * 引用图片容器：加载成功时显示引用角标 + 可点击缩略图；
 * 若资源并非 PDF 页面图或图片加载失败，立即降级为可点击引用角标，避免留下 0px 空胶囊。
 */
const CitationImageBlock: React.FC<{
  citationType: RetrievalSourceType | undefined;
  citationIndex: number;
  bareNumeric: boolean;
  imageInfo: CitationImageInfo;
  resolveImageSrc: (src: string) => string;
  onNavigate: () => void;
}> = ({
  citationType,
  citationIndex,
  bareNumeric,
  imageInfo,
  resolveImageSrc,
  onNavigate,
}) => {
  const [imageFailed, setImageFailed] = useState(false);

  useEffect(() => {
    setImageFailed(false);
  }, [imageInfo.url, imageInfo.resourceId, imageInfo.pageIndex, imageInfo.resourceType]);

  if (imageFailed) {
    return (
      <CitationBadgeWithPopover
        citationType={citationType}
        citationIndex={citationIndex}
        bareNumeric={bareNumeric}
        onNavigate={onNavigate}
      />
    );
  }

  return (
    <div
      className="citation-image-block"
      data-citation="true"
      data-citation-type={citationType}
      data-citation-index={citationIndex}
    >
      <CitationBadgeWithPopover
        citationType={citationType}
        citationIndex={citationIndex}
        bareNumeric={bareNumeric}
        onNavigate={onNavigate}
      />
      {/* 页面图本身也可点：点击由容器的 [data-citation] 委托统一处理（不在此重复触发），
          这里只补键盘可达与指针样式 */}
      <div
        role="button"
        tabIndex={0}
        className="citation-image-open"
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            onNavigate();
          }
        }}
      >
        <AsyncCitationImage
          imageInfo={imageInfo}
          citationIndex={citationIndex}
          resolveImageSrc={resolveImageSrc}
          onLoadError={() => setImageFailed(true)}
        />
      </div>
    </div>
  );
};

/**
 * 正文图片：加载失败时显示内联 broken 占位（图标 + alt/提示文案），
 * 替代原先的 display:none 静默消失——读者能感知"这里本应有图"。
 */
const MarkdownImage: React.FC<{
  src?: string;
  alt?: string;
  [key: string]: unknown;
}> = ({ src, alt, ...props }) => {
  const { t } = useTranslation('chatV2');
  const [failed, setFailed] = useState(false);

  // src 变化（如流式补全 URL）时重置失败态，给新地址一次加载机会
  useEffect(() => {
    setFailed(false);
  }, [src]);

  if (failed || !src) {
    return (
      <span className="markdown-img-fallback" role="img" aria-label={alt || t('renderer.imageLoadFailed')}>
        <ImageBroken size={14} aria-hidden="true" />
        <span>{alt || t('renderer.imageLoadFailed')}</span>
      </span>
    );
  }

  return (
    <img
      src={src}
      alt={alt || 'image'}
      style={{ maxWidth: '100%', height: 'auto', borderRadius: '8px' }}
      onError={() => {
        console.warn('[MarkdownRenderer] Image load failed:', src);
        setFailed(true);
      }}
      {...props}
    />
  );
};

// 东亚文字检测：连续 2+ 个 CJK 表意文字 / 日文假名 / 韩文时视为自然语言而非数学
const CJK_CONSECUTIVE_RE = /[\u3040-\u9fff\uac00-\ud7af]{2,}/;
const CJK_CHAR_CLASS = '\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af';
const PUNCT_OR_SYMBOL_CHAR_RE = /^[\p{P}\p{S}]$/u;
const NON_SPACE_NON_PUNCT_CHAR_RE = /^[^\s\p{P}\p{S}]$/u;
const STRONG_ASTERISK_RE = /(?<!\*)\*\*(?![\s*])((?:[^*\n]|\*(?!\*))*?(?<![\s*]))\*\*(?!\*)/gu;

const fixPunctuationAdjacentBoldOnSegment = (segment: string, isTableRow: boolean): string => {
  // 1) CommonMark 6.2 标点紧邻规则修复：
  //    当 ** 内侧首/尾字符为标点或符号（如 “、《、(、+、）、”、$），
  //    而外侧紧邻非空白非标点字符（如中文/字母）时，补一个空格使左/右翼定界符成立，
  //    避免 **“丢包一律打回 1”...**、**《企业会计准则解释第 16 号》（财会〔2022〕31 号）**、**(a)** 等粗体断裂裸露 **。
  let next = segment.replace(STRONG_ASTERISK_RE, (full, inner: string, offset: number, source: string) => {
    if (isTableRow && inner.includes('|')) return full;
    const prev = offset > 0 ? source[offset - 1] : '';
    const after = source[offset + full.length] ?? '';
    // NUL 字节开头的数学占位符（\x00MB0\x00）还原后首尾是 $（符号），按符号边界处理
    const firstIsPunct = inner.startsWith('\x00MB') || PUNCT_OR_SYMBOL_CHAR_RE.test(inner[0] ?? '');
    const mathTailStart = inner.endsWith('\x00') ? inner.lastIndexOf('\x00MB') : -1;
    const endsWithMathPlaceholder =
      mathTailStart >= 0 && /^\d+$/.test(inner.slice(mathTailStart + 3, -1));
    const lastIsPunct = endsWithMathPlaceholder
      ? true
      : PUNCT_OR_SYMBOL_CHAR_RE.test(inner[inner.length - 1] ?? '');
    const needSpaceBefore = Boolean(prev) && NON_SPACE_NON_PUNCT_CHAR_RE.test(prev) && firstIsPunct;
    const needSpaceAfter = Boolean(after) && NON_SPACE_NON_PUNCT_CHAR_RE.test(after) && lastIsPunct;
    if (!needSpaceBefore && !needSpaceAfter) return full;
    return `${needSpaceBefore ? ' ' : ''}${full}${needSpaceAfter ? ' ' : ''}`;
  });

  // 2) 兼容「汉字__加粗__汉字」（下划线粗体在非空白间无法闭合）
  if (!isTableRow && next.includes('__')) {
    const strongUnderscore = new RegExp(`([${CJK_CHAR_CLASS}])(__[^\\n_]+?__)([${CJK_CHAR_CLASS}])`, 'g');
    next = next.replace(strongUnderscore, '$1 $2 $3');
  }
  return next;
};

const isLikelyMarkdownTableLine = (line: string): boolean => {
  const trimmed = line.trim();
  if (!trimmed) return false;
  // Data/header row: | a | b |
  if (/^\|.*\|\s*$/.test(trimmed)) return true;
  // Separator row: |---|:---:|
  if (/^\|?[\s:-]+\|[\s|:-]*$/.test(trimmed)) return true;
  return false;
};

const fixCjkAdjacentBoldSyntaxSafely = (content: string): string => {
  // 跳过公式区间（$$...$$ / $...$）内部内容，防止改写数学符号里的星号
  const mathTokens: string[] = [];
  const masked = content.includes('$')
    ? content.replace(/\$\$[\s\S]+?\$\$|(?<!\\)\$(?!\s)(?:[^$\n]*?(?<!\s))(?<!\\)\$(?!\d)/g, (match) => {
        mathTokens.push(match);
        return `\x00MB${mathTokens.length - 1}\x00`;
      })
    : content;

  const fixed = masked
    .split('\n')
    .map((line) => (
      line.includes('**') || line.includes('__')
        ? fixPunctuationAdjacentBoldOnSegment(line, isLikelyMarkdownTableLine(line))
        : line
    ))
    .join('\n');

  if (mathTokens.length === 0) return fixed;
  // eslint-disable-next-line no-control-regex
  return fixed.replace(/\x00MB(\d+)\x00/g, (_m, idx) => mathTokens[Number(idx)]);
};

/**
 * 表格行里公式内的竖线：GFM 先按 `|` 切单元格、后解析行内公式，`$|E+A^n|$` / `$E|X|$`
 * 会把单元格从中间切断。公式内改写为 `\vert` / `\Vert`，渲染结果不变；
 * 仅在紧随其后为英文字母时补一个空格，避免末尾在闭合 `$` 前留下多余空格导致行内公式失效。
 */
function replaceMathPipesForTable(math: string): string {
  if (!math.includes('|')) return math;
  return math
    .replace(/\\\|/g, '\\Vert ')
    .replace(/(?<!\\)\|\|/g, '\\Vert ')
    .replace(/(?<!\\)\|/g, '\\vert ');
}

export const escapePipesInTableMath = (content: string): string => {
  if (!content.includes('|') || !content.includes('$')) return content;
  // 行内公式的定界符内侧不能是空白，避免 `$5 | $10` 这类货币跨单元格配对。
  return mapTableRows(content, (line) =>
    line.replace(/\$\$[^$]+?\$\$|\$(?!\s)[^$\n]+?(?<!\s)\$/g, replaceMathPipesForTable),
  );
};

// 预处理函数：处理LaTeX和空行
//
// ★ 性能：本函数在流式期间对活跃块每次 flush（32ms）重跑一次。
// 每个正则 pass 都是对全文的一次扫描；下方为各 pass 增加了 O(n) 的
// includes() 触发探测——绝大多数内容不含对应语法（\( / $ / bmatrix / 反引号），
// 单次廉价扫描即可跳过整个「扫描 + 回调 + 重建字符串」流程。
// 导出仅为单元测试使用（流式围栏遮挡回归）。
export const preprocessContent = (content: string, isStreaming = false): string => {
  if (!content) return '';

  // 行尾统一为 \n，确保后续按行的正则在 CRLF 输入下行为一致
  let processedContent = content.includes('\r') ? content.replace(/\r\n/g, '\n') : content;

  // 流式期间自动闭合未配对的 markdown 标记（**bold / [link / `` ` `` 等）
  // 仅处理 markdown 半边，不动数学（$...$ / \begin{}），后者由 remark-math 优雅降级
  if (isStreaming) {
    const { text } = sanitizeDanglingMarkdown(processedContent);
    processedContent = text;
  }

  // remark-math v6 仅支持 $...$ 和 $$...$$ 分隔符，不支持 \(...\) 和 \[...\]。
  // 许多 LLM（GPT、Claude 等）使用 \(...\) / \[...\] 格式输出数学公式，
  // 需要预先转换为 $...$ / $$...$$ 以确保 KaTeX 正确渲染。
  // 跳过代码块内部的内容以避免误转换。
  const code = maskMarkdownCode(processedContent, true);
  processedContent = code.text;
  // 保护正文与思考块中的 Shell / awk 变量（如 awk 'index($0,"Erratum")'），避免被 remark-math 误判为行内公式标红
  if (processedContent.includes('$')) {
    processedContent = protectShellVariablesFromMath(processedContent);
  }
  // CJK / 标点紧邻加粗修复：仅在存在加粗语法时逐行处理（内部跳过数学公式区间）
  if (processedContent.includes('**') || processedContent.includes('__')) {
    processedContent = fixCjkAdjacentBoldSyntaxSafely(processedContent);
  }
  const hasBackslash = processedContent.includes('\\');
  if (hasBackslash && processedContent.includes('\\(')) {
    processedContent = processedContent.replace(
      /(?<!\\)\\\((.+?)(?<!\\)\\\)/g,
      (match, math: string) => {
        if (CJK_CONSECUTIVE_RE.test(math) && !/\\[a-zA-Z]+/.test(math)) return match;
        const trimmed = math.trim();
        return trimmed ? `$${trimmed}$` : match;
      },
    );
  }
  if (hasBackslash && processedContent.includes('\\[')) {
    // 先将转义的内部引用标记（如 \[PDF@file_xxx:90\]）还原为普通 [...]，避免后续被当作块级数学公式转成 $$...$$
    processedContent = processedContent.replace(
      /(?<!\\)\\\[((?:PDF@|媒体@|知识库-|记忆-|搜索-|图片-|灵感-|思维导图:|题目集:|题库:)[^\]\n]+?)(?<!\\)\\\]/g,
      '[$1]',
    );
    processedContent = processedContent.replace(
      /(?<!\\)\\\[([\s\S]+?)(?<!\\)\\\]/g,
      (match, math: string) => {
        if (CJK_CONSECUTIVE_RE.test(math) && !/\\[a-zA-Z]+/.test(math)) return match;
        return `$$${math}$$`;
      },
    );
  }

  // 裸 LaTeX 圆括号兜底仅在内容可能含数学（\ 命令或 _{ ^{ 上下标）时才需要
  const mayContainBareLatex =
    processedContent.includes('\\') || /[_^]\{/.test(processedContent);
  const mathBlockPlaceholders: string[] = [];
  if (mayContainBareLatex) {
    // 保护已有的 $$...$$ 和 $...$ 数学块，避免兜底正则误改块内圆括号
    if (processedContent.includes('$')) {
      processedContent = processedContent.replace(/\$\$[\s\S]+?\$\$|\$[^$\n]+?\$/g, (match) => {
        mathBlockPlaceholders.push(match);
        return `\x00MB${mathBlockPlaceholders.length - 1}\x00`;
      });
    }

    // 兜底：检测普通圆括号包裹的裸 LaTeX 公式，如 (\lambda = \frac{h}{p})，
    // 转换为 $\lambda = \frac{h}{p}$。仅在内容含已知数学命令或上下标时触发。
    const BARE_LATEX_MATH_RE = /\\(?:frac|sqrt|sum|int|prod|lim|lambda|gamma|alpha|beta|theta|pi|sigma|omega|delta|epsilon|varepsilon|mu|nu|rho|tau|phi|varphi|psi|chi|eta|zeta|kappa|xi|infty|partial|nabla|cdot|times|approx|equiv|vec|hat|bar|tilde|overline|mathrm|mathbb|text|Gamma|Delta|Theta|Lambda|Sigma|Phi|Psi|Omega|hbar|ell|[lg]eq?|neq?|pm|mp|div|sim|propto|binom)\b/;
    processedContent = processedContent.replace(
      /(?<!\$)\(([^)]{1,300})\)(?!\$)/g,
      (match, inner: string) => {
        if (!BARE_LATEX_MATH_RE.test(inner) && !/[_^]\{/.test(inner)) return match;
        if (CJK_CONSECUTIVE_RE.test(inner)) return match;
        return `$${inner.trim()}$`;
      },
    );

    // 还原数学块占位符（占位符有意使用 NUL 字节避免与正文冲突）
    if (mathBlockPlaceholders.length > 0) {
      // eslint-disable-next-line no-control-regex
      processedContent = processedContent.replace(/\x00MB(\d+)\x00/g, (_m, idx) => mathBlockPlaceholders[Number(idx)]);
    }
  }

  // 表格单元格里公式内的 |（必须在 \(...\) → $...$ / 裸公式转换之后执行，且代码已占位保护）
  processedContent = escapePipesInTableMath(processedContent);

  // 专门处理 bmatrix 环境
  if (processedContent.includes('\\begin{bmatrix}')) {
    processedContent = processedContent.replace(/\\begin{bmatrix}(.*?)\\end{bmatrix}/gs, (match, matrixContent) => {
      // 移除每行末尾 \\ 之前和之后的空格
      let cleanedMatrix = matrixContent.replace(/\s*\\\\\s*/g, ' \\\\ ');
      // 移除 & 周围的空格
      cleanedMatrix = cleanedMatrix.replace(/\s*&\s*/g, '&');
      // 移除行首和行尾的空格
      cleanedMatrix = cleanedMatrix.split(' \\\\ ').map((row: string) => row.trim()).join(' \\\\ ');
      return `\\begin{bmatrix}${cleanedMatrix}\\end{bmatrix}`;
    });
  }

  // 限定行首或空白段起点，避免在长数字 / 连续空格的每个后缀上重复回溯。
  processedContent = processedContent.replace(/(?<![ \t])[ \t]+$/gm, '');
  if (processedContent.includes('\n')) {
    processedContent = processedContent
      .replace(/^[ \t]*\d+\.$/gm, '')
      .replace(/^([ \t]*\d+\.[^\n]*)\n{2,}(?=[ \t]*\d+\.)/gm, '$1\n')
      .replace(/\n{3,}/g, '\n\n')
      .replace(/^\n+/, '')
      .replace(/\n+$/, '');
  }

  // 代码块最后还原：确保上方的空行折叠 / 列表修补 / bmatrix 清理
  // 不会改写代码块内部内容（否则复制按钮拿到的代码与原文不一致）
  // GFM 先按竖线拆列，再解析行内代码。仅对表格中尚未转义的行内代码竖线补转义。
  if (processedContent.includes('|') && processedContent.includes('\x00CB')) {
    processedContent = mapTableRows(processedContent, (line) =>
      code.restore(line, source => source.replace(/(?<!\\)\|/g, '\\|')),
    );
  }
  return code.restore(processedContent);
};

// 🔧 性能优化：模块级常量，避免每次渲染创建新数组引用（会击穿 React.memo）
const EMPTY_REMARK_PLUGINS: any[] = [];

// 🔧 性能优化：KaTeX 渲染结果缓存（模块级 LRU）
//
// 流式渲染场景下，同一段公式会被多次重渲染（active block 每次 token 到达都重跑），
// `katex.renderToString` 单次调用 ~1-3ms，长公式更慢。模块级缓存让命中后 0 成本。
//
// Key: `${displayMode ? 'b' : 'i'}|${latex}` —— display/inline 渲染产物不同，需分开。
// 容量上限 600，覆盖多轮长对话（避免 F5 切回后频繁淘汰重渲）。
const KATEX_CACHE_MAX_SIZE = 600;
type KatexCacheEntry = { ok: true; html: string } | { ok: false };
const katexHtmlCache = new Map<string, KatexCacheEntry>();

// 分片水合调度器：
// 防止 F5 刷新后切回含大量公式的长对话时，数百个 <LazyMath> 在同一帧同步
// 执行 katex.renderToString + forceRender 导致主线程卡死。
const KATEX_HYDRATION_FRAME_BUDGET_MS = 8;
const KATEX_HYDRATION_MAX_PER_FRAME = 10;
const KATEX_SYNC_RENDER_LIMIT_PER_TICK = 12;

interface KatexHydrationTask {
  latex: string;
  displayMode: boolean;
  options: KatexOptions;
  notify: (entry: KatexCacheEntry) => void;
  cancelled: boolean;
}

const katexHydrationQueue: KatexHydrationTask[] = [];
let katexHydrationRafId: number | null = null;
let syncKatexRendersInTick = 0;
let syncKatexResetScheduled = false;

function getKatexCacheKey(latex: string, displayMode: boolean): string {
  return `${displayMode ? 'b' : 'i'}|${latex}`;
}

function tryConsumeSyncKatexBudget(): boolean {
  if (syncKatexRendersInTick >= KATEX_SYNC_RENDER_LIMIT_PER_TICK) {
    return false;
  }
  syncKatexRendersInTick += 1;
  if (!syncKatexResetScheduled) {
    syncKatexResetScheduled = true;
    const reset = () => {
      syncKatexRendersInTick = 0;
      syncKatexResetScheduled = false;
    };
    if (typeof queueMicrotask === 'function') {
      queueMicrotask(reset);
    } else {
      void Promise.resolve().then(reset);
    }
  }
  return true;
}

function renderKatexToCacheEntry(
  katex: NonNullable<ReturnType<typeof getLoadedKatex>>,
  latex: string,
  displayMode: boolean,
  options: KatexOptions,
): KatexCacheEntry {
  try {
    const html = katex.renderToString(latex, { ...options, displayMode });
    const entry: KatexCacheEntry = { ok: true, html };
    setCachedKatex(latex, displayMode, entry);
    return entry;
  } catch (error: unknown) {
    console.error('[MarkdownRenderer] KaTeX render failed:', error, 'latex=', latex);
    const entry: KatexCacheEntry = { ok: false };
    setCachedKatex(latex, displayMode, entry);
    return entry;
  }
}

function drainKatexHydrationQueue(): void {
  katexHydrationRafId = null;
  const katex = getLoadedKatex();
  if (!katex) return;

  const startTime = typeof performance !== 'undefined' ? performance.now() : Date.now();
  let processed = 0;
  const toNotify: Array<() => void> = [];

  // LIFO（从后往前）：长对话中最新轮次位于视口底部，优先水合用户正在看的内容
  while (katexHydrationQueue.length > 0 && processed < KATEX_HYDRATION_MAX_PER_FRAME) {
    const task = katexHydrationQueue.pop()!;
    if (task.cancelled) continue;

    let entry = getCachedKatex(task.latex, task.displayMode);
    if (entry === undefined) {
      entry = renderKatexToCacheEntry(katex, task.latex, task.displayMode, task.options);
      processed += 1;
    }
    const resolvedEntry = entry;
    toNotify.push(() => task.notify(resolvedEntry));

    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (now - startTime >= KATEX_HYDRATION_FRAME_BUDGET_MS) {
      break;
    }
  }

  if (toNotify.length > 0) {
    React.startTransition(() => {
      for (const notify of toNotify) notify();
    });
  }

  if (katexHydrationQueue.length > 0 && katexHydrationRafId === null) {
    scheduleKatexHydrationDrain();
  }
}

function scheduleKatexHydrationDrain(): void {
  if (katexHydrationRafId !== null) return;
  if (typeof requestAnimationFrame === 'function') {
    katexHydrationRafId = requestAnimationFrame(drainKatexHydrationQueue);
  } else {
    katexHydrationRafId = setTimeout(drainKatexHydrationQueue, 0) as unknown as number;
  }
}

function enqueueKatexHydration(task: KatexHydrationTask): void {
  katexHydrationQueue.push(task);
  scheduleKatexHydrationDrain();
}

function getCachedKatex(latex: string, displayMode: boolean): KatexCacheEntry | undefined {
  return katexHtmlCache.get(getKatexCacheKey(latex, displayMode));
}

function setCachedKatex(latex: string, displayMode: boolean, entry: KatexCacheEntry): void {
  if (katexHtmlCache.size >= KATEX_CACHE_MAX_SIZE) {
    const half = KATEX_CACHE_MAX_SIZE / 2;
    const keysToDelete = Array.from(katexHtmlCache.keys()).slice(0, half);
    for (const k of keysToDelete) katexHtmlCache.delete(k);
  }
  katexHtmlCache.set(getKatexCacheKey(latex, displayMode), entry);
}

/**
 * 块级公式横向滚动壳（仅 displayMode 使用，避免行内公式挂载多余 ref/effect 开销）
 */
const DisplayMathScrollShell: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { t } = useTranslation('common');
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);

  useHorizontalScrollCue(wrapperRef, scrollerRef, true);

  // 复用滚动提示的批量测量，短公式不占用 Tab 顺序。
  const [scrollable, setScrollable] = useState(false);
  useEffect(() => {
    const wrapper = wrapperRef.current;
    if (!wrapper) return;
    const attributeFilter = ['data-scroll-overflow-left', 'data-scroll-overflow-right'];
    const sync = () => setScrollable(attributeFilter.some(name => wrapper.hasAttribute(name)));
    const observer = new MutationObserver(sync);
    observer.observe(wrapper, { attributes: true, attributeFilter });
    sync();
    return () => observer.disconnect();
  }, []);

  return (
    <div ref={wrapperRef} data-slot="math-scroll" className="math-scroll-wrapper w-full min-w-0 max-w-full overflow-x-hidden">
      <div
        ref={scrollerRef}
        tabIndex={scrollable ? 0 : undefined}
        role={scrollable ? 'group' : undefined}
        aria-label={scrollable ? t('editor.blockedit.math') : undefined}
        data-orientation="horizontal"
        data-native-scrollbars="true"
        className="math-scroll-area scroll-area--native w-full min-w-0 max-w-full [contain:inline-size] overflow-x-auto overflow-y-hidden"
      >
        {children}
      </div>
    </div>
  );
};

const MathScrollShell: React.FC<{ displayMode: boolean; children: React.ReactNode }> = ({
  displayMode,
  children,
}) => {
  if (!displayMode) {
    return <span className="math-inline-scroll">{children}</span>;
  }
  return <DisplayMathScrollShell>{children}</DisplayMathScrollShell>;
};

/**
 * 快速检测文本是否可能包含数学公式或化学式语法。
 * 纯文本消息（不含 `$`、`\[`、`\\(`、`\\begin`、常见 LaTeX 命令或上下标）不加载 KaTeX CSS/JS。
 */
export function hasLikelyMathSyntax(text: string): boolean {
  if (!text) return false;
  if (text.includes('$')) return true;
  return /\\[([\]]|\\(?:begin|end|ce|pu|smiles|frac|sqrt|sum|int|prod|lim|alpha|beta|gamma|delta|epsilon|varepsilon|theta|lambda|mu|nu|pi|rho|sigma|tau|phi|varphi|psi|omega|Gamma|Delta|Theta|Lambda|Sigma|Phi|Psi|Omega|infty|partial|nabla|cdot|times|div|pm|mp|geq?|leq?|neq?|approx|equiv|sim|propto|binom|vec|hat|bar|tilde|overline|mathrm|mathbb|mathcal|mathbf|text|hbar|ell|to|rightarrow|leftarrow|bmatrix|pmatrix|vmatrix)\b|[_^]\{/.test(
    text,
  );
}

/**
 * LazyMath：katex 懒加载 + 帧预算分片水合下的数学节点渲染。
 * - 缓存命中：直接输出 HTML（0 成本，不依赖 katex 模块）
 * - katex 已加载且当前 tick 未超同步预算：同步渲染并写缓存
 * - katex 未加载或同帧冷启动突发超过预算：先渲染原文降级，按 rAF 预算分片水合，防止主线程卡死
 */
const LazyMath: React.FC<{
  latex: string;
  displayMode: boolean;
  options: KatexOptions;
}> = ({ latex, displayMode, options }) => {
  const cacheKey = getKatexCacheKey(latex, displayMode);
  const cached = katexHtmlCache.get(cacheKey);
  const [localState, setLocalState] = useState<{ key: string; entry: KatexCacheEntry } | null>(() =>
    cached !== undefined ? { key: cacheKey, entry: cached } : null,
  );

  // 组件本地持有已水合结果，避免全局 600 条 LRU 淘汰后因 deps 未变化而永久停在 katex-loading
  const resolvedEntry = cached ?? (localState?.key === cacheKey ? localState.entry : undefined);
  const needsAsyncHydration = resolvedEntry === undefined;

  useEffect(() => {
    ensureKatexStyles();
  }, []);

  useEffect(() => {
    if (!needsAsyncHydration) return;

    const existing = katexHtmlCache.get(cacheKey);
    if (existing !== undefined) {
      setLocalState({ key: cacheKey, entry: existing });
      return;
    }

    const loadedKatex = getLoadedKatex();
    if (loadedKatex && tryConsumeSyncKatexBudget()) {
      const entry = renderKatexToCacheEntry(loadedKatex, latex, displayMode, options);
      setLocalState({ key: cacheKey, entry });
      return;
    }

    const task: KatexHydrationTask = {
      latex,
      displayMode,
      options,
      notify: (entry) => {
        if (!task.cancelled) {
          setLocalState({ key: cacheKey, entry });
        }
      },
      cancelled: false,
    };

    if (loadedKatex) {
      enqueueKatexHydration(task);
    } else {
      ensureKatexLoaded()
        .then(() => {
          if (!task.cancelled) {
            enqueueKatexHydration(task);
          }
        })
        .catch((error) => {
          console.error('[MarkdownRenderer] KaTeX lazy load failed:', error);
          if (!task.cancelled) {
            setLocalState({ key: cacheKey, entry: { ok: false } });
          }
        });
    }

    return () => {
      task.cancelled = true;
    };
  }, [needsAsyncHydration, cacheKey, latex, displayMode, options]);

  const mathRef = useCallback((element: HTMLSpanElement | null) => {
    if (element) setQuoteSource(element, { type: 'math', latex, displayMode });
  }, [latex, displayMode]);

  if (resolvedEntry?.ok) {
    return (
      <MathScrollShell displayMode={displayMode}>
        <span ref={mathRef} key="rendered" dangerouslySetInnerHTML={{ __html: resolvedEntry.html }} />
      </MathScrollShell>
    );
  }

  if (resolvedEntry && !resolvedEntry.ok) {
    return (
      <MathScrollShell displayMode={displayMode}>
        <span ref={mathRef} key="error" className="katex-error" style={{ display: displayMode ? 'block' : 'inline' }}>
          {latex}
        </span>
      </MathScrollShell>
    );
  }

  // 加载或分片排队中降级：先显示原文，帧预算到位后自动无缝替换
  return (
    <MathScrollShell displayMode={displayMode}>
      <span ref={mathRef} key="loading" className="katex-loading" style={{ display: displayMode ? 'block' : 'inline' }}>
        {latex}
      </span>
    </MathScrollShell>
  );
};

export const MarkdownRenderer: React.FC<MarkdownRendererProps> = React.memo(({
  content,
  className = '',
  isStreaming = false,
  onLinkClick,
  extraRemarkPlugins = EMPTY_REMARK_PLUGINS,
  enableCitations,
  onCitationClick,
  resolveCitationImage,
}) => {
  const rendererCapabilities = useRendererCapabilities();
  const codeBlocks = useOptionalSlot<ContentCodeBlockContribution>('markdown.codeBlocks') ?? officialMarkdownEntries;
  const remarkEntries = useOptionalSlot('markdown.remark') ?? officialRemarkEntries;
  const rehypeEntries = useOptionalSlot('markdown.rehype') ?? officialRehypeEntries;
  const uiKernel = useOptionalUiKernel();
  const reportPluginError = useCallback((slot: string) => (entry: SlotEntry<unknown>, error: unknown) => {
    uiKernel?.errors.report({ pluginId: entry.owner, origin: entry.origin, phase: 'render', error, slot, entryId: entry.id });
  }, [uiKernel]);
  const shouldEnableCitations = enableCitations ?? !!(onCitationClick || resolveCitationImage);
  const { query: searchQuery } = useMessageSearchContext();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const bindContainer = useCallback((element: HTMLDivElement | null) => {
    containerRef.current = element;
    if (element) registerMarkdownReader(element, readMarkdownQuote);
  }, []);
  const mathLikely = useMemo(() => hasLikelyMathSyntax(content), [content]);
  // 🚀 性能优化：仅在消息包含数学/化学公式迹象时按需加载 KaTeX CSS 与预取 JS
  useEffect(() => {
    if (!mathLikely) return;
    ensureKatexStyles();
    scheduleKatexIdlePrefetch();
  }, [mathLikely]);

  // 注入引用徽章样式（P2-7：幂等注入，多实例共用同一 <style>，支持热更新）
  useEffect(() => {
    ensureCitationPlaceholderStyles();
  }, []);

  // 🆕 引用标记点击处理
  const handleCitationClick = useCallback((e: React.MouseEvent<HTMLElement>) => {
    const rawTarget = e.target as EventTarget | null;
    const elementTarget = (rawTarget instanceof Element ? rawTarget : null);
    const target = elementTarget?.closest?.('[data-citation="true"], [data-pdf-ref="true"]') as HTMLElement | null;
    if (!target) return;
    // 检查是否点击了引用标记
    if (target.dataset.citation === 'true') {
      e.preventDefault();
      e.stopPropagation();
      const citationType = target.dataset.citationType;
      const citationIndex = parseInt(target.dataset.citationIndex || '0', 10);
      if (citationType && citationIndex > 0 && onCitationClick) {
        onCitationClick(citationType, citationIndex);
      }
      return;
    }
    if (target.dataset.pdfRef === 'true') {
      e.preventDefault();
      e.stopPropagation();
      const sourceId = target.dataset.pdfSource;
      const pageNumber = parseInt(target.dataset.pdfPage || '0', 10);
      if (pageNumber > 0) {
        document.dispatchEvent(new CustomEvent('pdf-ref:open', {
          detail: {
            sourceId: sourceId || undefined,
            pageNumber,
            ...resolveChatPreviewSource(target),
          },
        }));
      }
    }
  }, [onCitationClick]);

  const resolveImageSrc = useCallback((src?: string) => {
    if (!src) return src;
    const isAlreadyValid =
      src.startsWith('asset://') ||
      src.startsWith('tauri://') ||
      src.startsWith('http://') ||
      src.startsWith('https://') ||
      src.startsWith('data:') ||
      src.startsWith('blob:');

    if (!isAlreadyValid && isLocalImageFilePath(src)) {
      try {
        const cleanPath = src.replace(/^file:\/\//, '');
        return convertFileSrc(cleanPath);
      } catch (error: unknown) {
        console.warn('[MarkdownRenderer] Failed to convert file path:', src, error);
      }
    }
    return src;
  }, []);

  // 🔧 性能优化：缓存预处理结果，避免每次渲染都重跑正则
  // 流式期间 isStreaming 变化会触发重新闭合半截标记
  const processedContent = useMemo(() => preprocessContent(content, isStreaming), [content, isStreaming]);

  useEffect(() => {
    // 流式期间及不含 PDF 页码引用时跳过：避免每次切换长对话对全部块执行 DOM querySelectorAll
    if (isStreaming || (!processedContent.includes('PDF@') && !processedContent.includes('pdf-ref'))) return;
    const container = containerRef.current;
    if (!container) return;
    const pdfRefs = Array.from(container.querySelectorAll('[data-pdf-ref="true"]')) as HTMLElement[];
    if (pdfRefs.length > 0) {
      console.warn('[MarkdownRenderer] pdf-ref nodes found:', pdfRefs.length, pdfRefs.map((el) => ({
        sourceId: el.dataset.pdfSource,
        page: el.dataset.pdfPage,
      })));
    }
  }, [processedContent, isStreaming]);

  // Most messages have no app links. Avoid an extra tree walk on every streaming update.
  const hasNoteLinks = processedContent.includes('note:');
  const remarkPlugins = useMemo(() => [
    ...(hasNoteLinks ? [noteLinks] : []),
    ...resolveMarkdownPlugins(remarkEntries, { citations: shouldEnableCitations }, reportPluginError('markdown.remark')),
    ...(extraRemarkPlugins || []),
  ], [hasNoteLinks, remarkEntries, extraRemarkPlugins, shouldEnableCitations, reportPluginError]);

  const rehypePlugins = useMemo(
    () => resolveMarkdownPlugins(rehypeEntries, { searchQuery }, reportPluginError('markdown.rehype')),
    [rehypeEntries, searchQuery, reportPluginError],
  );

  const katexOptions: KatexOptions = useMemo(() => ({
    throwOnError: false,
    errorColor: 'hsl(var(--destructive))',
    strict: false,
    trust: false,
    macros: {
      '\\RR': '\\mathbb{R}',
      '\\NN': '\\mathbb{N}',
      '\\ZZ': '\\mathbb{Z}',
      '\\QQ': '\\mathbb{Q}',
      '\\CC': '\\mathbb{C}'
    }
  }), []);

  const renderMath = useCallback((value: string, displayMode: boolean) => {
    const latex = value?.trim() ?? '';
    if (!latex) return null;
    // 缓存查询/懒加载/错误降级统一在 LazyMath 内处理
    return <LazyMath latex={latex} displayMode={displayMode} options={katexOptions} />;
  }, [katexOptions]);

  const runtime = useMemo<MarkdownRendererRuntime>(() => ({
    isStreaming,
    rendererCapabilities,
    codeBlocks,
    onLinkClick,
    onCitationClick,
    resolveCitationImage,
  }), [isStreaming, rendererCapabilities, codeBlocks, onLinkClick, onCitationClick, resolveCitationImage]);

  const components = useMemo<Components>(() => ({
    // 注意：react-markdown v9+ 会把 HAST `node` 传给自定义组件，
    // 自定义组件展开 {...props} 前必须先把 node 解构掉，
    // 否则 node 对象会作为未知属性写到 DOM 上（React dev 警告 + 无效属性）。
    // h1-h6 / blockquote / li / strong / em 等纯透传覆盖已移除，交给默认渲染。
    // remark-math can provide math/inlineMath nodes in addition to native elements.
    math: ({ value }: { value?: string }) => renderMath(String(value ?? ''), true),
    inlineMath: ({ value }: { value?: string }) => renderMath(String(value ?? ''), false),
    // 统一处理 pre，避免出现嵌套的 <pre><pre> 造成双滚动条
    pre: function MarkdownPre({ children }: any) {
      const { isStreaming, rendererCapabilities, codeBlocks } = React.useContext(MarkdownRendererContext)!;
      const childArray = React.Children.toArray(children as any);
      const codeElement: any = (childArray as any[]).find((c: any) => c?.type === 'code') ?? childArray[0];
      const className = (codeElement as any)?.props?.className as string | undefined;
      const codeContent = extractTextFromReactNode((codeElement as any)?.props?.children).replace(/\n$/, '');

      const props: MarkdownCodeBlockProps = { placement: 'pre', codeContent, className, renderMath };
      const contribution = codeBlocks.find((entry): entry is SlotEntry<MarkdownCodeBlockContribution> =>
        'matches' in entry.value && entry.value.matches(props));
      if (contribution) {
        const Renderer = contribution.value.component;
        const element = <Renderer {...props} />;
        return contribution.origin === 'builtin' ? element : (
          <CommunityContentBoundary key={`${contribution.owner}:${contribution.id}`} fallback={<code className={className}>{codeContent}</code>}>
            {element}
          </CommunityContentBoundary>
        );
      }

      return (
        <CodeBlock className={className} isStreaming={isStreaming} rendererCapabilities={rendererCapabilities}>
          {(codeElement as any)?.props?.children}
        </CodeBlock>
      );
    },
    // 自定义 code：区分内联与块级，但块级不再额外包裹一层 pre
    code: function MarkdownCode({ inline, className, children, node: _node, ...props }: any) {
      const { codeBlocks } = React.useContext(MarkdownRendererContext)!;
      const codeContent = extractTextFromReactNode(children).replace(/\n$/, '');

      const rendererProps: MarkdownCodeBlockProps = { placement: 'code', codeContent, className, inline, renderMath };
      const contribution = codeBlocks.find((entry): entry is SlotEntry<MarkdownCodeBlockContribution> =>
        'matches' in entry.value && entry.value.matches(rendererProps));
      if (contribution) {
        const Renderer = contribution.value.component;
        const element = <Renderer {...rendererProps} />;
        return contribution.origin === 'builtin' ? element : (
          <CommunityContentBoundary key={`${contribution.owner}:${contribution.id}`} fallback={<code className={className} {...props}>{children}</code>}>
            {element}
          </CommunityContentBoundary>
        );
      }

      // 2) 兜底：裸代码块若包含典型 LaTeX 命令（\frac、\int、\sum、\lim、\sqrt、上下标），也转 KaTeX
      const hasLatexSignature = /\\(frac|int|sum|lim|sqrt|prod|infty|to|rightarrow|leftarrow|partial|nabla|alpha|beta|gamma|theta|pi|sigma|omega|cdot|times|geq?|leq?|neq?|approx|equiv|text|mathrm|mathbb|bmatrix|begin|end)|[\^_]\{/i.test(codeContent);
      if (hasLatexSignature && !className) {
        // 识别为未声明语言的 LaTeX 代码块，转为数学渲染
        console.warn('[MarkdownRenderer] Detected bare LaTeX code block (missing $ wrapper), auto-converted to KaTeX:', codeContent);
        return renderMath(codeContent, inline === false);
      }

      const isMultiline = codeContent.includes('\n');
      const isInlineCode = inline !== false && !isMultiline && !className;
      if (isInlineCode) {
        return <code className="inline-code" {...props}>{children}</code>;
      }
      return <code className={className} {...props}>{children}</code>;
    },
    // 自定义表格渲染
    table: ({ children }) => (
      <TableBlockShell>{children}</TableBlockShell>
    ),
    // 🔧 修复：自定义图片渲染，支持本地文件路径转换为 asset:// URL；
    // 加载失败时显示内联 broken 占位（非静默隐藏）
    img: ({ src, alt, node: _node, ...props }: any) => (
      <MarkdownImage src={resolveImageSrc(src)} alt={alt} {...props} />
    ),
    p: ({ children, node: _node, ...props }: any) => {
      const childArray = React.Children.toArray(children);
      const hasMindmapCard = childArray.some((child) => {
        if (!React.isValidElement(child)) return false;
        if (child.type === MindmapCitationCard) return true;
        // 自定义 span 渲染器包装的引用占位符：此时 child.type 是 span 渲染
        // 函数，MindmapCitationCard 要在 span 渲染内部才出现，只能靠 props
        // 上的 data 属性识别（否则块级导图卡会留在 <p> 里，嵌套非法且
        // 被 .markdown-content > p 的 width:fit-content 收成 0 宽）
        const childProps = child.props as Record<string, unknown> | undefined;
        return childProps?.['data-mindmap-citation'] === 'true';
      });
      if (hasMindmapCard) {
        return <div className="my-3">{children}</div>;
      }
      return <p {...props}>{children}</p>;
    },
    span: function MarkdownSpan({ children, node: _node, ...props }: any) {
      const { rendererCapabilities, onCitationClick, resolveCitationImage } = React.useContext(MarkdownRendererContext)!;
      // 仅在消毒后的渲染阶段创建原生按钮，复用外层点击委托并支持 Tab / Enter / 空格。
      if (props['data-pdf-ref'] === 'true') {
        return (
          <DsButton
            size="sm"
            variant="ghost"
            className="pdf-ref-badge-placeholder h-auto lg:h-auto"
            data-pdf-ref="true"
            data-pdf-source={props['data-pdf-source']}
            data-pdf-page={props['data-pdf-page']}
          >
            <BookOpen size={14} aria-hidden />
            {children}
          </DsButton>
        );
      }

      const encodedSmiles = props['data-smiles'] ?? props.dataSmiles;
      if (typeof encodedSmiles === 'string') {
        try {
          const smiles = decodeURIComponent(encodedSmiles);
          return rendererCapabilities.chemicalStructures
            ? <InlineSmiles smiles={smiles} />
            : <code className="inline-code">{`\\smiles{${smiles}}`}</code>;
        } catch {
          // 损坏的 URL 编码不应让整条聊天消息渲染失败。
          return <span {...props}>{children}</span>;
        }
      }

      // Generative UI research reports mark non-interactive source labels with their
      // literal citation id. Re-apply note semantics after rehype-sanitize strips `role`.
      // Prefer the pre-computed i18n aria-label when sanitize let it through.
      const researchCitationLabel = props['data-citation'];
      if (
        typeof researchCitationLabel === 'string' &&
        researchCitationLabel !== 'true'
      ) {
        return (
          <span
            {...props}
            role="note"
            aria-label={props['aria-label'] ?? researchCitationLabel}
          >
            {children}
          </span>
        );
      }

      // 处理思维导图引用 - 渲染完整的 ReactFlow 预览
      const isMindmapCitation = props['data-mindmap-citation'] === 'true';
      if (isMindmapCitation) {
        const mindmapId = props['data-mindmap-id'] as string | undefined;
        const mindmapVersionId = props['data-mindmap-version-id'] as string | undefined;
        // ★ 2026-02 修复：读取 LLM 提供的标题信息，在加载期间显示
        const rawTitle = props['data-mindmap-title'] as string | undefined;
        const displayTitle = rawTitle ? decodeURIComponent(rawTitle) : undefined;
        // 节点定位提示（[思维导图:mm_xxx#节点:标题]），旧引用无此属性
        const rawNodeHint = props['data-mindmap-node'] as string | undefined;
        const nodeHint = rawNodeHint ? decodeURIComponent(rawNodeHint) : undefined;
        return (
          <MindmapCitationCard
            mindmapId={mindmapId}
            versionId={mindmapVersionId}
            displayTitle={displayTitle}
            nodeHint={nodeHint}
            embedHeight={280}
          />
        );
      }

      // 处理题目集引用 - 渲染可点击跳转徽章
      const isQbankCitation = props['data-qbank-citation'] === 'true';
      if (isQbankCitation) {
        const sessionId = props['data-qbank-session-id'] as string;
        const targetId = props['data-qbank-target-id'] as string | undefined;
        const rawTitle = props['data-qbank-title'] as string | undefined;
        const displayTitle = rawTitle ? decodeURIComponent(rawTitle) : undefined;
        return (
          <QbankCitationBadge
            sessionId={sessionId}
            title={displayTitle}
            targetId={targetId}
          />
        );
      }

      // 媒体时间戳引用 [媒体@id:mm:ss] → 「▶ mm:ss · 文件名」徽章
      if (props['data-media-ref'] === 'true') {
        const mediaId = props['data-media-source'] as string | undefined;
        const mediaSeconds = Number(props['data-media-seconds']);
        if (mediaId && Number.isFinite(mediaSeconds) && mediaSeconds >= 0) {
          return <MediaCitationBadge resourceId={mediaId} seconds={mediaSeconds} />;
        }
        return <span {...props}>{children}</span>;
      }

      // 处理普通引用
      const isCitation = props['data-citation'] === 'true';
      if (!isCitation) {
        return <span {...props}>{children}</span>;
      }

      const citationType = props['data-citation-type'] as RetrievalSourceType | undefined;
      const citationIndex = Number(props['data-citation-index'] || 0);
      // 🔧 P37: 只有显式使用 [知识库-1:图片] 格式时才渲染图片
      const showImage = props['data-citation-show-image'] === 'true';
      const handleBadgeNavigate = () => {
        if (citationType && citationIndex > 0 && onCitationClick) {
          onCitationClick(citationType, citationIndex);
        }
      };

      // 🔧 P37: 只在显式请求时渲染图片（[知识库-1:图片] 格式）
      // 支持 rag 和 multimodal 类型的图片渲染
      const imageInfo =
        showImage && (citationType === 'multimodal' || citationType === 'rag') && citationIndex > 0 && resolveCitationImage
          ? resolveCitationImage(citationType, citationIndex)
          : null;

      // 判断是否有可渲染的图片（直接 URL 或合法的 PDF/图片页面异步加载）
      const hasImage = Boolean(
        imageInfo && (imageInfo.url || canLoadCitationPdfPage(imageInfo))
      );
      const bareNumeric = props['data-citation-bare'] === 'true';

      // ★ 2026-01 修复：有图片时使用 div 块级容器；加载失败时安全降级为可点击引用角标
      // 注意：不展开 props 以避免原始 class 覆盖我们的 className
      if (hasImage && imageInfo) {
        return (
          <CitationImageBlock
            citationType={citationType}
            citationIndex={citationIndex}
            bareNumeric={bareNumeric}
            imageInfo={imageInfo}
            resolveImageSrc={resolveImageSrc}
            onNavigate={handleBadgeNavigate}
          />
        );
      }

      // 无图片时直接返回带 hover 预览的徽章（不再套外层 span）
      // 来源数据经 CitationSourceContext resolve（content.tsx 提供）
      return (
        <CitationBadgeWithPopover
          citationType={citationType}
          citationIndex={citationIndex}
          bareNumeric={bareNumeric}
          onNavigate={handleBadgeNavigate}
        />
      );
    },
    // 自定义链接处理，跨平台兼容
    a: function MarkdownLink({ href, children, node: _node, ...props }: any) {
      const { onLinkClick } = React.useContext(MarkdownRendererContext)!;
      const handleClick = async (e: React.MouseEvent) => {
        e.preventDefault();
        if (!href) return;

        const note = /^#ds-note-(note_[A-Za-z0-9_-]+)$/.exec(href);
        if (note) {
          const source = resolveChatPreviewSource(e.currentTarget);
          window.dispatchEvent(new CustomEvent('CHAT_OPEN_ATTACHMENT_PREVIEW', {
            detail: {
              type: 'note', id: note[1], title: e.currentTarget.textContent || note[1],
              ...((source.sourceSessionId || source.sourceMessageId) && source),
            },
          }));
          return;
        }

        // 如果有自定义处理函数，先调用它
        if (onLinkClick) {
          onLinkClick(href);
          return;
        }

        // 使用统一的跨平台链接打开函数
        await openUrl(href);
      };
      return (
        <a
          href={href}
          onClick={handleClick}
          className="text-primary underline cursor-pointer"
          {...props}
        >
          {children}
        </a>
      );
    },
  }), [renderMath, resolveImageSrc]);

  return (
    <MarkdownRendererContext.Provider value={runtime}>
      <div
        ref={bindContainer}
        className={`markdown-content ${className}`.trim()}
        onClick={handleCitationClick}
        onCopy={handleMarkdownCopyEvent}
      >
        <ReactMarkdown
          remarkPlugins={remarkPlugins}
          rehypePlugins={rehypePlugins}
          components={components}
        >
          {processedContent}
        </ReactMarkdown>
      </div>
    </MarkdownRendererContext.Provider>
  );
});

// renderMarkdownStatic 已移除（无消费方）：它是文件内唯一的 react-dom/server
// 依赖，删除后 renderToStaticMarkup 不再被打进 chat chunk。
