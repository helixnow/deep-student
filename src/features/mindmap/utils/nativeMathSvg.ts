import type { MindMapNode } from '../types';
import { isSafeImageSrc } from './imageSanitize';
import type { NativeMathFont } from './nativeMathFonts';

export interface NativeMathNode {
  readonly markup: string;
  readonly fonts?: readonly string[];
}

// SVG 导出器也接受调用方提供的 Map。只允许本模块从排版结果生成的不可变片段进入文档。
const generated = new WeakSet<NativeMathNode>();

export function isNativeMathNode(node: NativeMathNode | undefined): node is NativeMathNode {
  return !!node && generated.has(node);
}

const REF = '[class~="group/ref"]';
const MATH_SPANS = new Set([
  'sqrt', 'svg-align', 'hide-tail', 'base', 'strut', 'mord', 'mbin', 'mrel', 'mop', 'mopen', 'mclose', 'mpunct', 'mspace',
  'mathnormal', 'mathbf', 'msupsub', 'mtight', 'pstrut', 'sizing', 'vlist', 'vlist-r', 'vlist-s',
  'vlist-t', 'vlist-t2', 'size1', 'size2', 'size3', 'size4', 'size6', 'reset-size1', 'reset-size3', 'reset-size6',
  'mfrac', 'frac-line', 'overline', 'overline-line', 'underline', 'underline-line', 'root',
  'mtable', 'arraycolsep', 'col-align-c', 'col-align-l', 'col-align-r',
  'minner', 'delimcenter', 'delimsizing', 'mult', 'nulldelimiter', 'op-symbol', 'small-op', 'large-op', 'op-limits',
]);

const MATH_FONTS = new Map<string, NativeMathFont>([
  ['KaTeX_Main, serif', 'MMMain'], ['KaTeX_Math', 'MMMath'],
  ['KaTeX_Size1', 'MMSize1'], ['KaTeX_Size2', 'MMSize2'],
  ['KaTeX_Size3', 'MMSize3'], ['KaTeX_Size4', 'MMSize4'],
]);

function append(parent: SVGElement, name: string, attrs: Record<string, number | string>) {
  const child = document.createElementNS('http://www.w3.org/2000/svg', name);
  for (const [key, value] of Object.entries(attrs)) child.setAttribute(key, String(value));
  parent.appendChild(child);
  return child;
}

function appendBox(group: SVGElement, element: HTMLElement, origin: DOMRect) {
  const box = element.getBoundingClientRect();
  const style = getComputedStyle(element);
  const underline = element.dataset.nodeChrome === 'underline';
  if (style.backgroundImage !== 'none' || style.boxShadow !== 'none' ||
      !['none', 'solid'].includes(style.borderBottomStyle)) return false;
  const stroke = underline ? 0 : parseFloat(style.borderBottomWidth);
  append(group, 'rect', {
    x: box.x - origin.x + stroke / 2, y: box.y - origin.y + stroke / 2,
    width: box.width - stroke, height: box.height - stroke,
    rx: Math.max(0, parseFloat(style.borderTopLeftRadius) - stroke / 2),
    fill: style.backgroundColor, stroke: style.borderBottomColor, 'stroke-width': stroke,
  });
  // 实际内容可能比布局的 minHeight 矮。底线对齐布局中的连线终点，避免留下间隙。
  if (underline) {
    const width = parseFloat(style.borderBottomWidth);
    const y = Math.ceil(origin.height);
    append(group, 'line', {
      x1: box.left - origin.left, x2: box.right - origin.left, y1: y, y2: y,
      stroke: style.borderBottomColor, 'stroke-width': width,
    });
  }
  return true;
}

// 引用图标来自应用资源组件。只重建基本图元和几何属性，不复制事件、链接或原始 SVG。
function appendReference(group: SVGElement, ref: HTMLElement, origin: DOMRect) {
  const icon = ref.firstElementChild;
  if (icon?.localName !== 'svg' || !icon.hasAttribute('viewBox') || !icon.children.length ||
      !appendBox(group, ref, origin)) return false;
  const rect = icon.getBoundingClientRect();
  const svg = append(group, 'svg', {
    x: rect.x - origin.x, y: rect.y - origin.y, width: rect.width, height: rect.height,
    viewBox: icon.getAttribute('viewBox')!,
  });
  function copy(from: Element, to: SVGElement): boolean {
    for (const part of from.children) {
      if (!['path', 'rect', 'g'].includes(part.localName)) return false;
      const css = getComputedStyle(part);
      if (css.fill.includes('url(') || css.stroke.includes('url(')) return false;
      const shape = append(to, part.localName, {
        fill: css.fill, stroke: css.stroke, 'stroke-width': css.strokeWidth, opacity: css.opacity,
        'stroke-linecap': css.strokeLinecap, 'stroke-linejoin': css.strokeLinejoin,
      });
      for (const attr of ['d', 'x', 'y', 'width', 'height', 'rx', 'ry', 'transform', 'fill-rule']) {
        if (part.hasAttribute(attr)) shape.setAttribute(attr, part.getAttribute(attr)!);
      }
      if (!copy(part, shape)) return false;
    }
    return true;
  }
  return copy(icon, svg);
}

// 根号横线使用 slice 裁切，矩阵两侧的长括号与竖线使用默认 meet。均保留原视口。
function appendMathPath(group: SVGElement, svg: Element, origin: DOMRect, radical: boolean) {
  const path = svg.firstElementChild;
  const d = path?.getAttribute('d');
  const viewBox = svg.getAttribute('viewBox');
  const ratio = svg.getAttribute('preserveAspectRatio') ?? 'xMidYMid meet';
  if (svg.children.length !== 1 || path?.localName !== 'path' || path.children.length || !d ||
      !viewBox || ratio !== (radical ? 'xMinYMin slice' : 'xMidYMid meet')) return false;
  const box = svg.getBoundingClientRect();
  const clip = svg.parentElement!.getBoundingClientRect();
  const css = getComputedStyle(path);
  if (!box.width || !box.height || box.x !== clip.x || box.y !== clip.y ||
      box.width !== clip.width || box.height !== clip.height || css.fill.includes('url(') ||
      css.stroke !== 'none' || css.transform !== 'none' || getComputedStyle(svg).transform !== 'none') return false;
  const slice = append(group, 'svg', {
    x: box.x - origin.x, y: box.y - origin.y, width: box.width, height: box.height,
    viewBox, preserveAspectRatio: ratio, overflow: 'hidden',
  });
  append(slice, 'path', { d, fill: css.fill });
  return true;
}

// KaTeX 的分数线和上下划线是空 span 的下边框。实际粗细受 CSS 像素取整影响。
function appendMathRule(group: SVGElement, line: Element, origin: DOMRect) {
  const css = getComputedStyle(line);
  const box = line.getBoundingClientRect();
  const height = parseFloat(css.borderBottomWidth);
  if (line.childNodes.length || !box.width || !height || height > box.height ||
      css.borderBottomStyle !== 'solid' || css.borderTopWidth !== '0px' ||
      css.borderLeftWidth !== '0px' || css.borderRightWidth !== '0px' ||
      css.visibility !== 'visible' || css.opacity !== '1' || css.transform !== 'none') return false;
  append(group, 'rect', {
    x: box.left - origin.left, y: box.bottom - origin.top - height,
    width: box.width, height, fill: css.borderBottomColor,
  });
  return true;
}

// 矩阵、分子分母、上下标仍共用浏览器排好的文字。只重建已知的非文字图元。
function appendMathShapes(group: SVGElement, formula: Element, origin: DOMRect) {
  const pendingPaths = new Set<Element>();
  for (const el of formula.querySelectorAll('*')) {
    if (el.localName === 'svg') {
      // 每个根号只接收自身的一个路径，内层根号不能替外层补齐缺失的横线。
      const radical = el.matches('.hide-tail > svg');
      const owner = el.closest(radical ? '.sqrt' : '.delimsizing.mult');
      if (!owner || !pendingPaths.delete(owner) || !appendMathPath(group, el, origin, radical)) return false;
      continue;
    }
    if (el.localName === 'path' && el.parentElement?.localName === 'svg') continue;
    if (el.localName !== 'span' || [...el.classList].some(c => !MATH_SPANS.has(c)) ||
        el.matches('[style*="transform"]')) return false;
    // 只读取浏览器已解析的不透明纯色。绝不把公式提供的样式字符串直接写入 SVG。
    if (el.matches('[style*="color"]')) {
      const css = getComputedStyle(el);
      if (!(el as HTMLElement).style.color || !/^rgb\(\d+,\s*\d+,\s*\d+\)$/.test(css.color) ||
          css.backgroundImage !== 'none' || css.backgroundColor !== 'rgba(0, 0, 0, 0)') return false;
    }
    if (el.matches('.sqrt, .mult')) pendingPaths.add(el);
    if (el.matches('.frac-line, .overline-line, .underline-line')) {
      if (!appendMathRule(group, el, origin)) return false;
    } else if (el.matches('[style*="border"]')) return false;
  }
  return !pendingPaths.size;
}

// 离屏样式将按钮还原为透明无边框容器。只复用已解码且与该容器完全重合的单张 PNG。
function appendPng(group: SVGElement, image: HTMLImageElement, source: string, origin: DOMRect) {
  const button = image.parentElement!;
  if (!image.matches('[data-testid="mm-node-images"] > button > img:only-child') ||
      button.textContent || !source.startsWith('data:image/png;base64,iVBORw0KGgo') ||
      !isSafeImageSrc(source) || image.currentSrc !== source || !image.complete ||
      !image.naturalWidth || !image.naturalHeight ||
      // 大于最大缩略图的 3× 导出尺寸时保留截图，避免整图解码时同时展开多张大图。
      image.naturalWidth > 160 * 3 || image.naturalHeight > 90 * 3) return false;
  const box = image.getBoundingClientRect();
  const frame = button.getBoundingClientRect();
  if (!box.width || !box.height || box.width > 160 || box.height > 90 ||
      box.x !== frame.x || box.y !== frame.y || box.width !== frame.width || box.height !== frame.height ||
      box.left < origin.left || box.right > origin.right || box.top < origin.top || box.bottom > origin.bottom) return false;
  for (const el of [button, image]) {
    const style = getComputedStyle(el);
    if (style.borderRadius !== '0px' || style.borderWidth !== '0px' || style.padding !== '0px' ||
        style.opacity !== '1' || style.visibility !== 'visible' || style.transform !== 'none' ||
        style.backgroundColor !== 'rgba(0, 0, 0, 0)' || style.backgroundImage !== 'none' ||
        style.boxShadow !== 'none' || style.filter !== 'none' || style.maskImage !== 'none' ||
        style.clipPath !== 'none' || style.mixBlendMode !== 'normal') return false;
  }
  const style = getComputedStyle(image);
  if (style.objectFit !== 'contain' || style.objectPosition !== '50% 50%') return false;
  append(group, 'image', {
    x: box.x - origin.x, y: box.y - origin.y, width: box.width, height: box.height,
    href: source, preserveAspectRatio: 'xMidYMid meet',
  });
  return true;
}

/** 直接读取已排版字形的位置。只接收能逐个还原的公式、文本引用和单张 PNG，其余整个节点保留截图。 */
export async function nativeMathSvg(cell: HTMLElement, node: MindMapNode): Promise<NativeMathNode | undefined> {
  if (node.completed || node.style?.icon || node.style?.showCheckbox || node.priority != null ||
      node.progress != null || node.href || node.blankedRanges?.length ||
      node.excerpts?.length || node.anchors?.length || node.excerptQuote || node.imageAssetId ||
      node.cardNote || node.isFlashcard || node.structureClass || cell.querySelector('.katex-error')) return;
  const images = cell.querySelectorAll('img');
  if (images.length > 1 || images.length !== (node.images?.length ?? 0)) return;
  const refs = cell.querySelectorAll<HTMLElement>(REF);
  const formulas = cell.querySelectorAll('.katex > .katex-html');
  if ((!refs.length && !formulas.length && !images.length) || refs.length !== (node.refs?.length ?? 0) ||
      formulas.length !== cell.querySelectorAll('.katex').length) return;
  const ctx = document.createElement('canvas').getContext('2d');
  if (!ctx) return;
  const group = document.createElementNS('http://www.w3.org/2000/svg', 'g');
  const origin = cell.getBoundingClientRect();
  const chrome = cell.querySelector<HTMLElement>(':scope > [data-node-chrome], :scope > .mm-root-node');
  if (!chrome || !appendBox(group, chrome, origin)) return;
  if (images.length && !appendPng(group, images[0], node.images![0].src, origin)) return;
  for (const formula of formulas) if (!appendMathShapes(group, formula, origin)) return;
  for (const ref of refs) if (!appendReference(group, ref, origin)) return;

  const range = document.createRange();
  const text = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
  const bodyFont = getComputedStyle(cell).fontFamily;
  const usedFonts = new Set<NativeMathFont>();
  for (let run = text.nextNode(); run; run = text.nextNode()) {
    const parent = run.parentElement!;
    const value = run.nodeValue!;
    if (!value || value === '\u200b' ||
        parent.closest('.katex-mathml, .mm-collapse-wrap, .mm-node-actions, button')) continue;
    if (!parent.closest(`.mm-node-text, .text-xs, ${REF} > span`)) return;
    const css = getComputedStyle(parent);
    if (css.direction !== 'ltr' || css.textDecorationLine !== 'none' ||
        css.visibility !== 'visible' || css.opacity !== '1' || /[\t\r\n]/.test(value)) return;
    let family = css.fontFamily;
    if (parent.closest('.katex-html')) {
      let font = MATH_FONTS.get(family);
      if (parent.classList.contains('mathbf')) {
        if (font !== 'MMMain' || css.fontWeight !== '700') return;
        font = 'MMMainBold';
      } else if (css.fontWeight !== '400') return;
      if (!font || css.fontStyle !== (font === 'MMMath' ? 'italic' : 'normal')) return;
      usedFonts.add(font);
      family = font;
    } else if (family !== bodyFont) return;

    // Range 取每个 run 的实际横向起点，字体度量还原字母基线（含上下标和备注的独立字号）。
    range.selectNodeContents(run);
    // 换行前的尾空格可能被分配独立的同行矩形。合并后按字体高度排除真正的多行文本。
    const box = range.getBoundingClientRect();
    ctx.font = `${css.fontStyle} ${css.fontWeight} ${css.fontSize} ${css.fontFamily}`;
    const m = ctx.measureText(value);
    if (!box.width || box.left < origin.left || box.right > origin.right) return;
    let ascent = m.fontBoundingBoxAscent;
    if (box.height !== ascent + m.fontBoundingBoxDescent) {
      // Android WebView 的排版在物理像素取整，Canvas 默认在 CSS 像素取整。
      // 按实际像素密度重新测量，仍须是同一行且完整高度吻合才可复用。
      const ratio = window.devicePixelRatio;
      if (!(ratio > 1) || Array.from(range.getClientRects()).some(rect => rect.top !== box.top || rect.bottom !== box.bottom)) return;
      ctx.font = `${css.fontStyle} ${css.fontWeight} ${parseFloat(css.fontSize) * ratio}px ${css.fontFamily}`;
      const physical = ctx.measureText(value);
      if (Math.round(box.height * ratio) !== physical.fontBoundingBoxAscent + physical.fontBoundingBoxDescent) return;
      ascent = physical.fontBoundingBoxAscent / ratio;
    }
    append(group, 'text', {
      x: box.x - origin.x, y: box.y - origin.y + ascent,
      'font-family': family, 'font-size': css.fontSize, 'font-style': css.fontStyle,
      'font-weight': css.fontWeight, fill: css.color, 'xml:space': 'preserve',
    }).textContent = value;
  }
  if (!!usedFonts.size !== !!formulas.length || !group.querySelector('text')) return;
  const fonts = usedFonts.size ? await (await import('./nativeMathFonts')).nativeMathFonts(usedFonts) : undefined;
  if (usedFonts.size && !fonts) return;
  const result = Object.freeze({ markup: new XMLSerializer().serializeToString(group), fonts });
  generated.add(result);
  return result;
}
