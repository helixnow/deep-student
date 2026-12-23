import { preferredScrollBehavior } from '@/styles/motion-springs';
/**
 * DOCX 富文本预览组件
 * 使用 docx-preview 库将 DOCX 文档渲染为 HTML
 *
 * 观感参考常见办公文档网页预览 / macOS Quick Look：
 * - 灰色台面 + 白纸页面 + 柔和投影（暗色模式保持浅色纸面，文档原色不做重写，
 *   与 Word/快速查看的行为一致，彩色文字、品牌色完整保真）
 * - 字号缩放通过 calc(原字号 × --docx-font-scale) 实现，不破坏文档内部字号层级
 * - 所有组件样式以实例唯一的 data-docx-instance 属性作用域隔离，多实例互不影响
 *
 * 工具栏已移至 FileContentView 统一管理
 */

import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { parseAsync, renderDocument } from 'docx-preview';
import { FileX } from '@phosphor-icons/react';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import { Skeleton } from '@/components/ui/shad/Skeleton';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import {
  normalizeBase64,
  decodeBase64ToArrayBuffer,
  waitForNextFrame,
} from './previewUtils';
import { inspectOfficeZipContainer } from './officeZipContainer';
import { sanitizeRenderedDom } from './sanitizeRenderedDom';
import { sanitizeDocxGeneratedStyles } from './sanitizeGeneratedStyles';
import { layoutWordColumns, prepareWordPagination } from './office/wordPagination';
import { MATHML, OFFICE_MATH, renderOfficeMath } from './officeMath';
import { getAppKernel } from '@/ui-kernel/bootstrap';
import type { CustomSemanticAnchor } from '@/ui-kernel/contracts/interop';
import { wordSelectionTarget, wordSelectionText } from './office/wordSelection';

const CORRUPT_ARCHIVE_ERROR_RE =
  /end of central directory|corrupted zip|corrupt|invalid signature|bad compressed|unexpected eof|invalid stored block|invalid distance|invalid literal|unknown compression/i;

/** 字号缩放变量名：生成样式与内联样式统一改写为 calc(原值 × var(FONT_SCALE_VAR)) */
const FONT_SCALE_VAR = '--docx-font-scale';

/** 台面四周留白（px）；autoScale 计算时需从可用宽度中扣除水平部分 */
const DESK_PADDING_X = 32;
const DESK_PADDING_Y = 28;
/** 移动端（<768px）收窄台面留白：375px 视口下 64px 水平留白会把
 *  A4 页的 autoScale 压到 ~0.39，正文字号过小；收窄后可读宽度 +8% */
const DESK_PADDING_X_MOBILE = 12;
const DESK_PADDING_Y_MOBILE = 16;
/** 文档 XML 省略显式页边距（w:pgMar）时的纸面兜底内边距（px），防止段落贴死纸张 x=0 左边缘；
 *  当 XML 带 pgMar 时 docx-preview 写入 section 内联 style，特异度高于默认规则自动优先生效 */
const PAGE_FALLBACK_PADDING_X = 32;
const PAGE_FALLBACK_PADDING_Y = 28;
const PAGE_FALLBACK_PADDING_X_MOBILE = 16;
const PAGE_FALLBACK_PADDING_Y_MOBILE = 20;

const STATIC_MATH_TAGS = new Set([
  'math', 'mrow', 'mi', 'mn', 'mo', 'ms', 'mtext', 'mfrac', 'msqrt', 'mroot',
  'msub', 'msup', 'msubsup', 'munder', 'mover', 'munderover', 'mtable', 'mtr', 'mtd',
]);

/** Rebuild presentation MathML only. Never copy attributes, foreign nodes or HTML. */
function staticMath(source: Element): Element {
  const tag = source.localName;
  // docx-preview emits <ms> for ordinary runs, including nested runs in exponent tokens.
  const name = (tag === 'ms' || tag === 'mn' || tag === 'mo') && source.childElementCount
    ? 'mrow' : tag === 'ms' ? 'mtext' : tag;
  const result = source.ownerDocument.createElementNS(MATHML, name);
  for (const child of Array.from(source.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      result.append(child.textContent ?? '');
    } else if (child instanceof Element && child.namespaceURI === MATHML && STATIC_MATH_TAGS.has(child.localName)) {
      result.append(staticMath(child));
    }
  }
  return result;
}

interface WordDocumentPart {
  _xmlDocument?: XMLDocument;
  parseXml?(root: Element): void;
}

// Writer can save adjacent images in a single w:r. docx-preview replaces
// all preceding run children when it encounters a drawing. Separate these
// runs in the parser's in-memory XML, retaining the run formatting.
function separateWordDrawings(xml: XMLDocument) {
  let changed = false;
  for (const drawing of Array.from(xml.getElementsByTagNameNS(xml.documentElement.namespaceURI, 'drawing'))) {
    const run = drawing.parentElement;
    const prior = drawing.previousElementSibling;
    if (run?.localName !== 'r' || !prior || prior.localName === 'rPr') continue;
    const leading = run.cloneNode(false);
    const format = run.firstElementChild?.localName === 'rPr' ? run.firstElementChild : null;
    while (run.firstChild && run.firstChild !== drawing) leading.appendChild(run.firstChild);
    if (format) run.prepend(format.cloneNode(true));
    run.before(leading);
    changed = true;
  }
  return changed;
}

interface WordEquation {
  source: Element;
  alignment?: 'left' | 'center' | 'right';
}

function displayAlignment(source: Element): WordEquation['alignment'] {
  const group = source.parentElement;
  const paragraph = group?.parentElement;
  if (group?.localName !== 'oMathPara' || paragraph?.localName !== 'p') return;
  // 有正文、题号或多段算式时仍留在原行，避免单独居中拆散上下文。
  if (group.getElementsByTagNameNS(OFFICE_MATH, 'oMath').length !== 1 ||
    Array.from(paragraph.children).some(node =>
      node !== group && node.localName !== 'pPr' && (node.textContent?.trim() || node.localName === 'r'))) return;
  const jc = group.getElementsByTagNameNS(OFFICE_MATH, 'jc')[0]?.getAttributeNS(OFFICE_MATH, 'val') ??
    paragraph.getElementsByTagNameNS(paragraph.namespaceURI, 'jc')[0]?.getAttributeNS(paragraph.namespaceURI, 'val');
  return jc === 'left' || jc === 'right' ? jc : 'center';
}

// docx-preview 0.3.7 遇到单侧积分、缺省根次或没有 dPr 的括号会在
// 生成 DOM 时中断整份文档。复用 keepOrigin 的 XML，在排版前用简单
// 数学文本占位。按部件中的原始位置标识，可处理被跳过的修订和重复页眉。
function prepareDocxParts(parts: WordDocumentPart[] = []): Map<string, WordEquation> {
  const expressions = new Map<string, WordEquation>();
  for (const part of parts) {
    const xml = part._xmlDocument;
    if (!xml || !part.parseXml) continue;
    if (!['document', 'hdr', 'ftr', 'footnotes', 'endnotes', 'comments'].includes(xml.documentElement.localName)) continue;
    const equations = Array.from(xml.getElementsByTagNameNS(OFFICE_MATH, 'oMath'));
    const drawingsChanged = separateWordDrawings(xml);
    if (!equations.length && !drawingsChanged) continue;
    for (const equation of equations) {
      const key = 'docx-math-' + expressions.size;
      expressions.set(key, { source: equation, alignment: displayAlignment(equation) });
      const placeholder = xml.createElementNS(OFFICE_MATH, 'm:oMath');
      const run = xml.createElementNS(OFFICE_MATH, 'm:r');
      const text = xml.createElementNS(OFFICE_MATH, 'm:t');
      text.textContent = key;
      run.append(text);
      placeholder.append(run);
      equation.replaceWith(placeholder);
    }
    part.parseXml(xml.documentElement);
  }
  return expressions;
}

function sanitizeDocxContent(container: HTMLElement, expressions: Map<string, WordEquation>): void {
  // The renderer nests drawing DIVs inside runs. Serializing that DOM for
  // sanitization would close the paragraph before the image, losing alignment
  // and introducing an extra empty paragraph after it.
  for (const drawing of container.querySelectorAll<HTMLElement>('p div:has(> img)')) {
    const inline = container.ownerDocument.createElement('span');
    inline.style.cssText = drawing.style.cssText;
    inline.className = drawing.className;
    inline.append(...Array.from(drawing.childNodes));
    drawing.replaceWith(inline);
  }
  // The shared HTML sanitizer drops the entire MathML subtree. Only inert placeholders
  // pass through the HTML parser. The restored nodes never pass through innerHTML.
  const formulas = Array.from(container.getElementsByTagNameNS(MATHML, 'math'));
  const slots = new Map<string, Element>();
  const selector = 'span[data-section^="docx-formula-"]';
  if (formulas.length) {
    container.querySelectorAll(selector).forEach(item => item.removeAttribute('data-section'));
    for (const formula of formulas) {
      if (!container.contains(formula)) continue;
      const slot = container.ownerDocument.createElement('span');
      slot.dataset.section = 'docx-formula-' + slots.size;
      const entry = expressions.get(formula.firstElementChild?.textContent ?? '');
      const rendered = entry ? renderOfficeMath(entry.source, !!entry.alignment) : staticMath(formula);
      if (entry?.alignment) {
        rendered.setAttribute('display', 'block');
        rendered.setAttribute('displaystyle', 'true');
        rendered.setAttribute('data-align', entry.alignment);
      }
      slots.set(slot.dataset.section, rendered);
      formula.replaceWith(slot);
    }
  }
  sanitizeRenderedDom(container);
  if (!slots.size) return;
  for (const slot of Array.from(container.querySelectorAll<HTMLSpanElement>(selector))) {
    const formula = slots.get(slot.dataset.section ?? '');
    if (formula && slot.parentElement instanceof HTMLElement) slot.replaceWith(formula);
  }
}

/**
 * 将 docx-preview 写在元素内联样式里的 font-size 改写为
 * calc(原值 × var(--docx-font-scale))，与生成样式的改写策略保持一致，
 * 这样字号缩放对"直接格式化"的文本段同样生效且不抹平层级。
 */
function applyInlineFontScale(root: HTMLElement): void {
  for (const el of Array.from(root.querySelectorAll<HTMLElement>('[style*="font-size"]'))) {
    const value = el.style.fontSize;
    if (!value || value.includes(FONT_SCALE_VAR)) continue;
    el.style.fontSize = `calc(${value} * var(${FONT_SCALE_VAR}, 1))`;
  }
}

interface DrawingNode {
  type: string;
  children?: DrawingNode[];
  src?: string;
  cssStyle?: Record<string, string>;
}

// docx-preview represents wrapNone as a zero-size relative box and discards
// page alignment. Recover the page-relative background inside its own part,
// so a repeated header uses the same position on every sheet.
function positionPageBackgrounds(parts: { _xmlDocument?: XMLDocument; rootElement?: DrawingNode }[] = []) {
  const wp = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  for (const { _xmlDocument: xml, rootElement } of parts) {
    if (!xml || !rootElement || !['header', 'footer'].includes(rootElement.type)) continue;
    const images = new Map<string, DrawingNode[]>();
    const visit = (node: DrawingNode) => {
      const image = node.children?.[0];
      if (node.type === 'drawing' && image?.src && node.cssStyle?.width === '0px') {
        const drawings = images.get(image.src) ?? [];
        drawings.push(node);
        images.set(image.src, drawings);
      }
      node.children?.forEach(visit);
    };
    visit(rootElement);
    for (const anchor of Array.from(xml.getElementsByTagNameNS(wp, 'anchor'))) {
      if (!anchor.getElementsByTagNameNS(wp, 'wrapNone').length) continue;
      const id = anchor.getElementsByTagNameNS('*', 'blip')[0]?.getAttributeNS(rel, 'embed');
      // One image relationship can be reused by both foreground and background.
      const drawing = id && images.get(id)?.shift();
      if (!['1', 'true', 'on'].includes(anchor.getAttribute('behindDoc') ?? '')) continue;
      if (!drawing || !drawing.cssStyle || !drawing.children?.[0]?.cssStyle) continue;
      const horizontal = anchor.getElementsByTagNameNS(wp, 'positionH')[0];
      const vertical = anchor.getElementsByTagNameNS(wp, 'positionV')[0];
      if (horizontal?.getAttribute('relativeFrom') !== 'page' || vertical?.getAttribute('relativeFrom') !== 'page') continue;
      const x = horizontal.getElementsByTagNameNS(wp, 'align')[0]?.textContent;
      const y = vertical.getElementsByTagNameNS(wp, 'align')[0]?.textContent;
      const dx = x === 'center' ? 50 : x === 'right' ? 100 : 0;
      const dy = y === 'center' ? 50 : y === 'bottom' ? 100 : 0;
      const { width, height } = drawing.children[0].cssStyle;
      Object.assign(drawing.cssStyle, {
        position: 'absolute', width, height, zIndex: '-1', pointerEvents: 'none',
        left: x ? `${dx}%` : drawing.cssStyle.left,
        top: y ? `${dy}%` : drawing.cssStyle.top,
        transform: `translate(-${dx}%, -${dy}%)`,
      });
    }
  }
}

// A Word section can contain many unrelated tables. The horizontal overflow
// of one table must not shift the surrounding paragraphs or the other tables.
function isolateTableScroll(root: HTMLElement) {
  for (const table of root.querySelectorAll('article > table, header > table, footer > table')) {
    const wrapper = root.ownerDocument.createElement('div');
    wrapper.className = 'docx-table-scroll';
    table.before(wrapper);
    wrapper.append(table);
  }
}

/** 加载骨架屏的"纸面文本行"宽度序列（模拟标题 + 段落节奏） */
const SKELETON_LINES = [
  'w-3/5', 'w-full', 'w-full', 'w-11/12', 'w-full', 'w-4/5',
  'w-full', 'w-2/3', 'w-full', 'w-full', 'w-5/6', 'w-1/2',
] as const;

interface DocxPreviewProps {
  resourceId?: string;
  isActive?: boolean;
  focusScopeId?: string;
  wordTarget?: CustomSemanticAnchor;
  /** Base64 编码的 DOCX 文件内容 */
  base64Content: string;
  /** 文件名 */
  fileName: string;
  /** 自定义类名 */
  className?: string;
  /** 外部控制：缩放比例（由 FileContentView 管理） */
  zoomScale?: number;
  /** 外部控制：字号比例（由 FileContentView 管理） */
  fontScale?: number;
  /** 工作台分屏使用预览区域的断点，独立挂载时沿用视口。 */
  narrowPane?: boolean;
}

/**
 * DOCX 富文本预览组件
 * 将 DOCX 文件渲染为可视化的 HTML 内容
 */
export const DocxPreview: React.FC<DocxPreviewProps> = ({
  resourceId,
  isActive = true,
  focusScopeId,
  wordTarget,
  base64Content,
  fileName,
  className = '',
  zoomScale: externalZoomScale,
  fontScale: externalFontScale,
  narrowPane,
}) => {
  const { t } = useTranslation(['learningHub']);
  const isMobile = useIsMobile();
  const isNarrow = narrowPane ?? isMobile;
  const deskPaddingX = isNarrow ? DESK_PADDING_X_MOBILE : DESK_PADDING_X;
  const deskPaddingY = isNarrow ? DESK_PADDING_Y_MOBILE : DESK_PADDING_Y;
  const pageFallbackPaddingX = isNarrow ? PAGE_FALLBACK_PADDING_X_MOBILE : PAGE_FALLBACK_PADDING_X;
  const pageFallbackPaddingY = isNarrow ? PAGE_FALLBACK_PADDING_Y_MOBILE : PAGE_FALLBACK_PADDING_Y;
  // 观察尺寸变化时始终扣除当前台面留白。
  const deskPaddingXRef = useRef(deskPaddingX);
  deskPaddingXRef.current = deskPaddingX;
  const containerRef = useRef<HTMLDivElement>(null);
  // ★ 独立的样式容器：docx-preview 生成的 <style> 不能进入 sanitizeRenderedDom
  //   （其 ALLOWED_TAGS 不含 style，混在内容容器里会被整体剥离，导致文档失去
  //   段落/表格/字体等样式）。样式为库生成的 CSS，与文档原始 HTML 隔离，安全。
  const styleContainerRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const handledWordTarget = useRef<CustomSemanticAnchor>();
  const renderTokenRef = useRef(0);
  const [isLoading, setIsLoading] = useState(true);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const error = errorKey ? t(errorKey) : null;
  const [autoScale, setAutoScale] = useState(1);
  const [pageInfo, setPageInfo] = useState<{ current: number; total: number }>({ current: 1, total: 0 });
  const [indicatorVisible, setIndicatorVisible] = useState(false);
  const indicatorTimerRef = useRef<number | undefined>(undefined);

  // 实例级作用域标识：组件样式与文档生成样式都以此属性隔离，
  // 多个 DocxPreview 并存（分屏、多窗口）时互不污染
  const reactId = useId();
  const instanceId = useMemo(() => `docx-${reactId.replace(/[^a-zA-Z0-9_-]/g, '')}`, [reactId]);
  const scopeSelector = `[data-docx-instance="${instanceId}"]`;

  // 使用外部控制值，未提供则使用默认值 1
  const zoomScale = externalZoomScale ?? 1;
  const fontScale = externalFontScale ?? 1;

  const effectiveScale = useMemo(
    () => Number((autoScale * zoomScale).toFixed(3)),
    [autoScale, zoomScale]
  );

  // 按纸张实际缩放量补偿字号。平板分屏可能比竖屏手机还窄。
  // 让常见的 12pt 正文尽量保持 12px，同时限制重排幅度。
  const fitFontScale = Math.min(1.8, Math.max(1, 0.75 / autoScale));
  const effectiveFontScale = useMemo(
    () => Number((fontScale * fitFontScale).toFixed(3)),
    [fontScale, fitFontScale]
  );

  useEffect(() => {
    if (!containerRef.current) return;

    let isMounted = true;
    const renderToken = ++renderTokenRef.current;
    const container = containerRef.current;
    const styleContainer = styleContainerRef.current;

    const renderDocx = async () => {
      setIsLoading(true);
      setErrorKey(null);
      setPageInfo({ current: 1, total: 0 });

      try {
        setAutoScale(1);
        const normalizedBase64 = normalizeBase64(base64Content);
        if (!normalizedBase64) {
          if (isMounted && renderToken === renderTokenRef.current) {
            setErrorKey('learningHub:docPreview.emptyContent');
            setIsLoading(false);
          }
          return;
        }

        await waitForNextFrame();
        if (!isMounted || renderToken !== renderTokenRef.current) return;

        // 解码 Base64 为 ArrayBuffer
        const arrayBuffer = decodeBase64ToArrayBuffer(normalizedBase64);

        // 提前识别加密/旧版二进制/截断损坏/非 Office 文件，并裁切 ZIP 尾随良性填充字节
        const { issue: containerIssue, normalizedBuffer } = inspectOfficeZipContainer(arrayBuffer);
        if (containerIssue) {
          if (isMounted && renderToken === renderTokenRef.current) {
            const key =
              containerIssue === 'encrypted-or-legacy'
                ? 'learningHub:officePreview.encryptedOrLegacy'
                : containerIssue === 'truncated'
                  ? 'learningHub:officePreview.corruptedOrTruncated'
                  : 'learningHub:officePreview.invalidFormat';
            setErrorKey(key);
            setIsLoading(false);
          }
          return;
        }

        if (!isMounted || renderToken !== renderTokenRef.current) return;

        // 清空容器
        container.innerHTML = '';
        if (styleContainer) styleContainer.innerHTML = '';

        // ★ 内容与样式都渲染进离屏容器（experimental=false 时 renderDocument
        //   不做布局测量，离屏渲染安全）。这样进行中的旧渲染任务永远
        //   触碰不到真实 DOM：切换文件时若旧文档解析得慢、在新渲染开始后才
        //   完成，其"未经消毒"的输出只会写进已被丢弃的离屏节点，而不会
        //   晚到覆盖页面（消毒步骤因 token 过期被跳过的竞态由此根除）
        const detachedContent = document.createElement('div');
        const detachedStyleContainer = document.createElement('div');
        const options = {
          className: 'docx-preview',
          inWrapper: true,
          ignoreWidth: false,
          ignoreHeight: false, // 仅设置 min-height，短封面保留纸高，长正文仍可自然伸展
          ignoreFonts: false,
          breakPages: true,
          ignoreLastRenderedPageBreak: true,
          experimental: false,
          trimXmlDeclaration: true,
          useBase64URL: true, // 使用 base64 URL 处理图片
          renderHeaders: true,
          renderFooters: true,
          renderFootnotes: true,
          renderEndnotes: true,
          renderComments: true,
          renderAltChunks: false,
          // 复用库已解析的 OOXML，避免为还原上下标再次解压移动端文档。
          keepOrigin: true,
          debug: false,
        };
        const source = await parseAsync(normalizedBuffer, options);
        if (!isMounted || renderToken !== renderTokenRef.current) return;
        const expressions = prepareDocxParts(source?.parts);
        positionPageBackgrounds(source?.parts);
        prepareWordPagination(source?.documentPart?.body);
        await renderDocument(source, detachedContent, detachedStyleContainer, options);

        if (isMounted && renderToken === renderTokenRef.current) {
          // ★ 渲染后使用 DOMPurify 进行完整安全消毒（移除危险标签+属性+协议）
          sanitizeDocxContent(detachedContent, expressions);
          isolateTableScroll(detachedContent);
          layoutWordColumns(detachedContent);
          // 字号缩放：内联 font-size 改写为 calc(原值 × 缩放变量)，保留文档层级
          applyInlineFontScale(detachedContent);
          // 消毒完成后才一次性提交进真实 DOM
          container.replaceChildren(...Array.from(detachedContent.childNodes));
          if (styleContainer) {
            styleContainer.replaceChildren(...sanitizeDocxGeneratedStyles(detachedStyleContainer, {
              scope: scopeSelector,
              fontScaleVar: FONT_SCALE_VAR,
            }));
          }
          setIsLoading(false);
        }
      } catch (err: unknown) {
        const rawMessage = err instanceof Error ? err.message : '';
        if (isMounted && renderToken === renderTokenRef.current) {
          debugLog.warn('[DocxPreview] Failed to render DOCX:', err);
          container.replaceChildren();
          styleContainer?.replaceChildren();
          setErrorKey(
            CORRUPT_ARCHIVE_ERROR_RE.test(rawMessage)
              ? 'learningHub:officePreview.corruptedOrTruncated'
              : 'learningHub:docPreview.renderDocxFailed',
          );
          setIsLoading(false);
        }
      }
    };

    void renderDocx();

    return () => {
      isMounted = false;
      renderTokenRef.current += 1;
      // 清空容器内容（使用 effect 内捕获的引用，避免 cleanup 时 ref 已变化）
      container.innerHTML = '';
      if (styleContainer) styleContainer.innerHTML = '';
    };
  }, [base64Content, scopeSelector]);

  // 渲染完成后一次性提交文档。在移除骨架屏的同一帧计算纸张宽度，
  // 避免手机先显示原宽页面再缩小。图片加载和面板调整由同一个观察器处理。
  useLayoutEffect(() => {
    if (isLoading || error) return;
    const viewport = viewportRef.current;
    const target = containerRef.current?.querySelector<HTMLElement>('.docx-preview-wrapper, .docx-wrapper');
    if (!viewport || !target) return;

    const updateScale = () => {
      const availableWidth = viewport.clientWidth - deskPaddingXRef.current * 2;
      const contentWidth = target.scrollWidth || target.clientWidth;
      if (availableWidth <= 0 || !contentWidth) return;
      const nextAutoScale = Math.min(1, availableWidth / contentWidth);
      setAutoScale(Number(nextAutoScale.toFixed(3)));
    };
    updateScale();
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(updateScale);
    });
    observer.observe(viewport);
    observer.observe(target);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [isLoading, error, deskPaddingX]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || isLoading || error) return;
    const copy = (event: ClipboardEvent) => {
      const selection = window.getSelection();
      if (event.defaultPrevented || !selection?.rangeCount || selection.isCollapsed || !event.clipboardData) return;
      const range = selection.getRangeAt(0);
      if (!container.contains(range.commonAncestorContainer)) return;
      const raw = selection.toString().trim();
      const { text } = wordSelectionText(range, raw, t('learningHub:officeSelection.formulaUnavailable'));
      if (text === raw) return;
      event.clipboardData.setData('text/plain', text);
      event.preventDefault();
    };
    container.ownerDocument.addEventListener('copy', copy);
    return () => container.ownerDocument.removeEventListener('copy', copy);
  }, [isLoading, error, t]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !resourceId || !isActive || isLoading || error) return;
    const reveal = (anchor: CustomSemanticAnchor) => {
      const target = wordSelectionTarget(container, anchor);
      if (!target) return false;
      target.scrollIntoView?.({ block: 'center', inline: 'nearest' });
      target.animate?.([{ backgroundColor: 'rgba(250, 204, 21, 0.5)' }, { backgroundColor: 'transparent' }], 1800);
      return true;
    };
    const frame = wordTarget && wordTarget !== handledWordTarget.current ? requestAnimationFrame(() => {
      if (reveal(wordTarget)) handledWordTarget.current = wordTarget;
    }) : undefined;
    const off = getAppKernel().anchors.registerAnchorRevealHandler('custom', {
      scopeId: focusScopeId,
      canHandle: anchor => anchor.namespace === 'office' && anchor.resourceId === resourceId &&
        anchor.locator.startsWith('docx:') ? 'exact-focused' : false,
      reveal: (anchor, { signal }) => !signal?.aborted && reveal(anchor),
    });
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      off();
    };
  }, [resourceId, focusScopeId, isActive, wordTarget, isLoading, error]);

  // 页码跟踪：IntersectionObserver 用视口中线判定当前页
  useEffect(() => {
    if (isLoading || error) return;
    const container = containerRef.current;
    const viewport = viewportRef.current;
    if (!container || !viewport) return;

    const sections = Array.from(
      container.querySelectorAll<HTMLElement>('section.docx-preview, section.docx')
    );
    setPageInfo({ current: 1, total: sections.length });
    if (sections.length < 2) return;

    const renderToken = renderTokenRef.current;
    const observer = new IntersectionObserver(
      (entries) => {
        if (renderToken !== renderTokenRef.current) return;
        if (viewport.scrollTop <= 0) {
          setPageInfo(prev => prev.current === 1 ? prev : { ...prev, current: 1 });
          return;
        }
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const index = sections.indexOf(entry.target as HTMLElement);
          if (index < 0) continue;
          setPageInfo((prev) =>
            prev.current === index + 1 ? prev : { ...prev, current: index + 1 }
          );
        }
      },
      // 收窄根边界为视口中部的窄带，与其相交的 section 即"当前页"
      { root: viewport, rootMargin: '-45% 0px -45% 0px', threshold: 0 }
    );
    sections.forEach((section) => observer.observe(section));

    return () => observer.disconnect();
  }, [isLoading, error, base64Content]);

  // 页码浮标：翻页时短暂浮现，随后淡出（不打断阅读）
  useEffect(() => {
    const viewport = viewportRef.current;
    if (isLoading || error || pageInfo.total <= 1 || !viewport || viewport.scrollHeight <= viewport.clientHeight) {
      setIndicatorVisible(false);
      return;
    }
    setIndicatorVisible(true);
    window.clearTimeout(indicatorTimerRef.current);
    indicatorTimerRef.current = window.setTimeout(() => setIndicatorVisible(false), 1600);
    return () => window.clearTimeout(indicatorTimerRef.current);
  }, [pageInfo, isLoading, error]);

  // 键盘滚动支持：OverlayScrollbars 的视口不在焦点链上，浏览器不会自动
  // 将按键滚动路由过去，这里手动映射 PageUp/PageDown/Home/End
  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const viewport = viewportRef.current;
    if (!viewport || e.ctrlKey || e.metaKey || e.altKey) return;
    const pageHeight = viewport.clientHeight * 0.9;
    switch (e.key) {
      case 'PageDown':
        viewport.scrollBy({ top: pageHeight, behavior: preferredScrollBehavior() });
        break;
      case 'PageUp':
        viewport.scrollBy({ top: -pageHeight, behavior: preferredScrollBehavior() });
        break;
      case 'Home':
        viewport.scrollTo({ top: 0, behavior: preferredScrollBehavior() });
        break;
      case 'End':
        viewport.scrollTo({ top: viewport.scrollHeight, behavior: preferredScrollBehavior() });
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  // 注意：出错时不能整体卸载渲染容器（containerRef 需保持挂载，
  // 否则切换到正常文件后 effect 因拿不到容器而无法恢复渲染）
  return (
    <div
      className={`relative min-h-0 overflow-hidden ${className}`}
      data-docx-instance={instanceId}
      aria-busy={isLoading && !error}
      role="region"
      aria-label={fileName ? t('learningHub:docPreview.docxPreviewLabel', { name: fileName }) : t('learningHub:docPreview.docxPreviewDefault')}
      tabIndex={0}
      onKeyDown={handleKeyDown}
    >
      {isLoading && !error && (
        <div
          className="absolute inset-0 z-10 flex justify-center overflow-hidden"
          style={{
            background: 'var(--docx-desk)',
            padding: `${deskPaddingY}px ${deskPaddingX}px 0`,
          }}
          role="status"
          aria-label={t('learningHub:docPreview.loadingDocument')}
        >
          {/* 纸张形状的骨架屏：与真实页面同款台面留白/纸面/投影，
              宽度对齐 A4 默认页宽（794px@96dpi），加载完成后无缝过渡 */}
          <div
            className="flex aspect-[210/297] w-full max-w-[794px] flex-col gap-3 rounded-[2px] px-10 py-12"
            style={{ background: 'var(--docx-paper)', boxShadow: 'var(--docx-page-shadow)' }}
            aria-hidden="true"
          >
            {SKELETON_LINES.map((width, index) => (
              <Skeleton
                key={index}
                className={`${index === 0 ? 'mb-3 h-5' : 'h-3'} ${width}`}
              />
            ))}
          </div>
        </div>
      )}
      {error && (
        <div
          className="absolute inset-0 z-10 flex items-center justify-center overflow-auto p-4"
          style={{ background: 'var(--docx-desk)' }}
          role="alert"
        >
          <div className="flex max-w-sm flex-col items-center gap-2 text-center">
            <FileX size={40} weight="thin" className="mb-1 text-muted-foreground" aria-hidden="true" />
            <p className="text-sm font-medium text-foreground">
              {t('learningHub:docPreview.cannotPreviewDoc')}
            </p>
            <p className="text-xs text-muted-foreground">{error}</p>
          </div>
        </div>
      )}
      {/* docx-preview 生成的文档样式（<style> 标签），与被消毒的内容容器隔离 */}
      <div ref={styleContainerRef} aria-hidden="true" />
      <CustomScrollArea
        className="docx-container h-full min-h-0"
        orientation="both"
        viewportRef={viewportRef}
      >
        <div
          ref={containerRef}
          className={`docx-content-wrapper${!isLoading && !error ? ' ui-rise-in' : ''}`}
          style={{
            ['--docx-scale' as string]: effectiveScale.toString(),
            ['--docx-manual-font-scale' as string]: fontScale.toString(),
            [FONT_SCALE_VAR as string]: effectiveFontScale.toString(),
          } as React.CSSProperties}
        />
      </CustomScrollArea>
      {/* 页码浮标：内联小浮标（非模态），翻页时浮现后自动淡出 */}
      {!isLoading && !error && pageInfo.total > 1 && (
        <div
          data-wb-blur-surface
          className={`pointer-events-none absolute bottom-4 left-1/2 z-10 -translate-x-1/2 rounded-full border border-border bg-background/90 px-3 py-1 text-xs tabular-nums text-muted-foreground shadow-sm backdrop-blur-sm transition-opacity duration-150 ${indicatorVisible ? 'opacity-100' : 'opacity-0'}`}
          aria-hidden={!indicatorVisible}
        >
          {t('learningHub:docPreview.pageIndicator', { current: pageInfo.current, total: pageInfo.total })}
        </div>
      )}
      <style>{`
        /* ============ 台面 / 纸面 / 墨色（语义变量组合，无硬编码色值） ============
           暗色模式沿用 Word 网页版与 macOS Quick Look 的策略：纸面保持浅色，
           文档原有的彩色文字、品牌色、高亮不做任何重写，保真且天然可读 */
        ${scopeSelector} {
          --docx-desk: hsl(var(--muted));
          --docx-paper: hsl(var(--background));
          --docx-ink: hsl(var(--foreground));
          --docx-page-shadow:
            0 1px 2px hsl(var(--foreground) / 0.08),
            0 8px 24px hsl(var(--foreground) / 0.08);
          background: var(--docx-desk);
        }
        :root.dark ${scopeSelector} {
          --docx-desk: hsl(var(--card));
          --docx-paper: hsl(var(--foreground));
          --docx-ink: hsl(var(--background));
          --docx-page-shadow:
            0 1px 3px hsl(var(--background) / 0.7),
            0 10px 28px hsl(var(--background) / 0.55);
        }

        /* 内容容器：台面留白 + 水平居中 */
        ${scopeSelector} .docx-content-wrapper {
          min-height: 200px;
          overflow: visible;
          width: max-content;
          margin: 0 auto;
          padding: ${deskPaddingY}px ${deskPaddingX}px;
        }

        /* docx-preview 外层包装（可能带内联 padding）
           注意：docx-preview 库根据 className 配置生成 .{className}-wrapper，
           当前配置 className='docx-preview' → 生成 .docx-preview-wrapper
           同时兼容默认的 .docx-wrapper 以防配置变化

           缩放使用 zoom 而非 transform:scale——zoom 参与布局，
           垂直/水平滚动范围随缩放同步变化，不会出现
           缩小后残留空白滚动区域、放大后底部内容无法滚动到的问题 */
        ${scopeSelector} .docx-preview-wrapper,
        ${scopeSelector} .docx-wrapper {
          padding: 0 !important;
          margin: 0;
          background: transparent !important;
          box-shadow: none !important;
          width: max-content;
          max-width: none;
          box-sizing: border-box;
          overflow: visible;
          zoom: var(--docx-scale, 1);
        }

        /* 页面分节 = 一张白纸：柔和投影 + 页间距 + 渐进渲染
           （content-visibility 让离屏页面跳过排版渲染，大文档滚动丝滑；
           选择器特异度需压过库注入的默认 section 样式，保证暗色纸面生效） */
        ${scopeSelector} .docx-preview-wrapper > section.docx-preview,
        ${scopeSelector} .docx-wrapper > section.docx {
          background: var(--docx-paper);
          box-shadow: var(--docx-page-shadow);
          border: none;
          border-radius: 2px;
          padding: ${pageFallbackPaddingY}px ${pageFallbackPaddingX}px;
          margin-bottom: 28px;
          box-sizing: border-box;
          isolation: isolate;
          overflow-wrap: anywhere;
          content-visibility: auto;
          contain-intrinsic-size: auto 794px auto 1123px;
        }
        /* 显式页高的横向纸张不应先占用一张竖版 A4 的空间。 */
        ${scopeSelector} :is(section.docx-preview, section.docx)[style*="min-height"] {
          contain-intrinsic-height: auto 0px;
        }

        /* 文档同时省略 w:pgSz 时避免 max-content 无限撑宽，默认收敛到 A4 纸宽（794px@96dpi） */
        ${scopeSelector} .docx-preview-wrapper > section.docx-preview:not([style*="width"]),
        ${scopeSelector} .docx-wrapper > section.docx:not([style*="width"]) {
          width: min(794px, 100vw);
          max-width: 794px;
        }

        /* 默认墨色与基准字号：:where() 保持零特异度，
           任何文档自带的颜色/字号规则（生成样式、内联样式）都优先生效——
           这是"亮色保留原色、字号不抹平层级"的关键 */
        ${scopeSelector} :where(section.docx-preview, section.docx) {
          color: var(--docx-ink);
          font-size: calc(12pt * var(${FONT_SCALE_VAR}, 1));
          /* Don't inherit the app shell's 1.5 line spacing inside the document. */
          line-height: normal;
        }

        /* 图片安全约束：不超出纸面（文档内显式尺寸仍然生效） */
        ${scopeSelector} :where(section.docx-preview, section.docx) img {
          max-width: 100%;
          height: auto;
        }

        /* wrapNone 的浮动插图在库中用零宽占位节点定位，不能按占位宽度压缩。 */
        ${scopeSelector} :where(section.docx-preview, section.docx) :is(div, span)[style*="width: 0px"][style*="height: 0px"] > img {
          max-width: none;
        }
        ${scopeSelector} :where(section.docx-preview, section.docx) article {
          min-width: 0;
        }
        ${scopeSelector} .docx-table-scroll > table {
          max-width: 100%;
        }
        /* 多栏纸张不能自动放大正文挤乱栏宽，仍响应用户主动调整的字号。 */
        ${scopeSelector} section.docx-multicolumn {
          ${FONT_SCALE_VAR}: var(--docx-manual-font-scale, 1);
        }
        /* Negative paragraph margins must not hide text behind the scroll edge. */
        ${scopeSelector} .docx-multicolumn tr > td:first-child p[style*="margin-inline-start: -"]:has(img) {
          margin-inline-start: 0 !important;
        }
        ${scopeSelector} .docx-multicolumn article > div,
        ${scopeSelector} .docx-multicolumn article td span {
          min-width: 0;
          overflow-wrap: anywhere;
        }
        ${scopeSelector} math {
          font-family: "STIX Two Math", "Cambria Math", "Latin Modern Math", "Noto Sans Math", math, serif;
        }
        ${scopeSelector} math * {
          font-family: inherit;
        }
        /* The app reset removes MathML's default cell spacing, joining adjacent digits. */
        ${scopeSelector} math mtd {
          padding: 0.18em 0.35em;
        }
        ${scopeSelector} math[display="block"] {
          math-style: normal;
          line-height: normal;
          width: max-content;
          margin: 0.4em auto;
        }
        ${scopeSelector} math[data-align="left"] { margin-left: 0; }
        ${scopeSelector} math[data-align="right"] { margin-right: 0; }
        ${scopeSelector} .docx-table-scroll,
        ${scopeSelector} :where(section.docx-preview, section.docx) p:has(math):not(td p) {
          min-width: 0;
          max-width: 100%;
          overflow-x: auto;
        }

        /* 被安全策略拦截的链接：明确的禁用观感 */
        ${scopeSelector} a[data-blocked] {
          text-decoration: line-through;
        }
      `}</style>
    </div>
  );
};

export default DocxPreview;
