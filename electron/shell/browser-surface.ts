/**
 * dstu-browser 的原生窗口面（Electron 实现）。
 *
 * 对应 Rust：
 * - `crates/dstu-browser/src/browser/window.rs`：`browser-content` 创建/销毁/焦点/尺寸/可见性/遮挡
 * - `crates/dstu-browser/src/browser/bridge.rs`：把 `__dsBrowserBridge` 方法调用送到 content 页并解析信封
 * - `crates/dstu-browser/src/browser/window/macos_surface_clip.rs`：macOS 输入遮挡（见 browser-occlusion.ts）
 *
 * macOS / Windows：`WebContentsView` 嵌入主窗口，固定 label `browser-content`。
 * Linux：独立 `BrowserWindow` fallback（Rust `SURFACE_HOST_DETACHED`）。
 * Headless：隐藏 `BrowserWindow({ show: false, webPreferences: { offscreen: true } })`，可随时
 * `promoteToInteractive()` 切换到可见交互窗口。
 *
 * 视觉遮挡的 Electron 实现说明：Chromium 合成器直接绘制 `WebContentsViewCocoa`，父视图的
 * CAShapeLayer mask 不影响其像素输出。macOS 下改为在 content 页注入根元素 `clip-path`
 * （even-odd 挖洞）+ 透明画布 + 背景层，主页面即可从洞中透出；输入遮挡由
 * `MacInputOcclusionHost` 负责。Windows/Linux 与 Rust 一样不应用遮挡。
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import {
  BrowserWindow,
  Menu,
  nativeImage,
  screen,
  session as electronSession,
  WebContentsView,
  type DownloadItem,
  type HandlerDetails,
  type NativeImage,
  type Session,
  type WebContents,
} from 'electron';
import type {
  AgentHostAnswer,
  AgentNavigationGuard,
  LocalAccessGrant,
  LocalAccessScope,
} from './browser-agent-guard.ts';
import { BrowserCdpSession, type CdpBase64FilePayload, type CdpImageResizeResult } from './browser-cdp.ts';
import { MacInputOcclusionHost, OcclusionSyncCoordinator } from './browser-occlusion.ts';
import {
  BROWSER_CONTENT_LABEL,
  BrowserBridgeError,
  CONTEXT_MENU_LEARNING_ACTION_EVENT,
  DEFAULT_ACTION_TIMEOUT_MS,
  DEFAULT_FILE_ACTION_TIMEOUT_MS,
  DEFAULT_READY_TIMEOUT_MS,
  DEFAULT_SNAPSHOT_TIMEOUT_MS,
  MAIN_WINDOW_LABEL,
  SURFACE_HOST_DETACHED,
  SURFACE_HOST_EMBEDDED,
  SURFACE_HOST_HEADLESS,
  SURFACE_HOST_UNSUPPORTED,
  TAB_OPENED_EVENT,
  buildCallScript,
  buildEarlyOcclusionCss,
  buildLearningContextMenuPayload,
  buildNativeChromeUserAgent,
  buildOcclusionScript,
  buildSetInputFilesScript,
  buildTypeScript,
  buildW3cTextFragmentUrl,
  classifyWindowOpenMode,
  durationDebug,
  isBlockedExecutableFilename,
  isBrowserPermissionAllowed,
  messageOf,
  parseBridgeEnvelope,
  sanitizeDownloadFilename,
  translateAxLiteScrollOptions,
  type BrowserCaptureVideoMomentOptions,
  type BrowserCaptureVideoMomentResult,
  type BrowserClickOptions,
  type BrowserCloseTabResult,
  type BrowserConsoleEntry,
  type BrowserCreateOptions,
  type BrowserDownloadPolicy,
  type BrowserExtractOptions,
  type BrowserHoverOptions,
  type BrowserLearningAction,
  type BrowserLearningActionPayload,
  type BrowserModalPlaceholderOptions,
  type BrowserModalPlaceholderResult,
  type BrowserNetworkEntry,
  type BrowserPageStabilityOptions,
  type BrowserPageStabilityResult,
  type BrowserPressKeyOptions,
  type BrowserRemoteInputOptions,
  type BrowserScreenshotOptions,
  type BrowserScreenshotResult,
  type BrowserSelectOptionOptions,
  type BrowserSnapshotOptions,
  type BrowserSurfaceLike,
  type BrowserTabInfo,
  type BrowserTypeOptions,
  type BrowserVideoControlOptions,
  type BrowserVideoControlResult,
  type BrowserWaitOptions,
  type LogicalRect,
  type PhysicalRect,
  type WindowOpenMode,
} from './browser-protocol.ts';
import type { ShellPlatform } from './tauri-config.ts';
import { describeUrl } from './web-security.ts';

/** 截图空图重试：3 次 × 100ms，覆盖导航刚完成/合成器繁忙的短暂空帧。 */
const SCREENSHOT_ATTEMPTS = 3;
const SCREENSHOT_RETRY_MS = 100;

export const DOWNLOAD_STARTED_EVENT = 'dstu-browser://download-started';
export const DOWNLOAD_FINISHED_EVENT = 'dstu-browser://download-finished';

export {
  BROWSER_CONTENT_LABEL,
  BRIDGE_GLOBAL,
  CONTEXT_MENU_LEARNING_ACTION_EVENT,
  DEFAULT_ACTION_TIMEOUT_MS,
  DEFAULT_EVAL_TIMEOUT_MS,
  DEFAULT_FILE_ACTION_TIMEOUT_MS,
  DEFAULT_READY_TIMEOUT_MS,
  DEFAULT_SNAPSHOT_TIMEOUT_MS,
  MAIN_WINDOW_LABEL,
  SURFACE_HOST_DETACHED,
  SURFACE_HOST_EMBEDDED,
  SURFACE_HOST_HEADLESS,
  SURFACE_HOST_UNSUPPORTED,
  TAB_OPENED_EVENT,
  buildNativeChromeUserAgent,
  buildW3cTextFragmentUrl,
  classifyWindowOpenMode,
  encodeTextFragmentComponent,
  handleBrowserShellRequest,
  isBrowserPermissionAllowed,
} from './browser-protocol.ts';
export type {
  BrowserCaptureVideoMomentOptions,
  BrowserCaptureVideoMomentResult,
  BrowserClickOptions,
  BrowserCloseTabResult,
  BrowserConsoleEntry,
  BrowserCreateOptions,
  BrowserDownloadPolicy,
  BrowserExtractOptions,
  BrowserHoverOptions,
  BrowserLearningAction,
  BrowserLearningActionPayload,
  BrowserModalPlaceholderOptions,
  BrowserModalPlaceholderResult,
  BrowserNetworkEntry,
  BrowserPressKeyOptions,
  BrowserRemoteInputOptions,
  BrowserScreenshotOptions,
  BrowserScreenshotResult,
  BrowserSelectOptionOptions,
  BrowserSnapshotOptions,
  BrowserTabInfo,
  BrowserTypeOptions,
  BrowserVideoControlOptions,
  BrowserVideoControlResult,
  BrowserWaitOptions,
  LogicalRect,
  PhysicalRect,
  WindowOpenMode,
} from './browser-protocol.ts';

export interface BrowserSurfaceOptions {
  platform: ShellPlatform;
  preloadPath: string;
  getMainWindow(): BrowserWindow | null;
  registerWebview(
    contents: WebContents,
    label: string,
    windowLabel: string,
    initializationScript: string,
  ): void;
  unregisterWebview(contents: WebContents, reason: 'window-closed' | 'reloaded'): void;
  /** 页面建的应用窗口是否占用了该 label。 */
  appWindowExists(label: string): boolean;
  /** Agent 控制时的私网防护；装在每个 browser-content 会话与 webContents 上。 */
  agentGuard: AgentNavigationGuard;
  /** 可选：发送 native 事件给 Host（如下载开始/完成）。 */
  emitNativeEvent?: (windowLabel: string, event: string, payload: Record<string, unknown>) => void;
  /** 可选：覆写宿主语言区域（默认读取 Electron `app.getLocale()`）。 */
  getLocale?(): string;
  log(message: string): void;
}

export interface BrowserContextMenuLabels {
  askAi: string;
  saveToNote: string;
  createFlashcard: string;
  copy: string;
}

export function resolveContextMenuLabels(locale?: string): BrowserContextMenuLabels {
  const normalized = (locale ?? '').trim().toLowerCase();
  if (normalized === '' || normalized.startsWith('zh')) {
    return {
      askAi: '问 AI',
      saveToNote: '记入学习笔记',
      createFlashcard: '制作闪卡',
      copy: '复制',
    };
  }
  return {
    askAi: 'Ask AI',
    saveToNote: 'Save to Study Note',
    createFlashcard: 'Create Flashcard',
    copy: 'Copy',
  };
}

const DIRECT_DOWNLOAD_HASH_FLAG = '__ds_download=1';

export function extractDirectDownloadUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  const hashIdx = trimmed.indexOf('#');
  if (hashIdx < 0) return null;
  const base = trimmed.slice(0, hashIdx);
  const fragment = trimmed.slice(hashIdx + 1);
  if (fragment === DIRECT_DOWNLOAD_HASH_FLAG) {
    return base;
  }
  const parts = fragment.split('&').filter((part) => part !== '');
  if (!parts.includes(DIRECT_DOWNLOAD_HASH_FLAG)) {
    return null;
  }
  const remaining = parts.filter((part) => part !== DIRECT_DOWNLOAD_HASH_FLAG);
  return remaining.length > 0 ? `${base}#${remaining.join('&')}` : base;
}

type TabHostMode = 'embedded' | 'detached' | 'headless';

interface TabState {
  readonly id: string;
  readonly mode: TabHostMode;
  readonly view: WebContentsView | null;
  readonly window: BrowserWindow | null;
  readonly webContents: WebContents;
  readonly cdp: BrowserCdpSession;
  readonly hasOpener?: boolean;
  readonly openerTabId?: string | null;
  occlusionCssKey?: string | null;
  visualOcclusionApplied?: boolean;
  initialReady?: Promise<void>;
  pendingLoad?: Promise<void> | null;
  url: string;
  title: string;
}

export interface SelectionContextSnapshot {
  pageOnly?: boolean;
  selectionMarkdown?: string;
  exactText?: string;
  prefix?: string;
  suffix?: string;
}

/**
 * 构建在页面渲染进程内读取当前 `window.getSelection()` 的无损公式 Markdown 与前后上下文脚本：
 * - 优先走 `window.MathJax?.startup?.document?.getMathItemsWithin`（收敛至选区公共祖先子树）、`annotation[encoding*="tex"]`、
 *   MathJax v2 `script[type^="math/tex"]`、`data-tex`/`data-latex`/`alttext` 五层公式提取，兼容 HTML5 小写 `<math>`，剔除 `.katex-html` 与 `mjx-assistive-mml` 乱码双影及隐藏容器公式；
 * - 保留 `<pre>` 换行、将 `<table>` 转为 GFM `|` 表格、动态计算 `k+1` 反引号围栏；
 * - 使用 `TreeWalker` O(1) 截取选区前后 128 字符上下文（供 `buildW3cTextFragmentUrl` 做 32 字符词边界对齐编码）。
 */
export function buildSelectionContextScript(): string {
  return `(function() {
    if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return null;
    var sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
    var range = sel.getRangeAt(0);
    var rawSelText = String(sel.toString() || '');
    var exactText = rawSelText.replace(/\\s+/g, ' ').trim();
    if (!exactText) return null;

    var anc = range.commonAncestorContainer;
    var ancEl = anc && anc.nodeType === 1 ? anc : anc && anc.parentElement;
    var rootScope = document.body || document.documentElement;
    var mathScope = ancEl || rootScope;
    var mathMap = typeof WeakMap === 'function' ? new WeakMap() : null;
    if (mathMap && mathScope && window.MathJax && window.MathJax.startup && window.MathJax.startup.document && typeof window.MathJax.startup.document.getMathItemsWithin === 'function') {
      try {
        var items = window.MathJax.startup.document.getMathItemsWithin(mathScope);
        if (items && items.length) {
          for (var i = 0; i < items.length; i += 1) {
            var it = items[i];
            if (it && it.typesetRoot && typeof it.math === 'string' && it.math.trim()) {
              mathMap.set(it.typesetRoot, { tex: it.math.trim(), display: Boolean(it.display) });
            }
          }
        }
      } catch (_mjErr) { void _mjErr; }
    }

    // Detached clones have no layout. Keep the original nodes for visibility
    // checks without attaching untrusted subtrees or modifying the page.
    var originals = new WeakMap();
    function indexSelection(source, copy) {
      var child = copy.firstChild;
      for (var current = source.firstChild; current && child; current = current.nextSibling) {
        if (!range.intersectsNode(current)) continue;
        if (child.nodeType === 1 && current.nodeType === 1) {
          originals.set(child, current);
          indexSelection(current, child);
        }
        child = child.nextSibling;
      }
    }
    function isHiddenEl(el) {
      el = originals.get(el) || el;
      if (!el || el.nodeType !== 1) return false;
      if (el.hidden === true) return true;
      if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') return true;
      if (typeof el.checkVisibility === 'function') {
        try {
          if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return true;
          return false;
        } catch (_cvErr) { void _cvErr; }
      }
      if (typeof window.getComputedStyle === 'function') {
        try {
          var st = window.getComputedStyle(el);
          if (st && (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse')) return true;
        } catch (_stErr) { void _stErr; }
      }
      return false;
    }
    function hasHiddenAncestor(el, stopEl) {
      var cur = el ? el.parentElement : null;
      var hops = 0;
      while (cur && cur !== stopEl && hops < 48) {
        hops += 1;
        if (isHiddenEl(cur)) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    function isMathScript(el) {
      if (!el || el.nodeType !== 1 || String(el.tagName || '').toLowerCase() !== 'script') return false;
      var t = el.getAttribute ? (el.getAttribute('type') || '') : '';
      return /^math\\/tex/i.test(String(t).trim());
    }
    function isMathEl(el) {
      if (!el || el.nodeType !== 1) return false;
      if (isMathScript(el)) return true;
      var tagLower = String(el.tagName || '').toLowerCase();
      if (tagLower === 'math' || tagLower === 'mjx-container') return true;
      if (el.classList && (el.classList.contains('katex-display') || el.classList.contains('katex') || el.classList.contains('ltx_Math'))) return true;
      if (el.hasAttribute && (el.hasAttribute('data-tex') || el.hasAttribute('data-latex') || (tagLower === 'span' && el.hasAttribute('alttext')))) return true;
      return false;
    }
    function extractMath(el) {
      var cls = el.classList;
      var attrDisp = el.getAttribute ? (el.getAttribute('display') || '').toLowerCase() : '';
      var display = Boolean((cls && (cls.contains('katex-display') || cls.contains('MathJax_Display'))) || attrDisp === 'true' || attrDisp === 'block');
      if (mathMap && mathMap.has(el)) {
        var hit = mathMap.get(el);
        return { tex: hit.tex, display: Boolean(hit.display || display) };
      }
      if (isMathScript(el)) {
        var st = el.getAttribute ? (el.getAttribute('type') || '') : '';
        return { tex: (el.textContent || '').trim(), display: display || /mode\\s*=\\s*display/i.test(st) };
      }
      var clone = el.cloneNode ? el.cloneNode(true) : el;
      if (clone !== el && clone.querySelectorAll) {
        var dup = clone.querySelectorAll('.katex-html, mjx-assistive-mml, .MJX_Assistive_MathML, .MathJax_Preview');
        for (var d = 0; d < dup.length; d += 1) {
          if (dup[d] && dup[d].parentNode) dup[d].parentNode.removeChild(dup[d]);
        }
      }
      var ann = clone.querySelector ? clone.querySelector('annotation[encoding="application/x-tex"], annotation[encoding*="tex" i], annotation[encoding*="latex" i]') : null;
      if (ann && ann.textContent && ann.textContent.trim()) return { tex: ann.textContent.trim(), display: display };
      var sc = clone.querySelector ? clone.querySelector('script[type^="math/tex" i]') : null;
      if (sc && sc.textContent && sc.textContent.trim()) {
        var sct = sc.getAttribute ? (sc.getAttribute('type') || '') : '';
        return { tex: sc.textContent.trim(), display: display || /mode\\s*=\\s*display/i.test(sct) };
      }
      var attrTex = el.getAttribute ? (el.getAttribute('data-tex') || el.getAttribute('data-latex') || el.getAttribute('alttext')) : '';
      if (!attrTex && clone.querySelector) {
        var carrier = clone.querySelector('[data-tex], [data-latex], math[alttext], [alttext]');
        if (carrier && carrier.getAttribute) {
          attrTex = carrier.getAttribute('data-tex') || carrier.getAttribute('data-latex') || carrier.getAttribute('alttext') || '';
        }
      }
      if (attrTex && String(attrTex).trim()) return { tex: String(attrTex).trim(), display: display };
      return { tex: (clone.textContent || '').replace(/\\s+/g, ' ').trim(), display: display };
    }
    function maxBacktickRun(str) {
      var maxRun = 0;
      var cur = 0;
      for (var bi = 0; bi < str.length; bi += 1) {
        if (str.charCodeAt(bi) === 96) {
          cur += 1;
          if (cur > maxRun) maxRun = cur;
        } else {
          cur = 0;
        }
      }
      return maxRun;
    }
    function wrapInlineCode(ct) {
      if (!ct) return '';
      var fence = '\`'.repeat(maxBacktickRun(ct) + 1);
      var pad = ct.charCodeAt(0) === 96 || ct.charCodeAt(ct.length - 1) === 96 || (ct.charCodeAt(0) === 32 && ct.charCodeAt(ct.length - 1) === 32);
      return pad ? fence + ' ' + ct + ' ' + fence : fence + ct + fence;
    }
    function detectLang(el) {
      var cur = el;
      var hops = 0;
      while (cur && cur.nodeType === 1 && hops < 3) {
        hops += 1;
        var dl = cur.getAttribute ? (cur.getAttribute('data-lang') || cur.getAttribute('data-language') || '') : '';
        if (dl && /^[a-z0-9_+#.-]{1,32}$/i.test(dl.trim())) return dl.trim().toLowerCase();
        var cls = typeof cur.className === 'string' ? cur.className : '';
        var m = cls ? /(?:^|\\s)(?:language|lang|brush|highlight-source)-([a-z0-9_+#.-]+)/i.exec(cls) : null;
        if (m && m[1]) return m[1].toLowerCase();
        cur = cur.parentElement;
      }
      return '';
    }
    function wrapCodeBlock(rawCode, lang) {
      var cleaned = String(rawCode || '').replace(/\\r\\n/g, '\\n').replace(/\\n$/, '');
      if (!cleaned.trim()) return '';
      var fence = '\`'.repeat(Math.max(3, maxBacktickRun(cleaned) + 1));
      return fence + (lang || '') + '\\n' + cleaned + '\\n' + fence;
    }
    function renderPre(preEl) {
      var clone = preEl.cloneNode ? preEl.cloneNode(true) : preEl;
      if (clone !== preEl && clone.querySelectorAll) {
        var gutters = clone.querySelectorAll('.line-numbers-rows, .gutter, .hljs-ln-numbers, .linenodiv, .line-number, [data-line-number]');
        for (var gi = 0; gi < gutters.length; gi += 1) {
          if (gutters[gi] && gutters[gi].parentNode) gutters[gi].parentNode.removeChild(gutters[gi]);
        }
      }
      var lang = detectLang(preEl) || (preEl.querySelector ? detectLang(preEl.querySelector('code, [data-lang], [data-language], [class*="language-"]')) : '');
      return wrapCodeBlock(clone.textContent || '', lang);
    }
    function renderTable(tblEl) {
      if (!tblEl || !tblEl.querySelectorAll) return '';
      var rows = tblEl.querySelectorAll('tr');
      if (!rows || rows.length === 0) return '';
      var outLines = [];
      for (var ri = 0; ri < rows.length; ri += 1) {
        var row = rows[ri];
        if (!row || isHiddenEl(row)) continue;
        var cells = [];
        for (var rc = row.firstChild; rc; rc = rc.nextSibling) {
          if (rc.nodeType === 1) {
            var cTag = String(rc.tagName || '').toUpperCase();
            if ((cTag === 'TH' || cTag === 'TD') && !isHiddenEl(rc)) {
              var cellMd = renderChildren(rc).replace(/[\\r\\n]+/g, ' ').replace(/\\s+/g, ' ').trim().replace(/\\|/g, '\\\\|');
              cells.push(cellMd);
            }
          }
        }
        if (cells.length === 0) continue;
        outLines.push('| ' + cells.join(' | ') + ' |');
        if (outLines.length === 1) {
          var sep = [];
          for (var si = 0; si < cells.length; si += 1) sep.push('---');
          outLines.push('| ' + sep.join(' | ') + ' |');
        }
      }
      return outLines.length > 0 ? outLines.join('\\n') + '\\n' : '';
    }
    function renderChildren(parent) {
      var acc = '';
      for (var ch = parent.firstChild; ch; ch = ch.nextSibling) {
        acc += renderNode(ch);
      }
      return acc;
    }
    function renderNode(node) {
      if (!node) return '';
      if (node.nodeType === 3) return String(node.nodeValue || '').replace(/\\s+/g, ' ');
      if (node.nodeType !== 1 && node.nodeType !== 11) return '';
      if (node.nodeType === 1) {
        var tagLower = String(node.tagName || '').toLowerCase();
        var tag = tagLower.toUpperCase();
        if (tagLower === 'mjx-assistive-mml' || (node.classList && (node.classList.contains('katex-html') || node.classList.contains('MJX_Assistive_MathML') || node.classList.contains('MathJax_Preview')))) {
          return '';
        }
        if (isMathScript(node)) {
          if (node.hidden === true || hasHiddenAncestor(node, null)) return '';
          var ms = extractMath(node);
          if (!ms.tex) return '';
          return ms.display ? '$$\\n' + ms.tex + '\\n$$' : '$' + ms.tex + '$';
        }
        if (isHiddenEl(node)) return '';
        if (isMathEl(node)) {
          var m = extractMath(node);
          if (!m.tex) return '';
          return m.display ? '$$\\n' + m.tex + '\\n$$' : '$' + m.tex + '$';
        }
        if (tag === 'BR') return '\\n';
        if (tag === 'PRE') {
          var preMd = renderPre(node);
          return preMd ? '\\n' + preMd + '\\n' : '';
        }
        if (tag === 'TABLE') {
          var tblMd = renderTable(node);
          return tblMd ? '\\n' + tblMd + '\\n' : '';
        }
        if (tag === 'CODE') {
          var ct = (node.textContent || '').trim();
          return wrapInlineCode(ct);
        }
      }
      var acc = renderChildren(node);
      if (node.nodeType === 1 && /^(P|DIV|LI|TR|H[1-6]|BLOCKQUOTE)$/.test(String(node.tagName || '').toUpperCase())) {
        acc = acc.trim() + '\\n';
      }
      return acc;
    }

    var selectionMarkdown = '';
    var enclosingMath = ancEl && typeof ancEl.closest === 'function'
      ? ancEl.closest('.katex-display, .katex, mjx-container, math, .ltx_Math, [data-tex], [data-latex]')
      : null;
    var enclosingPre = !enclosingMath && ancEl && typeof ancEl.closest === 'function'
      ? ancEl.closest('pre')
      : null;
    var partialMath = enclosingMath && String(range.toString()).trim() !== String(enclosingMath.textContent || '').trim();
    if (partialMath) {
      selectionMarkdown = rawSelText;
    } else if (enclosingMath) {
      var em = extractMath(enclosingMath);
      if (em.tex) {
        selectionMarkdown = em.display ? '$$\\n' + em.tex + '\\n$$' : '$' + em.tex + '$';
      }
    } else if (enclosingPre) {
      selectionMarkdown = wrapCodeBlock(rawSelText, detectLang(enclosingPre));
    }
    if (!selectionMarkdown && typeof range.cloneContents === 'function') {
      var frag = range.cloneContents();
      if (anc.nodeType !== 3 && typeof range.intersectsNode === 'function') indexSelection(anc, frag);
      selectionMarkdown = renderNode(frag).replace(/\\n{3,}/g, '\\n\\n').trim();
    }
    if (!selectionMarkdown) {
      selectionMarkdown = exactText;
    }

    var prefix = '';
    var suffix = '';
    try {
      var ctxContainer = (ancEl && typeof ancEl.closest === 'function' && ancEl.closest('article, main, section, p, li, td, blockquote, pre, div')) || document.body;
      if (ctxContainer && typeof document.createTreeWalker === 'function') {
        var resolveTextBoundary = function(container, offset, isEnd) {
          if (!container) return null;
          if (container.nodeType === 3) return { node: container, offset: offset };
          var children = container.childNodes;
          if (!children || children.length === 0) return { node: container, offset: 0 };
          if (!isEnd) {
            var startChild = offset < children.length ? children[offset] : children[children.length - 1];
            return { node: startChild, offset: offset < children.length ? 0 : (startChild.nodeValue ? startChild.nodeValue.length : 0) };
          }
          var endIdx = offset > 0 ? Math.min(offset - 1, children.length - 1) : 0;
          var endChild = children[endIdx];
          return { node: endChild, offset: offset > 0 ? (endChild.nodeValue ? endChild.nodeValue.length : 999999) : 0 };
        };
        var startBound = resolveTextBoundary(range.startContainer, range.startOffset, false);
        var endBound = resolveTextBoundary(range.endContainer, range.endOffset, true);
        if (startBound && startBound.node && ctxContainer.contains(startBound.node)) {
          var preWalker = document.createTreeWalker(ctxContainer, 4);
          preWalker.currentNode = startBound.node;
          var preAcc = '';
          if (startBound.node.nodeType === 3) {
            preAcc = String(startBound.node.nodeValue || '').slice(0, startBound.offset);
          }
          var prevTextNode = preWalker.previousNode();
          while (prevTextNode && preAcc.length < 128) {
            var pv = String(prevTextNode.nodeValue || '');
            if (pv && !hasHiddenAncestor(prevTextNode, ctxContainer)) preAcc = pv.slice(-128) + preAcc;
            prevTextNode = preWalker.previousNode();
          }
          prefix = preAcc.slice(-128).replace(/\\s+/g, ' ').slice(-64);
        }
        if (endBound && endBound.node && ctxContainer.contains(endBound.node)) {
          var postWalker = document.createTreeWalker(ctxContainer, 4);
          postWalker.currentNode = endBound.node;
          var postAcc = '';
          if (endBound.node.nodeType === 3) {
            postAcc = String(endBound.node.nodeValue || '').slice(endBound.offset);
          }
          var nextTextNode = postWalker.nextNode();
          while (nextTextNode && postAcc.length < 128) {
            var nv = String(nextTextNode.nodeValue || '');
            if (nv && !hasHiddenAncestor(nextTextNode, ctxContainer)) postAcc += nv.slice(0, 128);
            nextTextNode = postWalker.nextNode();
          }
          suffix = postAcc.slice(0, 128).replace(/\\s+/g, ' ').slice(0, 64);
        }
      }
    } catch (_ctxErr) { void _ctxErr; }

    // Count possible matches locally. Retain only a rolling search window.
    // A missing match, duplicate or exhausted budget means no exact link.
    function uniquePassage(left, quote, right) {
      const key = value => value.replace(/\\s+/g,'').toLowerCase();
      const needle = key(left).slice(-12) + key(quote) + key(right).slice(0,12);
      if (!needle || needle.length > 512 || !document.body) return false;
      const nodes = document.createTreeWalker(document.body, 4);
      let tail = '', hits = 0, budget = 300000, remaining = 16000;
      for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
        if (--remaining < 0) return false;
        if (!node.parentElement || node.parentElement.closest('input,select,textarea,script,style,template,[contenteditable],[role=textbox]') ||
            hasHiddenAncestor(node, document.body)) continue;
        budget -= node.length;
        if (budget < 0) return false;
        const windowText = tail + key(node.nodeValue);
        const i = windowText.indexOf(needle);
        if (i >= 0 && (++hits > 1 || windowText.indexOf(needle, i + 1) >= 0)) return false;
        tail = windowText.slice(Math.max(0,windowText.length - needle.length + 1));
      }
      return hits === 1;
    }
    return {
      pageOnly: Boolean(enclosingMath) || !uniquePassage(prefix, exactText, suffix),
      selectionMarkdown: selectionMarkdown,
      exactText: exactText,
      prefix: prefix,
      suffix: suffix,
    };
  })()`;
}

function isHttpOrHttpsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.hostname !== '';
  } catch {
    return false;
  }
}

function windowScale(window: BrowserWindow): number {
  const factor = screen.getDisplayMatching(window.getBounds()).scaleFactor;
  return Number.isFinite(factor) && factor > 0 ? factor : 1;
}

function toLogical(rect: PhysicalRect, scale: number): LogicalRect {
  return {
    x: rect.x / scale,
    y: rect.y / scale,
    width: rect.width / scale,
    height: rect.height / scale,
  };
}

function toRoundedLogicalBounds(rect: PhysicalRect, scale: number): LogicalRect {
  return {
    x: Math.round(rect.x / scale),
    y: Math.round(rect.y / scale),
    width: Math.max(0, Math.round(rect.width / scale)),
    height: Math.max(0, Math.round(rect.height / scale)),
  };
}

function resizeCapturedImage(
  buffer: Buffer,
  mimeType: 'image/png' | 'image/jpeg',
  maxWidth: number,
  quality: number,
): CdpImageResizeResult {
  let image = nativeImage.createFromBuffer(buffer);
  if (image.isEmpty()) {
    return {
      dataBase64: buffer.toString('base64'),
      width: 0,
      height: 0,
      mimeType,
    };
  }
  const originalSize = image.getSize();
  if (maxWidth > 0 && originalSize.width > maxWidth) {
    image = image.resize({ width: maxWidth });
  }
  const size = image.getSize();
  const encoded = mimeType === 'image/png' ? image.toPNG() : image.toJPEG(Math.max(1, Math.min(100, Math.round(quality))));
  return {
    dataBase64: encoded.toString('base64'),
    width: size.width,
    height: size.height,
    mimeType,
  };
}

function extractCanonicalFilePaths(files: unknown): string[] | null {
  if (!Array.isArray(files) || files.length === 0) return null;
  const paths: string[] = [];
  for (const item of files) {
    if (typeof item === 'string' && item.trim() !== '') {
      paths.push(item);
      continue;
    }
    if (typeof item === 'object' && item !== null) {
      const candidate = (item as { path?: unknown }).path;
      if (typeof candidate === 'string' && candidate.trim() !== '') {
        paths.push(candidate);
        continue;
      }
    }
    return null;
  }
  return paths;
}

function extractBase64FilePayloads(files: unknown): CdpBase64FilePayload[] | null {
  if (!Array.isArray(files) || files.length === 0) return null;
  const payloads: CdpBase64FilePayload[] = [];
  for (const item of files) {
    if (typeof item !== 'object' || item === null) return null;
    const record = item as { name?: unknown; base64?: unknown; mimeType?: unknown; lastModified?: unknown };
    if (typeof record.name !== 'string' || typeof record.base64 !== 'string') return null;
    payloads.push({
      name: record.name,
      base64: record.base64,
      ...(typeof record.mimeType === 'string' && record.mimeType !== '' ? { mimeType: record.mimeType } : {}),
      ...(typeof record.lastModified === 'number' && Number.isFinite(record.lastModified)
        ? { lastModified: record.lastModified }
        : {}),
    });
  }
  return payloads;
}

export class BrowserContentSurface implements BrowserSurfaceLike {
  private readonly tabs = new Map<string, TabState>();
  private activeTabId: string | null = null;
  private tabSequence = 0;
  private headless = false;
  private lastCreateOptions: BrowserCreateOptions | null = null;
  private lastPhysicalBounds: PhysicalRect | null = null;
  private contentVisible = false;
  private inputHost: MacInputOcclusionHost | null = null;
  private occlusionMainWindow: BrowserWindow | null = null;
  private readonly occlusionSync = new OcclusionSyncCoordinator();
  private resizeListener: (() => void) | null = null;
  private visualLogical: LogicalRect[] = [];
  private inputLogical: LogicalRect[] = [];
  private modalPlaceholderActive = false;
  private win32ModalOccluded = false;
  private pendingPopupAllowanceCount = 0;
  private readonly activeDownloads = new Set<{
    item: DownloadItem;
    url: string;
    filename: string;
    targetPath: string | null;
    cleanupQuarantine: () => void;
  }>();
  private readonly managedSessions = new WeakSet<Session>();
  private readonly downloadSessions = new WeakSet<Session>();
  private readonly permissionSessions = new WeakSet<Session>();
  private activeEphemeralPartition: string | null = null;
  private activeEphemeralSession: Session | null = null;
  private downloadPolicy: BrowserDownloadPolicy = { agentOwned: false, artifactDir: null };
  private downloadSequence = 0;
  private sessionGeneration = 0;
  private promoteInFlight: Promise<{ promoted: boolean; headless: boolean }> | null = null;

  private readonly options: BrowserSurfaceOptions;

  constructor(options: BrowserSurfaceOptions) {
    this.options = options;
  }

  private platformHostMode(): string {
    if (this.options.platform === 'darwin' || this.options.platform === 'win32') return SURFACE_HOST_EMBEDDED;
    if (this.options.platform === 'linux') return SURFACE_HOST_DETACHED;
    return SURFACE_HOST_UNSUPPORTED;
  }

  hostMode(): string {
    if (this.headless && this.hasContentWindow()) return SURFACE_HOST_HEADLESS;
    return this.platformHostMode();
  }

  hasContentWindow(): boolean {
    for (const tab of this.tabs.values()) {
      if (this.isTabAlive(tab)) return true;
    }
    return false;
  }

  isActiveWebContents(contents: WebContents): boolean {
    if (this.activeTabId === null) return false;
    const active = this.tabs.get(this.activeTabId);
    if (active === undefined || !this.isTabAlive(active)) return false;
    return active.webContents === contents;
  }

  setDownloadPolicy(policy: BrowserDownloadPolicy): void {
    this.downloadPolicy = {
      agentOwned: policy.agentOwned === true,
      artifactDir:
        typeof policy.artifactDir === 'string' && policy.artifactDir.trim() !== ''
          ? policy.artifactDir
          : null,
    };
  }

  cancelDownload(options: { url?: string | null; filename?: string | null; savePath?: string | null }): boolean {
    let cancelledAny = false;
    for (const active of [...this.activeDownloads]) {
      const matchesSavePath = options.savePath != null && options.savePath !== '' && active.targetPath === options.savePath;
      const matchesUrl = options.url != null && options.url !== '' && active.url === options.url;
      const matchesFilename = options.filename != null && options.filename !== '' && active.filename === options.filename;
      if (matchesSavePath || matchesUrl || (options.url == null && matchesFilename)) {
        this.activeDownloads.delete(active);
        try {
          active.item.cancel();
        } catch (cancelErr) {
          this.options.log(`[browser] cancelDownload item.cancel failed: ${messageOf(cancelErr)}`);
        }
        active.cleanupQuarantine();
        cancelledAny = true;
      }
    }
    return cancelledAny;
  }

  private allocateAgentDownloadPath(downloadsDir: string, rawFilename: string, url: string): string {
    const safeName = sanitizeDownloadFilename(rawFilename);
    const resolvedDir = resolve(downloadsDir);
    const dirPrefix = resolvedDir.endsWith(sep) ? resolvedDir : `${resolvedDir}${sep}`;
    for (let attempt = 0; attempt < 1_000; attempt += 1) {
      this.downloadSequence += 1;
      const hash8 = createHash('sha256')
        .update(`${this.downloadSequence}\0${url}\0${safeName}`)
        .digest('hex')
        .slice(0, 8);
      const candidate = join(resolvedDir, `${hash8}-${safeName}`);
      const resolvedCandidate = resolve(candidate);
      if (!resolvedCandidate.startsWith(dirPrefix)) {
        throw new Error('resolved download target escaped artifactDir');
      }
      if (!existsSync(resolvedCandidate)) {
        return resolvedCandidate;
      }
    }
    throw new Error('unable to allocate unique download path');
  }

  private isTabAlive(tab: TabState): boolean {
    if (tab.window !== null && tab.window.isDestroyed()) return false;
    return !tab.webContents.isDestroyed();
  }

  private activeTab(error = 'browser-content webview not found'): TabState {
    if (this.activeTabId !== null) {
      const active = this.tabs.get(this.activeTabId);
      if (active !== undefined && this.isTabAlive(active)) return active;
    }
    for (const tab of this.tabs.values()) {
      if (this.isTabAlive(tab)) {
        this.activeTabId = tab.id;
        return tab;
      }
    }
    throw new Error(error);
  }

  private tabInfoOf(tab: TabState): BrowserTabInfo {
    const destroyed = tab.webContents.isDestroyed();
    const url = destroyed ? tab.url : (tab.webContents.getURL() || tab.url);
    const title = destroyed ? tab.title : (tab.webContents.getTitle() || tab.title);
    return {
      tabId: tab.id,
      url,
      title,
      active: tab.id === this.activeTabId,
      isLoading: destroyed ? false : tab.webContents.isLoading(),
    };
  }

  private nextTabId(): string {
    this.tabSequence += 1;
    return `tab-${this.tabSequence}`;
  }

  private ensureMacOcclusionHost(mainWindow: BrowserWindow): void {
    if (this.options.platform !== 'darwin') return;
    if (this.inputHost !== null) {
      const alive = typeof this.inputHost.isAlive === 'function' ? this.inputHost.isAlive() : true;
      if (alive && this.occlusionMainWindow === mainWindow) return;
      this.cleanupOcclusionHost();
    }
    this.inputHost = MacInputOcclusionHost.install(mainWindow);
    this.occlusionMainWindow = mainWindow;
    this.resizeListener = () => this.inputHost?.raise();
    mainWindow.on('resize', this.resizeListener);
  }

  private installDownloadBridge(browserSession: Session): void {
    if (this.downloadSessions.has(browserSession)) return;
    this.downloadSessions.add(browserSession);
    browserSession.on('will-download', (_event, item, webContents) => {
      if (this.tabs.size === 0) {
        this.options.log('[browser] blocked download while no browser tabs are active');
        item.cancel();
        return;
      }
      const ownsWebContents = [...this.tabs.values()].some((tab) => tab.webContents === webContents);
      if (!ownsWebContents) return;

      const url = item.getURL();
      const filename = item.getFilename();
      const mimeType = item.getMimeType();
      const totalBytes = item.getTotalBytes();
      const windowLabel = this.platformHostMode() === SURFACE_HOST_DETACHED ? BROWSER_CONTENT_LABEL : MAIN_WINDOW_LABEL;

      const MAX_ELECTRON_DOWNLOAD_BYTES = 64 * 1024 * 1024;

      if (isBlockedExecutableFilename(filename)) {
        this.options.log(`[browser] blocked executable download before disk write: ${filename} (${url})`);
        item.cancel();
        this.options.emitNativeEvent?.(windowLabel, DOWNLOAD_FINISHED_EVENT, {
          url,
          filename,
          path: null,
          savePath: null,
          state: 'blocked_executable',
          success: false,
          receivedBytes: 0,
        });
        return;
      }

      if (totalBytes > MAX_ELECTRON_DOWNLOAD_BYTES) {
        this.options.log(`[browser] blocked oversized download before disk write (${totalBytes} bytes): ${filename} (${url})`);
        item.cancel();
        this.options.emitNativeEvent?.(windowLabel, DOWNLOAD_FINISHED_EVENT, {
          url,
          filename,
          path: null,
          savePath: null,
          state: 'size_exceeded',
          success: false,
          receivedBytes: 0,
        });
        return;
      }

      let targetPath: string | null = null;
      if (this.downloadPolicy.agentOwned && this.downloadPolicy.artifactDir !== null) {
        try {
          const downloadsDir = join(this.downloadPolicy.artifactDir, 'browser-downloads');
          mkdirSync(downloadsDir, { recursive: true });
          targetPath = this.allocateAgentDownloadPath(downloadsDir, filename, url);
          item.setSavePath(targetPath);
        } catch (error) {
          this.options.log(`[browser] failed to stage agent download inside artifactDir: ${messageOf(error)}`);
          item.cancel();
          return;
        }
      }

      const startedSavePath = targetPath ?? (item.getSavePath() || null);
      const unlinkStagedBestEffort = () => {
        const candidatePath = targetPath ?? (item.getSavePath() || null);
        if (candidatePath !== null && targetPath !== null) {
          try {
            if (existsSync(candidatePath)) unlinkSync(candidatePath);
          } catch (unlinkErr) {
            this.options.log(`[browser] failed to unlink aborted download '${candidatePath}': ${messageOf(unlinkErr)}`);
          }
        }
      };

      const trackedEntry = {
        item,
        url,
        filename,
        targetPath: startedSavePath,
        cleanupQuarantine: unlinkStagedBestEffort,
      };
      this.activeDownloads.add(trackedEntry);

      let abortedBySize = false;
      item.on('updated', () => {
        if (abortedBySize) return;
        const rx = item.getReceivedBytes();
        const total = item.getTotalBytes();
        if (rx > MAX_ELECTRON_DOWNLOAD_BYTES || (total > 0 && total > MAX_ELECTRON_DOWNLOAD_BYTES)) {
          abortedBySize = true;
          this.activeDownloads.delete(trackedEntry);
          this.options.log(
            `[browser] aborted in-progress download exceeding ${MAX_ELECTRON_DOWNLOAD_BYTES} bytes (rx=${rx}, total=${total}): ${filename}`,
          );
          try {
            item.cancel();
          } catch (cancelErr) {
            this.options.log(`[browser] size-exceeded item.cancel failed: ${messageOf(cancelErr)}`);
          }
          unlinkStagedBestEffort();
        }
      });

      this.options.emitNativeEvent?.(windowLabel, DOWNLOAD_STARTED_EVENT, {
        url,
        filename,
        mimeType,
        totalBytes,
        savePath: startedSavePath,
      });

      item.once('done', (_doneEvent, state) => {
        this.activeDownloads.delete(trackedEntry);
        if (abortedBySize || state !== 'completed') {
          unlinkStagedBestEffort();
        }
        const succeeded = !abortedBySize && state === 'completed';
        const finalPath = succeeded ? (targetPath ?? (item.getSavePath() || null)) : null;
        this.options.emitNativeEvent?.(windowLabel, DOWNLOAD_FINISHED_EVENT, {
          url,
          filename,
          path: finalPath,
          savePath: finalPath,
          state: abortedBySize ? 'size_exceeded' : state,
          success: succeeded,
          receivedBytes: item.getReceivedBytes(),
        });
      });
    });
  }

  private eventWindowLabel(): string {
    return this.platformHostMode() === SURFACE_HOST_DETACHED ? BROWSER_CONTENT_LABEL : MAIN_WINDOW_LABEL;
  }

  private applyNativeChromeUserAgent(contents: WebContents): void {
    if (contents.isDestroyed()) return;
    const rawUa = typeof contents.getUserAgent === 'function' ? contents.getUserAgent() : '';
    const nativeUa = buildNativeChromeUserAgent(this.options.platform, process.versions?.chrome, rawUa);
    contents.setUserAgent(nativeUa);
  }

  private installSessionPermissionGuard(browserSession: Session): void {
    if (this.permissionSessions.has(browserSession)) return;
    this.permissionSessions.add(browserSession);
    browserSession.setPermissionRequestHandler((_contents, permission, callback, details) => {
      const allowed = isBrowserPermissionAllowed(permission, this.options.agentGuard.enabled);
      if (!allowed) {
        this.options.log(
          `[browser] denied permission request ${permission} (agent=${String(this.options.agentGuard.enabled)}) from ${details.requestingUrl ?? ''}`,
        );
      }
      callback(allowed);
    });
    browserSession.setPermissionCheckHandler((_contents, permission) =>
      isBrowserPermissionAllowed(permission, this.options.agentGuard.enabled),
    );
  }

  private emitNavigationBlocked(url: string, reason: string): void {
    this.options.emitNativeEvent?.(this.eventWindowLabel(), 'dstu-browser://navigation-blocked', {
      url,
      reason,
    });
  }

  private openManagedTabWithPrecheck(url: string): void {
    if (!isHttpOrHttpsUrl(url)) {
      this.options.log(`[security] browser: blocked new window for ${describeUrl(url)}`);
      this.options.log(`[browser] refused window.open tab for non-http(s) url ${url}`);
      return;
    }
    const syncVerdict = this.options.agentGuard.precheck(url);
    if ('block' in syncVerdict) {
      this.options.log(`[security] browser: blocked new window for ${describeUrl(url)}`);
      this.options.log(`[browser] refused window.open tab for ${url}: ${syncVerdict.block}`);
      this.emitNavigationBlocked(url, syncVerdict.block);
      return;
    }
    const capturedGeneration = this.sessionGeneration;
    const launch = async (): Promise<void> => {
      if ('resolve' in syncVerdict) {
        const dnsBlock = await this.options.agentGuard.check(url);
        if (dnsBlock !== null) {
          this.options.log(`[browser] refused window.open tab after DNS precheck for ${url}: ${dnsBlock}`);
          this.emitNavigationBlocked(url, dnsBlock);
          return;
        }
      }
      if (capturedGeneration !== this.sessionGeneration || !this.hasContentWindow()) {
        this.options.log(
          `[browser] dropped stale window.open tab for ${url} (session generation ${capturedGeneration} != ${this.sessionGeneration})`,
        );
        return;
      }
      const created = await this.newTab({ url, active: true });
      this.options.emitNativeEvent?.(this.eventWindowLabel(), TAB_OPENED_EVENT, {
        tabId: created.tabId,
        url: created.url,
        title: created.title,
        active: created.active,
        mode: 'managed_tab',
        hasOpener: false,
      });
    };
    void launch().catch((error: unknown) => {
      this.options.log(`[browser] failed to open managed tab for ${url}: ${messageOf(error)}`);
    });
  }

  /**
   * 在 `app.on('web-contents-created')` 同步阶段预注册即将被 `did-create-window` 接管的 `preserve_opener` 弹窗，
   * 确保其 Preload 同步发送 `IPC_CHANNEL_INIT` 时不会因晚注册报 `unknown webContents`。
   */
  preRegisterPopupContents(contents: WebContents): void {
    if (this.pendingPopupAllowanceCount <= 0) return;
    const contentsSession = (contents as { session?: Session }).session;
    if (contentsSession !== undefined && !this.managedSessions.has(contentsSession)) {
      return;
    }
    this.options.registerWebview(
      contents,
      `${BROWSER_CONTENT_LABEL}-popup-pending-${contents.id}`,
      this.eventWindowLabel(),
      this.lastCreateOptions?.initializationScript ?? '',
    );
  }

  private startTabLoad(tab: TabState, url: string, logPrefix: string): Promise<void> {
    const target = tab.window !== null && tab.mode !== 'headless' && typeof tab.window.loadURL === 'function'
      ? tab.window
      : tab.webContents;
    let resolveReady!: () => void;
    const readyPromise = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    const readyBudgetMs = Math.max(200, Math.min(DEFAULT_READY_TIMEOUT_MS, 2_000));
    let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      timer = null;
      resolveReady();
    }, readyBudgetMs);
    timer.unref?.();

    const finishReady = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      resolveReady();
    };

    const onDomReady = () => {
      finishReady();
    };
    tab.webContents.once('dom-ready', onDomReady);

    let loadTask: Promise<void>;
    try {
      if (typeof tab.webContents.id === 'number') {
        this.options.agentGuard.allowHostInitiatedNavigation?.(tab.webContents.id, url);
      }
      loadTask = Promise.resolve(target.loadURL(url))
        .then(() => undefined)
        .catch((error: unknown) => {
          this.options.log(`[browser] ${logPrefix} ${url}: ${messageOf(error)}`);
        })
        .finally(() => {
          tab.webContents.off('dom-ready', onDomReady);
          if (tab.pendingLoad === loadTask) {
            tab.pendingLoad = null;
          }
          finishReady();
        });
    } catch (error) {
      tab.webContents.off('dom-ready', onDomReady);
      finishReady();
      throw error;
    }

    tab.pendingLoad = loadTask;
    tab.initialReady = readyPromise;
    return readyPromise;
  }

  private countActivePopupTabs(): number {
    let count = 0;
    for (const candidate of this.tabs.values()) {
      if (candidate.hasOpener && this.isTabAlive(candidate)) {
        count += 1;
      }
    }
    return count;
  }

  private adoptOpenerPopupWindow(
    childWindow: BrowserWindow,
    browserSession: Session,
    initialUrl: string,
    openerTabId: string,
  ): TabState | null {
    this.pendingPopupAllowanceCount = Math.max(0, this.pendingPopupAllowanceCount - 1);
    if (this.countActivePopupTabs() >= 4) {
      this.options.log(`[security] browser: closed popup exceeding max per-session popup limit (4) from opener=${openerTabId}`);
      try {
        if (!childWindow.isDestroyed()) childWindow.destroy();
      } catch (destroyErr) {
        this.options.log(`[browser] failed to destroy excess popup window: ${messageOf(destroyErr)}`);
      }
      return null;
    }
    const openerTab = this.tabs.get(openerTabId);
    const tabId = this.nextTabId();
    const tab: TabState = {
      id: tabId,
      mode: 'detached',
      view: null,
      window: childWindow,
      webContents: childWindow.webContents,
      cdp: this.createCdpSession(childWindow.webContents, tabId),
      hasOpener: true,
      openerTabId,
      url: initialUrl,
      title: childWindow.getTitle() || '',
    };

    this.options.registerWebview(
      childWindow.webContents,
      `${BROWSER_CONTENT_LABEL}-popup-${tab.id}`,
      this.eventWindowLabel(),
      this.lastCreateOptions?.initializationScript ?? '',
    );
    this.tabs.set(tab.id, tab);
    this.activeTabId = tab.id;
    this.options.agentGuard.attachContents(childWindow.webContents);
    if (typeof childWindow.webContents.id === 'number') {
      this.options.agentGuard.inheritCommittedOrigin?.(
        childWindow.webContents.id,
        openerTab?.webContents.id ?? null,
        openerTab?.url ?? null,
      );
    }
    this.installContentsGuards(childWindow.webContents, browserSession, tab);

    childWindow.webContents.on('did-navigate', (_event, navUrl) => {
      if (typeof navUrl === 'string' && navUrl !== '') {
        tab.url = navUrl;
      }
    });
    childWindow.webContents.on('did-navigate-in-page', (_event, navUrl) => {
      if (typeof navUrl === 'string' && navUrl !== '') {
        tab.url = navUrl;
      }
    });
    childWindow.webContents.on('did-finish-load', () => {
      if (!childWindow.webContents.isDestroyed()) {
        tab.url = childWindow.webContents.getURL() || tab.url;
        tab.title = childWindow.webContents.getTitle() || tab.title;
      }
    });
    childWindow.webContents.once('destroyed', () => {
      tab.cdp.detach();
      this.tabs.delete(tab.id);
      this.options.unregisterWebview(childWindow.webContents, 'window-closed');
      if (this.activeTabId === tab.id) {
        const opener = tab.openerTabId ? this.tabs.get(tab.openerTabId) : undefined;
        const fallback = opener !== undefined && this.isTabAlive(opener)
          ? opener
          : [...this.tabs.values()].find((candidate) => this.isTabAlive(candidate));
        this.activeTabId = fallback?.id ?? null;
        if (fallback !== undefined) {
          void this.syncActiveTabPresentation(fallback, true).catch((error: unknown) => {
            this.options.log(`[browser] failed to restore opener presentation after popup close: ${messageOf(error)}`);
          });
        }
      }
    });

    this.options.emitNativeEvent?.(this.eventWindowLabel(), TAB_OPENED_EVENT, {
      tabId: tab.id,
      url: tab.url,
      title: tab.title,
      active: true,
      mode: 'preserve_opener',
      hasOpener: true,
    });
    this.options.log(
      `[browser] adopted preserve-opener popup window tab=${tab.id} opener=${openerTabId} url=${initialUrl}`,
    );
    return tab;
  }

  private installContentsGuards(contents: WebContents, browserSession: Session, tab: TabState): void {
    this.applyNativeChromeUserAgent(contents);
    if (typeof contents.setWebRTCIPHandlingPolicy === 'function') {
      contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    }
    contents.on('will-prevent-unload', (event) => {
      event.preventDefault();
      this.options.log(
        `[browser] bypassed beforeunload prompt for ${contents.isDestroyed() ? '(destroyed)' : contents.getURL()}`,
      );
    });
    contents.on('render-process-gone', (_event, details) => {
      const reason = typeof details?.reason === 'string' ? details.reason : 'crashed';
      const exitCode = typeof details?.exitCode === 'number' ? details.exitCode : -1;
      this.options.log(`[browser] render-process-gone tab=${tab.id} reason=${reason} exitCode=${exitCode}`);
      const wasActive = this.activeTabId === tab.id;
      tab.cdp.detach();
      this.tabs.delete(tab.id);
      this.options.unregisterWebview(contents, 'window-closed');
      if (tab.view !== null) {
        try {
          this.options.getMainWindow()?.contentView.removeChildView(tab.view);
        } catch (error) {
          this.options.log(`[browser] failed to remove crashed browser-content view: ${messageOf(error)}`);
        }
        try {
          if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close();
        } catch (closeErr) {
          void closeErr;
        }
      } else if (tab.window !== null) {
        try {
          if (!tab.window.isDestroyed()) tab.window.close();
        } catch (closeErr) {
          void closeErr;
        }
      }
      if (wasActive) {
        const fallback = [...this.tabs.values()].find((candidate) => this.isTabAlive(candidate));
        this.activeTabId = fallback?.id ?? null;
        if (fallback !== undefined) {
          void this.syncActiveTabPresentation(fallback, false).catch((error: unknown) => {
            this.options.log(`[browser] failed to restore fallback tab after crash: ${messageOf(error)}`);
          });
        }
      }
      if (this.tabs.size === 0) {
        this.cleanupOcclusionHost();
        this.occlusionSync.invalidate();
        this.visualLogical = [];
        this.inputLogical = [];
        this.contentVisible = false;
        this.modalPlaceholderActive = false;
        this.win32ModalOccluded = false;
      }
      this.options.emitNativeEvent?.(this.eventWindowLabel(), 'dstu-browser://render-process-gone', {
        tabId: tab.id,
        url: tab.url,
        reason,
        exitCode,
      });
    });
    contents.on('unresponsive', () => {
      this.options.log(`[browser] renderer unresponsive tab=${tab.id} url=${tab.url}`);
      this.options.emitNativeEvent?.(this.eventWindowLabel(), 'dstu-browser://unresponsive', {
        tabId: tab.id,
        url: tab.url,
      });
    });
    contents.on('context-menu', (_event, params) => {
      const selectionText = typeof params.selectionText === 'string' ? params.selectionText.trim() : '';
      if (selectionText === '') return;
      const pageUrl = contents.isDestroyed() ? tab.url : (contents.getURL() || tab.url);
      const pageTitle = contents.isDestroyed() ? tab.title : (contents.getTitle() || tab.title);

      let selectionSnapshot: SelectionContextSnapshot | null = null;
      let snapshotSettled = contents.isDestroyed();
      const parseSelectionSnapshot = (raw: unknown): SelectionContextSnapshot | null => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
        const rec = raw as Record<string, unknown>;
        if (
          typeof rec.selectionMarkdown !== 'string' &&
          typeof rec.exactText !== 'string' &&
          typeof rec.prefix !== 'string' &&
          typeof rec.suffix !== 'string'
        ) {
          return null;
        }
        return {
          pageOnly: rec.pageOnly === true,
          ...(typeof rec.selectionMarkdown === 'string' ? { selectionMarkdown: rec.selectionMarkdown } : {}),
          ...(typeof rec.exactText === 'string' ? { exactText: rec.exactText } : {}),
          ...(typeof rec.prefix === 'string' ? { prefix: rec.prefix } : {}),
          ...(typeof rec.suffix === 'string' ? { suffix: rec.suffix } : {}),
        };
      };

      const scriptSource = buildSelectionContextScript();
      const targetFrame = (params as { frame?: { executeJavaScript?: (code: string) => Promise<unknown> } }).frame;
      const inspectSelection = async (): Promise<SelectionContextSnapshot | null> => {
        if (contents.isDestroyed()) return null;
        if (targetFrame && typeof targetFrame.executeJavaScript === 'function') {
          try {
            const frameRaw = await targetFrame.executeJavaScript(scriptSource);
            const parsedFrame = parseSelectionSnapshot(frameRaw);
            if (parsedFrame !== null) return parsedFrame;
          } catch (frameErr) {
            this.options.log(`[browser] context-menu subframe selection fallback: ${messageOf(frameErr)}`);
          }
        }
        const mainRaw: unknown = await contents.executeJavaScript(scriptSource);
        return parseSelectionSnapshot(mainRaw);
      };

      const selectionPromise: Promise<SelectionContextSnapshot | null> = !contents.isDestroyed()
        ? inspectSelection()
            .then((parsed) => {
              selectionSnapshot = parsed;
              snapshotSettled = true;
              return selectionSnapshot;
            })
            .catch((error: unknown) => {
              snapshotSettled = true;
              this.options.log(`[browser] context-menu selection inspection fallback: ${messageOf(error)}`);
              return null;
            })
        : Promise.resolve(null);

      const dispatchPayload = (action: BrowserLearningAction, snap: SelectionContextSnapshot | null) => {
        const anchorText = snap?.exactText?.trim() ? snap.exactText.trim() : selectionText;
        const highlightUrl = !snap || snap.pageOnly ? pageUrl : buildW3cTextFragmentUrl(
          pageUrl,
          anchorText,
          snap?.prefix ?? '',
          snap?.suffix ?? '',
        );
        const selectionMarkdown = snap?.selectionMarkdown?.trim() ? snap.selectionMarkdown.trim() : selectionText;
        const payload = buildLearningContextMenuPayload(action, selectionText, pageUrl, pageTitle, {
          selectionMarkdown,
          highlightUrl,
        });
        this.options.emitNativeEvent?.(
          this.eventWindowLabel(),
          CONTEXT_MENU_LEARNING_ACTION_EVENT,
          payload as unknown as Record<string, unknown>,
        );
      };

      const emitLearningAction = (action: BrowserLearningAction) => {
        if (snapshotSettled) {
          dispatchPayload(action, selectionSnapshot);
          return;
        }
        let timer: ReturnType<typeof setTimeout> | null = null;
        const timeout = new Promise<SelectionContextSnapshot | null>((resolve) => {
          timer = setTimeout(() => resolve(null), 250);
        });
        void Promise.race([selectionPromise, timeout])
          .then((snap) => {
            dispatchPayload(action, snap);
          })
          .finally(() => {
            if (timer !== null) clearTimeout(timer);
          });
      };

      const rawLocale = this.options.getLocale?.() ?? 'zh-CN';
      const labels = resolveContextMenuLabels(rawLocale);
      const menu = Menu.buildFromTemplate([
        { label: labels.askAi, click: () => emitLearningAction('ask_ai') },
        { label: labels.saveToNote, click: () => emitLearningAction('save_to_note') },
        { label: labels.createFlashcard, click: () => emitLearningAction('create_flashcard') },
        { type: 'separator' },
        { role: 'copy', label: labels.copy },
      ]);
      const ownerWindow = tab.window ?? this.options.getMainWindow() ?? undefined;
      menu.popup(ownerWindow ? { window: ownerWindow } : undefined);
    });
    contents.setWindowOpenHandler((details: HandlerDetails) => {
      const mode = classifyWindowOpenMode({
        url: details.url,
        disposition: details.disposition,
        frameName: details.frameName,
        features: details.features,
        postBody: details.postBody,
      });
      if (mode === 'preserve_opener') {
        if (this.countActivePopupTabs() + this.pendingPopupAllowanceCount >= 4) {
          this.options.log(`[security] browser: denied popup exceeding max per-session popup limit (4) for ${describeUrl(details.url)}`);
          return { action: 'deny' };
        }
        const trimmedUrl = details.url.trim();
        const isBlankPopup = trimmedUrl === '' || trimmedUrl.toLowerCase() === 'about:blank';
        if (!isBlankPopup) {
          if (!isHttpOrHttpsUrl(trimmedUrl)) {
            this.options.log(`[security] browser: blocked new window for ${describeUrl(trimmedUrl)}`);
            this.options.log(`[browser] blocked preserve-opener popup for non-http(s) url ${trimmedUrl}`);
            return { action: 'deny' };
          }
          const syncVerdict = this.options.agentGuard.precheck(trimmedUrl);
          if ('block' in syncVerdict) {
            this.options.log(`[security] browser: blocked new window for ${describeUrl(trimmedUrl)}`);
            this.options.log(`[browser] blocked preserve-opener popup for ${trimmedUrl}: ${syncVerdict.block}`);
            this.emitNavigationBlocked(trimmedUrl, syncVerdict.block);
            return { action: 'deny' };
          }
        }
        this.pendingPopupAllowanceCount += 1;
        const stalePopupTimer = setTimeout(() => {
          this.pendingPopupAllowanceCount = Math.max(0, this.pendingPopupAllowanceCount - 1);
        }, 5_000);
        stalePopupTimer.unref?.();
        const parentWindow = this.options.getMainWindow();
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            ...(parentWindow !== null ? { parent: parentWindow } : {}),
            show: !this.headless,
            width: 520,
            height: 680,
            autoHideMenuBar: true,
            webPreferences: {
              session: browserSession,
              preload: this.options.preloadPath,
              sandbox: true,
              contextIsolation: true,
              nodeIntegration: false,
              webSecurity: true,
            },
          },
        };
      }
      this.openManagedTabWithPrecheck(details.url);
      return { action: 'deny' };
    });
    contents.on('did-create-window', (childWindow, details) => {
      this.adoptOpenerPopupWindow(childWindow, browserSession, details.url, tab.id);
    });
  }

  private prepareSession(profileDir: string, contextLabel: string, ephemeral = false): Session {
    try {
      let browserSession: Session;
      if (ephemeral) {
        const partition = this.activeEphemeralPartition ?? `dstu-browser-ephemeral-${randomUUID()}`;
        this.activeEphemeralPartition = partition;
        // Partition names without a `persist:` prefix create an isolated in-memory Electron session.
        browserSession = electronSession.fromPartition(partition);
        this.activeEphemeralSession = browserSession;
      } else {
        browserSession = electronSession.fromPath(profileDir);
      }
      this.managedSessions.add(browserSession);
      this.options.agentGuard.installSession(browserSession);
      this.installSessionPermissionGuard(browserSession);
      this.installDownloadBridge(browserSession);
      return browserSession;
    } catch (error) {
      throw new Error(`failed to create ${contextLabel}: ${messageOf(error)}`);
    }
  }

  private createCdpSession(contents: WebContents, tabId?: string): BrowserCdpSession {
    return new BrowserCdpSession({
      webContents: contents,
      platform: this.options.platform,
      log: this.options.log,
      resizeImage: resizeCapturedImage,
      onDialog: (dialog) => {
        this.options.emitNativeEvent?.(
          this.eventWindowLabel(),
          'dstu-browser://javascript-dialog',
          {
            ...(tabId !== undefined ? { tabId } : {}),
            ...dialog,
          },
        );
      },
    });
  }

  async createContentWindow(options: BrowserCreateOptions): Promise<void> {
    if (this.hasContentWindow()) return;
    this.sessionGeneration += 1;
    if (options.ephemeral === true) {
      this.activeEphemeralPartition = `dstu-browser-ephemeral-${randomUUID()}`;
      this.activeEphemeralSession = null;
    } else {
      this.activeEphemeralPartition = null;
      this.activeEphemeralSession = null;
      try {
        mkdirSync(options.profileDir, { recursive: true });
      } catch (error) {
        throw new Error(`failed to create browser profile dir ${options.profileDir}: ${messageOf(error)}`);
      }
    }
    // RUST-FIX(RF-W06-browser-content-label-taken)：Rust 会把这个窗口当作已有的 browser-content 交给 Agent
    // （dstu-browser window.rs:413），这里按 Tauri 建 webview / 窗口撞 label 的报错拒绝（tauri-2.11.5 error.rs:38-42）。
    if (this.options.appWindowExists(BROWSER_CONTENT_LABEL)) {
      throw new Error(this.platformHostMode() === SURFACE_HOST_DETACHED
        ? `failed to create detached browser-content window: a window with label \`${BROWSER_CONTENT_LABEL}\` already exists`
        : `failed to create embedded browser-content webview: a webview with label \`${BROWSER_CONTENT_LABEL}\` already exists`);
    }
    this.lastCreateOptions = { ...options };
    this.headless = options.headless === true;
    const tab = this.headless
      ? this.createHeadlessTab(options)
      : this.platformHostMode() === SURFACE_HOST_DETACHED
        ? this.createDetachedTab(options, options.focused)
        : this.createEmbeddedTab(options, false);
    this.tabs.set(tab.id, tab);
    this.activeTabId = tab.id;
    if (tab.initialReady !== undefined && options.url.trim().toLowerCase() !== 'about:blank') {
      await tab.initialReady;
    }
  }

  private createEmbeddedTab(options: BrowserCreateOptions, visible: boolean): TabState {
    const mainWindow = this.options.getMainWindow();
    if (mainWindow === null) throw new Error(`parent window ${MAIN_WINDOW_LABEL} not found`);
    const browserSession = this.prepareSession(
      options.profileDir,
      'embedded browser-content webview',
      options.ephemeral === true,
    );
    let view: WebContentsView;
    try {
      view = new WebContentsView({
        webPreferences: {
          session: browserSession,
          preload: this.options.preloadPath,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          webSecurity: true,
        },
      });
    } catch (error) {
      throw new Error(`failed to create embedded browser-content webview: ${messageOf(error)}`);
    }
    this.options.registerWebview(
      view.webContents,
      BROWSER_CONTENT_LABEL,
      MAIN_WINDOW_LABEL,
      options.initializationScript,
    );
    try {
      view.setBackgroundColor('#ffffff');
      mainWindow.contentView.addChildView(view);
      if (this.lastPhysicalBounds !== null) {
        const scale = windowScale(mainWindow);
        view.setBounds(toRoundedLogicalBounds(this.lastPhysicalBounds, scale));
      } else {
        view.setBounds({ x: 0, y: 0, width: 1, height: 1 });
      }
      view.setVisible(visible);
    } catch (error) {
      this.disposeFailedEmbeddedView(view);
      throw new Error(`failed to initialize embedded browser-content webview visibility: ${messageOf(error)}`);
    }

    if (this.options.platform === 'darwin') {
      try {
        this.ensureMacOcclusionHost(mainWindow);
      } catch (error) {
        this.disposeFailedEmbeddedView(view);
        throw new Error(`failed to install browser-content native occlusion host: ${messageOf(error)}`);
      }
    }

    const tabId = this.nextTabId();
    const tab: TabState = {
      id: tabId,
      mode: 'embedded',
      view,
      window: null,
      webContents: view.webContents,
      cdp: this.createCdpSession(view.webContents),
      occlusionCssKey: null,
      visualOcclusionApplied: false,
      pendingLoad: null,
      url: options.url,
      title: options.title,
    };

    this.options.agentGuard.attachContents(view.webContents);
    this.installContentsGuards(view.webContents, browserSession, tab);
    view.webContents.on('did-navigate', () => {
      if (this.options.platform !== 'darwin' || this.activeTabId !== tab.id || this.visualLogical.length === 0) return;
      void this.applyEarlyVisualOcclusion(tab).catch((error: unknown) => {
        this.options.log(`[browser] failed to apply early commit occlusion: ${messageOf(error)}`);
      });
    });
    view.webContents.on('dom-ready', () => {
      if (this.options.platform !== 'darwin' || this.activeTabId !== tab.id || this.visualLogical.length === 0) return;
      void this.applyEarlyVisualOcclusion(tab).catch((error: unknown) => {
        this.options.log(`[browser] failed to apply dom-ready occlusion: ${messageOf(error)}`);
      });
    });
    view.webContents.on('did-finish-load', () => {
      if (!view.webContents.isDestroyed()) {
        tab.url = view.webContents.getURL() || tab.url;
        tab.title = view.webContents.getTitle() || tab.title;
      }
      if (this.activeTabId !== tab.id || this.visualLogical.length === 0) return;
      void this.applyVisualOcclusions(tab).catch((error: unknown) => {
        this.options.log(`[browser] failed to reapply browser-content occlusions: ${messageOf(error)}`);
      });
    });
    view.webContents.once('destroyed', () => {
      tab.cdp.detach();
      this.tabs.delete(tab.id);
      this.options.unregisterWebview(view.webContents, 'window-closed');
      if (this.activeTabId === tab.id) {
        this.activeTabId = this.tabs.keys().next().value ?? null;
      }
      if (this.tabs.size === 0) {
        this.cleanupOcclusionHost();
        this.occlusionSync.invalidate();
        this.visualLogical = [];
        this.inputLogical = [];
        this.contentVisible = false;
        this.modalPlaceholderActive = false;
        this.win32ModalOccluded = false;
      }
    });
    void this.startTabLoad(tab, options.url, 'failed to load browser-content url');
    this.options.log(
      `[browser] created ${SURFACE_HOST_EMBEDDED} content host label=${BROWSER_CONTENT_LABEL} tab=${tabId} url=${options.url} profile=${options.profileDir}`,
    );
    return tab;
  }

  private createDetachedTab(options: BrowserCreateOptions, showFocused: boolean, show = true): TabState {
    const browserSession = this.prepareSession(
      options.profileDir,
      'detached browser-content window',
      options.ephemeral === true,
    );
    let window: BrowserWindow;
    try {
      window = new BrowserWindow({
        title: options.title,
        // dstu-browser window.rs:523 `inner_size`：客户区尺寸。
        useContentSize: true,
        width: options.width,
        height: options.height,
        resizable: true,
        show: false,
        webPreferences: {
          session: browserSession,
          preload: this.options.preloadPath,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          webSecurity: true,
        },
      });
    } catch (error) {
      throw new Error(`failed to create detached browser-content window: ${messageOf(error)}`);
    }

    this.options.registerWebview(
      window.webContents,
      BROWSER_CONTENT_LABEL,
      BROWSER_CONTENT_LABEL,
      options.initializationScript,
    );

    const tabId = this.nextTabId();
    const tab: TabState = {
      id: tabId,
      mode: 'detached',
      view: null,
      window,
      webContents: window.webContents,
      cdp: this.createCdpSession(window.webContents),
      pendingLoad: null,
      url: options.url,
      title: options.title,
    };

    this.options.agentGuard.attachContents(window.webContents);
    this.installContentsGuards(window.webContents, browserSession, tab);
    window.webContents.on('did-finish-load', () => {
      if (!window.webContents.isDestroyed()) {
        tab.url = window.webContents.getURL() || tab.url;
        tab.title = window.webContents.getTitle() || tab.title;
      }
    });
    window.webContents.once('destroyed', () => {
      tab.cdp.detach();
      this.tabs.delete(tab.id);
      this.options.unregisterWebview(window.webContents, 'window-closed');
      if (this.activeTabId === tab.id) {
        this.activeTabId = this.tabs.keys().next().value ?? null;
      }
    });
    if (show) {
      if (showFocused) window.show();
      else window.showInactive();
      this.contentVisible = true;
    }
    void this.startTabLoad(tab, options.url, 'failed to load browser-content url');
    this.options.log(
      `[browser] created ${SURFACE_HOST_DETACHED} content host label=${BROWSER_CONTENT_LABEL} tab=${tabId} url=${options.url} profile=${options.profileDir}`,
    );
    return tab;
  }

  private createHeadlessTab(options: BrowserCreateOptions): TabState {
    const browserSession = this.prepareSession(
      options.profileDir,
      'headless browser-content window',
      options.ephemeral === true,
    );
    let window: BrowserWindow;
    try {
      window = new BrowserWindow({
        title: options.title,
        useContentSize: true,
        width: options.width,
        height: options.height,
        show: false,
        webPreferences: {
          offscreen: true,
          session: browserSession,
          preload: this.options.preloadPath,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          webSecurity: true,
        },
      });
    } catch (error) {
      throw new Error(`failed to create headless browser-content window: ${messageOf(error)}`);
    }

    this.options.registerWebview(
      window.webContents,
      BROWSER_CONTENT_LABEL,
      this.platformHostMode() === SURFACE_HOST_DETACHED ? BROWSER_CONTENT_LABEL : MAIN_WINDOW_LABEL,
      options.initializationScript,
    );

    const tabId = this.nextTabId();
    const tab: TabState = {
      id: tabId,
      mode: 'headless',
      view: null,
      window,
      webContents: window.webContents,
      cdp: this.createCdpSession(window.webContents),
      pendingLoad: null,
      url: options.url,
      title: options.title,
    };

    this.options.agentGuard.attachContents(window.webContents);
    this.installContentsGuards(window.webContents, browserSession, tab);
    window.webContents.on('did-finish-load', () => {
      if (!window.webContents.isDestroyed()) {
        tab.url = window.webContents.getURL() || tab.url;
        tab.title = window.webContents.getTitle() || tab.title;
      }
    });
    window.webContents.once('destroyed', () => {
      tab.cdp.detach();
      this.tabs.delete(tab.id);
      this.options.unregisterWebview(window.webContents, 'window-closed');
      if (this.activeTabId === tab.id) {
        this.activeTabId = this.tabs.keys().next().value ?? null;
      }
    });
    void this.startTabLoad(tab, options.url, 'failed to load headless browser-content url');
    this.options.log(
      `[browser] created headless content host label=${BROWSER_CONTENT_LABEL} tab=${tabId} url=${options.url} profile=${options.profileDir}`,
    );
    return tab;
  }

  private disposeFailedEmbeddedView(view: WebContentsView): void {
    this.options.unregisterWebview(view.webContents, 'window-closed');
    if (this.tabs.size === 0) {
      this.cleanupOcclusionHost();
    }
    try {
      this.options.getMainWindow()?.contentView.removeChildView(view);
    } catch (error) {
      this.options.log(`[browser] failed to clean up unacknowledged content host: ${messageOf(error)}`);
    }
    try {
      view.webContents.close();
    } catch (error) {
      this.options.log(`[browser] failed to clean up unacknowledged content host: ${messageOf(error)}`);
    }
  }

  private cleanupOcclusionHost(): void {
    if (this.inputHost !== null) {
      try {
        this.inputHost.remove();
      } catch (error) {
        this.options.log(`[browser] failed to remove native occlusion host: ${messageOf(error)}`);
      }
      this.inputHost = null;
    }
    this.removeResizeListener();
    this.occlusionMainWindow = null;
  }

  private removeResizeListener(): void {
    if (this.resizeListener === null) return;
    const targetWin = this.occlusionMainWindow ?? this.options.getMainWindow();
    if (targetWin !== null && !targetWin.isDestroyed()) {
      targetWin.off('resize', this.resizeListener);
    }
    this.resizeListener = null;
  }

  private disposeTab(tab: TabState): void {
    tab.cdp.detach();
    this.tabs.delete(tab.id);
    if (this.activeTabId === tab.id) {
      this.activeTabId = null;
    }
    this.options.unregisterWebview(tab.webContents, 'window-closed');
    if (tab.window !== null) {
      try {
        if (!tab.window.isDestroyed()) tab.window.close();
      } catch (error) {
        throw new Error(`failed to close browser-content: ${messageOf(error)}`);
      }
      return;
    }
    if (tab.view !== null) {
      try {
        this.options.getMainWindow()?.contentView.removeChildView(tab.view);
      } catch (error) {
        this.options.log(`[browser] failed to remove browser-content view: ${messageOf(error)}`);
      }
      try {
        if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close();
      } catch (error) {
        throw new Error(`failed to close browser-content: ${messageOf(error)}`);
      }
    }
  }

  async destroyContentWindow(): Promise<boolean> {
    this.sessionGeneration += 1;
    const existing = [...this.tabs.values()];
    const ephemeralSession = this.activeEphemeralSession;
    this.tabs.clear();
    this.activeTabId = null;
    this.headless = false;
    this.contentVisible = false;
    this.modalPlaceholderActive = false;
    this.win32ModalOccluded = false;
    this.activeEphemeralPartition = null;
    this.activeEphemeralSession = null;
    this.cleanupOcclusionHost();
    this.occlusionSync.invalidate();
    this.visualLogical = [];
    this.inputLogical = [];

    for (const tab of existing) {
      this.disposeTab(tab);
    }
    if (ephemeralSession !== null) {
      void ephemeralSession.clearStorageData?.().catch((error: unknown) => {
        this.options.log(`[browser] failed to clear ephemeral browser session storage: ${messageOf(error)}`);
      });
    }
    this.options.log(`[browser] destroyed content host ${BROWSER_CONTENT_LABEL}`);
    return true;
  }

  private contents(error = 'browser-content webview not found'): WebContents {
    return this.activeTab(error).webContents;
  }

  async navigate(url: string): Promise<void> {
    const tab = this.activeTab();
    const directDownloadUrl = extractDirectDownloadUrl(url);
    if (directDownloadUrl !== null) {
      if (this.options.agentGuard.enabled) {
        const verdict = this.options.agentGuard.precheck(directDownloadUrl);
        if ('block' in verdict) {
          this.emitNavigationBlocked(directDownloadUrl, verdict.block);
          throw new Error(`navigate failed: ${verdict.block}`);
        }
        if ('resolve' in verdict) {
          const dnsDeny = await this.options.agentGuard.check(directDownloadUrl);
          if (dnsDeny !== null) {
            this.emitNavigationBlocked(directDownloadUrl, dnsDeny);
            throw new Error(`navigate failed: ${dnsDeny}`);
          }
        }
      }
      try {
        if (typeof tab.webContents.downloadURL === 'function') {
          tab.webContents.downloadURL(directDownloadUrl);
        } else {
          void tab.webContents.loadURL(directDownloadUrl).catch((error: unknown) => {
            this.options.log(`[browser] fallback download navigation failed for ${directDownloadUrl}: ${messageOf(error)}`);
          });
        }
      } catch (error) {
        throw new Error(`navigate failed: ${messageOf(error)}`);
      }
      return;
    }

    tab.url = url;
    try {
      void this.startTabLoad(tab, url, 'navigation failed for');
    } catch (error) {
      throw new Error(`navigate failed: ${messageOf(error)}`);
    }
  }

  async goBack(): Promise<void> {
    const contents = this.contents();
    try {
      contents.navigationHistory.goBack();
    } catch (error) {
      throw new Error(`navigate failed: ${messageOf(error)}`);
    }
  }

  async goForward(): Promise<void> {
    const contents = this.contents();
    try {
      contents.navigationHistory.goForward();
    } catch (error) {
      throw new Error(`navigate failed: ${messageOf(error)}`);
    }
  }

  async reload(): Promise<void> {
    const contents = this.contents();
    try {
      contents.reload();
    } catch (error) {
      throw new Error(`reload failed: ${messageOf(error)}`);
    }
  }

  async focusContentWindow(): Promise<void> {
    const tab = this.activeTab();
    if (tab.mode === 'headless') return;
    if (tab.window !== null) {
      if (tab.window.isDestroyed()) throw new Error('browser-content window not found');
      try {
        tab.window.focus();
      } catch (error) {
        throw new Error(`failed to focus browser-content: ${messageOf(error)}`);
      }
      return;
    }
    try {
      tab.webContents.focus();
    } catch (error) {
      throw new Error(`failed to focus browser-content: ${messageOf(error)}`);
    }
  }

  async releaseContentFocus(): Promise<void> {
    const main = this.options.getMainWindow();
    if (main === null) throw new Error(`main React webview ${MAIN_WINDOW_LABEL} not found`);
    // 若当前已有受管 OAuth / preserve_opener 子弹窗获得系统焦点，禁止将焦点强抢回主窗口打断用户登录输入。
    for (const tab of this.tabs.values()) {
      if (
        tab.hasOpener === true &&
        tab.window !== null &&
        !tab.window.isDestroyed() &&
        typeof tab.window.isFocused === 'function' &&
        tab.window.isFocused()
      ) {
        return;
      }
    }
    try {
      main.webContents.focus();
    } catch (error) {
      throw new Error(`failed to focus main React webview: ${messageOf(error)}`);
    }
  }

  async mainViewportSize(): Promise<{ width: number; height: number }> {
    const main = this.options.getMainWindow();
    if (main === null) throw new Error(`parent window ${MAIN_WINDOW_LABEL} not found`);
    const size = main.getContentSize();
    const width = size[0] ?? 0;
    const height = size[1] ?? 0;
    const scale = windowScale(main);
    return {
      width: Math.round(width * scale),
      height: Math.round(height * scale),
    };
  }

  async setContentBounds(bounds: PhysicalRect): Promise<void> {
    this.lastPhysicalBounds = { ...bounds };
    if (this.headless) return;
    if (this.platformHostMode() !== SURFACE_HOST_EMBEDDED) return;
    const tab = this.activeTab('browser-content webview not found');
    if (tab.view === null) throw new Error('browser-content webview not found');
    const main = this.options.getMainWindow();
    if (main === null) throw new Error(`parent window ${MAIN_WINDOW_LABEL} not found`);
    const scale = windowScale(main);
    try {
      tab.view.setBounds(toRoundedLogicalBounds(bounds, scale));
      this.inputHost?.raise();
    } catch (error) {
      throw new Error(`failed to set browser-content bounds: ${messageOf(error)}`);
    }
  }

  private isWin32ModalFullSlotOcclusion(
    occlusions: readonly PhysicalRect[],
    inputOcclusions: readonly PhysicalRect[],
    tab: TabState,
  ): boolean {
    if (occlusions.length === 0 || inputOcclusions.length === 0) return false;
    const refPhys = this.lastPhysicalBounds;
    let slotWidth = refPhys?.width ?? 0;
    let slotHeight = refPhys?.height ?? 0;
    if ((slotWidth <= 0 || slotHeight <= 0) && tab.view !== null) {
      const main = this.options.getMainWindow();
      const scale = main !== null ? windowScale(main) : 1;
      const logical = tab.view.getBounds();
      slotWidth = logical.width * scale;
      slotHeight = logical.height * scale;
    }
    if (slotWidth <= 1 || slotHeight <= 1) return false;
    return occlusions.some(
      (rect) => rect.width >= slotWidth * 0.85 && rect.height >= slotHeight * 0.85,
    );
  }

  async setContentOcclusions(
    occlusions: readonly PhysicalRect[],
    inputOcclusions: readonly PhysicalRect[],
  ): Promise<void> {
    if (this.headless) return;
    if (this.options.platform === 'win32') {
      if (!this.hasContentWindow()) return;
      const tab = this.activeTab('browser-content webview not found');
      if (tab.view === null || tab.view.webContents.isDestroyed()) return;
      const modalOccluded = this.isWin32ModalFullSlotOcclusion(occlusions, inputOcclusions, tab);
      if (this.win32ModalOccluded !== modalOccluded) {
        this.win32ModalOccluded = modalOccluded;
        const effectiveVisible =
          this.contentVisible && !this.modalPlaceholderActive && !this.win32ModalOccluded;
        tab.view.setVisible(effectiveVisible);
      }
      return;
    }
    if (this.options.platform !== 'darwin') return;
    const tab = this.activeTab('browser-content webview not found');
    if (tab.view === null) throw new Error('browser-content webview not found');
    const main = this.options.getMainWindow();
    if (main !== null) {
      this.ensureMacOcclusionHost(main);
    }
    if (this.inputHost === null) throw new Error('browser input host was not installed');
    const host = this.inputHost;
    const scale = host.scaleFactor();
    const nextVisual = occlusions.map((rect) => toLogical(rect, scale));
    const nextInput = inputOcclusions.map((rect) => toLogical(rect, scale));
    this.visualLogical = nextVisual;
    this.inputLogical = nextInput;
    const hostRevision = host.beginSync();
    try {
      await this.occlusionSync.sync(nextVisual, nextInput, {
        applyVisual: async (visualRects) => {
          await this.applyVisualOcclusions(tab, visualRects);
        },
        commitInput: (inputRects) => {
          if (inputRects.length === 0) {
            host.clearInputOcclusions();
          } else {
            host.commitInputOcclusions(hostRevision, inputRects);
          }
        },
      });
    } catch (error) {
      throw new Error(`failed to set browser-content occlusion mask: ${messageOf(error)}`);
    }
  }

  private async applyEarlyVisualOcclusion(tab: TabState): Promise<void> {
    if (tab.view === null || tab.view.webContents.isDestroyed()) return;
    const contents = tab.view.webContents;
    const zoom = contents.getZoomFactor() > 0 ? contents.getZoomFactor() : 1;
    const bounds = tab.view.getBounds();
    const rects = this.visualLogical.map((rect) => ({
      x: (rect.x - bounds.x) / zoom,
      y: (rect.y - bounds.y) / zoom,
      width: rect.width / zoom,
      height: rect.height / zoom,
    }));
    const css = buildEarlyOcclusionCss(bounds.width / zoom, bounds.height / zoom, rects);
    if (css === '') return;
    tab.view.setBackgroundColor('#00000000');
    tab.visualOcclusionApplied = true;
    const previousKey = tab.occlusionCssKey ?? null;
    if (typeof contents.insertCSS === 'function') {
      tab.occlusionCssKey = await contents.insertCSS(css);
      if (previousKey !== null && typeof contents.removeInsertedCSS === 'function') {
        void contents.removeInsertedCSS(previousKey).catch(() => undefined);
      }
    }
  }

  private async clearEarlyVisualOcclusion(tab: TabState): Promise<void> {
    if (tab.view === null || tab.view.webContents.isDestroyed()) return;
    const key = tab.occlusionCssKey ?? null;
    if (key === null) return;
    tab.occlusionCssKey = null;
    if (typeof tab.view.webContents.removeInsertedCSS === 'function') {
      await tab.view.webContents.removeInsertedCSS(key).catch(() => undefined);
    }
  }

  private async applyVisualOcclusions(
    tab: TabState,
    visualRects: readonly LogicalRect[] = this.visualLogical,
  ): Promise<void> {
    if (tab.view === null) throw new Error('browser-content webview not found');
    const contents = tab.view.webContents;
    const zoom = contents.getZoomFactor() > 0 ? contents.getZoomFactor() : 1;
    const bounds = tab.view.getBounds();
    const rects = visualRects.map((rect) => ({
      x: (rect.x - bounds.x) / zoom,
      y: (rect.y - bounds.y) / zoom,
      width: rect.width / zoom,
      height: rect.height / zoom,
    }));
    if (visualRects.length > 0) {
      // 在注入透明背景与 clip-path 前先切透明底，消除 1 帧白闪。
      tab.view.setBackgroundColor('#00000000');
    }
    const script = buildOcclusionScript(rects, bounds.width / zoom, bounds.height / zoom);
    const result: unknown = await contents.executeJavaScript(script);
    if (typeof result !== 'object' || result === null || (result as { ok?: unknown }).ok !== true) {
      const detail = typeof result === 'object' && result !== null && typeof (result as { error?: unknown }).error === 'string'
        ? (result as { error: string }).error
        : 'unknown occlusion script failure';
      throw new Error(detail);
    }
    await this.clearEarlyVisualOcclusion(tab);
    tab.visualOcclusionApplied = visualRects.length > 0;
    if (visualRects.length === 0) {
      tab.view.setBackgroundColor('#ffffff');
    }
  }

  /**
   * Windows 平台模态弹窗专用静帧占位钩子：
   * 仅允许 `modalOnly: true` 的模态弹窗调用，严禁用于轻量菜单（AppMenu/Tooltip）以避免闪黑。
   */
  async setModalPlaceholder(options: BrowserModalPlaceholderOptions): Promise<BrowserModalPlaceholderResult> {
    if (options.modalOnly !== true) {
      return {
        active: false,
        applied: false,
        reason: 'modalOnly required: static placeholder is restricted to modal dialogs',
      };
    }
    if (this.options.platform !== 'win32' || this.headless || !this.hasContentWindow()) {
      return {
        active: false,
        applied: false,
        reason: 'not applicable on this platform or mode',
      };
    }
    const tab = this.activeTab('browser-content webview not found');
    if (tab.view === null || tab.view.webContents.isDestroyed()) {
      return {
        active: false,
        applied: false,
        reason: 'browser-content webview not found',
      };
    }
    if (!options.active) {
      this.modalPlaceholderActive = false;
      tab.view.setVisible(this.contentVisible && !this.win32ModalOccluded);
      return { active: false, applied: true };
    }
    const image = await tab.view.webContents.capturePage();
    this.modalPlaceholderActive = true;
    tab.view.setVisible(false);
    if (image.isEmpty()) {
      return { active: true, applied: true, reason: 'captured empty frame while hiding view' };
    }
    const size = image.getSize();
    return {
      active: true,
      applied: true,
      mimeType: 'image/png',
      dataBase64: image.toPNG().toString('base64'),
      width: size.width,
      height: size.height,
    };
  }

  async setContentVisibility(visible: boolean, focus: boolean): Promise<void> {
    this.contentVisible = visible;
    if (!visible) {
      this.modalPlaceholderActive = false;
      this.win32ModalOccluded = false;
    }
    if (this.headless) return;
    const tab = this.activeTab('browser-content webview not found');
    if (tab.window !== null) {
      if (tab.window.isDestroyed()) throw new Error('browser-content window not found');
      try {
        if (visible) {
          tab.window.show();
          if (focus) tab.window.focus();
        } else {
          tab.window.hide();
        }
      } catch (error) {
        throw new Error(`failed to ${visible ? 'show' : 'hide'} browser-content: ${messageOf(error)}`);
      }
      return;
    }
    if (tab.view === null) throw new Error('browser-content webview not found');
    try {
      const effectiveVisible = visible && !this.modalPlaceholderActive && !this.win32ModalOccluded;
      tab.view.setVisible(effectiveVisible);
      if (effectiveVisible) {
        this.inputHost?.raise();
        if (focus) tab.view.webContents.focus();
      }
    } catch (error) {
      throw new Error(`failed to ${visible ? 'show' : 'hide'} browser-content: ${messageOf(error)}`);
    }
  }

  async screenshot(options?: BrowserScreenshotOptions): Promise<BrowserScreenshotResult> {
    const tab = this.activeTab('webview not found: browser-content');
    // Use CDP screenshot when options are specified or headless; fall back cleanly to capturePage() if CDP fails.
    try {
      const cdpShot = await tab.cdp.screenshot(options ?? { quality: 100 });
      if (cdpShot.available) return cdpShot;
    } catch (error) {
      this.options.log(`[browser.cdp] screenshot failed, falling back to capturePage: ${messageOf(error)}`);
    }

    const contents = tab.webContents;
    // `capturePage()` 在页面刚导航完成或合成器负载高时可能短暂返回空图；
    // 重试仍为空才按 PLATFORM_API_UNAVAILABLE 处理，绝不用 DOM 快照冒充。
    for (let attempt = 1; attempt <= SCREENSHOT_ATTEMPTS; attempt += 1) {
      let image: NativeImage;
      try {
        image = await contents.capturePage();
      } catch (error) {
        throw new Error(`failed to capture browser-content screenshot: ${messageOf(error)}`);
      }
      if (!image.isEmpty()) {
        const size = image.getSize();
        return {
          available: true,
          capability: 'browser_visible_webview_screenshot',
          mimeType: 'image/png',
          dataBase64: image.toPNG().toString('base64'),
          width: size.width,
          height: size.height,
        };
      }
      if (attempt < SCREENSHOT_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, SCREENSHOT_RETRY_MS));
      }
    }
    return {
      available: false,
      capability: 'browser_visible_webview_screenshot',
      reasonCode: 'PLATFORM_API_UNAVAILABLE',
      reason: 'browser-content surface has no visible pixels',
    };
  }

  async snapshot(options: BrowserSnapshotOptions): Promise<unknown> {
    const tab = this.activeTab('webview not found: browser-content');
    try {
      return await tab.cdp.snapshot(options);
    } catch (error) {
      if (error instanceof BrowserBridgeError) throw error;
      this.options.log(`[browser.cdp] snapshot failed, falling back to ax-lite bridge: ${messageOf(error)}`);
      return this.callBridge('snapshot', JSON.stringify(options), DEFAULT_SNAPSHOT_TIMEOUT_MS);
    }
  }

  async click(target: string | BrowserClickOptions): Promise<unknown> {
    const tab = this.activeTab('webview not found: browser-content');
    const normalized: BrowserClickOptions = typeof target === 'string' ? { ref: target } : target;
    try {
      return await tab.cdp.click(normalized);
    } catch (error) {
      if (error instanceof BrowserBridgeError) throw error;
      this.options.log(`[browser.cdp] click failed, falling back to ax-lite bridge: ${messageOf(error)}`);
      return this.callBridge('click', JSON.stringify(normalized), DEFAULT_ACTION_TIMEOUT_MS);
    }
  }

  async typeText(ref: string, text: string, options?: BrowserTypeOptions): Promise<unknown> {
    const tab = this.activeTab('webview not found: browser-content');
    const clear = options?.clear ?? false;
    const submit = options?.submit ?? false;
    try {
      return await tab.cdp.typeText({ ref, text, clear, submit });
    } catch (error) {
      if (error instanceof BrowserBridgeError) throw error;
      this.options.log(`[browser.cdp] typeText failed, falling back to ax-lite bridge: ${messageOf(error)}`);
      const args = JSON.stringify([ref, text, { clear, ...(submit ? { submit: true } : {}) }]);
      return this.evalScriptWithReadyRetry(buildTypeScript(args), DEFAULT_ACTION_TIMEOUT_MS);
    }
  }

  async setInputFiles(ref: string, files: unknown): Promise<unknown> {
    const tab = this.activeTab('webview not found: browser-content');
    if (tab.cdp.hasRef(ref)) {
      const filePaths = extractCanonicalFilePaths(files);
      const base64Files = filePaths === null ? extractBase64FilePayloads(files) : null;
      const cdpFiles = filePaths ?? base64Files;
      if (cdpFiles !== null) {
        try {
          return await tab.cdp.setInputFiles(ref, cdpFiles);
        } catch (error) {
          if (error instanceof BrowserBridgeError) throw error;
          this.options.log(`[browser.cdp] setInputFiles failed, falling back to ax-lite bridge: ${messageOf(error)}`);
        }
      }
    }
    const args = JSON.stringify([ref, files]);
    return this.evalScript(buildSetInputFilesScript(args), DEFAULT_FILE_ACTION_TIMEOUT_MS);
  }

  async scroll(options: { direction: string | null; amount: number | null; ref: string | null }): Promise<unknown> {
    const tab = this.activeTab('webview not found: browser-content');
    try {
      return await tab.cdp.scroll(options);
    } catch (error) {
      if (error instanceof BrowserBridgeError) throw error;
      this.options.log(`[browser.cdp] scroll failed, falling back to ax-lite bridge: ${messageOf(error)}`);
      return this.callBridge('scroll', JSON.stringify(translateAxLiteScrollOptions(options)), DEFAULT_ACTION_TIMEOUT_MS);
    }
  }

  async hover(options: BrowserHoverOptions): Promise<unknown> {
    const tab = this.activeTab('webview not found: browser-content');
    return tab.cdp.hover(options);
  }

  async pressKey(options: BrowserPressKeyOptions): Promise<unknown> {
    const tab = this.activeTab('webview not found: browser-content');
    return tab.cdp.pressKey(options);
  }

  async selectOption(options: BrowserSelectOptionOptions): Promise<unknown> {
    const tab = this.activeTab('webview not found: browser-content');
    return tab.cdp.selectOption(options);
  }

  async waitFor(options: BrowserWaitOptions): Promise<unknown> {
    const tab = this.activeTab('webview not found: browser-content');
    return tab.cdp.waitFor(options);
  }

  async extractContent(options: BrowserExtractOptions): Promise<unknown> {
    const tab = this.activeTab('webview not found: browser-content');
    return tab.cdp.extractContent(options);
  }

  async consoleLogs(options: { level?: string; limit?: number }): Promise<BrowserConsoleEntry[]> {
    const tab = this.activeTab('webview not found: browser-content');
    return tab.cdp.consoleLogs(options);
  }

  async networkLogs(options: { statusMin?: number; limit?: number }): Promise<BrowserNetworkEntry[]> {
    const tab = this.activeTab('webview not found: browser-content');
    return tab.cdp.networkLogs(options);
  }

  async remoteInput(options: BrowserRemoteInputOptions): Promise<unknown> {
    const tab = this.activeTab('webview not found: browser-content');
    return tab.cdp.remoteInput(options);
  }

  async handleDialog(options: { accept: boolean; promptText?: string }): Promise<unknown> {
    const tab = this.activeTab('webview not found: browser-content');
    return tab.cdp.handleDialog(options.accept, options.promptText);
  }

  async highlightRef(ref: string): Promise<unknown> {
    const tab = this.activeTab('webview not found: browser-content');
    return tab.cdp.highlightRef(ref);
  }

  async hideHighlight(sessionId?: string): Promise<void> {
    const tab = this.activeTab('webview not found: browser-content');
    await tab.cdp.hideHighlight(sessionId);
  }

  async verifyRefSemantics(options: {
    ref: string;
    expectedRole: string;
    expectedName: string;
  }): Promise<unknown> {
    const tab = this.activeTab('webview not found: browser-content');
    return tab.cdp.verifyRefSemantics(options.ref, options.expectedRole, options.expectedName);
  }

  async hasNewModalDialog(prevDialogCount = 0): Promise<unknown> {
    const tab = this.activeTab('webview not found: browser-content');
    return tab.cdp.hasNewModalDialog(prevDialogCount);
  }

  async captureRegion(
    rect: LogicalRect,
    options?: { quality?: number; maxWidth?: number },
  ): Promise<BrowserScreenshotResult> {
    const tab = this.activeTab('webview not found: browser-content');
    return tab.cdp.captureRegion(rect, options);
  }

  async getNodeForLocation(x: number, y: number): Promise<unknown> {
    const tab = this.activeTab('webview not found: browser-content');
    return tab.cdp.getNodeForLocation(x, y);
  }

  async waitForStability(options?: BrowserPageStabilityOptions): Promise<BrowserPageStabilityResult> {
    const tab = this.activeTab('webview not found: browser-content');
    return tab.cdp.waitForStability(options);
  }

  async videoControl(options: BrowserVideoControlOptions = {}): Promise<BrowserVideoControlResult> {
    const tab = this.activeTab('webview not found: browser-content');
    return tab.cdp.videoControl(options);
  }

  async captureVideoMoment(
    options: BrowserCaptureVideoMomentOptions = {},
  ): Promise<BrowserCaptureVideoMomentResult> {
    const tab = this.activeTab('webview not found: browser-content');
    return tab.cdp.captureVideoMoment(options);
  }

  async listTabs(): Promise<BrowserTabInfo[]> {
    const list: BrowserTabInfo[] = [];
    for (const tab of this.tabs.values()) {
      if (this.isTabAlive(tab)) list.push(this.tabInfoOf(tab));
    }
    return list;
  }

  async newTab(options: { url?: string; active?: boolean } = {}): Promise<BrowserTabInfo> {
    if (this.lastCreateOptions === null || !this.hasContentWindow()) {
      throw new Error('browser-content webview not found');
    }
    const targetUrl = options.url ?? 'about:blank';
    const activate = options.active !== false;
    const createOpts: BrowserCreateOptions = {
      ...this.lastCreateOptions,
      url: targetUrl,
      focused: activate && this.contentVisible,
    };

    const previous = this.activeTabId !== null ? this.tabs.get(this.activeTabId) ?? null : null;
    const tab = this.headless
      ? this.createHeadlessTab(createOpts)
      : this.platformHostMode() === SURFACE_HOST_DETACHED
        ? this.createDetachedTab(createOpts, activate, activate && this.contentVisible)
        : this.createEmbeddedTab(createOpts, activate && this.contentVisible);

    this.tabs.set(tab.id, tab);
    if (activate) {
      if (previous !== null && previous.id !== tab.id) {
        this.hideTabVisual(previous);
      }
      this.activeTabId = tab.id;
      await this.syncActiveTabPresentation(tab, false);
    }
    return this.tabInfoOf(tab);
  }

  async switchTab(tabId: string): Promise<BrowserTabInfo> {
    const target = this.tabs.get(tabId);
    if (target === undefined || !this.isTabAlive(target)) {
      throw new Error(`browser tab not found: ${tabId}`);
    }
    if (this.activeTabId !== tabId) {
      const previous = this.activeTabId !== null ? this.tabs.get(this.activeTabId) ?? null : null;
      if (previous !== null) this.hideTabVisual(previous);
      this.activeTabId = tabId;
      await this.syncActiveTabPresentation(target, false);
    }
    return this.tabInfoOf(target);
  }

  async closeTab(tabId: string): Promise<BrowserCloseTabResult> {
    const target = this.tabs.get(tabId);
    if (target === undefined) {
      const remaining = await this.listTabs();
      const current = this.activeTabId !== null ? this.tabs.get(this.activeTabId) : undefined;
      const activeTab = current !== undefined && this.isTabAlive(current) ? this.tabInfoOf(current) : null;
      return {
        closed: false,
        activeTabId: activeTab?.tabId ?? null,
        remainingCount: remaining.length,
        activeTab,
      };
    }
    if (this.tabs.size <= 1) {
      await this.destroyContentWindow();
      return {
        closed: true,
        activeTabId: null,
        remainingCount: 0,
        activeTab: null,
      };
    }
    const wasActive = this.activeTabId === tabId;
    this.disposeTab(target);
    if (wasActive) {
      let next: TabState | undefined;
      for (const candidate of this.tabs.values()) {
        if (this.isTabAlive(candidate)) {
          next = candidate;
          break;
        }
      }
      if (next !== undefined) {
        this.activeTabId = next.id;
        await this.syncActiveTabPresentation(next, false);
      }
    }
    const remaining = await this.listTabs();
    const current = this.activeTabId !== null ? this.tabs.get(this.activeTabId) : undefined;
    const activeTab = current !== undefined && this.isTabAlive(current) ? this.tabInfoOf(current) : null;
    return {
      closed: true,
      activeTabId: activeTab?.tabId ?? null,
      remainingCount: remaining.length,
      activeTab,
    };
  }

  async promoteToInteractive(): Promise<{ promoted: boolean; headless: boolean }> {
    if (this.promoteInFlight !== null) {
      return this.promoteInFlight;
    }
    const run = this.promoteToInteractiveInternal().finally(() => {
      if (this.promoteInFlight === run) {
        this.promoteInFlight = null;
      }
    });
    this.promoteInFlight = run;
    return run;
  }

  private async promoteToInteractiveInternal(): Promise<{ promoted: boolean; headless: boolean }> {
    if (!this.headless) {
      return { promoted: false, headless: false };
    }
    if (this.lastCreateOptions === null || !this.hasContentWindow()) {
      throw new Error('browser-content webview not found');
    }

    const existingTabs = [...this.tabs.values()];
    const capturedTabs = existingTabs
      .filter((tab) => this.isTabAlive(tab))
      .map((tab) => ({
        url: tab.webContents.getURL() || tab.url,
        title: tab.webContents.getTitle() || tab.title,
        active: tab.id === this.activeTabId,
      }));
    const baseOptions = { ...this.lastCreateOptions, headless: false };
    const targetMode = this.platformHostMode();

    // Create and register new interactive tabs BEFORE disposing old headless tabs so
    // `browserLabelInUse('browser-content')` never drops to null mid-promotion.
    const promotedTabs: TabState[] = [];
    let promotedActive: TabState | null = null;
    try {
      for (const item of capturedTabs) {
        const opts: BrowserCreateOptions = { ...baseOptions, url: item.url, title: item.title, focused: item.active };
        const tab = targetMode === SURFACE_HOST_DETACHED
          ? this.createDetachedTab(opts, item.active, item.active)
          : this.createEmbeddedTab(opts, item.active);
        this.tabs.set(tab.id, tab);
        promotedTabs.push(tab);
        if (item.active || promotedActive === null) {
          promotedActive = tab;
        }
      }
    } catch (error) {
      for (const tab of promotedTabs) {
        this.disposeTab(tab);
      }
      throw error;
    }

    this.headless = false;
    this.lastCreateOptions = baseOptions;
    this.contentVisible = true;
    if (promotedActive !== null) {
      this.activeTabId = promotedActive.id;
    }

    for (const oldTab of existingTabs) {
      this.disposeTab(oldTab);
    }

    if (promotedActive !== null) {
      await this.syncActiveTabPresentation(promotedActive, true);
    }

    this.options.log('[browser] promoted headless browser session to interactive mode');
    return { promoted: true, headless: false };
  }

  /**
   * Controlled `window.open` / `target="_blank"` callback from `web-security.ts`.
   * Runs domain/private-network precheck before opening a managed tab and notifies listeners.
   */
  handleWindowOpen(source: WebContents, url: string): boolean {
    const owned = [...this.tabs.values()].some((tab) => tab.webContents === source);
    if (!owned) return false;
    if (!isHttpOrHttpsUrl(url)) return false;
    const verdict = this.options.agentGuard.precheck(url);
    if ('block' in verdict) {
      this.options.log(`[browser] refused window.open tab for ${url}: ${verdict.block}`);
      this.emitNavigationBlocked(url, verdict.block);
      return false;
    }
    this.openManagedTabWithPrecheck(url);
    return true;
  }

  private hideTabVisual(tab: TabState): void {
    if (tab.mode === 'headless' || !this.isTabAlive(tab)) return;
    if (tab.view !== null) {
      tab.view.setVisible(false);
    } else if (tab.window !== null) {
      tab.window.hide();
    }
  }

  private async syncActiveTabPresentation(tab: TabState, focus: boolean): Promise<void> {
    if (tab.mode === 'headless' || !this.isTabAlive(tab)) return;
    if (tab.view !== null) {
      const main = this.options.getMainWindow();
      if (main !== null && this.lastPhysicalBounds !== null) {
        const scale = windowScale(main);
        tab.view.setBounds(toRoundedLogicalBounds(this.lastPhysicalBounds, scale));
      }
      const effectiveVisible =
        this.contentVisible && !this.modalPlaceholderActive && !this.win32ModalOccluded;
      tab.view.setVisible(effectiveVisible);
      if (effectiveVisible) {
        this.inputHost?.raise();
        if (focus) tab.view.webContents.focus();
        if (this.options.platform === 'darwin') {
          if (this.visualLogical.length > 0 || tab.visualOcclusionApplied) {
            void this.applyVisualOcclusions(tab, this.visualLogical).catch((error: unknown) => {
              this.options.log(`[browser] failed to apply occlusions on tab switch: ${messageOf(error)}`);
            });
          }
        }
      }
      return;
    }
    if (tab.window !== null) {
      if (this.contentVisible) {
        if (focus) {
          tab.window.show();
          tab.window.focus();
        } else {
          tab.window.showInactive();
        }
      } else {
        tab.window.hide();
      }
    }
  }

  setAgentNavigationPolicy(policy: unknown): void {
    this.options.agentGuard.setPolicy(policy);
    this.options.log(`[browser] agent navigation policy ${JSON.stringify(this.options.agentGuard.policy)}`);
  }

  resolveAgentHost(host: string): Promise<AgentHostAnswer> {
    return this.options.agentGuard.resolveHost(host);
  }

  grantLocalAccess(origin: string, scope: LocalAccessScope): LocalAccessGrant {
    const grant = this.options.agentGuard.grantLocalAccess(origin, scope);
    this.options.log(`[browser] granted local access origin=${grant.origin} scope=${grant.scope}`);
    return grant;
  }

  revokeLocalAccess(origin: string): boolean {
    const revoked = this.options.agentGuard.revokeLocalAccess(origin);
    this.options.log(`[browser] revoked local access origin=${origin} revoked=${String(revoked)}`);
    return revoked;
  }

  listLocalAccessGrants(): LocalAccessGrant[] {
    return this.options.agentGuard.listLocalAccessGrants();
  }

  private async evalScriptWithReadyRetry(script: string, timeoutMs: number): Promise<unknown> {
    const retryDeadline = Date.now() + Math.min(timeoutMs, DEFAULT_READY_TIMEOUT_MS);
    for (;;) {
      try {
        return await this.evalScript(script, timeoutMs);
      } catch (error) {
        const msg = messageOf(error);
        const tab = this.activeTab('webview not found: browser-content');
        const stillLoading =
          tab.pendingLoad !== null ||
          (!tab.webContents.isDestroyed() && tab.webContents.isLoading());
        if (msg.includes('bridge error NOT_READY:') && stillLoading && Date.now() < retryDeadline) {
          await new Promise((resolve) => setTimeout(resolve, 25));
          continue;
        }
        throw error;
      }
    }
  }

  private async callBridge(method: string, argsJson: string, timeoutMs: number): Promise<unknown> {
    const script = buildCallScript(method, argsJson);
    try {
      return await this.evalScriptWithReadyRetry(script, timeoutMs);
    } catch (error) {
      this.options.log(`[browser.bridge] bridge call failed method=${method} error=${messageOf(error)}`);
      throw error;
    }
  }

  private async evalScript(script: string, timeoutMs: number): Promise<unknown> {
    const contents = this.contents('webview not found: browser-content');
    let evaluation: Promise<{ outcome: 'value'; value: unknown } | { outcome: 'error'; error: unknown }>;
    try {
      evaluation = contents.executeJavaScript(script).then(
        (value: unknown) => ({ outcome: 'value' as const, value }),
        (error: unknown) => ({ outcome: 'error' as const, error }),
      );
    } catch (error) {
      throw new Error(`eval failed: ${messageOf(error)}`);
    }

    let timer: NodeJS.Timeout | null = null;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`bridge call timed out after ${durationDebug(timeoutMs)}`));
      }, timeoutMs);
    });
    try {
      const settled = await Promise.race([evaluation, timeout]);
      if (settled.outcome === 'error') throw new Error(`eval failed: ${messageOf(settled.error)}`);
      return parseBridgeEnvelope(settled.value);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }
}
