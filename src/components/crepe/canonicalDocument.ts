import { paragraphSchema } from '@milkdown/kit/preset/commonmark';
import type { Ctx, MilkdownPlugin } from '@milkdown/kit/ctx';
import { createTimer } from '@milkdown/kit/ctx';
import { ParserReady, parserCtx, editorStateTimerCtx, editorViewCtx, schemaCtx } from '@milkdown/kit/core';
import { imageBlockSchema } from '@milkdown/kit/component/image-block';
import { preprocessMarkdownForCrepe, type CrepeMarkdownPreprocessOptions } from './crepeMarkdownSanitizer';
import { normalizeOfficialDiffDoc } from './officialDiffAdapter';

const PURE_RATIO_ALT_RE = /^\d+\.\d{2}$/;
const ALT_WITH_RATIO_SUFFIX_RE = /^([\s\S]+)\|(\d+\.\d{2})$/;
const MIN_IMAGE_BLOCK_RATIO = 0.05;
const MAX_IMAGE_BLOCK_RATIO = 1;

export interface ParsedImageBlockAlt {
  alt: string;
  ratio: number;
}

function isValidImageBlockRatio(numeric: number): boolean {
  return Number.isFinite(numeric) && numeric >= MIN_IMAGE_BLOCK_RATIO && numeric <= MAX_IMAGE_BLOCK_RATIO;
}

function isAmbiguousSemanticImageAlt(alt: string): boolean {
  if (!alt) return false;
  if (PURE_RATIO_ALT_RE.test(alt) && isValidImageBlockRatio(Number(alt))) {
    return true;
  }
  const suffixed = ALT_WITH_RATIO_SUFFIX_RE.exec(alt);
  return Boolean(suffixed && isValidImageBlockRatio(Number(suffixed[2])));
}

/**
 * Parse Markdown image `alt` for `image-block` without discarding semantic alt text:
 * - Pure legacy Crepe ratio within `[0.05, 1]` (`"1.00"`, `"0.75"`): `{ alt: '', ratio: Number(raw) }`
 * - Semantic alt + resized suffix within `[0.05, 1]` (`"架构图|0.75"`): `{ alt: '架构图', ratio: 0.75 }`
 * - Out-of-range numeric text (`"2026.05"`, `"0.00"`): preserved as semantic alt `{ alt: text, ratio: 1 }`
 * - Semantic alt (`"架构图"`): `{ alt: '架构图', ratio: 1 }`
 */
export function parseImageBlockAlt(rawAlt: unknown): ParsedImageBlockAlt {
  const text = typeof rawAlt === 'string' ? rawAlt : '';
  if (!text) return { alt: '', ratio: 1 };

  if (PURE_RATIO_ALT_RE.test(text)) {
    const numeric = Number(text);
    if (isValidImageBlockRatio(numeric)) {
      return { alt: '', ratio: numeric };
    }
  }

  const suffixed = ALT_WITH_RATIO_SUFFIX_RE.exec(text);
  if (suffixed) {
    const numeric = Number(suffixed[2]);
    if (isValidImageBlockRatio(numeric)) {
      return { alt: suffixed[1], ratio: numeric };
    }
  }

  return { alt: text, ratio: 1 };
}

/**
 * Serialize `image-block` `alt` + `ratio` losslessly:
 * - Non-empty semantic `alt` with default `ratio === 1`: `"架构图"` (or `"0.75|1.00"` / `"P(A|0.50)|1.00"` when `alt` itself looks like a ratio)
 * - Non-empty semantic `alt` with custom `ratio !== 1`: `"架构图|0.75"`
 * - Empty `alt`: `"1.00"` / `"0.75"` (preserves Crepe's legacy numeric slot)
 */
export function formatImageBlockAlt(alt: unknown, ratio: unknown): string {
  const cleanAlt = typeof alt === 'string' ? alt : '';
  const rawRatio = typeof ratio === 'number' && Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
  const clampedRatio = Math.min(MAX_IMAGE_BLOCK_RATIO, Math.max(MIN_IMAGE_BLOCK_RATIO, rawRatio));
  const ratioText = Number.parseFloat(String(clampedRatio)).toFixed(2);
  if (!cleanAlt) return ratioText;
  if (ratioText !== '1.00' || isAmbiguousSemanticImageAlt(cleanAlt)) {
    return `${cleanAlt}|${ratioText}`;
  }
  return cleanAlt;
}

export function resolveCrepePreprocessOptionsFromCtx(ctx: Ctx): CrepeMarkdownPreprocessOptions {
  let enableMathTransforms = true;
  if (typeof ctx.isInjected === 'function' && ctx.isInjected(schemaCtx)) {
    try {
      const schema = ctx.get(schemaCtx);
      enableMathTransforms = Boolean(schema?.nodes?.math_inline);
    } catch {
      enableMathTransforms = true;
    }
  }
  const flaggedCtx = ctx as Ctx & { __dsProtectTableMathPipes?: boolean };
  const protectTableMathPipes = flaggedCtx.__dsProtectTableMathPipes ?? true;
  return { enableMathTransforms, protectTableMathPipes };
}

export function patchImageBlockSchemaForLosslessAlt(ctx: Parameters<MilkdownPlugin>[0]): void {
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
  // Crepe 7.26 writes a <br /> for every empty paragraph. The unlabelled
  // final typing slot belongs to the editor, not to the saved Markdown.
  // Keep interior blank lines, list items and identified blocks intact.
  if (ctx.isInjected(paragraphSchema.key)) {
    ctx.update(paragraphSchema.key, previous => inner => {
      const base = previous(inner);
      return {
        ...base,
        toMarkdown: {
          ...base.toMarkdown,
          runner(state, node) {
            if (!node.content.size && !node.attrs.dsBlockId && inner.isInjected(editorViewCtx)
                && inner.get(editorViewCtx)?.state?.doc.lastChild === node) {
              state.openNode('paragraph');
              state.closeNode();
              return;
            }
            base.toMarkdown.runner(state, node);
          },
        },
      };
    });
  }
  const ready = createTimer('CrepeCanonicalDocument');
  ctx.record(ready).update(editorStateTimerCtx, timers => [...timers, ready]);
  return async () => {
    await ctx.wait(ParserReady);
    const raw = ctx.get(parserCtx);
    const wrappedParser = ((markdown: string) => {
      const preprocessOptions = resolveCrepePreprocessOptionsFromCtx(ctx);
      const doc = raw(preprocessMarkdownForCrepe(markdown, preprocessOptions));
      return doc ? normalizeOfficialDiffDoc(doc) : doc;
    }) as typeof raw & { __dsCanonicalPreprocessed?: boolean };
    wrappedParser.__dsCanonicalPreprocessed = true;
    ctx.set(parserCtx, wrappedParser);
    ctx.done(ready);
    return () => { ctx.clearTimer(ready); };
  };
};
