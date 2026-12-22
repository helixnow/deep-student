/** Keep the editor-visible label of common Markdown constructs for local search. */
export function noteSearchText(content: string): string {
  return content
    .replace(/^[ \t]{0,3}(?:>[ \t]+)+/gm, '')
    .replace(/^[ \t]*(?:[-*+] |\d+[.)] )(?:\[[ xX]\][ \t]+)?/gm, '')
    .replace(/!?\[([^\[\]\n]*)\]\([^\n)]*\)/g, '$1')
    .replace(/^#{1,6}[ \t]+/gm, '')
    // Strip only a paired, word-bounded emphasis marker. Keep arithmetic
    // and escaped literal stars intact until the projection is complete.
    .replace(/(^|[^\p{L}\p{N}\\*`])\*([^*\\\s](?:[^*\\\n]*[^*\\\s])?)\*(?![\p{L}\p{N}*`])/gu, '$1$2')
    .replace(/(==|\*\*|~~|__|`)([^\n]+?)\1/g, '$2')
    .replace(/\\([=*~])/g, '$1');
}

/**
 * Project both sides together. A paired delimiter can span the hit itself,
 * and a URL-only hit disappears in the rendered note. Protect the matched
 * text so a repeated word cannot steal this occurrence's position.
 */
export function noteSearchContext(before: string, after: string): { before: string; after: string } | null {
  let marker = '\uFFFC';
  while (before.includes(marker) || after.includes(marker)) marker += '\uFFFC';
  const text = noteSearchText(before + marker + after);
  const at = text.indexOf(marker);
  if (at < 0) return null;
  return { before: text.slice(0, at), after: text.slice(at + marker.length) };
}
