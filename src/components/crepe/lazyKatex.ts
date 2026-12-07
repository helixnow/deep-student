/**
 * On-demand KaTeX + mhchem loader for Crepe editor & preview surfaces.
 *
 * Avoids pulling the ~260 KB KaTeX runtime into cold-boot editor/preview chunks
 * when opening or hovering plain-text Markdown notes that contain zero formulas.
 */

export type CrepeKatexModule = typeof import('katex').default;

let loadedKatex: CrepeKatexModule | null = null;
let loadPromise: Promise<CrepeKatexModule> | null = null;

/** Synchronously returns the loaded KaTeX module when ready, or `null` before first demand. */
export function getLoadedCrepeKatex(): CrepeKatexModule | null {
  return loadedKatex;
}

/** Lazily loads `katex` and its `mhchem` (`\ce` / `\pu`) extension once and caches the module. */
export function ensureCrepeKatexLoaded(): Promise<CrepeKatexModule> {
  if (loadedKatex) return Promise.resolve(loadedKatex);
  if (!loadPromise) {
    loadPromise = Promise.all([
      import('katex'),
      import('katex/contrib/mhchem'),
    ])
      .then(([katexMod]) => {
        loadedKatex = katexMod.default;
        return loadedKatex;
      })
      .catch((error) => {
        loadPromise = null;
        throw error;
      });
  }
  return loadPromise;
}

/**
 * Fast conservative detector for inline (`$...$`) or display (`$$...$$`) math syntax
 * outside fenced code blocks, inline code spans, HTML comments, and escaped `\$` / currency.
 */
const MATH_CODE_FENCE_RE = /^(?: {0,3})(?:`{3,}|~{3,})\s*(?:math|latex|tex|katex)\b/im;

export function hasMarkdownMathSyntax(markdown: string): boolean {
  if (!markdown) return false;
  if (MATH_CODE_FENCE_RE.test(markdown)) return true;
  if (!markdown.includes('$')) return false;

  // Strip fenced code blocks and HTML comments before scanning for unescaped math delimiters
  const stripped = markdown
    .replace(/^(?: {0,3})(?:`{3,}|~{3,})[\s\S]*?^(?: {0,3})(?:`{3,}|~{3,})[ \t]*$/gm, '')
    .replace(/<!--[\s\S]*?-->/g, '');

  if (!stripped.includes('$')) return false;

  const n = stripped.length;
  let i = 0;
  while (i < n) {
    const ch = stripped[i];

    if (ch === '\\') {
      i += 2;
      continue;
    }

    // Skip inline code spans (`...` / ``...``)
    if (ch === '`') {
      let openEnd = i;
      while (openEnd < n && stripped[openEnd] === '`') openEnd += 1;
      const tickLen = openEnd - i;
      let j = openEnd;
      let closedAt = -1;
      while (j < n && stripped[j] !== '\n') {
        if (stripped[j] === '`') {
          let runEnd = j;
          while (runEnd < n && stripped[runEnd] === '`') runEnd += 1;
          if (runEnd - j === tickLen) {
            closedAt = runEnd;
            break;
          }
          j = runEnd;
          continue;
        }
        j += 1;
      }
      i = closedAt !== -1 ? closedAt : openEnd;
      continue;
    }

    if (ch === '$') {
      // Display or inline $$...$$
      if (stripped[i + 1] === '$') {
        const closeDouble = stripped.indexOf('$$', i + 2);
        if (closeDouble > i + 2) return true;
        i += 2;
        continue;
      }

      // Pandoc / Obsidian single-dollar inline math: non-space after opening $, non-space before closing $, non-digit/$ after closing $
      const nextChar = stripped[i + 1];
      if (nextChar && !/\s/.test(nextChar)) {
        let j = i + 1;
        while (j < n && stripped[j] !== '\n') {
          if (stripped[j] === '\\' && j + 1 < n) {
            j += 2;
            continue;
          }
          if (stripped[j] === '$') {
            const prevChar = stripped[j - 1];
            const afterChar = stripped[j + 1] ?? '';
            if (j > i + 1 && prevChar && !/\s/.test(prevChar) && !/[$\d]/.test(afterChar)) {
              return true;
            }
            break;
          }
          j += 1;
        }
      }
    }

    i += 1;
  }

  return false;
}
