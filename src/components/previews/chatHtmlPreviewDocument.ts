import DOMPurify from 'dompurify';

import { getHtmlSandboxCsp } from './htmlSandboxPolicy';

/**
 * 聊天代码块 HTML 预览（chat-safe）的纯函数部分。
 *
 * 安全模型（与 release CSP 对齐，dev/release 行为一致）：
 * - iframe `sandbox="allow-same-origin"`，**不含 allow-scripts**：帧内任何脚本
 *   （含 on* 内联处理器）都不执行；无表单、无弹窗、无顶层导航。同源仅供父页面
 *   读取帧 DOM——测量自动高度、拦截链接（见 chatHtmlPreviewFrame.ts）。
 *   绝不能与 allow-scripts 同时出现（二者叠加等于没有沙箱）。
 * - 文档内 CSP meta：default-src 'none'、script-src 'none'、connect-src 'none'；
 * - DOMPurify 剥离 script / on* / iframe / form / link / base / meta / target。
 */

/** 聊天 HTML 预览帧的 sandbox 值：同源（父页面可测量/拦截链接），但禁止脚本 */
export const CHAT_HTML_PREVIEW_SANDBOX = 'allow-same-origin';

/** 流式无脚本高保真首帧预览的 sandbox 值：同源仅用于测量，严禁包含 allow-scripts */
export const WIDGET_STREAM_FRAME_SANDBOX = 'allow-same-origin';

/** 流式无脚本高保真首帧预览的严格 CSP */
export const WIDGET_STREAM_FRAME_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'none'; font-src data:; connect-src 'none'; frame-src 'none'; child-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none';";

const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|svg\+xml)[;,]/i;
const EXTERNAL_CSS_URL_RE = /url\s*\(\s*(['"]?)(?!#|data:image\/)[^)]*\1\s*\)|@import\b[^;]*;?/gi;
const STREAM_FORBID_TAGS = [
  'script',
  'noscript',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'portal',
  'form',
  'meta',
  'base',
  'link',
  'audio',
  'video',
  'source',
  'track',
  'foreignObject',
  'use',
  'image',
  'feImage',
  'animate',
  'animateMotion',
  'animateTransform',
  'set',
];
const STREAM_FORBID_ATTRS = new Set([
  'action',
  'formaction',
  'srcset',
  'imagesrcset',
  'ping',
  'autofocus',
  'background',
  'poster',
  'xlink:href',
  'target',
  'srcdoc',
]);

const RAW_TEXT_ELEMENTS = ['style', 'script', 'textarea', 'title'];
const TRAILING_PARTIAL_ENTITY_RE = /&[#a-zA-Z0-9]*$/;

export interface PartialHtmlRepair {
  html: string;
  /** 已完整前缀长度；未变化时无需重建预览文档 */
  stableLength: number;
}

function findTagEnd(source: string, from: number): number {
  let quote: string | null = null;
  for (let i = from; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

/**
 * 截取流式 HTML 的最长安全前缀：丢弃末尾写到一半的标签/注释、未闭合的
 * `<style>`/`<script>` 等原始文本元素（半截 CSS 会让页面先以错误样式闪烁）
 * 与半截实体。其余未闭合元素交给 HTML 解析器自动闭合。
 */
export function repairPartialHtml(source: string): PartialHtmlRepair {
  let safeEnd = 0;
  let i = 0;
  while (i < source.length) {
    const lt = source.indexOf('<', i);
    if (lt === -1) {
      const tail = source.slice(i).replace(TRAILING_PARTIAL_ENTITY_RE, '');
      safeEnd = i + tail.length;
      break;
    }
    safeEnd = lt;
    const next = source[lt + 1];
    if (next === undefined) break;

    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt + 4);
      if (end === -1) break;
      i = end + 3;
      safeEnd = i;
      continue;
    }
    if (!/[a-zA-Z/!?]/.test(next)) {
      // 文本中的裸 `<`
      i = lt + 1;
      safeEnd = i;
      continue;
    }
    // `<!do` 之类可能还没写完的前缀：等待 `>`
    const tagEnd = findTagEnd(source, lt + 1);
    if (tagEnd === -1) break;
    const tag = source.slice(lt, tagEnd + 1);
    const nameMatch = /^<\s*([a-zA-Z][^\s/>]*)/.exec(tag);
    const name = nameMatch?.[1].toLowerCase();
    if (name && RAW_TEXT_ELEMENTS.includes(name) && !/\/\s*>$/.test(tag)) {
      const closeRe = new RegExp(`</\\s*${name}\\s*>`, 'ig');
      closeRe.lastIndex = tagEnd + 1;
      const close = closeRe.exec(source);
      if (!close) break; // 停在未闭合原始文本元素之前
      i = close.index + close[0].length;
      safeEnd = i;
      continue;
    }
    i = tagEnd + 1;
    safeEnd = i;
  }
  return { html: source.slice(0, safeEnd), stableLength: safeEnd };
}

const FULL_DOCUMENT_RE = /^\s*(?:<!--[\s\S]*?-->\s*)*(?:<!doctype\s+html|<html[\s>])/i;

/** 是否为完整 HTML 文档（含流式中刚写出的 `<!DOCTYPE` 前缀） */
export function looksLikeHtmlDocument(source: string): boolean {
  if (FULL_DOCUMENT_RE.test(source)) return true;
  const head = source.trimStart().slice(0, 15).toLowerCase();
  if (head.length >= 2 && head.startsWith('<!') && '<!doctype html'.startsWith(head)) return true;
  return head.length >= 3 && '<html'.startsWith(head);
}

/**
 * 默认展示预览还是源码：完整文档、或自带 <style> 的片段（明显是"做出来看"的页面）
 * 默认预览；普通片段（教程里的 HTML 示例）默认源码，可从菜单切换。
 */
export function shouldAutoPreviewHtml(source: string): boolean {
  return looksLikeHtmlDocument(source) || /<style[\s>]/i.test(source);
}

/** 源码是否依赖脚本（预览里不会执行，需要提示用户） */
export function htmlUsesScripts(source: string): boolean {
  return /<script[\s>]/i.test(source) || /<[a-z][^>]*\son[a-z]+\s*=/i.test(source);
}

const CHAT_PREVIEW_BASE_CSS = `
  :where(html) { color-scheme: light; background-color: #ffffff; color: #111827; }
  html { -webkit-text-size-adjust: 100%; text-size-adjust: 100%; overscroll-behavior: auto; }
  body { margin: 0; overflow-wrap: break-word; }
  body.ds-fragment {
    padding: 14px 16px;
    font: 14px/1.6 ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  }
  body.ds-fragment img, body.ds-fragment video, body.ds-fragment canvas { max-width: 100%; height: auto; }
`;

function sanitizeChatHtml(html: string, isFullDoc: boolean): Document {
  const withoutScripts = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<script\b[\s\S]*$/i, '');
  const sanitized = DOMPurify.sanitize(withoutScripts, {
    WHOLE_DOCUMENT: isFullDoc,
    ADD_TAGS: ['style'],
    FORBID_TAGS: ['script', 'iframe', 'frame', 'embed', 'object', 'form', 'base', 'link', 'meta', 'portal'],
    FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover', 'onfocus', 'onblur', 'target', 'ping', 'formaction', 'srcdoc'],
    ALLOW_DATA_ATTR: false,
  });
  // DOMParser 生成的是惰性文档：不执行脚本、不加载资源
  const doc = new DOMParser().parseFromString(
    isFullDoc ? sanitized : `<!DOCTYPE html><html><head></head><body>${sanitized}</body></html>`,
    'text/html',
  );
  // 防御性二次剥离残留脚本与内联事件，避免 sandbox="allow-same-origin" 触发 console Blocked script execution
  doc.querySelectorAll('script').forEach((el) => el.remove());
  doc.querySelectorAll('*').forEach((el) => {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on') || (name === 'href' && /^javascript:/i.test(attr.value.trim()))) {
        el.removeAttribute(attr.name);
      }
    }
  });
  // 链接保留 href（点击由父页面拦截：外链走系统浏览器，#锚点 帧内滚动），
  // 外链把目标 URL 作为悬停提示
  doc.querySelectorAll('a[href], area[href]').forEach((el) => {
    const href = (el.getAttribute('href') ?? '').trim();
    if (href && !href.startsWith('#') && !el.getAttribute('title')) el.setAttribute('title', href);
  });
  return doc;
}

function serializeAttributes(el: Element): string {
  return Array.from(el.attributes)
    .map((attr) => ` ${attr.name}="${attr.value.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"`)
    .join('');
}

/**
 * 生成聊天 HTML 预览的完整 srcdoc 文档。完整文档保留其 <head> 里的样式与
 * <html>/<body> 属性；片段放进带基础排版的 body。
 */
export function buildChatHtmlPreviewDocument(html: string): string {
  const isFullDoc = looksLikeHtmlDocument(html);
  const doc = sanitizeChatHtml(html, isFullDoc);
  const headExtras = Array.from(doc.head.children)
    .filter((el) => el.tagName === 'STYLE' || el.tagName === 'TITLE')
    .map((el) => el.outerHTML)
    .join('\n');
  const htmlAttrs = isFullDoc ? serializeAttributes(doc.documentElement) : '';
  const bodyAttrs = isFullDoc ? serializeAttributes(doc.body) : ' class="ds-fragment"';
  const csp = getHtmlSandboxCsp('chat-safe');

  return `<!DOCTYPE html>
<html${htmlAttrs}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<style>${CHAT_PREVIEW_BASE_CSS}</style>
${headExtras}
</head>
<body${bodyAttrs}>
${doc.body.innerHTML}
</body>
</html>`;
}

// ============================================================================
// 双缓冲：新文档先在隐藏 iframe 里加载，load 后再与前台交换——预览永不闪白。
// 每个 iframe 只加载一次 srcdoc（WebKit 对同一 iframe 的快速连续 srcdoc 更新
// 会漏掉重载，见 HtmlSandboxPreview 注释），加载中到达的更新只保留最新一份。
// ============================================================================

export interface HtmlPreviewSlot {
  key: number;
  doc: string;
}

export interface HtmlPreviewBufferState {
  front: HtmlPreviewSlot | null;
  loading: HtmlPreviewSlot | null;
  pending: string | null;
  nextKey: number;
}

export type HtmlPreviewBufferAction =
  | { type: 'submit'; doc: string }
  | { type: 'loaded'; key: number };

export const INITIAL_HTML_PREVIEW_BUFFER: HtmlPreviewBufferState = {
  front: null,
  loading: null,
  pending: null,
  nextKey: 1,
};

export function htmlPreviewBufferReducer(
  state: HtmlPreviewBufferState,
  action: HtmlPreviewBufferAction,
): HtmlPreviewBufferState {
  if (action.type === 'submit') {
    const { doc } = action;
    if (!state.front) {
      return { ...state, front: { key: state.nextKey, doc }, nextKey: state.nextKey + 1 };
    }
    if (state.loading) {
      if (state.loading.doc === doc) return state.pending === null ? state : { ...state, pending: null };
      return state.pending === doc ? state : { ...state, pending: doc };
    }
    if (state.front.doc === doc) return state;
    return { ...state, loading: { key: state.nextKey, doc }, nextKey: state.nextKey + 1 };
  }

  if (!state.loading || state.loading.key !== action.key) return state;
  const front = state.loading;
  if (state.pending !== null && state.pending !== front.doc) {
    return {
      front,
      loading: { key: state.nextKey, doc: state.pending },
      pending: null,
      nextKey: state.nextKey + 1,
    };
  }
  return { ...state, front, loading: null, pending: null };
}

/**
 * 净化流式首帧 HTML 片段：
 * - 剥离所有 `<script>`（含未闭合尾部 `<script`）、`on*` 内联事件属性及外链 URL；
 * - 保留作者 `<style>`、`class`、`id`、`data-*`、`aria-*` 与内联 `<svg>`。
 */
export function sanitizeWidgetStreamHtml(raw: string): string {
  const withoutScripts = raw
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<script\b[\s\S]*$/i, '');
  const repaired = repairPartialHtml(withoutScripts).html;

  const sanitized = DOMPurify.sanitize(repaired, {
    FORCE_BODY: true,
    ADD_TAGS: ['style', 'svg', 'path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'text', 'g', 'defs', 'linearGradient', 'radialGradient', 'stop', 'clipPath', 'mask', 'pattern', 'marker', 'tspan'],
    FORBID_TAGS: STREAM_FORBID_TAGS,
    ALLOW_DATA_ATTR: true,
    ALLOW_ARIA_ATTR: true,
    ALLOW_UNKNOWN_PROTOCOLS: false,
  });

  const doc = new DOMParser().parseFromString(
    `<!DOCTYPE html><html><head></head><body>${sanitized}</body></html>`,
    'text/html',
  );

  for (const tag of STREAM_FORBID_TAGS) {
    doc.querySelectorAll(tag).forEach((el) => el.remove());
  }

  doc.querySelectorAll('style').forEach((styleEl) => {
    if (styleEl.textContent) {
      EXTERNAL_CSS_URL_RE.lastIndex = 0;
      styleEl.textContent = styleEl.textContent.replace(EXTERNAL_CSS_URL_RE, 'none');
    }
  });

  doc.querySelectorAll('*').forEach((el) => {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const value = attr.value.trim();
      if (name.startsWith('on') || STREAM_FORBID_ATTRS.has(name)) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (name === 'src') {
        if (!SAFE_DATA_IMAGE_RE.test(value)) {
          el.removeAttribute(attr.name);
        }
        continue;
      }
      if (name === 'href') {
        if (!value.startsWith('#')) {
          el.removeAttribute(attr.name);
        }
        continue;
      }
      if (name === 'style') {
        EXTERNAL_CSS_URL_RE.lastIndex = 0;
        if (EXTERNAL_CSS_URL_RE.test(value)) {
          EXTERNAL_CSS_URL_RE.lastIndex = 0;
          el.setAttribute(attr.name, value.replace(EXTERNAL_CSS_URL_RE, 'none'));
        }
      }
    }
  });

  const headStyles = Array.from(doc.head.querySelectorAll('style'))
    .map((el) => el.outerHTML)
    .join('\n');

  return headStyles ? `${headStyles}\n${doc.body.innerHTML}` : doc.body.innerHTML;
}

export const SANDBOX_RUNTIME_GUARD_ATTR = 'data-ds-sandbox-runtime-guard';
const SANDBOX_RUNTIME_GUARD_HEAD_ATTR = 'data-ds-sandbox-runtime-guard-head';

const SANDBOX_RUNTIME_GUARD_INLINE_JS = [
  '(function(){',
  'if(window.__dsSandboxRuntimeGuardInstalled)return;',
  'window.__dsSandboxRuntimeGuardInstalled=true;',
  'var pendingError=null,lastSig="",barRef=null;',
  'function renderBar(message,lineno,colno){',
  'var host=document.body||document.documentElement;',
  'if(!host)return;',
  'var bar=barRef||document.getElementById("ds-sandbox-runtime-error-bar");',
  'if(!bar){',
  'bar=document.createElement("div");',
  'bar.id="ds-sandbox-runtime-error-bar";',
  'bar.setAttribute("role","alert");',
  'bar.style.cssText="position:fixed;left:10px;right:10px;bottom:10px;z-index:2147483647;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 12px;border-radius:8px;border:1px solid rgba(248,113,113,0.45);background:rgba(127,29,29,0.94);color:#fef2f2;font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;box-shadow:0 6px 20px rgba(0,0,0,0.28);";',
  'var txt=document.createElement("span");',
  'txt.setAttribute("data-ds-runtime-error-text","1");',
  'txt.style.cssText="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1 1 auto;";',
  'var btn=document.createElement("button");',
  'btn.type="button";btn.textContent="x";btn.setAttribute("aria-label","Dismiss runtime error");',
  'btn.style.cssText="flex:0 0 auto;border:0;background:transparent;color:#fecaca;cursor:pointer;font:13px/1 inherit;padding:0 4px;";',
  'btn.addEventListener("click",function(){if(bar&&bar.parentNode)bar.parentNode.removeChild(bar);});',
  'bar.appendChild(txt);bar.appendChild(btn);barRef=bar;',
  '}',
  'var loc=lineno>0?(" (line "+lineno+(colno>0?(":"+colno):"")+")"):"";',
  'if(bar.firstChild)bar.firstChild.textContent="Script error"+loc+": "+message;',
  'if(!bar.parentNode)host.appendChild(bar);',
  '}',
  'function notify(message,lineno,colno){',
  'var msg=String(message||"Unknown runtime error");',
  'var line=typeof lineno==="number"&&isFinite(lineno)?lineno:0;',
  'var col=typeof colno==="number"&&isFinite(colno)?colno:0;',
  'var sig=msg+"@"+line+":"+col;',
  'if(sig===lastSig)return;',
  'lastSig=sig;',
  'if(typeof Promise==="function"){Promise.resolve().then(function(){if(lastSig===sig)lastSig="";});}',
  'try{if(window.parent&&window.parent!==window){window.parent.postMessage({source:"ds-sandbox-runtime",type:"runtime-error",message:msg,lineno:line,colno:col},"*");}}catch(_){}',
  'if(document.body){renderBar(msg,line,col);}else{pendingError={message:msg,lineno:line,colno:col};}',
  '}',
  'document.addEventListener("DOMContentLoaded",function(){',
  'if(pendingError){renderBar(pendingError.message,pendingError.lineno,pendingError.colno);pendingError=null;}',
  '});',
  'window.addEventListener("error",function(e){',
  'if(!e)return;',
  'if(typeof e.message==="string"||e.error){',
  'if(typeof e.preventDefault==="function")e.preventDefault();',
  'notify(e.message||(e.error&&e.error.message)||String(e.error||"Runtime error"),e.lineno||0,e.colno||0);',
  '}',
  '},true);',
  'window.addEventListener("unhandledrejection",function(e){',
  'if(!e)return;',
  'if(typeof e.preventDefault==="function")e.preventDefault();',
  'var r=e.reason;',
  'var msg=r&&typeof r==="object"&&"message"in r?String(r.message):String(r||"Unhandled promise rejection");',
  'notify(msg,0,0);',
  '});',
  'var prevOnError=window.onerror;',
  'window.onerror=function(msg,src,line,col,err){',
  'notify(msg||(err&&err.message)||"Script error",line||0,col||0);',
  'if(typeof prevOnError==="function"){try{prevOnError.apply(this,arguments);}catch(_){}}',
  'return true;',
  '};',
  '})();',
].join('');

const SANDBOX_RUNTIME_GUARD_SCRIPT = `<script ${SANDBOX_RUNTIME_GUARD_ATTR}="1">${SANDBOX_RUNTIME_GUARD_INLINE_JS}</script>`;
const STRIP_SANDBOX_RUNTIME_GUARD_SCRIPT_RE = new RegExp(
  `<script\\b[^>]*\\b${SANDBOX_RUNTIME_GUARD_ATTR}=["']1["'][^>]*>[\\s\\S]*?<\\/script>`,
  'gi',
);
const STRIP_SANDBOX_RUNTIME_GUARD_HEAD_RE = new RegExp(
  `<head\\b[^>]*\\b${SANDBOX_RUNTIME_GUARD_HEAD_ATTR}=["']1["'][^>]*>\\s*<\\/head>`,
  'gi',
);

export function stripSandboxRunRuntimeGuard(html: string): string {
  if (!html) return html;
  return html
    .replace(STRIP_SANDBOX_RUNTIME_GUARD_SCRIPT_RE, '')
    .replace(STRIP_SANDBOX_RUNTIME_GUARD_HEAD_RE, '');
}

export function wrapSandboxRunHtmlWithRuntimeGuard(html: string): string {
  if (!html || !html.trim()) return html;
  const clean = stripSandboxRunRuntimeGuard(html);

  const headOpenMatch = /<head\b[^>]*>/i.exec(clean);
  if (headOpenMatch) {
    const insertAt = headOpenMatch.index + headOpenMatch[0].length;
    return `${clean.slice(0, insertAt)}${SANDBOX_RUNTIME_GUARD_SCRIPT}${clean.slice(insertAt)}`;
  }

  const htmlOpenMatch = /<html\b[^>]*>/i.exec(clean);
  if (htmlOpenMatch) {
    const insertAt = htmlOpenMatch.index + htmlOpenMatch[0].length;
    return `${clean.slice(0, insertAt)}<head ${SANDBOX_RUNTIME_GUARD_HEAD_ATTR}="1">${SANDBOX_RUNTIME_GUARD_SCRIPT}</head>${clean.slice(insertAt)}`;
  }

  const doctypeMatch = /<!doctype\b[^>]*>/i.exec(clean);
  if (doctypeMatch) {
    const insertAt = doctypeMatch.index + doctypeMatch[0].length;
    return `${clean.slice(0, insertAt)}${SANDBOX_RUNTIME_GUARD_SCRIPT}${clean.slice(insertAt)}`;
  }

  return `${SANDBOX_RUNTIME_GUARD_SCRIPT}${clean}`;
}

export interface BuildWidgetStreamPreviewDocOptions {
  html: string;
  themeVars?: Record<string, string>;
  presetCss?: string;
}

/**
 * 构造无脚本高保真首帧预览完整 HTML 文档：
 * - 严格 CSP：`default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'none';`
 * - 注入与宿主同步的主题 CSS 变量及 `.oc-*` / `.ds-*` 预置样式；
 * - 根节点 `<body inert>` 防止流式期间误触。
 */
export function buildWidgetStreamPreviewDocument({
  html,
  themeVars = {},
  presetCss = '',
}: BuildWidgetStreamPreviewDocOptions): string {
  const cleanHtml = sanitizeWidgetStreamHtml(html);
  const varsBlock = Object.entries(themeVars)
    .filter(([k, v]) => /^--[a-zA-Z0-9-]+$/.test(k) && !/[;<>{}]/.test(v))
    .map(([k, v]) => `  ${k}: ${v};`)
    .join('\n');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${WIDGET_STREAM_FRAME_CSP}">
<style id="ds-stream-theme">
:root {
${varsBlock}
}
${presetCss}
</style>
</head>
<body inert data-widget-stream-root="">
${cleanHtml}
</body>
</html>`;
}
