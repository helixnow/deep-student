import type { MilkdownPlugin } from '@milkdown/kit/ctx';
import { createTimer } from '@milkdown/kit/ctx';
import { ParserReady, parserCtx, editorStateTimerCtx } from '@milkdown/kit/core';
import { imageBlockSchema } from '@milkdown/kit/component/image-block';
import { escapeCurrencyDollarsForMath } from './crepeMarkdownSanitizer';
import { normalizeOfficialDiffDoc } from './officialDiffAdapter';

const PURE_RATIO_ALT_RE = /^\d+\.\d{2}$/;
const ALT_WITH_RATIO_SUFFIX_RE = /^([\s\S]+)\|(\d+\.\d{2})$/;

export interface ParsedImageBlockAlt {
  alt: string;
  ratio: number;
}

/**
 * Parse Markdown image `alt` for `image-block` without discarding semantic alt text:
 * - Pure legacy Crepe ratio (`"1.00"`, `"0.75"`): `{ alt: '', ratio: Number(raw) }`
 * - Semantic alt + resized suffix (`"架构图|0.75"`): `{ alt: '架构图', ratio: 0.75 }`
 * - Semantic alt (`"架构图"`): `{ alt: '架构图', ratio: 1 }`
 */
export function parseImageBlockAlt(rawAlt: unknown): ParsedImageBlockAlt {
  const text = typeof rawAlt === 'string' ? rawAlt : '';
  if (!text) return { alt: '', ratio: 1 };

  if (PURE_RATIO_ALT_RE.test(text)) {
    const numeric = Number(text);
    if (Number.isFinite(numeric) && numeric > 0) {
      return { alt: '', ratio: numeric };
    }
  }

  const suffixed = ALT_WITH_RATIO_SUFFIX_RE.exec(text);
  if (suffixed) {
    const numeric = Number(suffixed[2]);
    if (Number.isFinite(numeric) && numeric > 0) {
      return { alt: suffixed[1], ratio: numeric };
    }
  }

  return { alt: text, ratio: 1 };
}

/**
 * Serialize `image-block` `alt` + `ratio` losslessly:
 * - Non-empty semantic `alt` with default `ratio === 1`: `"架构图"`
 * - Non-empty semantic `alt` with custom `ratio !== 1`: `"架构图|0.75"`
 * - Empty `alt`: `"1.00"` / `"0.75"` (preserves Crepe's legacy numeric slot)
 */
export function formatImageBlockAlt(alt: unknown, ratio: unknown): string {
  const cleanAlt = typeof alt === 'string' ? alt : '';
  const numericRatio = typeof ratio === 'number' && Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
  const ratioText = Number.parseFloat(String(numericRatio)).toFixed(2);
  if (!cleanAlt) return ratioText;
  return ratioText === '1.00' ? cleanAlt : `${cleanAlt}|${ratioText}`;
}

function patchImageBlockSchemaForLosslessAlt(ctx: Parameters<MilkdownPlugin>[0]): void {
  if (typeof ctx.isInjected === 'function' && !ctx.isInjected(imageBlockSchema.key)) return;
  try {
    ctx.update(imageBlockSchema.key, (prev) => (innerCtx) => {
      const base = prev(innerCtx);
      return {
        ...base,
        attrs: {
          ...base.attrs,
          alt: { default: '', validate: 'string' },
        },
        parseDOM: base.parseDOM?.map((rule) =>
          'tag' in rule
            ? {
                ...rule,
                getAttrs: (dom) => {
                  const baseAttrs = rule.getAttrs ? rule.getAttrs(dom) : (rule.attrs ?? {});
                  if (baseAttrs === false) return false;
                  const domAlt = typeof dom === 'string' ? '' : dom.getAttribute('alt') || '';
                  return { ...baseAttrs, alt: domAlt };
                },
              }
            : rule,
        ),
        parseMarkdown: {
          ...base.parseMarkdown,
          runner: (state, node, type) => {
            const rawNode = node as { url?: string; title?: string | null; alt?: string | null };
            const parsed = parseImageBlockAlt(rawNode.alt);
            state.addNode(type, {
              src: rawNode.url ?? '',
              caption: rawNode.title ?? '',
              alt: parsed.alt,
              ratio: parsed.ratio,
            });
          },
        },
        toMarkdown: {
          ...base.toMarkdown,
          runner: (state, node) => {
            state.openNode('paragraph');
            state.addNode('image', undefined, undefined, {
              title: node.attrs.caption ? String(node.attrs.caption) : undefined,
              url: String(node.attrs.src ?? ''),
              alt: formatImageBlockAlt(node.attrs.alt, node.attrs.ratio),
            });
            state.closeNode();
          },
        },
      };
    });
  } catch {
    // ImageBlock feature is disabled in minimal headless fixtures; leave schema untouched.
  }
}

/** Run after the raw Markdown parser, before initial state AND later replaceAll.
 * The same helper is used by full-document preflight and the review projection. */
export const canonicalDocumentPlugin: MilkdownPlugin = ctx => {
  patchImageBlockSchemaForLosslessAlt(ctx);
  const ready = createTimer('CrepeCanonicalDocument');
  ctx.record(ready).update(editorStateTimerCtx, timers => [...timers, ready]);
  return async () => {
    await ctx.wait(ParserReady);
    const raw = ctx.get(parserCtx);
    ctx.set(parserCtx, markdown => {
      const doc = raw(escapeCurrencyDollarsForMath(markdown));
      return doc ? normalizeOfficialDiffDoc(doc) : doc;
    });
    ctx.done(ready);
    return () => { ctx.clearTimer(ready); };
  };
};
