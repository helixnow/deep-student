const SOUND_MARKER_RE = /\[sound:[^\]]*\]/gi;

export function extractAccessibleCardText(html: string, fallback = ''): string {
  const cleanText = (input: string): string =>
    input
      .replace(SOUND_MARKER_RE, '')
      .replace(/[ \t\r]+/g, ' ')
      .replace(/\n[ \t]+/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

  if (html && typeof DOMParser !== 'undefined') {
    try {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      doc
        .querySelectorAll(
          'style, script, noscript, template, audio, video, .anki-sound-player, .anki-sound, .anki-sound-btn, .anki-sound-play, [aria-hidden="true"], [hidden], .sr-only',
        )
        .forEach((node) => node.remove());
      // 玻璃和涂黑模板用隐藏节点保存所有空的答案，不能把原文读给正在答题的人。
      doc.querySelectorAll<HTMLElement>('[style*="display" i]').forEach((node) => {
        if (node.style.display === 'none') node.remove();
      });
      // DOMParser 不应用模板样式。折叠答案不能由读屏提前报出，KaTeX 的 annotation 是重复的 TeX 源码。
      doc.querySelectorAll([
        '.katex annotation',
        '.fn-toggle:not(:checked) ~ .fn-area .fn-note',
        '.sem-toggle:not(:checked) ~ .sem-steps',
        '.mono-toggle:not(:checked) ~ .mono-a',
        '.mg-toggle:not(:checked) ~ * .mg-def',
        '.mg-toggle:not(:checked) ~ * .mg-note',
        '.polar-toggle:not(:checked) ~ .polar-inner .polar-back',
        '.lex-toggle:not(:checked) ~ .lex-back-content',
        '.swiss-toggle:not(:checked) ~ .swiss-shell .swiss-back-face',
        '.arch-toggle:not(:checked) ~ .arch-content',
        '.nom-toggle:not(:checked) ~ .nom-def',
      ].join(',')).forEach((node) => node.remove());
      // A closed details element exposes only its first direct summary, even
      // when the hidden answer is a bare text node or contains more details.
      doc.querySelectorAll('details:not([open])').forEach(details => {
        const summary = details.querySelector(':scope > summary');
        if (summary) details.replaceChildren(summary);
        else details.remove();
      });
      doc.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
      doc.querySelectorAll('p, div, li, tr, h1, h2, h3, h4, h5, h6, hr, blockquote, summary, details').forEach((block) => {
        block.append('\n');
      });
      // 只有隐藏内容时也不能再从未过滤的 HTML 中回退取值。
      return cleanText(doc.body?.textContent ?? '');
    } catch {
      // fall through to regex fallback
    }
  }

  const stripFallback = (input: string): string =>
    cleanText(
      input
        .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(?:p|div|li|tr|h[1-6]|blockquote)>/gi, '\n')
        .replace(/<\/?[a-z][^>]*>/gi, ' '),
    );

  return stripFallback(html) || stripFallback(fallback);
}
