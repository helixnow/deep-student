/**
 * Page-side selection context extraction script and pure snapshot parsing/payload builders.
 *
 * Zero `electron` imports so the embedded script, snapshot validator, and learning-action payload
 * assembly can be unit-tested directly under Node/Vitest.
 */
import type { BrowserLearningAction, BrowserLearningActionPayload } from './protocol-types.ts';
import { buildLearningContextMenuPayload, buildW3cTextFragmentUrl } from './text-fragment.ts';

export interface SelectionContextSnapshot {
  pageOnly?: boolean;
  selectionMarkdown?: string;
  exactText?: string;
  prefix?: string;
  suffix?: string;
}

/**
 * 校验并归一化页面渲染进程返回的选区快照；无效结构返回 null。
 */
export function parseSelectionContextSnapshot(raw: unknown): SelectionContextSnapshot | null {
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
}

/**
 * 结合页面选区快照与原生上下文菜单选区文本构造学习动作事件载荷（含 W3C Text Fragment 深链与无损公式 Markdown）。
 */
export function buildSelectionLearningActionPayload(
  action: BrowserLearningAction,
  selectionText: string,
  pageUrl: string,
  pageTitle: string,
  snapshot: SelectionContextSnapshot | null,
): BrowserLearningActionPayload {
  const anchorText = snapshot?.exactText?.trim() ? snapshot.exactText.trim() : selectionText;
  const highlightUrl =
    !snapshot || snapshot.pageOnly
      ? pageUrl
      : buildW3cTextFragmentUrl(pageUrl, anchorText, snapshot.prefix ?? '', snapshot.suffix ?? '');
  const selectionMarkdown = snapshot?.selectionMarkdown?.trim()
    ? snapshot.selectionMarkdown.trim()
    : selectionText;
  return buildLearningContextMenuPayload(action, selectionText, pageUrl, pageTitle, {
    selectionMarkdown,
    highlightUrl,
  });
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
