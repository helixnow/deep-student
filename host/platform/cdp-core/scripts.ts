/**
 * Unified embedded browser page scripts shared across desktop Electron CDP and Remote CDP.
 *
 * Centralizing these page scripts eliminates ~1,000+ LOC of drifted inline JS strings
 * and ensures identical readability, math/code extraction, modal detection, occlusion
 * checks, ARIA combobox discovery, SoM overlays, and HTML5 video probing on both engines.
 */
import type { CdpRefBox } from './transport.ts';

export type CdpExtractContentMode =
  | 'article'
  | 'table'
  | 'list'
  | 'formula'
  | 'metadata'
  | 'pdf_bytes';

export type CdpVideoControlAction = 'inspect' | 'seek' | 'set_rate' | 'toggle_play' | 'play' | 'pause';

export type CdpSomCoordSpace = 'page' | 'viewport';

export interface BuildSomOverlayOptions {
  fullPage?: boolean;
  coordSpace?: CdpSomCoordSpace;
}

/**
 * Scroll-aware Set-of-Marks (SoM) bounding-box + `[eN]` badge overlay script.
 *
 * - `coordSpace: 'page'` (default): `marks[].box` are document/page-relative coordinates
 *   (e.g., from `DOMSnapshot.captureSnapshot`). Viewport overlays (`fullPage=false`) subtract
 *   scroll offsets; full-page overlays (`fullPage=true`) place boxes directly at `m.box.x/y`.
 * - `coordSpace: 'viewport'`: `marks[].box` are viewport/client-relative coordinates
 *   (e.g., from `DOM.getBoxModel`). Viewport overlays (`fullPage=false`) place boxes directly at
 *   `m.box.x/y`; full-page overlays (`fullPage=true`) add scroll offsets (`m.box.x + sx`).
 */
export function buildSomOverlayScript(
  marks: readonly { ref: string; box: CdpRefBox }[],
  fullPageOrOptions: boolean | BuildSomOverlayOptions = false,
): string {
  const fullPage = typeof fullPageOrOptions === 'boolean' ? fullPageOrOptions : fullPageOrOptions.fullPage === true;
  const coordSpace: CdpSomCoordSpace =
    typeof fullPageOrOptions === 'object' && fullPageOrOptions !== null && fullPageOrOptions.coordSpace === 'viewport'
      ? 'viewport'
      : 'page';
  const payload = JSON.stringify(marks.slice(0, 200));
  return `(function(marks, fullPage, isViewportCoords){
  var ID = 'data-ds-som-overlay';
  var DOM_ID = '__dstu_som_overlay';
  var existing = document.querySelector('[' + ID + '], #' + DOM_ID);
  if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
  var root = document.createElement('div');
  root.id = DOM_ID;
  root.setAttribute(ID, '1');
  var sx = window.scrollX || (document.documentElement && document.documentElement.scrollLeft) || 0;
  var sy = window.scrollY || (document.documentElement && document.documentElement.scrollTop) || 0;
  if (fullPage) {
    root.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;z-index:2147483647;overflow:visible;';
  } else {
    root.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden;';
  }
  for (var i = 0; i < marks.length; i += 1) {
    var m = marks[i];
    if (!m || !m.box || m.box.w < 1 || m.box.h < 1) continue;
    var box = document.createElement('div');
    var pos = fullPage ? 'absolute' : 'fixed';
    box.style.cssText = 'position:' + pos + ';box-sizing:border-box;border:1.5px solid #d946ef;background:rgba(217,70,239,0.08);pointer-events:none;';
    var left = isViewportCoords ? (fullPage ? (m.box.x + sx) : m.box.x) : (fullPage ? m.box.x : (m.box.x - sx));
    var top = isViewportCoords ? (fullPage ? (m.box.y + sy) : m.box.y) : (fullPage ? m.box.y : (m.box.y - sy));
    box.style.left = left + 'px';
    box.style.top = top + 'px';
    box.style.width = m.box.w + 'px';
    box.style.height = m.box.h + 'px';
    var badge = document.createElement('span');
    badge.textContent = '[' + m.ref + ']';
    badge.style.cssText = 'position:absolute;left:0;top:0;transform:translateY(-100%);background:#111827;color:#ffffff;font:600 10px/1.2 monospace;padding:1px 3px;border-radius:2px;white-space:nowrap;pointer-events:none;';
    box.appendChild(badge);
    root.appendChild(box);
  }
  (document.documentElement || document.body).appendChild(root);
  return marks.length;
})(${payload}, ${fullPage ? 'true' : 'false'}, ${coordSpace === 'viewport' ? 'true' : 'false'})`;
}

export function buildSomRemoveScript(): string {
  return `(function(){
  var nodes = document.querySelectorAll('[data-ds-som-overlay], #__dstu_som_overlay');
  for (var i = 0; i < nodes.length; i += 1) {
    var node = nodes[i];
    if (node && node.parentNode) node.parentNode.removeChild(node);
  }
  return nodes.length;
})()`;
}

/**
 * Rich structured webpage extractor supporting:
 * - Visibility filtering (`checkVisibility`, computed styles, bounding boxes)
 * - 5-layer MathJax v2/v3/v4 + KaTeX + MathML LaTeX extraction without visual duplicates
 * - Language-tagged fenced code blocks with line-number gutter stripping
 * - Single-line normalized Markdown tables & figure/image absolute URLs
 * - Academic metadata (Highwire / Dublin Core / JSON-LD / PDF citation links)
 * - `pdf_bytes` detection for embedded/direct PDFs
 * - Unicode code-point pagination (`Array.from(fullMarkdown)`).
 */
export function buildExtractContentScript(
  maxChars: number,
  startIndex = 0,
  mode: CdpExtractContentMode = 'article',
): string {
  const safeMax = Math.max(256, Math.min(200_000, Math.round(maxChars)));
  const safeStart = Math.max(0, Math.round(Number.isFinite(startIndex) ? startIndex : 0));
  const safeMode: CdpExtractContentMode =
    mode === 'table' || mode === 'list' || mode === 'formula' || mode === 'metadata' || mode === 'pdf_bytes'
      ? mode
      : 'article';
  return `(function(maxChars, startIndex){
  var mode = ${JSON.stringify(safeMode)};
  var SKIP_TAGS = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, SVG: 1, IFRAME: 1, CANVAS: 1, TEMPLATE: 1, NAV: 1, ASIDE: 1, FOOTER: 1 };
  var SKIP_ROLES = { navigation: 1, banner: 1, contentinfo: 1, complementary: 1 };
  function isHiddenByStyle(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.hidden === true) return true;
    if (typeof el.getAttribute === 'function' && el.getAttribute('aria-hidden') === 'true') return true;
    if (typeof el.checkVisibility === 'function') {
      try {
        if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return true;
        return false;
      } catch (_cvErr) {}
    }
    var display = '';
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      try {
        var style = window.getComputedStyle(el);
        if (style) {
          display = String(style.display || '').toLowerCase();
          var visibility = String(style.visibility || '').toLowerCase();
          var opacity = parseFloat(style.opacity);
          var fontSize = parseFloat(style.fontSize);
          if (display === 'none' || visibility === 'hidden' || visibility === 'collapse') return true;
          if (!Number.isNaN(opacity) && opacity <= 0.01) return true;
          if (!Number.isNaN(fontSize) && fontSize <= 0) return true;
        }
      } catch (_e) {}
    }
    if (display !== 'contents' && typeof el.getBoundingClientRect === 'function') {
      try {
        var rect = el.getBoundingClientRect();
        if (rect && (rect.width < 1 || rect.height < 1)) return true;
      } catch (_e) {}
    }
    return false;
  }
  function isMathScriptNode(el) {
    if (!el || el.nodeType !== 1 || String(el.tagName || '').toLowerCase() !== 'script') return false;
    var t = typeof el.getAttribute === 'function' ? (el.getAttribute('type') || '') : '';
    return /^math\\/tex/i.test(String(t).trim());
  }
  function hasHiddenAncestor(el, stopAt) {
    var cur = el ? el.parentElement : null;
    var guard = 0;
    while (cur && cur !== stopAt && guard < 64) {
      guard += 1;
      if (isHiddenByStyle(cur)) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  function isMathVisualDuplicate(el) {
    if (!el || el.nodeType !== 1) return false;
    var tagLower = String(el.tagName || '').toLowerCase();
    if (tagLower === 'mjx-assistive-mml') return true;
    var cls = el.classList;
    if (cls && (cls.contains('katex-html') || cls.contains('MJX_Assistive_MathML') || cls.contains('MathJax_Preview'))) {
      return true;
    }
    if (cls && (cls.contains('MathJax') || cls.contains('MathJax_Display') || cls.contains('MathJax_CHTML') || cls.contains('MathJax_SVG'))) {
      var next = el.nextElementSibling;
      if (next && isMathScriptNode(next)) return true;
    }
    return false;
  }
  function isSkipped(el) {
    if (!el || el.nodeType !== 1) return false;
    if (isMathScriptNode(el)) {
      if (el.hidden === true || hasHiddenAncestor(el, null)) return true;
      return false;
    }
    if (isMathVisualDuplicate(el)) return true;
    var tagUpper = String(el.tagName || '').toUpperCase();
    if (SKIP_TAGS[tagUpper]) return true;
    if (isHiddenByStyle(el)) return true;
    if (typeof el.hasAttribute === 'function' && (el.hasAttribute('data-ds-som-overlay') || el.hasAttribute('data-ds-browser-occlusion-layer'))) return true;
    var role = typeof el.getAttribute === 'function' ? (el.getAttribute('role') || '').toLowerCase() : '';
    if (SKIP_ROLES[role]) return true;
    var cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
    if (cls && /(^|\\s)(ad|ads|advert|advertisement|cookie-banner|cookie-consent)(\\s|$)/.test(cls)) return true;
    return false;
  }
  function resolveAbsUrl(raw) {
    var trimmed = String(raw || '').trim();
    if (!trimmed || trimmed.startsWith('javascript:')) return '';
    if (trimmed.startsWith('data:') || trimmed.startsWith('blob:') || /^https?:\\/\\//i.test(trimmed)) return trimmed;
    try {
      return new URL(trimmed, location.href).href;
    } catch (_e) {
      return trimmed;
    }
  }
  function clampMeta(val) {
    return String(val || '').replace(/\\s+/g, ' ').trim().slice(0, 200);
  }
  if (mode === 'pdf_bytes') {
    var baseUrl = location.href;
    var embed = typeof document.querySelector === 'function'
      ? document.querySelector('embed[type="application/pdf"], iframe[src*=".pdf"], object[type="application/pdf"]')
      : null;
    var embedSrc = embed && typeof embed.getAttribute === 'function'
      ? (embed.getAttribute('src') || embed.getAttribute('data') || null)
      : null;
    var isPdf = String(document.contentType || '').toLowerCase() === 'application/pdf'
      || /\\.pdf(?:$|[?#])/i.test(baseUrl)
      || Boolean(embedSrc);
    var pdfUrl = embedSrc ? resolveAbsUrl(embedSrc) : (isPdf ? baseUrl : null);
    var pdfMd = pdfUrl ? ('[PDF](' + pdfUrl + ')') : '';
    return {
      url: baseUrl,
      title: document.title || '',
      mode: 'pdf_bytes',
      isPdf: isPdf,
      pdfUrl: pdfUrl,
      markdown: pdfMd,
      totalChars: pdfMd.length,
      textLength: pdfMd.length,
      truncated: false,
      excerpt: pdfMd.slice(0, 300),
    };
  }
  function extractMetadata() {
    var getMetaAll = function(selectors) {
      var vals = [];
      if (typeof document.querySelectorAll !== 'function') return vals;
      for (var i = 0; i < selectors.length; i += 1) {
        var nodes = document.querySelectorAll(selectors[i]);
        for (var j = 0; j < nodes.length; j += 1) {
          var c = nodes[j] && typeof nodes[j].getAttribute === 'function' ? nodes[j].getAttribute('content') : '';
          var trimmed = clampMeta(c);
          if (trimmed && vals.indexOf(trimmed) === -1) vals.push(trimmed);
        }
      }
      return vals;
    };
    var metaTags = [];
    if (typeof document.querySelectorAll === 'function') {
      var allMetas = document.querySelectorAll('meta');
      for (var mi = 0; mi < allMetas.length && metaTags.length < 200; mi += 1) {
        var mNode = allMetas[mi];
        if (!mNode || typeof mNode.getAttribute !== 'function') continue;
        var mName = clampMeta(mNode.getAttribute('name') || '');
        var mProp = clampMeta(mNode.getAttribute('property') || mNode.getAttribute('itemprop') || '');
        var mContent = String(mNode.getAttribute('content') || '').replace(/\\s+/g, ' ').trim().slice(0, 500);
        if (!mContent && !mName && !mProp) continue;
        var tagEntry = { content: mContent };
        if (mName) tagEntry.name = mName;
        if (mProp) tagEntry.property = mProp;
        metaTags.push(tagEntry);
      }
    }
    var title = getMetaAll(['meta[name="citation_title"]', 'meta[name="dc.title" i]', 'meta[property="og:title"]'])[0] || clampMeta(document.title || '');
    var authorsList = getMetaAll(['meta[name="citation_author"]', 'meta[name="dc.creator" i]', 'meta[name="author"]']);
    var doi = getMetaAll(['meta[name="citation_doi"]', 'meta[name="dc.identifier" i]', 'meta[name="prism.doi"]'])[0] || '';
    var dateRaw = getMetaAll(['meta[name="citation_publication_date"]', 'meta[name="citation_date"]', 'meta[name="citation_year"]', 'meta[name="dc.date" i]'])[0] || '';
    var yearMatch = /\\b(19|20)\\d{2}\\b/.exec(dateRaw);
    var year = yearMatch ? yearMatch[0] : clampMeta(dateRaw);
    var conferenceTitle = getMetaAll(['meta[name="citation_conference_title"]'])[0] || '';
    var venue = getMetaAll(['meta[name="citation_journal_title"]', 'meta[name="citation_conference_title"]', 'meta[name="citation_inbook_title"]', 'meta[name="dc.publisher" i]', 'meta[property="og:site_name"]'])[0] || '';
    var rawPdfUrl = '';
    if (typeof document.querySelector === 'function') {
      var pdfMeta = document.querySelector('meta[name="citation_pdf_url"]');
      if (pdfMeta && typeof pdfMeta.getAttribute === 'function') {
        rawPdfUrl = pdfMeta.getAttribute('content') || '';
      }
      if (!rawPdfUrl) {
        var altPdf = document.querySelector('link[rel="alternate"][type="application/pdf"], link[type="application/pdf"][href]');
        if (altPdf && typeof altPdf.getAttribute === 'function') {
          rawPdfUrl = altPdf.getAttribute('href') || '';
        }
      }
    }
    var pdfUrl = rawPdfUrl ? resolveAbsUrl(rawPdfUrl).slice(0, 500) : '';
    if ((!title || authorsList.length === 0 || !doi || !year || !venue) && typeof document.querySelectorAll === 'function') {
      var ldScripts = document.querySelectorAll('script[type="application/ld+json"]');
      for (var k = 0; k < ldScripts.length; k += 1) {
        try {
          var parsed = JSON.parse(ldScripts[k].textContent || '');
          var items = Array.isArray(parsed) ? parsed : [parsed];
          for (var m = 0; m < items.length; m += 1) {
            var item = items[m];
            if (!item || typeof item !== 'object') continue;
            if (!title && typeof item.headline === 'string') title = clampMeta(item.headline);
            if (!title && typeof item.name === 'string') title = clampMeta(item.name);
            if (authorsList.length === 0 && item.author) {
              var rawAuthors = Array.isArray(item.author) ? item.author : [item.author];
              for (var a = 0; a < rawAuthors.length; a += 1) {
                var an = typeof rawAuthors[a] === 'string' ? rawAuthors[a] : rawAuthors[a] && rawAuthors[a].name;
                var ac = clampMeta(an);
                if (ac && authorsList.indexOf(ac) === -1) authorsList.push(ac);
              }
            }
            if (!doi && typeof item.identifier === 'string' && /10\\.\\d{4,9}\\//.test(item.identifier)) {
              doi = clampMeta(item.identifier);
            }
            if (!year && typeof item.datePublished === 'string') {
              var ym = /\\b(19|20)\\d{2}\\b/.exec(item.datePublished);
              year = ym ? ym[0] : clampMeta(item.datePublished);
            }
            if (!venue && item.isPartOf && typeof item.isPartOf.name === 'string') {
              venue = clampMeta(item.isPartOf.name);
            }
          }
        } catch (_e) {}
      }
    }
    var metadata = {
      title: clampMeta(title),
      authors: authorsList.slice(0, 12),
      doi: clampMeta(doi),
      year: clampMeta(year),
      venue: clampMeta(venue),
      conferenceTitle: clampMeta(conferenceTitle),
      pdfUrl: pdfUrl,
      metaTags: metaTags,
    };
    var mdLines = [];
    if (metadata.title) mdLines.push('title: ' + metadata.title);
    if (metadata.authors.length > 0) mdLines.push('authors: ' + metadata.authors.join(', '));
    if (metadata.doi) mdLines.push('doi: ' + metadata.doi);
    if (metadata.year) mdLines.push('year: ' + metadata.year);
    if (metadata.venue) mdLines.push('venue: ' + metadata.venue);
    if (metadata.conferenceTitle && metadata.conferenceTitle !== metadata.venue) {
      mdLines.push('conference: ' + metadata.conferenceTitle);
    }
    if (metadata.pdfUrl) mdLines.push('pdf_url: ' + metadata.pdfUrl);
    var fullMd = mdLines.join('\\n');
    var chars = Array.from(fullMd);
    var totalChars = chars.length;
    var sliceArr = startIndex >= totalChars ? [] : chars.slice(startIndex, startIndex + maxChars);
    var markdown = sliceArr.join('');
    return {
      url: location.href,
      title: document.title || '',
      mode: 'metadata',
      metadata: metadata,
      markdown: markdown,
      totalChars: totalChars,
      textLength: totalChars,
      truncated: startIndex + sliceArr.length < totalChars,
      excerpt: markdown.replace(/\\s+/g, ' ').slice(0, 300),
    };
  }
  if (mode === 'metadata') return extractMetadata();
  var root = document.querySelector('article') || document.querySelector('main, article, [role="main"]') || document.body || document.documentElement;
  var mathItemMap = typeof WeakMap === 'function' ? new WeakMap() : null;
  if (mathItemMap && root && typeof window !== 'undefined' && window && window.MathJax && window.MathJax.startup && window.MathJax.startup.document && typeof window.MathJax.startup.document.getMathItemsWithin === 'function') {
    try {
      var mjItems = window.MathJax.startup.document.getMathItemsWithin(root);
      if (mjItems && mjItems.length) {
        for (var mji = 0; mji < mjItems.length; mji += 1) {
          var mjItem = mjItems[mji];
          if (mjItem && mjItem.typesetRoot && typeof mjItem.math === 'string' && mjItem.math.trim()) {
            mathItemMap.set(mjItem.typesetRoot, {
              tex: mjItem.math.trim(),
              display: Boolean(mjItem.display),
            });
          }
        }
      }
    } catch (_e) { void _e; }
  }
  function extractMathInfo(el) {
    var cls = el.classList;
    var attrDisplay = typeof el.getAttribute === 'function' ? (el.getAttribute('display') || '').toLowerCase() : '';
    var display = Boolean(
      (cls && (cls.contains('katex-display') || cls.contains('MathJax_Display'))) ||
      attrDisplay === 'true' ||
      attrDisplay === 'block'
    );
    if (mathItemMap && mathItemMap.has(el)) {
      var hit = mathItemMap.get(el);
      return { tex: hit.tex, display: Boolean(hit.display || display) };
    }
    if (mathItemMap && typeof el.querySelector === 'function') {
      var innerMjx = el.querySelector('mjx-container');
      if (innerMjx && mathItemMap.has(innerMjx)) {
        var innerHit = mathItemMap.get(innerMjx);
        return { tex: innerHit.tex, display: Boolean(innerHit.display || display) };
      }
    }
    if (isMathScriptNode(el)) {
      var scriptType = typeof el.getAttribute === 'function' ? (el.getAttribute('type') || '') : '';
      return {
        tex: (el.textContent || '').trim(),
        display: display || /mode\\s*=\\s*display/i.test(scriptType),
      };
    }
    var cleanRoot = typeof el.cloneNode === 'function' ? el.cloneNode(true) : el;
    if (cleanRoot !== el && typeof cleanRoot.querySelectorAll === 'function') {
      var visualLayers = cleanRoot.querySelectorAll('.katex-html, mjx-assistive-mml, .MJX_Assistive_MathML, .MathJax_Preview');
      for (var vi = 0; vi < visualLayers.length; vi += 1) {
        if (visualLayers[vi] && visualLayers[vi].parentNode) {
          visualLayers[vi].parentNode.removeChild(visualLayers[vi]);
        }
      }
    }
    var ann = typeof cleanRoot.querySelector === 'function'
      ? cleanRoot.querySelector('annotation[encoding="application/x-tex"], annotation[encoding*="tex" i], annotation[encoding*="latex" i]')
      : null;
    if (ann && ann.textContent && ann.textContent.trim()) {
      return { tex: ann.textContent.trim(), display: display };
    }
    var nestedScript = typeof cleanRoot.querySelector === 'function'
      ? cleanRoot.querySelector('script[type^="math/tex" i]')
      : null;
    if (nestedScript && nestedScript.textContent && nestedScript.textContent.trim()) {
      var nType = typeof nestedScript.getAttribute === 'function' ? (nestedScript.getAttribute('type') || '') : '';
      return {
        tex: nestedScript.textContent.trim(),
        display: display || /mode\\s*=\\s*display/i.test(nType),
      };
    }
    var attrTex = typeof el.getAttribute === 'function'
      ? (el.getAttribute('data-tex') || el.getAttribute('data-latex') || el.getAttribute('alttext'))
      : '';
    if (!attrTex && typeof cleanRoot.querySelector === 'function') {
      var carrier = cleanRoot.querySelector('[data-tex], [data-latex], math[alttext], [alttext]');
      if (carrier && typeof carrier.getAttribute === 'function') {
        attrTex = carrier.getAttribute('data-tex') || carrier.getAttribute('data-latex') || carrier.getAttribute('alttext') || '';
      }
    }
    if (!attrTex && typeof el.getAttribute === 'function') {
      attrTex = el.getAttribute('aria-label') || '';
    }
    if (attrTex && String(attrTex).trim()) {
      return { tex: String(attrTex).trim(), display: display };
    }
    return {
      tex: (cleanRoot.textContent || '').replace(/\\s+/g, ' ').trim(),
      display: display,
    };
  }
  function isMathNode(node) {
    if (!node || node.nodeType !== 1) return false;
    if (isMathScriptNode(node)) return true;
    var rawTag = String(node.tagName || '');
    var tagLower = rawTag.toLowerCase();
    if (tagLower === 'math' || rawTag.toUpperCase() === 'MJX-CONTAINER') return true;
    if (node.classList && (node.classList.contains('katex-display') || node.classList.contains('katex'))) return true;
    if (typeof node.hasAttribute === 'function' && (node.hasAttribute('data-tex') || node.hasAttribute('data-latex'))) return true;
    if (typeof node.getAttribute === 'function' && node.getAttribute('alttext') && (tagLower === 'span' || (node.classList && node.classList.contains('ltx_Math')))) return true;
    return false;
  }
  function maxBacktickRun(str) {
    var maxRun = 0;
    var cur = 0;
    for (var i = 0; i < str.length; i += 1) {
      if (str.charCodeAt(i) === 96) {
        cur += 1;
        if (cur > maxRun) maxRun = cur;
      } else {
        cur = 0;
      }
    }
    return maxRun;
  }
  function wrapInlineCode(codeText) {
    if (!codeText) return '';
    var fence = '\`'.repeat(maxBacktickRun(codeText) + 1);
    var needsPad = codeText.charCodeAt(0) === 96 || codeText.charCodeAt(codeText.length - 1) === 96 || (codeText.charCodeAt(0) === 32 && codeText.charCodeAt(codeText.length - 1) === 32);
    return needsPad ? fence + ' ' + codeText + ' ' + fence : fence + codeText + fence;
  }
  function wrapFencedCodeBlock(rawCode, lang) {
    var fence = '\`'.repeat(Math.max(3, maxBacktickRun(rawCode) + 1));
    return fence + lang + '\\n' + rawCode + '\\n' + fence;
  }
  function detectCodeLang(node) {
    function langFromEl(el) {
      if (!el || el.nodeType !== 1) return '';
      if (typeof el.getAttribute === 'function') {
        var dl = el.getAttribute('data-lang') || el.getAttribute('data-language') || el.getAttribute('lang');
        if (dl && /^[a-z0-9_+#.-]{1,32}$/i.test(dl.trim()) && !/^[a-z]{2}(-[a-z]{2})?$/i.test(dl.trim())) {
          return dl.trim().toLowerCase();
        }
        var rawDataLang = el.getAttribute('data-lang') || el.getAttribute('data-language');
        if (rawDataLang && /^[a-z0-9_+#.-]{1,32}$/i.test(rawDataLang.trim())) {
          return rawDataLang.trim().toLowerCase();
        }
      }
      var cls = typeof el.className === 'string' ? el.className : '';
      if (cls) {
        var m = /(?:^|\\s)(?:language|lang|brush)-([a-z0-9_+#.-]+)/i.exec(cls);
        if (m && m[1]) return m[1].toLowerCase();
        var hl = /(?:^|\\s)highlight-source-([a-z0-9_+#.-]+)/i.exec(cls);
        if (hl && hl[1]) return hl[1].toLowerCase();
      }
      return '';
    }
    var direct = langFromEl(node);
    if (direct) return direct;
    if (typeof node.querySelector === 'function') {
      var codeChild = node.querySelector('code, [data-lang], [data-language], [class*="language-"], [class*="lang-"]');
      var downward = langFromEl(codeChild);
      if (downward) return downward;
    }
    var parent = node.parentElement;
    var hops = 0;
    while (parent && hops < 3) {
      var upward = langFromEl(parent);
      if (upward) return upward;
      parent = parent.parentElement;
      hops += 1;
    }
    return '';
  }
  function renderPreBlock(preNode, langHint) {
    var lang = langHint || detectCodeLang(preNode);
    var clone = typeof preNode.cloneNode === 'function' ? preNode.cloneNode(true) : preNode;
    if (clone !== preNode && typeof clone.querySelectorAll === 'function') {
      var gutters = clone.querySelectorAll('.line-numbers-rows, .gutter, .hljs-ln-numbers, .linenodiv, .line-number, [data-line-number]');
      for (var gi = 0; gi < gutters.length; gi += 1) {
        if (gutters[gi] && gutters[gi].parentNode) {
          gutters[gi].parentNode.removeChild(gutters[gi]);
        }
      }
    }
    var rawCode = (clone.textContent || '').replace(/\\r\\n/g, '\\n').replace(/\\n$/, '');
    if (!rawCode.trim()) return '';
    return wrapFencedCodeBlock(rawCode, lang);
  }
  function inlineText(node) {
    if (!node) return '';
    if (node.nodeType === 3) return (node.nodeValue || '').replace(/\\s+/g, ' ');
    if (node.nodeType !== 1) return '';
    if (isSkipped(node)) return '';
    var tag = String(node.tagName || '').toUpperCase();
    if (isMathNode(node)) {
      var info = extractMathInfo(node);
      if (!info.tex) return '';
      return info.display ? '$$\\n' + info.tex + '\\n$$' : '$' + info.tex + '$';
    }
    if (tag === 'BR') return '\\n';
    if (tag === 'CODE') {
      var codeText = (node.textContent || '').trim();
      return wrapInlineCode(codeText);
    }
    if (tag === 'A') {
      var rawHref = typeof node.getAttribute === 'function' ? (node.getAttribute('href') || '') : '';
      var label = collectInline(node).trim();
      if (!label) return '';
      var absHref = resolveAbsUrl(rawHref);
      if (!absHref) return label;
      return '[' + label + '](' + absHref + ')';
    }
    if (tag === 'IMG') {
      var alt = typeof node.getAttribute === 'function' ? (node.getAttribute('alt') || '').trim() : '';
      var rawSrc = typeof node.getAttribute === 'function' ? (node.getAttribute('src') || '') : '';
      var absSrc = resolveAbsUrl(rawSrc);
      if (!absSrc) return alt;
      return alt ? '![' + alt + '](' + absSrc + ')' : '![](' + absSrc + ')';
    }
    return collectInline(node);
  }
  function collectInline(el) {
    var out = '';
    for (var c = el.firstChild; c; c = c.nextSibling) out += inlineText(c);
    return out;
  }
  function renderTable(table) {
    var rows = Array.from(table.querySelectorAll('tr'));
    if (rows.length === 0) return '';
    var lines = [];
    for (var i = 0; i < rows.length; i += 1) {
      if (isSkipped(rows[i])) continue;
      var cells = Array.from(rows[i].children).filter(function(c){ return (c.tagName === 'TH' || c.tagName === 'TD') && !isSkipped(c); });
      if (cells.length === 0) continue;
      var texts = cells.map(function(cell){
        return collectInline(cell)
          .replace(/[\\r\\n]+/g, ' ')
          .replace(/\\s+/g, ' ')
          .trim()
          .replace(/\\|/g, '\\\\|');
      });
      lines.push('| ' + texts.join(' | ') + ' |');
      if (lines.length === 1) {
        lines.push('| ' + texts.map(function(){ return '---'; }).join(' | ') + ' |');
      }
    }
    return lines.join('\\n');
  }
  function renderFigure(fig) {
    if (typeof fig.querySelector === 'function') {
      var codePre = fig.querySelector('td.code pre, pre');
      if (codePre && !fig.querySelector('img')) {
        return renderPreBlock(codePre, detectCodeLang(fig) || detectCodeLang(codePre));
      }
    }
    var parts = [];
    var captionText = '';
    for (var fc = fig.firstChild; fc; fc = fc.nextSibling) {
      if (!fc || fc.nodeType !== 1 || isSkipped(fc)) continue;
      if (fc.tagName === 'FIGCAPTION') {
        captionText = collectInline(fc).replace(/[\\r\\n]+/g, ' ').trim();
      } else if (fc.tagName === 'IMG') {
        var imgMd = inlineText(fc);
        if (imgMd) parts.push(imgMd);
      } else if (fc.tagName === 'TABLE') {
        var figTbl = renderTable(fc);
        if (figTbl) parts.push(figTbl);
      } else {
        var sub = collectInline(fc).trim();
        if (sub) parts.push(sub);
      }
    }
    if (parts.length === 0 && typeof fig.querySelectorAll === 'function') {
      var imgs = fig.querySelectorAll('img');
      for (var ii = 0; ii < imgs.length; ii += 1) {
        if (!isSkipped(imgs[ii])) {
          var im = inlineText(imgs[ii]);
          if (im) parts.push(im);
        }
      }
    }
    if (!captionText && typeof fig.querySelector === 'function') {
      var capEl = fig.querySelector('figcaption');
      if (capEl && !isSkipped(capEl)) {
        captionText = collectInline(capEl).replace(/[\\r\\n]+/g, ' ').trim();
      }
    }
    if (captionText) parts.push('*' + captionText + '*');
    return parts.join('\\n');
  }
  function renderList(node, listDepth) {
    var items = Array.from(node.children || []).filter(function(c){ return c.tagName === 'LI' && !isSkipped(c); });
    var listLines = [];
    for (var i = 0; i < items.length; i += 1) {
      var prefix = '  '.repeat(listDepth) + (node.tagName === 'OL' ? (i + 1) + '. ' : '- ');
      var itemText = collectInline(items[i]).trim();
      if (itemText) listLines.push(prefix + itemText);
    }
    return listLines.join('\\n');
  }
  var blocks = [];
  var walkedNodes = 0;
  var MAX_WALK_NODES = 35000;
  function walk(node, listDepth) {
    if (!node || walkedNodes >= MAX_WALK_NODES) return;
    walkedNodes += 1;
    if (node.nodeType === 3) {
      if (mode === 'article') {
        var t = (node.nodeValue || '').replace(/\\s+/g, ' ').trim();
        if (t) blocks.push(t);
      }
      return;
    }
    if (node.nodeType !== 1 || isSkipped(node)) return;
    var tag = String(node.tagName || '').toUpperCase();
    if (isMathNode(node)) {
      if (mode === 'article' || mode === 'formula') {
        var mInfo = extractMathInfo(node);
        if (mInfo.tex) {
          blocks.push(mInfo.display ? '$$\\n' + mInfo.tex + '\\n$$' : '$' + mInfo.tex + '$');
        }
      }
      return;
    }
    if (tag === 'TABLE') {
      if (mode === 'article' || mode === 'table') {
        var tbl = renderTable(node);
        if (tbl) blocks.push(tbl);
      }
      return;
    }
    if (tag === 'UL' || tag === 'OL') {
      if (mode === 'article' || mode === 'list') {
        var lst = renderList(node, listDepth);
        if (lst) blocks.push(lst);
        return;
      }
    }
    if (mode === 'article') {
      if (tag === 'FIGURE') {
        var figOut = renderFigure(node);
        if (figOut) blocks.push(figOut);
        return;
      }
      if (/^H[1-6]$/.test(tag)) {
        var lvl = Number(tag.slice(1));
        var heading = collectInline(node).trim();
        if (heading) blocks.push('#'.repeat(lvl) + ' ' + heading);
        return;
      }
      if (tag === 'PRE') {
        var fenced = renderPreBlock(node, '');
        if (fenced) blocks.push(fenced);
        return;
      }
      if (tag === 'BLOCKQUOTE') {
        var q = collectInline(node).trim();
        if (q) blocks.push(q.split('\\n').map(function(l){ return '> ' + l.trim(); }).join('\\n'));
        return;
      }
      if (tag === 'P') {
        var p = collectInline(node).trim();
        if (p) blocks.push(p);
        return;
      }
    }
    if (node.shadowRoot) {
      for (var sc = node.shadowRoot.firstChild; sc; sc = sc.nextSibling) {
        walk(sc, listDepth);
      }
    }
    for (var child = node.firstChild; child; child = child.nextSibling) {
      walk(child, listDepth);
    }
  }
  if (root) walk(root, 0);
  var fullMarkdown = blocks.join('\\n\\n').replace(/\\n{3,}/g, '\\n\\n').trim();
  var chars = Array.from(fullMarkdown);
  var totalChars = chars.length;
  var sliceArr = startIndex >= totalChars ? [] : chars.slice(startIndex, startIndex + maxChars);
  var sliceChars = sliceArr.length;
  var markdown = sliceArr.join('');
  var truncated = startIndex + sliceChars < totalChars;
  var excerpt = markdown.replace(/\\s+/g, ' ').slice(0, 300);
  return {
    url: location.href,
    title: document.title || '',
    mode: mode,
    markdown: markdown,
    totalChars: totalChars,
    textLength: totalChars,
    truncated: truncated,
    excerpt: excerpt
  };
})(${safeMax}, ${safeStart})`;
}

export const DETECT_MODAL_DIALOGS_SCRIPT = `(function(){
  var els = document.querySelectorAll('[role="dialog"], [role="alertdialog"], dialog[open]');
  var out = [];
  for (var i = 0; i < els.length; i += 1) {
    var el = els[i];
    if (!el) continue;
    if (typeof el.getAttribute === 'function' && el.getAttribute('aria-hidden') === 'true') continue;
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      var style = window.getComputedStyle(el);
      if (style) {
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') continue;
        var op = parseFloat(style.opacity);
        if (!Number.isNaN(op) && op <= 0.01) continue;
      }
    }
    if (typeof el.getBoundingClientRect === 'function') {
      var r = el.getBoundingClientRect();
      if (r && (r.width < 1 || r.height < 1)) continue;
    }
    var role = (typeof el.getAttribute === 'function' && el.getAttribute('role')) || 'dialog';
    var label = (typeof el.getAttribute === 'function' && el.getAttribute('aria-label')) || '';
    if (!label && typeof el.getAttribute === 'function') {
      var labelledBy = el.getAttribute('aria-labelledby');
      if (labelledBy) {
        var lblEl = document.getElementById(labelledBy);
        if (lblEl && lblEl.textContent) label = lblEl.textContent.replace(/\\s+/g, ' ').trim();
      }
    }
    if (!label && el.textContent) {
      label = el.textContent.replace(/\\s+/g, ' ').trim().slice(0, 80);
    }
    out.push({ role: String(role).toLowerCase(), label: label.slice(0, 120) });
  }
  return out;
})()`;

export const CHECK_OCCLUSION_FUNCTION_DECLARATION = `function(hitNode) {
  if (!this || !hitNode) return { occluded: false };
  var hitEl = hitNode.nodeType === 1 ? hitNode : hitNode.parentElement;
  var targetEl = this.nodeType === 1 ? this : this.parentElement;
  if (!hitEl || !targetEl) return { occluded: false };
  if (targetEl === hitEl || targetEl.contains(hitEl) || hitEl.contains(targetEl)) {
    return { occluded: false };
  }
  if (hitEl.tagName === 'LABEL' && (hitEl.control === targetEl || (targetEl.id && hitEl.getAttribute('for') === targetEl.id))) {
    return { occluded: false };
  }
  if (targetEl.tagName === 'LABEL' && (targetEl.control === hitEl || (hitEl.id && targetEl.getAttribute('for') === hitEl.id))) {
    return { occluded: false };
  }
  var rootA = typeof targetEl.getRootNode === 'function' ? targetEl.getRootNode() : null;
  var rootB = typeof hitEl.getRootNode === 'function' ? hitEl.getRootNode() : null;
  if (rootA && rootA.host && (rootA.host === hitEl || hitEl.contains(rootA.host))) {
    return { occluded: false };
  }
  if (rootB && rootB.host && (rootB.host === targetEl || targetEl.contains(rootB.host))) {
    return { occluded: false };
  }
  var dialog = typeof hitEl.closest === 'function'
    ? hitEl.closest('[role="dialog"], [role="alertdialog"], dialog, [aria-modal="true"], .modal, [class*="modal"], [class*="overlay"], [class*="backdrop"]')
    : null;
  var blockerRole = (hitEl.getAttribute && hitEl.getAttribute('role')) || (dialog && dialog.getAttribute && dialog.getAttribute('role')) || '';
  var blockerLabel = dialog
    ? ((dialog.getAttribute && (dialog.getAttribute('aria-label') || dialog.getAttribute('id'))) || dialog.tagName.toLowerCase())
    : (hitEl.tagName.toLowerCase() + (hitEl.id ? '#' + hitEl.id : ''));
  return {
    occluded: true,
    blockerTag: hitEl.tagName.toLowerCase(),
    ...(blockerRole ? { blockerRole: String(blockerRole) } : {}),
    blockerLabel: String(blockerLabel || '').slice(0, 120),
  };
}`;

export const SELECT_OPTION_FUNCTION_DECLARATION = `function(targets) {
  if (!this) {
    return { ok: false, code: 'NOT_INTERACTABLE', error: 'missing target element' };
  }
  var isNativeSelect = (typeof HTMLSelectElement !== 'undefined' && this instanceof HTMLSelectElement) || this.tagName === 'SELECT';
  if (!isNativeSelect) {
    var role = (this.getAttribute && (this.getAttribute('role') || '') || '').trim().toLowerCase();
    var hasPopup = (this.getAttribute && (this.getAttribute('aria-haspopup') || '') || '').trim().toLowerCase();
    var expanded = this.getAttribute ? this.getAttribute('aria-expanded') : null;
    var controlsId = (this.getAttribute && (this.getAttribute('aria-controls') || this.getAttribute('aria-owns') || '')) || '';
    var hasAriaExpand = this.hasAttribute && (this.hasAttribute('aria-expanded') || this.hasAttribute('aria-controls'));
    var looksLikeCombo =
      role === 'combobox' ||
      role === 'listbox' ||
      hasPopup === 'listbox' ||
      hasPopup === 'menu' ||
      hasPopup === 'true' ||
      expanded === 'false' ||
      expanded === 'true' ||
      Boolean(hasAriaExpand);
    if (looksLikeCombo) {
      return {
        ok: false,
        code: 'ARIA_COMBOBOX_FALLBACK',
        isAriaCombobox: true,
        alreadyExpanded: expanded === 'true',
        expanded: expanded === 'true',
        controlsId: controlsId,
        error: 'target element is not a <select>',
      };
    }
    return { ok: false, code: 'INVALID_TARGET', isAriaCombobox: false, error: 'target element is not a <select>' };
  }
  var wanted = new Set(Array.isArray(targets) ? targets.map(String) : []);
  var matched = 0;
  for (var i = 0; i < this.options.length; i += 1) {
    var opt = this.options[i];
    var label = (opt.label || opt.textContent || '').trim();
    var hit = wanted.has(opt.value) || wanted.has(label);
    if (hit) {
      opt.selected = true;
      matched += 1;
      if (!this.multiple) {
        for (var j = 0; j < this.options.length; j += 1) {
          if (j !== i) this.options[j].selected = false;
        }
        break;
      }
    } else if (this.multiple) {
      opt.selected = false;
    }
  }
  if (matched === 0) {
    return { ok: false, code: 'NOT_FOUND', error: 'no matching <option> found' };
  }
  this.dispatchEvent(new Event('input', { bubbles: true }));
  this.dispatchEvent(new Event('change', { bubbles: true }));
  var selected = Array.from(this.selectedOptions || Array.from(this.options).filter(function(o) { return o.selected; }));
  var selectedValues = selected.map(function(o) { return o.value; });
  var selectedLabels = selected.map(function(o) { return (o.label || o.textContent || '').trim(); });
  return {
    ok: true,
    selected: selectedValues,
    selectedValues: selectedValues,
    selectedLabels: selectedLabels,
  };
}`;

export function buildAriaComboboxOptionSearchScript(
  values: readonly string[],
  controlsId = '',
): string {
  return `(function(targets, controlsId) {
  var wantedExact = Array.isArray(targets) ? targets.map(function(t) { return String(t).trim(); }) : [];
  var wantedLower = wantedExact.map(function(t) { return t.toLowerCase(); });
  var candidates = [];
  var visitedSelectNodes = 0;
  function collectFrom(root) {
    if (!root || typeof root.querySelectorAll !== 'function' || visitedSelectNodes >= 25000) return;
    var opts = root.querySelectorAll('[role="option"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="listbox"] li, .ant-select-item-option, .el-select-dropdown__item');
    for (var i = 0; i < opts.length; i += 1) candidates.push(opts[i]);
    var all = root.querySelectorAll('*');
    for (var j = 0; j < all.length && visitedSelectNodes < 25000; j += 1) {
      visitedSelectNodes += 1;
      if (all[j] && all[j].shadowRoot) collectFrom(all[j].shadowRoot);
    }
  }
  if (controlsId && typeof document.getElementById === 'function') {
    var controlled = document.getElementById(controlsId);
    if (controlled) collectFrom(controlled);
  }
  collectFrom(document);
  function isVisible(el) {
    if (!el || el.hidden === true) return false;
    if (typeof el.getAttribute === 'function' && el.getAttribute('aria-hidden') === 'true') return false;
    if (typeof el.checkVisibility === 'function') {
      try {
        if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
      } catch (_cvErr) {}
    } else if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      var st = window.getComputedStyle(el);
      if (st && (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) <= 0.01)) return false;
    }
    var r = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
    return Boolean(r && r.width >= 1 && r.height >= 1);
  }
  var visibleLabels = [];
  var matchedEl = null;
  var matchedVal = '';
  var matchedLbl = '';
  for (var pass = 0; pass < 2 && !matchedEl; pass += 1) {
    for (var k = 0; k < candidates.length; k += 1) {
      var cand = candidates[k];
      if (!isVisible(cand)) continue;
      var dataVal = (cand.getAttribute && (cand.getAttribute('data-value') || cand.getAttribute('value') || '')).trim();
      var ariaLbl = (cand.getAttribute && (cand.getAttribute('aria-label') || '')).trim();
      var txt = (cand.textContent || '').replace(/\\s+/g, ' ').trim();
      if (pass === 0 && (txt || ariaLbl)) visibleLabels.push(txt || ariaLbl);
      var hit = pass === 0
        ? (wantedExact.indexOf(dataVal) !== -1 || wantedExact.indexOf(ariaLbl) !== -1 || wantedExact.indexOf(txt) !== -1)
        : (wantedLower.indexOf(dataVal.toLowerCase()) !== -1 || wantedLower.indexOf(ariaLbl.toLowerCase()) !== -1 || wantedLower.indexOf(txt.toLowerCase()) !== -1);
      if (hit) {
        matchedEl = cand;
        matchedVal = dataVal || txt || ariaLbl;
        matchedLbl = txt || ariaLbl || dataVal;
        break;
      }
    }
  }
  if (!matchedEl) return { found: false, availableOptions: visibleLabels.slice(0, 12) };
  if (typeof matchedEl.scrollIntoView === 'function') {
    matchedEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  var rect = matchedEl.getBoundingClientRect();
  return {
    found: true,
    x: rect.left + rect.width / 2,
    y: rect.top + rect.height / 2,
    value: matchedVal,
    label: matchedLbl,
  };
})(${JSON.stringify(values)}, ${JSON.stringify(controlsId)})`;
}

/**
 * Rich-text contenteditable selection helper for safe clearing via Selection API + Backspace.
 * Preserves ProseMirror/Lexical/Slate editor observers by avoiding direct DOM mutation.
 */
export const SELECT_CONTENTEDITABLE_FOR_CLEAR_FUNCTION_DECLARATION = `function() {
  if (!this) return { mode: 'fallback_keys' };
  if (typeof this.focus === 'function') this.focus();
  var doc = this.ownerDocument || (typeof document !== 'undefined' ? document : null);
  var win = (doc && doc.defaultView) || (typeof window !== 'undefined' ? window : null);
  var sel = win && typeof win.getSelection === 'function' ? win.getSelection() : null;
  if (sel && typeof sel.selectAllChildren === 'function') {
    sel.selectAllChildren(this);
    return { mode: 'selection_ready' };
  }
  if (doc && typeof doc.createRange === 'function' && sel) {
    var range = doc.createRange();
    range.selectNodeContents(this);
    sel.removeAllRanges();
    sel.addRange(range);
    return { mode: 'selection_ready' };
  }
  return { mode: 'fallback_keys' };
}`;

export const CLEAR_STANDARD_INPUT_FUNCTION_DECLARATION = `function() {
  if ((this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement) && this.value !== '') {
    var proto = this instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    var desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(this, '');
    else this.value = '';
    this.dispatchEvent(new Event('input', { bubbles: true }));
    return { mode: 'input_value' };
  }
  return { mode: 'noop' };
}`;

export const BASE64_FILE_UPLOAD_FUNCTION_DECLARATION = `function(items) {
  if (!(this instanceof HTMLInputElement) || (this.type || '').toLowerCase() !== 'file') {
    return { ok: false, code: 'NOT_FILE_INPUT', error: 'target is not an input[type=file]' };
  }
  if (!Array.isArray(items) || items.length === 0) {
    return { ok: false, code: 'INVALID_ARGS', error: 'at least one file is required' };
  }
  if (!this.multiple && items.length > 1) {
    return { ok: false, code: 'TOO_MANY_FILES', error: 'target does not allow multiple files' };
  }
  if (typeof DataTransfer !== 'function') {
    return { ok: false, code: 'UNSUPPORTED', error: 'DataTransfer is unavailable in this WebView' };
  }
  var transfer = new DataTransfer();
  var selected = [];
  for (var i = 0; i < items.length; i += 1) {
    var item = items[i];
    var binary = window.atob(item.base64);
    var bytes = new Uint8Array(binary.length);
    for (var j = 0; j < binary.length; j += 1) {
      bytes[j] = binary.charCodeAt(j);
    }
    var file = new File([bytes], item.name, {
      type: typeof item.mimeType === 'string' && item.mimeType !== '' ? item.mimeType : 'application/octet-stream',
      lastModified: typeof item.lastModified === 'number' ? item.lastModified : Date.now(),
    });
    transfer.items.add(file);
    selected.push({ name: file.name, size: file.size, type: file.type });
  }
  this.files = transfer.files;
  this.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  this.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
  return { ok: true, files: selected };
}`;

export const READ_SCROLL_TELEMETRY_SCRIPT = `(function() {
  var doc = document.scrollingElement || document.documentElement;
  var body = document.body;
  var st = window.scrollY || (doc && doc.scrollTop) || (body && body.scrollTop) || 0;
  var ch = window.innerHeight || (doc && doc.clientHeight) || 0;
  var sh = Math.max((doc && doc.scrollHeight) || 0, (body && body.scrollHeight) || 0, ch);
  return { scrollTop: st, scrollHeight: sh, clientHeight: ch };
})()`;

export function buildWaitForSelectorScript(selector: string, requireVisible: boolean): string {
  if (!requireVisible) {
    return `Boolean(document.querySelector(${JSON.stringify(selector)}))`;
  }
  return `(function(sel){
  var el = document.querySelector(sel);
  if (!el) return false;
  if (typeof el.checkVisibility === 'function') {
    try { if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false; } catch (_e) {}
  } else {
    var style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
  }
  var r = el.getBoundingClientRect();
  return r.width >= 1 && r.height >= 1;
})(${JSON.stringify(selector)})`;
}

export function buildWaitForTextScript(text: string): string {
  return `(function(needle){
  var body = document.body;
  return Boolean(body && typeof body.innerText === 'string' && body.innerText.includes(needle));
})(${JSON.stringify(text)})`;
}

export function buildStabilityProbeInstallScript(probeKey: string): string {
  return `(function(key){
  var now = (typeof performance !== 'undefined' && typeof performance.now === 'function') ? function(){ return performance.now(); } : function(){ return Date.now(); };
  var t0 = now();
  function layoutSig() {
    var doc = document.documentElement;
    var sig = doc ? (doc.scrollWidth + 'x' + doc.scrollHeight) : '0x0';
    var body = document.body;
    if (body && body.children) {
      var limit = Math.min(body.children.length, 12);
      for (var i = 0; i < limit; i += 1) {
        var c = body.children[i];
        if (c && typeof c.getBoundingClientRect === 'function') {
          var r = c.getBoundingClientRect();
          sig += '|' + Math.round(r.left) + ',' + Math.round(r.top) + ',' + Math.round(r.width) + ',' + Math.round(r.height);
        }
      }
    }
    return sig;
  }
  var state = {
    lastMutationAt: t0,
    lastLayoutChangeAt: t0,
    lastLayoutSig: layoutSig(),
    observer: null,
    rafId: 0,
    stopped: false,
  };
  if (typeof MutationObserver === 'function' && document.documentElement) {
    try {
      state.observer = new MutationObserver(function(){ state.lastMutationAt = now(); });
      state.observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
    } catch (_e) {}
  }
  function tick() {
    if (state.stopped) return;
    var nextSig = layoutSig();
    if (nextSig !== state.lastLayoutSig) {
      state.lastLayoutSig = nextSig;
      state.lastLayoutChangeAt = now();
    }
    if (typeof requestAnimationFrame === 'function') {
      state.rafId = requestAnimationFrame(tick);
    }
  }
  if (typeof requestAnimationFrame === 'function') {
    state.rafId = requestAnimationFrame(tick);
  }
  window[key] = state;
  return true;
})(${JSON.stringify(probeKey)})`;
}

export function buildStabilityProbeReadScript(probeKey: string): string {
  return `(function(key){
  var now = (typeof performance !== 'undefined' && typeof performance.now === 'function') ? performance.now() : Date.now();
  var state = typeof window !== 'undefined' ? window[key] : null;
  if (!state) {
    return { domQuietMs: 0, layoutQuietMs: 0, readyState: typeof document !== 'undefined' ? String(document.readyState || 'complete') : 'complete' };
  }
  return {
    domQuietMs: Math.max(0, Math.round(now - state.lastMutationAt)),
    layoutQuietMs: Math.max(0, Math.round(now - state.lastLayoutChangeAt)),
    readyState: typeof document !== 'undefined' ? String(document.readyState || 'complete') : 'complete',
  };
})(${JSON.stringify(probeKey)})`;
}

export function buildStabilityProbeCleanupScript(probeKey: string): string {
  return `(function(key){
  var state = typeof window !== 'undefined' ? window[key] : null;
  if (state) {
    state.stopped = true;
    try { if (state.observer) state.observer.disconnect(); } catch (_e) {}
    try { if (state.rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(state.rafId); } catch (_e) {}
    try { delete window[key]; } catch (_e) {}
  }
  return true;
})(${JSON.stringify(probeKey)})`;
}

export const VIDEO_CLEAN_SHOT_CSS =
  '.bpx-player-row-dm-wrap,.bpx-player-dm-wrap,.bpx-player-control-wrap,.bpx-player-top-wrap,.bpx-player-Toast-wrap,.ytp-chrome-bottom,.ytp-chrome-top,.ytp-gradient-bottom,.ytp-gradient-top,.vjs-control-bar,.u-edu-h5player-controlwrap{opacity:0 !important;visibility:hidden !important;pointer-events:none !important;transition:none !important;}';

export function buildVideoCleanShotInjectScript(): string {
  return `(function() {
  if (typeof document === 'undefined') return false;
  var st = document.getElementById('__dstu_video_clean_shot_style');
  var count = st ? (Number(st.getAttribute('data-ds-refcount') || '0') + 1) : 1;
  if (!st) {
    st = document.createElement('style');
    st.id = '__dstu_video_clean_shot_style';
    st.textContent = ${JSON.stringify(VIDEO_CLEAN_SHOT_CSS)};
    (document.head || document.documentElement).appendChild(st);
  }
  st.setAttribute('data-ds-refcount', String(count));
  if (typeof window !== 'undefined') {
    clearTimeout(window.__dstuVideoCleanShotTimer);
    window.__dstuVideoCleanShotTimer = setTimeout(function() {
      var stale = document.getElementById('__dstu_video_clean_shot_style');
      if (stale) {
        if (typeof stale.remove === 'function') stale.remove();
        else if (stale.parentNode) stale.parentNode.removeChild(stale);
      }
    }, 5000);
  }
  return true;
})()`;
}

export function buildVideoCleanShotRemoveScript(): string {
  return `(function() {
  if (typeof document === 'undefined') return false;
  var st = document.getElementById('__dstu_video_clean_shot_style');
  if (!st) return true;
  var next = Number(st.getAttribute('data-ds-refcount') || '1') - 1;
  if (next <= 0) {
    if (typeof window !== 'undefined') clearTimeout(window.__dstuVideoCleanShotTimer);
    if (typeof st.remove === 'function') st.remove();
    else if (st.parentNode) st.parentNode.removeChild(st);
  } else {
    st.setAttribute('data-ds-refcount', String(next));
  }
  return true;
})()`;
}

export function buildVideoProbeScript(options: {
  action?: CdpVideoControlAction;
  timeSec?: number;
  playbackRate?: number;
  minPlaybackRate?: number;
  maxPlaybackRate?: number;
}): string {
  const action = options.action ?? 'inspect';
  const timeSec =
    typeof options.timeSec === 'number' && Number.isFinite(options.timeSec)
      ? Math.max(0, options.timeSec)
      : null;
  const minRate = options.minPlaybackRate ?? 0.1;
  const maxRate = options.maxPlaybackRate ?? 16;
  const playbackRate =
    typeof options.playbackRate === 'number' && Number.isFinite(options.playbackRate)
      ? Math.max(minRate, Math.min(maxRate, options.playbackRate))
      : null;

  return `(async function() {
  var action = ${JSON.stringify(action)};
  var targetTime = ${JSON.stringify(timeSec)};
  var targetRate = ${JSON.stringify(playbackRate)};
  var videos = [];
  var walkedVideoNodes = 0;
  function walk(root) {
    if (!root || typeof root.querySelectorAll !== 'function' || walkedVideoNodes >= 25000) return;
    var list = root.querySelectorAll('video');
    for (var i = 0; i < list.length; i += 1) videos.push(list[i]);
    var all = root.querySelectorAll('*');
    for (var j = 0; j < all.length && walkedVideoNodes < 25000; j += 1) {
      walkedVideoNodes += 1;
      if (all[j] && all[j].shadowRoot) walk(all[j].shadowRoot);
    }
  }
  walk(document);
  if (videos.length === 0) {
    return {
      hasVideo: false,
      pageUrl: typeof location !== 'undefined' ? location.href : '',
      pageTitle: (typeof document !== 'undefined' && document.title) || '',
    };
  }

  var best = null;
  var bestScore = -1;
  var bestRect = null;
  for (var k = 0; k < videos.length; k += 1) {
    var v = videos[k];
    var r = typeof v.getBoundingClientRect === 'function'
      ? v.getBoundingClientRect()
      : { left: 0, top: 0, width: v.videoWidth || 640, height: v.videoHeight || 360 };
    var w = Number(r.width || 0);
    var h = Number(r.height || 0);
    if ((w < 160 || h < 90) && videos.length > 1) continue;
    if (v.readyState === 0 && !v.currentSrc && !v.src && videos.length > 1) continue;
    var area = Math.max(0, w) * Math.max(0, h);
    var score = (!v.paused ? 10000000 : 0) + (v.currentTime > 0 ? 500000 : 0) + Math.min(area, 4000000);
    if (score > bestScore) {
      bestScore = score;
      best = v;
      bestRect = {
        x: Math.round(r.left || 0),
        y: Math.round(r.top || 0),
        width: Math.max(1, Math.round(w || v.videoWidth || 640)),
        height: Math.max(1, Math.round(h || v.videoHeight || 360)),
      };
    }
  }
  if (!best || !bestRect) {
    return {
      hasVideo: false,
      pageUrl: typeof location !== 'undefined' ? location.href : '',
      pageTitle: (typeof document !== 'undefined' && document.title) || '',
    };
  }

  if (action === 'seek' && typeof targetTime === 'number') {
    var maxDur = Number(best.duration);
    best.currentTime = Number.isFinite(maxDur) && maxDur > 0 ? Math.min(targetTime, maxDur) : targetTime;
  } else if (action === 'set_rate' && typeof targetRate === 'number') {
    best.playbackRate = targetRate;
  } else if (action === 'toggle_play') {
    if (best.paused) {
      try { await best.play(); } catch (_err) { void _err; }
    } else if (typeof best.pause === 'function') {
      best.pause();
    }
  } else if (action === 'play') {
    if (best.paused && typeof best.play === 'function') {
      try { await best.play(); } catch (_err) { void _err; }
    }
  } else if (action === 'pause') {
    if (typeof best.pause === 'function') best.pause();
  }

  function isSubNodeVisible(el) {
    if (!el || el.nodeType !== 1 || el.hidden === true) return false;
    if (typeof el.getAttribute === 'function' && el.getAttribute('aria-hidden') === 'true') return false;
    if (typeof el.checkVisibility === 'function') {
      try { if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false; } catch (_e) {}
    } else if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      var st = window.getComputedStyle(el);
      if (st && (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) <= 0.01)) return false;
    }
    return true;
  }

  var caption = '';
  if (best.textTracks && best.textTracks.length > 0) {
    for (var ti = 0; ti < best.textTracks.length; ti += 1) {
      var tr = best.textTracks[ti];
      if (tr && tr.mode === 'showing' && tr.activeCues && tr.activeCues.length > 0) {
        var cueParts = [];
        for (var ci = 0; ci < tr.activeCues.length; ci += 1) {
          var cue = tr.activeCues[ci];
          if (cue && cue.text) cueParts.push(String(cue.text).replace(/\\s+/g, ' ').trim());
        }
        if (cueParts.length > 0) {
          caption = cueParts.filter(Boolean).join(' ');
          break;
        }
      }
    }
  }
  if (!caption && typeof document.querySelectorAll === 'function') {
    var subSelectors = [
      '.bpx-player-subtitle-panel-text',
      '.ytp-caption-segment',
      '.rc-Phrase.active',
      '.vjs-text-track-display',
      '[class*="subtitle-panel"] span',
    ];
    for (var si = 0; si < subSelectors.length; si += 1) {
      var nodes = document.querySelectorAll(subSelectors[si]);
      var domParts = [];
      for (var ni = 0; ni < nodes.length; ni += 1) {
        if (!isSubNodeVisible(nodes[ni])) continue;
        var nt = (nodes[ni].textContent || '').replace(/\\s+/g, ' ').trim();
        if (nt) domParts.push(nt);
      }
      if (domParts.length > 0) {
        caption = domParts.join(' ');
        break;
      }
    }
  }

  var rawDur = Number(best.duration);
  var duration = Number.isFinite(rawDur) && rawDur >= 0 ? Math.round(rawDur * 100) / 100 : null;
  var currentTime = Math.round(Number(best.currentTime || 0) * 100) / 100;
  return {
    hasVideo: true,
    score: bestScore,
    currentTime: currentTime,
    duration: duration,
    paused: Boolean(best.paused),
    playbackRate: Number(best.playbackRate || 1),
    muted: Boolean(best.muted),
    videoWidth: Number(best.videoWidth || 0),
    videoHeight: Number(best.videoHeight || 0),
    rect: bestRect,
    activeCaptionText: caption.slice(0, 500),
    pageUrl: typeof location !== 'undefined' ? location.href : '',
    pageTitle: (typeof document !== 'undefined' && document.title) || '',
  };
})()`;
}
