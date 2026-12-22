/**
 * 渲染后 DOM 安全处理工具
 *
 * 用于 docx-preview / pptx-preview 等第三方库渲染完成后，
 * 清理潜在的 XSS 向量（危险标签、javascript: 协议链接、内联事件处理器等）。
 *
 * 🔒 安全审计修复 (2026-02-08):
 *   - 新增危险标签移除（script/iframe/embed/object/base/form/meta/link）
 *   - 新增危险属性移除（style 中的 expression/javascript:）
 *   - 保留原有的 href 协议检查和 on* 属性移除
 */

import DOMPurify from 'dompurify';

// docx-preview 解压的图片由 FileReader 以 octet-stream 输出。只允许在
// 图片上下文使用这些数据，不能把相同的 data: URL 作为链接打开。
const EMBEDDED_IMAGE = /^data:(?:image\/[\w.+*-]+|application\/octet-stream);base64,/i;
const SVG_PAINT_ATTRS = ['fill', 'stroke', 'clip-path', 'marker-end', 'marker-start', 'filter', 'mask'];

function externalPaint(value: string): boolean {
  if (/[\\]|\/\*|(?:image-set|expression)\s*\(/i.test(value)) return true;
  const local = value.replace(/url\(\s*(['"]?)(?:#[\w.:-]+|data:(?:image\/[\w.+*-]+|application\/octet-stream);base64,[a-z0-9+/=]+)\1\s*\)/gi, '');
  return /url\s*\(/i.test(local);
}

/**
 * 使用 DOMPurify 对容器内容进行完整消毒
 *
 * 这是主要的安全防线，处理所有已知的 XSS 向量：
 * - 移除 <script>、<iframe>、<embed>、<object>、<base>、<form>、<meta>、<link> 等危险标签
 * - 移除所有内联事件处理器（on* 属性）
 * - 移除危险的 style 表达式
 * - 保留文档渲染所需的安全标签和属性
 *
 * @param container - 要处理的 DOM 容器元素
 */
export function sanitizeRenderedDom(container: HTMLElement): void {
  // 使用 DOMPurify 进行完整的 HTML 消毒
  const clean = DOMPurify.sanitize(container.innerHTML, {
    // 允许文档渲染所需的标签
    ALLOWED_TAGS: [
      // 结构标签
      'div', 'span', 'p', 'br', 'hr', 'section', 'article', 'header', 'footer',
      'nav', 'main', 'aside', 'figure', 'figcaption', 'details', 'summary',
      // 文本格式
      'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'em', 'b', 'i', 'u', 's',
      'sub', 'sup', 'small', 'mark', 'del', 'ins', 'abbr', 'cite', 'q',
      'blockquote', 'pre', 'code', 'kbd', 'var', 'samp',
      // 列表
      'ul', 'ol', 'li', 'dl', 'dt', 'dd',
      // 表格
      'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'colgroup', 'col',
      // 媒体（安全的）
      'img', 'picture', 'source', 'svg', 'path', 'rect', 'circle', 'ellipse',
      'line', 'polyline', 'polygon', 'text', 'tspan', 'g', 'defs', 'clipPath',
      'use', 'symbol', 'marker', 'pattern', 'image', 'linearGradient',
      'radialGradient', 'stop', 'filter', 'mask', 'feGaussianBlur', 'feOffset',
      'feColorMatrix', 'feBlend', 'feMerge', 'feMergeNode',
      // 链接（href 会被单独检查）
      'a',
      // Ruby 注音
      'ruby', 'rt', 'rp',
      // 文档结构
      'wbr',
    ],
    // 允许的属性
    ALLOWED_ATTR: [
      'class', 'id', 'style', 'title', 'lang', 'dir', 'role',
      'aria-label', 'aria-hidden', 'aria-describedby',
      'src', 'alt', 'width', 'height', 'loading',
      'href', 'target', 'rel',
      'colspan', 'rowspan', 'scope', 'headers',
      'data-blocked', 'data-page', 'data-section',
      // SVG 属性
      'd', 'viewBox', 'xmlns', 'fill', 'stroke', 'stroke-width',
      'transform', 'cx', 'cy', 'r', 'rx', 'ry', 'x', 'y',
      'x1', 'y1', 'x2', 'y2', 'points', 'font-size', 'text-anchor',
      'dominant-baseline', 'clip-path', 'marker-end', 'marker-start',
      'offset', 'stop-color', 'stop-opacity', 'gradientUnits',
      'gradientTransform', 'spreadMethod', 'filter', 'mask', 'href',
      'in', 'in2', 'stdDeviation', 'dx', 'dy', 'result', 'values', 'mode',
    ],
    // 允许安全的 data: URI（图片）
    ALLOW_DATA_ATTR: false,
    RETURN_DOM_FRAGMENT: true,
  });

  // 先在惰性片段中过滤自动加载的外部地址，避免再经 innerHTML 解析。
  sanitizeRenderedLinks(clean);
  container.replaceChildren(clean);
}

/**
 * 清理容器内所有不安全的超链接
 *
 * 作为 DOMPurify 之后的二次检查，专门处理超链接协议安全。
 *
 * @param container - 要处理的 DOM 容器元素
 */
export function sanitizeRenderedLinks(container: HTMLElement | DocumentFragment): void {
  // 使用 TreeWalker 高效遍历所有元素节点
  const walker = document.createTreeWalker(
    container,
    NodeFilter.SHOW_ELEMENT,
    null,
  );

  let currentNode: Node | null = walker.nextNode();

  while (currentNode) {
    const el = currentNode as HTMLElement | SVGElement;
    const src = el.getAttribute('src');
    if (src != null && !EMBEDDED_IMAGE.test(src)) el.removeAttribute('src');
    if (el.hasAttribute('style') && externalPaint(el.getAttribute('style') ?? '')) {
      for (const name of Array.from(el.style)) {
        if (externalPaint(el.style.getPropertyValue(name))) el.style.removeProperty(name);
      }
      el.setAttribute('style', el.style.cssText);
    }
    if (el.namespaceURI === 'http://www.w3.org/2000/svg') {
      for (const name of SVG_PAINT_ATTRS) {
        const value = el.getAttribute(name);
        if (value && externalPaint(value)) el.removeAttribute(name);
      }
    }
    const href = el.getAttribute('href')?.trim();
    if (href != null && !href.startsWith('#')) {
      if (el.localName !== 'a') {
        if (el.localName !== 'image' || !EMBEDDED_IMAGE.test(href)) el.removeAttribute('href');
      } else if (!/^(?:https?:\/\/|mailto:|tel:)/i.test(href)) {
        el.removeAttribute('href');
        el.setAttribute('data-blocked', 'unsafe-protocol');
        el.style.cursor = 'not-allowed';
        el.style.opacity = '0.6';
      } else {
        // 外链加固：切断 window.opener 反向引用
        el.setAttribute('rel', 'noopener noreferrer');
      }
    }

    currentNode = walker.nextNode();
  }
}
