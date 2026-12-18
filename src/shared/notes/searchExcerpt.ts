// The index returns up to 160 characters around a hit. Keep the match near
// the leading edge even in a single-line preview.
export function searchExcerpt(value: unknown, query: string, context = 16) {
  if (typeof value !== 'string' || !query.trim()) return null;
  const needle = query.trim().replace(/\s+/g, ' ');
  const raw = value.replace(/<\/?b>/gi, '').replace(/\s+/g, ' ').trim();
  // Hide paired Markdown/highlight delimiters only if the literal query survives.
  const clean = raw.replace(/\\?(==|\*\*|~~)(.+?)\\?\1/g, '$2');
  const text = clean.toLowerCase().includes(needle.toLowerCase()) ? clean : raw;
  if (!text) return null;
  const hit = new RegExp(needle.replace(/[.*+?^{}$()|[\]\\]/g, '\\$&'), 'iu').exec(text);
  if (!hit) return null;
  const prefix = Array.from(text.slice(0, hit.index));
  return {
    before: (prefix.length > context ? '…' : '') + prefix.slice(Math.max(0, prefix.length - context)).join(''),
    match: hit[0],
    after: text.slice(hit.index + hit[0].length),
  };
}
