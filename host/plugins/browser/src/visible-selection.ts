/**
 * Evaluated only following an explicit user request, in an isolated world on
 * the active top-level frame. Never inspect controls, child frames, clipboard,
 * form values, or markup. Context is bounded to the same visible block.
 */
export const READ_VISIBLE_SELECTION = String.raw`(() => {
  if (location.protocol !== 'https:' && location.protocol !== 'http:') return null;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount !== 1) return null;
  const r = sel.getRangeAt(0);
  const blocked = 'textarea,input,select,option,[contenteditable],[role=textbox],[aria-hidden=true],[hidden],script,style,template';
  const element = n => n.nodeType === 1 ? n : n.parentElement;
  const container = element(r.commonAncestorContainer);
  const visible = el => el && !el.closest(blocked) && !el.isContentEditable &&
    el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true});
  if (!visible(container) || !visible(element(r.startContainer)) || !visible(element(r.endContainer)) ||
      document.activeElement?.closest(blocked)) return null;
  const rect = r.getBoundingClientRect();
  if (!rect.width || !rect.height || rect.right <= 0 || rect.bottom <= 0 ||
      rect.left >= innerWidth || rect.top >= innerHeight) return null;
  const clean = s => s.replace(/\s+/g,' ').trim();
  const preformatted = !!container.closest('pre');
  const text = preformatted ? sel.toString() : clean(sel.toString());
  if (!text.trim() || text.length > 8000) return null;
  const block = container.closest('p,li,td,blockquote,pre,div,section,article,main') || container;
  const walk = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  let prefix = '', suffix = '', count = 0, found = false;
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    if (++count > 4096) return null;
    if (r.intersectsNode(n)) {
      if (n.nodeValue.trim() && !visible(n.parentElement)) return null;
      if (n === r.startContainer) prefix = (prefix + n.nodeValue.slice(0,r.startOffset)).slice(-64);
      if (n === r.endContainer) suffix = n.nodeValue.slice(r.endOffset,r.endOffset+64);
      found = true;
    } else if (visible(n.parentElement)) {
      if (!found) prefix = (prefix + n.nodeValue).slice(-64);
      else if (suffix.length < 64) suffix += n.nodeValue.slice(0,64);
      else break;
    }
  }
  if (!found) return null;
  // Count possible matches locally. Retain only a rolling search window.
  // A missing match, duplicate or exhausted budget means no exact link.
  function uniquePassage(left, quote, right) {
    const key = value => value.replace(/\s+/g,'').toLowerCase();
    const needle = key(left).slice(-12) + key(quote) + key(right).slice(0,12);
    if (!needle || needle.length > 512 || !document.body) return false;
    const nodes = document.createTreeWalker(document.body, 4);
    let tail = '', hits = 0, budget = 300000, remaining = 16000;
    for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
      if (--remaining < 0) return false;
      if (!visible(node.parentElement)) continue;
      budget -= node.length;
      if (budget < 0) return false;
      const windowText = tail + key(node.nodeValue);
      const i = windowText.indexOf(needle);
      if (i >= 0 && (++hits > 1 || windowText.indexOf(needle, i + 1) >= 0)) return false;
      tail = windowText.slice(Math.max(0,windowText.length - needle.length + 1));
    }
    return hits === 1;
  }
  const math = container.closest('math');
  const mathText = math && clean(math.textContent || '');
  const formula = mathText && mathText.length <= 1000 && clean(r.toString()) === mathText ? mathText : '';
  return {
    documentToken:String(performance.timeOrigin), preformatted,
    pageOnly:!!math || !uniquePassage(prefix, text, suffix),
    kind:'selection', url:location.href, title:document.title.slice(0,300), text,
    prefix:clean(prefix).slice(-32), suffix:clean(suffix).slice(0,32), formula:formula || ''
  };
})()`;
