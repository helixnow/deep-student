/**
 * 笔记原生「导出 PDF / A4 打印」引擎：
 * - 复用 `readNoteMarkdown` 读取当前编辑器最新全文（包含未保存草稿）
 * - 纯函数构造自包含 A4 打印 HTML（含 `@page` 边距、矢量 KaTeX 样式、防孤立标题/跨页表格保护、可选 `<hr>` 强制分页）
 * - 通过隐藏同源 `<iframe>` 触发系统打印 / 另存为 PDF 并在结束后自动清理 DOM
 */
import { dstu } from '@/dstu';
import { readNoteMarkdown } from './noteDocxExport';
import { stripFrontMatter } from './noteDocxSpec';

export type PrintMarginPreset = 'standard' | 'compact' | 'cram';
export type PrintFontSizePreset = 'sm' | 'md' | 'lg';

export interface PrintMarginConfig {
  id: PrintMarginPreset;
  marginMm: number;
}

export interface PrintFontSizeConfig {
  id: PrintFontSizePreset;
  fontSizePt: number;
  lineHeight: number;
}

export const PRINT_MARGIN_PRESETS: Readonly<Record<PrintMarginPreset, PrintMarginConfig>> = {
  standard: { id: 'standard', marginMm: 18 },
  compact: { id: 'compact', marginMm: 12 },
  cram: { id: 'cram', marginMm: 10 },
};

export const PRINT_FONT_SIZE_PRESETS: Readonly<Record<PrintFontSizePreset, PrintFontSizeConfig>> = {
  sm: { id: 'sm', fontSizePt: 9.5, lineHeight: 1.5 },
  md: { id: 'md', fontSizePt: 10.5, lineHeight: 1.6 },
  lg: { id: 'lg', fontSizePt: 11.5, lineHeight: 1.68 },
};

export const A4_WIDTH_MM = 210;
export const A4_HEIGHT_MM = 297;
export const CSS_PX_PER_MM = 96 / 25.4;

const MEDIA_ANCHOR_RE = /\[媒体@[^\]:\s]+:((?:\d+:)?\d{1,2}:\d{2})\]/g;
const LEADING_H1_RE = /^\s*#\s+([^\r\n]+)(?:\r?\n|$)/;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizeTitleForDedup(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[\s()（）[\]【】《》_—–\-－|｜:：·]+/g, '');
}

/**
 * 清理打印前 Markdown：
 * - 去除 YAML front matter
 * - 将 `[媒体@id:mm:ss]` 锚点转为干净的 `[mm:ss]`
 * - 若首行一级标题与文档标题等价则去重，避免纸面出现重复主标题
 */
export function prepareNoteMarkdownForPrint(markdown: string, noteTitle?: string): string {
  let body = stripFrontMatter(markdown).replace(MEDIA_ANCHOR_RE, '[$1]').trim();
  const trimmedTitle = (noteTitle ?? '').trim();
  if (trimmedTitle) {
    const match = LEADING_H1_RE.exec(body);
    if (match) {
      const headingText = match[1].trim();
      if (
        headingText === trimmedTitle
        || normalizeTitleForDedup(headingText) === normalizeTitleForDedup(trimmedTitle)
      ) {
        body = body.slice(match[0].length).trimStart();
      }
    }
  }
  return body;
}

/**
 * 计算单页 A4 可打印内容高度（px）。
 * 传入实际渲染的内容区像素宽度 `contentWidthPx` 时按 A4 真实宽高比自动缩放，
 * 确保窄屏/分屏预览下也能准确换算真实 A4 页数。
 */
export function getA4PrintableHeightPx(marginMm: number, contentWidthPx?: number): number {
  const safeMargin = Number.isFinite(marginMm) ? Math.max(0, Math.min(marginMm, 50)) : 18;
  const printableWidthMm = Math.max(40, A4_WIDTH_MM - 2 * safeMargin);
  const printableHeightMm = Math.max(60, A4_HEIGHT_MM - 2 * safeMargin);
  const pxPerMm =
    contentWidthPx && Number.isFinite(contentWidthPx) && contentWidthPx > 0
      ? contentWidthPx / printableWidthMm
      : CSS_PX_PER_MM;
  return printableHeightMm * pxPerMm;
}

export interface EstimateA4PagesOptions {
  contentHeightPx: number;
  marginMm: number;
  contentWidthPx?: number;
  /** 开启 `<hr>` 手动分页时，每个逻辑分段的渲染高度（px） */
  sectionHeightsPx?: number[];
}

/**
 * 实时预估笔记将占用的 A4 页数（至少 1 页）。
 */
export function estimateA4PageCount(options: EstimateA4PagesOptions): number {
  const pageHeightPx = getA4PrintableHeightPx(options.marginMm, options.contentWidthPx);
  if (!Number.isFinite(pageHeightPx) || pageHeightPx <= 0) return 1;

  if (options.sectionHeightsPx && options.sectionHeightsPx.length > 0) {
    const total = options.sectionHeightsPx.reduce((sum, rawHeight) => {
      const safeHeight = Number.isFinite(rawHeight) && rawHeight > 0 ? rawHeight : 1;
      return sum + Math.max(1, Math.ceil(safeHeight / pageHeightPx));
    }, 0);
    return Math.max(1, total);
  }

  if (!Number.isFinite(options.contentHeightPx) || options.contentHeightPx <= 0) {
    return 1;
  }
  return Math.max(1, Math.ceil(options.contentHeightPx / pageHeightPx));
}

export interface LoadedNoteForPrint {
  title: string;
  markdown: string;
}

/**
 * 读取笔记最新正文（优先编辑器未保存全文）与标题。
 */
export async function loadNoteForPrint(
  noteId: string,
  fallbackTitle?: string,
  windowId?: string,
): Promise<LoadedNoteForPrint> {
  const [markdown, node] = await Promise.all([
    readNoteMarkdown(noteId, windowId),
    dstu.get(`/${noteId}`).catch(() => ({ ok: false as const })),
  ]);
  const resolvedTitle =
    (node.ok && typeof node.value?.name === 'string' && node.value.name.trim())
    || (fallbackTitle ?? '').trim();
  return { title: resolvedTitle, markdown };
}

export interface BuildNotePrintDocumentOptions {
  title: string;
  bodyHtml: string;
  marginMm: number;
  fontSizePt: number;
  lineHeight?: number;
  hrAsPageBreak: boolean;
  katexCss?: string;
  lang?: string;
}

/**
 * 构造自包含 A4 打印 HTML 文档（白底黑字、矢量 KaTeX、防跨页断裂与可选 `<hr>` 物理分页）。
 */
export function buildNotePrintDocumentHtml({
  title,
  bodyHtml,
  marginMm,
  fontSizePt,
  lineHeight = 1.6,
  hrAsPageBreak,
  katexCss = '',
  lang = 'zh-CN',
}: BuildNotePrintDocumentOptions): string {
  const safeMargin = Number.isFinite(marginMm) ? Math.max(5, Math.min(marginMm, 40)) : 18;
  const safeFontSize = Number.isFinite(fontSizePt) ? Math.max(7, Math.min(fontSizePt, 18)) : 10.5;
  const safeLineHeight = Number.isFinite(lineHeight) ? Math.max(1.2, Math.min(lineHeight, 2.2)) : 1.6;
  const safeTitle = escapeHtml(title.trim() || 'Note');
  const safeLang = escapeHtml(lang);
  const safeKatexCss = katexCss ? katexCss.replace(/<\s*\/\s*style/gi, '<\\/style') : '';

  const hrRule = hrAsPageBreak
    ? `hr {
        border: none;
        height: 0;
        margin: 0;
        padding: 0;
        background: transparent;
        break-after: page;
        page-break-after: always;
      }`
    : `hr {
        border: none;
        border-top: 1px solid #d4d4d8;
        margin: 12pt 0;
      }`;

  return `<!DOCTYPE html>
<html lang="${safeLang}">
<head>
<meta charset="utf-8">
<title>${safeTitle}</title>
${safeKatexCss ? `<style>${safeKatexCss}</style>\n` : ''}<style>
  @page {
    size: A4 portrait;
    margin: ${safeMargin}mm;
  }

  *, *::before, *::after {
    box-sizing: border-box;
  }

  html, body {
    margin: 0;
    padding: 0;
    background: #ffffff;
    color: #111111;
    color-scheme: light;
    font-family: "Noto Serif SC", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    font-size: ${safeFontSize}pt;
    line-height: ${safeLineHeight};
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }

  .note-print-doc {
    width: 100%;
    max-width: 100%;
    color: #111111;
    background: #ffffff;
    overflow-wrap: break-word;
  }

  .note-print-doc-title {
    margin: 0 0 10pt;
    padding-bottom: 6pt;
    border-bottom: 1.25pt solid #18181b;
    font-size: 1.65em;
    font-weight: 700;
    line-height: 1.28;
    color: #09090b;
  }

  h1, h2, h3, h4, h5, h6 {
    margin: 1.05em 0 0.45em;
    font-weight: 700;
    line-height: 1.32;
    color: #09090b;
    break-after: avoid;
    page-break-after: avoid;
  }

  h1 { font-size: 1.45em; }
  h2 { font-size: 1.25em; border-bottom: 0.75pt solid #e4e4e7; padding-bottom: 2.5pt; }
  h3 { font-size: 1.1em; }
  h4, h5, h6 { font-size: 1em; }

  p {
    margin: 0.45em 0;
    orphans: 3;
    widows: 3;
  }

  ul, ol {
    margin: 0.45em 0;
    padding-left: 1.6em;
  }

  li {
    margin: 0.2em 0;
  }

  blockquote {
    margin: 0.65em 0;
    padding: 0.45em 0.85em;
    border-left: 2.5pt solid #52525b;
    background: #f8f8f9;
    color: #27272a;
    break-inside: avoid;
    page-break-inside: avoid;
  }

  code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 0.88em;
    padding: 0.1em 0.3em;
    border-radius: 2pt;
    background: #f4f4f5;
    color: #18181b;
  }

  pre {
    margin: 0.65em 0;
    padding: 0.65em 0.85em;
    border: 0.75pt solid #d4d4d8;
    border-radius: 3pt;
    background: #fafafa;
    color: #18181b;
    white-space: pre-wrap;
    word-break: break-word;
    overflow: visible;
    break-inside: avoid;
    page-break-inside: avoid;
  }

  pre code {
    padding: 0;
    background: transparent;
    white-space: pre-wrap;
  }

  .code-block-wrapper {
    border: 0.75pt solid #d4d4d8;
    border-radius: 3pt;
    margin: 0.65em 0;
    background: #fafafa;
    break-inside: avoid;
    page-break-inside: avoid;
  }

  .code-block-header {
    padding: 3pt 8pt;
    border-bottom: 0.5pt solid #e4e4e7;
    font-size: 0.8em;
    color: #52525b;
    background: #f4f4f5;
  }

  .code-block-actions,
  .code-block-copy,
  [data-print-hide="true"] {
    display: none !important;
  }

  .table-wrapper,
  .table-scroll-area {
    width: 100%;
    max-width: 100%;
    overflow: visible !important;
    contain: none !important;
  }

  table {
    width: 100% !important;
    max-width: 100% !important;
    border-collapse: collapse;
    margin: 0.65em 0;
    font-size: 0.92em;
    break-inside: avoid;
    page-break-inside: avoid;
  }

  thead {
    display: table-header-group;
  }

  tr {
    break-inside: avoid;
    page-break-inside: avoid;
  }

  th, td {
    border: 0.75pt solid #3f3f46;
    padding: 4pt 6pt;
    text-align: left;
    vertical-align: top;
    color: #111111;
    overflow-wrap: break-word;
  }

  th {
    background: #f4f4f5;
    font-weight: 700;
  }

  img, svg {
    max-width: 100%;
    height: auto;
    break-inside: avoid;
    page-break-inside: avoid;
  }

  a {
    color: #111111;
    text-decoration: underline;
  }

  .math-scroll-wrapper,
  .math-scroll-area {
    width: 100%;
    max-width: 100%;
    overflow: visible !important;
    contain: none !important;
  }

  .katex-display {
    margin: 0.6em 0;
    overflow: visible;
    break-inside: avoid;
    page-break-inside: avoid;
  }

  .katex-display > span.katex:has(.tag) {
    display: block;
    min-width: 100%;
  }

  .katex-display span.katex-html:has(> .tag) {
    display: inline-flex;
    align-items: baseline;
    justify-content: flex-start;
    min-width: 100%;
  }

  .katex-display .katex-html:has(> .tag) > span:first-child {
    margin-left: auto;
  }

  .katex-display .katex-html:has(> .tag) > span.tag {
    position: static;
    flex-shrink: 0;
    margin-left: auto;
    padding-left: 1.25em;
  }

  ${hrRule}

  @media print {
    h1, h2, h3, h4, h5, h6 {
      break-after: avoid;
      page-break-after: avoid;
    }

    table, pre, blockquote, figure, img, .katex-display, .math-scroll-wrapper {
      break-inside: avoid;
      page-break-inside: avoid;
    }

    ${hrRule}
  }
</style>
</head>
<body>
<article class="note-print-doc">
${bodyHtml}
</article>
</body>
</html>`;
}

/**
 * 克隆已渲染的预览正文并清理非打印控件，返回干净的 HTML 字符串。
 */
export function extractPrintableBodyHtml(container: HTMLElement): string {
  const clone = container.cloneNode(true) as HTMLElement;
  clone.querySelectorAll('[data-print-hide="true"], .code-block-actions, .code-block-copy, button').forEach((el) => {
    el.remove();
  });
  return clone.innerHTML;
}

async function waitForFrameAssets(frameWindow: Window, timeoutMs = 1500): Promise<void> {
  const frameDoc = frameWindow.document;
  const tasks: Array<Promise<unknown>> = [];

  if (frameDoc.fonts && 'ready' in frameDoc.fonts) {
    tasks.push(frameDoc.fonts.ready.catch(() => undefined));
  }

  const images = Array.from(frameDoc.querySelectorAll('img'));
  for (const img of images) {
    if (img.complete) continue;
    tasks.push(
      new Promise<void>((resolve) => {
        const done = () => resolve();
        img.addEventListener('load', done, { once: true });
        img.addEventListener('error', done, { once: true });
      }),
    );
  }

  if (tasks.length === 0) return;

  await Promise.race([
    Promise.all(tasks),
    new Promise<void>((resolve) => {
      window.setTimeout(resolve, timeoutMs);
    }),
  ]);
}

/**
 * 通过隐藏同源 `<iframe>` 打印或另存为 PDF，打印完成后自动移除 iframe。
 */
export async function printNoteHtmlDocument(
  html: string,
  hostDocument: Document = document,
): Promise<boolean> {
  const iframe = hostDocument.createElement('iframe');
  iframe.setAttribute('aria-hidden', 'true');
  iframe.setAttribute('data-note-print-frame', 'true');
  iframe.style.position = 'fixed';
  iframe.style.width = '0';
  iframe.style.height = '0';
  iframe.style.border = '0';
  iframe.style.opacity = '0';
  iframe.style.pointerEvents = 'none';
  iframe.style.left = '-9999px';
  iframe.style.top = '0';

  hostDocument.body.appendChild(iframe);

  let cleanedUp = false;
  let fallbackTimer: number | null = null;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (fallbackTimer !== null) {
      window.clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    iframe.remove();
  };

  try {
    const frameWindow = iframe.contentWindow;
    const frameDoc = frameWindow?.document;
    if (!frameWindow || !frameDoc) {
      cleanup();
      throw new Error('Print frame is unavailable');
    }

    frameDoc.open();
    frameDoc.write(html);
    frameDoc.close();

    await waitForFrameAssets(frameWindow);

    frameWindow.addEventListener('afterprint', cleanup, { once: true });
    frameWindow.focus();
    frameWindow.print();

    // 兜底：部分浏览器/测试环境不会触发 afterprint，延后安全清理
    fallbackTimer = window.setTimeout(cleanup, 1200);
    return true;
  } catch (error) {
    cleanup();
    throw error;
  }
}
