import { fnv1a64Hex, serializeSemanticAnchor, type CustomSemanticAnchor } from '@/ui-kernel/contracts/interop';

const MAX_LOCATOR = 512;
const TEXT = ':~:text=';
const clean = (text: string) => text.replace(/\s+/g, ' ').trim();
const encode = (text: string) => encodeURIComponent(text).replace(/-/g, '%2D').replace(/\(/g, '%28').replace(/\)/g, '%29');

export function sourcePage(raw: string): string {
  try {
    if (!/^https?:\/\//i.test(raw) || /[\r\n\t]/.test(raw)) return '';
    const url = new URL(raw);
    if (url.username || url.password) return '';
    url.hash = url.hash.split(':~:')[0] ?? '';
    return url.href.replace(/#$/, '').replace(/\(/g, '%28').replace(/\)/g, '%29');
  } catch {
    return '';
  }
}

export interface ExcerptContext {
  pageOnly?: boolean;
  highlightUrl?: string;
  prefix?: string;
  suffix?: string;
  selectionText?: string;
}

/** Never follow a URL supplied by the page. Accept only a single matching text
 * directive on the same path, query and fragment, and rebuild its encoding. */
function trustedContext(base: string, text: string, link: string) {
  const [before, spec, ...extra] = link.split(TEXT);
  if (!spec || extra.length || !before?.includes('#') || sourcePage(before) !== base || /[&#]/.test(spec)) return null;
  const parts = spec.split(',');
  const prefix = parts[0]?.endsWith('-') ? decodeURIComponent(parts.shift()!.slice(0, -1)) : '';
  const suffix = parts.at(-1)?.startsWith('-') ? decodeURIComponent(parts.pop()!.slice(1)) : '';
  if (parts.length !== 1 || decodeURIComponent(parts[0]!) !== text) return null;
  if (prefix.length > 64 || suffix.length > 64) return null;
  return { prefix, suffix };
}

export function buildTextFragmentHighlightUrl(rawUrl: string, quoteText?: string | null, context?: ExcerptContext): string {
  const base = sourcePage(rawUrl);
  const selected = clean(context?.selectionText ?? '');
  const text = selected || clean((quoteText ?? '').replace(/\$\$[\s\S]*?\$\$|\$[^$\n]+\$|```[\s\S]*?```/g, ' '));
  if (context?.pageOnly || !base || !text || text.length > 8000) return base;
  // Rendered math glyphs do not map to the source LaTeX. Keep the source in
  // the note and provide an honest page-only link.
  if (selected && /^\$[\s\S]+\$$/.test(quoteText?.trim() ?? '') && !selected.startsWith('$')) return base;
  try {
    const ctx = context?.highlightUrl ? trustedContext(base, text, context.highlightUrl) : context;
    if (context?.highlightUrl && !ctx) return base;
    const prefix = clean(ctx?.prefix ?? '');
    const suffix = clean(ctx?.suffix ?? '');
    const directive = [prefix ? encode(prefix) + '-' : '', encode(text), suffix ? '-' + encode(suffix) : '']
      .filter(Boolean).join(',');
    const target = base + (base.includes('#') ? '' : '#') + TEXT + directive;
    // Never strip disambiguating context to fit. A plain link is safer than
    // silently highlighting the first copy of a repeated sentence.
    return target.length <= MAX_LOCATOR ? target : base;
  } catch {
    return base;
  }
}

export function buildBrowserWebpageAnchor(params: ExcerptContext & {
  pageUrl: string;
  pageTitle?: string;
  quoteText?: string | null;
}): { anchor: CustomSemanticAnchor | null; anchorUri: string; highlightUrl: string } {
  const base = sourcePage(params.pageUrl.trim());
  const highlightUrl = buildTextFragmentHighlightUrl(base, params.quoteText, params);
  const plain = { anchor: null, anchorUri: '', highlightUrl: base };
  if (!base || base.length > MAX_LOCATOR) return plain;
  const quote = Array.from(params.selectionText || params.quoteText || '').slice(0, 100).join('');
  const label = Array.from(clean(params.pageTitle ?? '')).slice(0, 80).join('');
  const anchor: CustomSemanticAnchor = {
    kind: 'custom',
    namespace: 'browser',
    resourceId: 'web_' + fnv1a64Hex(base.split('#')[0] || base),
    locator: highlightUrl,
    ...(label ? { label } : {}),
    params: { mode: 'webpage', ...(quote ? { quote } : {}) },
  };
  try {
    return { anchor, anchorUri: serializeSemanticAnchor(anchor), highlightUrl };
  } catch {
    // A valid locator can still exceed the full URI's UTF-8 budget.
    try {
      const minimal = { ...anchor, params: { mode: 'webpage' } };
      return { anchor: minimal, anchorUri: serializeSemanticAnchor(minimal), highlightUrl };
    } catch {
      return plain;
    }
  }
}

export function excerptHint(link: string): string {
  const spec = link.split(TEXT)[1];
  try {
    return spec ? spec.split(',').map(s => decodeURIComponent(s.replace(/^-|-$/g, ''))).join('') : '';
  } catch {
    return '';
  }
}
