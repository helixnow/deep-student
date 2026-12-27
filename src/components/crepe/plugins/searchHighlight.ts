/**
 * 笔记编辑器查找高亮插件
 *
 * 通过 ProseMirror Decoration 高亮所有匹配项，当前匹配项使用强调色。
 * FindReplacePanel 通过 setSearchHighlight 更新本地视图，不触发编辑事务。
 *
 * 文档变更通知面板重新搜索；用户正则只在可终止 Worker 中执行。
 */

import { Plugin, PluginKey, type Transaction, type EditorState } from '@milkdown/prose/state';
import { Decoration, DecorationSet, type EditorView } from '@milkdown/prose/view';
import { Fragment, type Node as ProseNode } from '@milkdown/prose/model';
import { $prose } from '@milkdown/kit/utils';
import { notifyCrepeSearchDocumentChanged } from '@/events/crepe';

export interface SearchMatch {
  from: number;
  to: number;
  /** 正则模式下的捕获信息（[0] 为整体匹配），供 $1..$9 / $& 替换展开 */
  captures?: string[];
}

export interface SearchOptions {
  caseSensitive?: boolean;
  wholeWord?: boolean;
  /** 将 query 视为 JS 正则（语法错误时视为无匹配） */
  useRegex?: boolean;
}

export interface SearchHighlightState {
  query: string;
  activeIndex: number;
  caseSensitive: boolean;
  wholeWord: boolean;
  useRegex: boolean;
  matches: SearchMatch[];
  decorations: DecorationSet;
}

export interface SearchHighlightMeta {
  /** Results computed off-thread for this exact document. */
  matches?: SearchMatch[];
  query?: string;
  activeIndex?: number;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  useRegex?: boolean;
}

export const searchHighlightKey = new PluginKey<SearchHighlightState>('notesSearchHighlight');

function isWordChar(ch: string | undefined): boolean {
  if (!ch) return false;
  // CJK 不按「单词字符」处理（无空格分词）；其余字母数字视为词内字符
  return /[\p{L}\p{N}_]/u.test(ch) && !isCjkChar(ch);
}

function isCjkChar(ch: string | undefined): boolean {
  if (!ch) return false;
  return /[\u{3000}-\u{303F}\u{3040}-\u{30FF}\u{3400}-\u{9FFF}\u{F900}-\u{FAFF}\u{FF00}-\u{FFEF}]/u.test(ch);
}

function queryHasCjk(query: string): boolean {
  for (const ch of query) {
    if (isCjkChar(ch)) return true;
  }
  return false;
}

function codePointBefore(text: string, index: number): string | undefined {
  if (index <= 0) return undefined;
  const trailingUnit = text.charCodeAt(index - 1);
  if (trailingUnit >= 0xDC00 && trailingUnit <= 0xDFFF && index > 1) {
    const leadingUnit = text.charCodeAt(index - 2);
    if (leadingUnit >= 0xD800 && leadingUnit <= 0xDBFF) {
      return text.slice(index - 2, index);
    }
  }
  return text[index - 1];
}

function codePointAt(text: string, index: number): string | undefined {
  if (index >= text.length) return undefined;
  const value = text.codePointAt(index);
  return value === undefined ? undefined : String.fromCodePoint(value);
}

function advanceCodePoint(text: string, index: number): number {
  // At EOF still advance past the end so the next RegExp.exec terminates.
  return index + ((text.codePointAt(index) ?? 0) > 0xFFFF ? 2 : 1);
}

function isWholeWordMatch(text: string, start: number, end: number): boolean {
  const before = codePointBefore(text, start);
  const after = codePointAt(text, end);
  return !isWordChar(before) && !isWordChar(after);
}

interface FoldedText {
  text: string;
  rawStartByUnit?: number[];
  rawEndByUnit?: number[];
}

interface TextblockProjection {
  text: string;
  docStartByUnit: number[];
  docEndByUnit: number[];
  barrierPrefix: number[];
}

const INLINE_BARRIER = '\uFFFC';
export const SEARCH_DOC_CHANGE_DEBOUNCE_MS = 120;

function extractSearchableAtomText(child: ProseNode): string | null {
  const typeName = child.type.name;
  if (typeName === 'wikilink') {
    const label = typeof child.attrs?.label === 'string' ? child.attrs.label : '';
    const target = typeof child.attrs?.target === 'string' ? child.attrs.target : '';
    const display = label || target;
    return display.length > 0 ? display : null;
  }
  if (typeName === 'mention') {
    const raw =
      child.attrs?.label ??
      child.attrs?.title ??
      child.attrs?.name ??
      child.attrs?.target ??
      child.attrs?.id ??
      '';
    const display = typeof raw === 'string' ? raw : String(raw ?? '');
    return display.length > 0 ? display : null;
  }
  return null;
}

/**
 * A partial label is searchable but its PM range covers the entire link.
 * Replacing it would also delete the destination and every unmatched character.
 */
export function isCompleteSearchMatch(doc: ProseNode, match: SearchMatch, query: string): boolean {
  const node = doc.nodeAt(match.from);
  if (!node || node.isText) return true;
  const display = extractSearchableAtomText(node);
  const matched = match.captures?.[0] ?? query;
  return display !== null && display.toLowerCase() === matched.toLowerCase();
}

/**
 * 编译用户输入的正则查询。优先带 `u` flag（正确处理码点），
 * 部分传统写法（如 `[\w-]` 之外的裸转义）在 `u` 下非法时退回非 unicode 模式；
 * 两者都失败返回 null（面板据此显示"无效正则"态）。
 */
export function compileSearchRegex(query: string, caseSensitive: boolean): RegExp | null {
  if (!query) return null;
  const baseFlags = caseSensitive ? 'g' : 'gi';
  try {
    return new RegExp(query, `${baseFlags}u`);
  } catch {
    try {
      return new RegExp(query, baseFlags);
    } catch {
      return null;
    }
  }
}

/** Lowercase text while retaining a map back to the original UTF-16 offsets. */
function foldTextWithOffsets(raw: string): FoldedText {
  const text = raw.toLowerCase();
  if (text.length === raw.length) {
    return { text };
  }

  const rawStartByUnit: number[] = [];
  const rawEndByUnit: number[] = [];

  for (let rawStart = 0; rawStart < raw.length;) {
    const codePoint = raw.codePointAt(rawStart);
    if (codePoint === undefined) break;
    const originalUnit = String.fromCodePoint(codePoint);
    const rawEnd = rawStart + originalUnit.length;
    const foldedUnit = originalUnit.toLowerCase();
    for (let i = 0; i < foldedUnit.length; i++) {
      rawStartByUnit.push(rawStart);
      rawEndByUnit.push(rawEnd);
    }
    rawStart = rawEnd;
  }

  return { text, rawStartByUnit, rawEndByUnit };
}

/**
 * Flatten one textblock so adjacent text nodes separated only by marks remain
 * searchable as a single string. Searchable inline atoms (`wikilink`, `mention`)
 * project their visible label/target back to `[nodePos, nodePos + nodeSize]`;
 * non-text inline atoms (`hard_break`, `image`, etc.) remain explicit barriers.
 */
function projectTextblock(node: ProseNode, blockPos: number): TextblockProjection {
  let text = '';
  const docStartByUnit: number[] = [];
  const docEndByUnit: number[] = [];
  const barriers: number[] = [];
  const addBarrier = () => {
    text += INLINE_BARRIER;
    docStartByUnit.push(-1);
    docEndByUnit.push(-1);
    barriers.push(1);
  };

  node.forEach((child, childOffset) => {
    const nodePos = blockPos + 1 + childOffset;
    if (child.isText && child.text) {
      text += child.text;
      for (let i = 0; i < child.text.length; i += 1) {
        docStartByUnit.push(nodePos + i);
        docEndByUnit.push(nodePos + i + 1);
        barriers.push(0);
      }
      return;
    }

    const atomText = extractSearchableAtomText(child);
    if (atomText !== null) {
      // The label itself is searchable, but a match must never cross an atom.
      if (childOffset > 0) addBarrier();
      const nodeEnd = nodePos + child.nodeSize;
      text += atomText;
      for (let i = 0; i < atomText.length; i += 1) {
        docStartByUnit.push(nodePos);
        docEndByUnit.push(nodeEnd);
        barriers.push(0);
      }
      if (childOffset + child.nodeSize === node.content.size) return;
    }
    addBarrier();
  });

  const barrierPrefix = new Array<number>(barriers.length + 1).fill(0);
  for (let i = 0; i < barriers.length; i += 1) {
    barrierPrefix[i + 1] = barrierPrefix[i] + barriers[i];
  }

  return { text, docStartByUnit, docEndByUnit, barrierPrefix };
}

function collectMatchesInTextblock(
  projection: TextblockProjection,
  query: string,
  caseSensitive: boolean,
  wholeWord: boolean,
): SearchMatch[] {
  const raw = projection.text;
  const folded = caseSensitive ? null : foldTextWithOffsets(raw);
  const text = folded?.text ?? raw;
  const q = caseSensitive ? query : query.toLowerCase();
  const matches: SearchMatch[] = [];
  let previousRawTo = -1;
  let previousDocTo = -1;
  let idx = text.indexOf(q);

  while (idx !== -1) {
    const end = idx + q.length;
    const rawStart = folded?.rawStartByUnit?.[idx] ?? idx;
    const rawEnd = folded?.rawEndByUnit?.[end - 1] ?? end;
    const crossesBarrier =
      projection.barrierPrefix[rawEnd] !== projection.barrierPrefix[rawStart];
    const accepted =
      rawStart >= previousRawTo &&
      !crossesBarrier &&
      (!wholeWord || isWholeWordMatch(raw, rawStart, rawEnd));

    if (accepted) {
      const from = projection.docStartByUnit[rawStart];
      const to = projection.docEndByUnit[rawEnd - 1];
      if (from >= 0 && to > from && from >= previousDocTo) {
        matches.push({ from, to });
        previousRawTo = rawEnd;
        previousDocTo = to;
      }
    }

    // Search/replace semantics use non-overlapping matches. Advancing one
    // character after an accepted match makes replace-all ranges overlap
    // (for example, "aaaa" / "aa") and corrupts the transaction.
    idx = text.indexOf(q, idx + (accepted ? q.length : 1));
  }

  return matches;
}

/** 正则模式：在单个 textblock 投影上收集非重叠匹配（拒绝跨 inline barrier / 零宽匹配） */
function collectRegexMatchesInTextblock(
  projection: TextblockProjection,
  regex: RegExp,
  wholeWord: boolean,
): SearchMatch[] {
  const raw = projection.text;
  const matches: SearchMatch[] = [];
  let previousDocTo = -1;
  regex.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(raw)) !== null) {
    const rawStart = m.index;
    const rawEnd = rawStart + m[0].length;
    if (m[0].length === 0) {
      // Unicode 正则从代理对中间执行会回退到码点开头，必须越过整个码点。
      regex.lastIndex = advanceCodePoint(raw, rawStart);
      continue;
    }
    const crossesBarrier =
      projection.barrierPrefix[rawEnd] !== projection.barrierPrefix[rawStart];
    let accepted = false;
    if (!crossesBarrier && (!wholeWord || isWholeWordMatch(raw, rawStart, rawEnd))) {
      const from = projection.docStartByUnit[rawStart];
      const to = projection.docEndByUnit[rawEnd - 1];
      if (from >= 0 && to > from) {
        if (from >= previousDocTo) {
          matches.push({ from, to, captures: Array.from(m) });
          previousDocTo = to;
        }
        accepted = true;
      }
    }
    if (!accepted) {
      // 被拒的匹配从下一字符重试，避免跳过其内部起始的合法匹配
      regex.lastIndex = advanceCodePoint(raw, rawStart);
    }
  }
  return matches;
}

/** 按选项收集文档中所有匹配区间 */
export function collectSearchMatches(
  doc: ProseNode,
  query: string,
  options: SearchOptions = {},
): SearchMatch[] {
  if (!query) return [];
  const caseSensitive = options.caseSensitive ?? false;
  // CJK 无空格分词：整词边界对汉字几乎总是误伤，含 CJK 时退回子串匹配
  const wholeWord = (options.wholeWord ?? false) && !queryHasCjk(query);
  const useRegex = options.useRegex ?? false;
  // User regex execution is ONLY allowed inside the terminable worker below.
  if (useRegex) return [];
  const matches: SearchMatch[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    const projection = projectTextblock(node, pos);
    for (const match of collectMatchesInTextblock(projection, query, caseSensitive, wholeWord)) matches.push(match);
    // Text children were consumed as one projection; do not visit them again.
    return false;
  });
  return matches;
}

/** Exported source also lets integration tests run the very same code in a real worker. */
export function searchWorkerSource(): string {
  // Use runtime names so bundler minification cannot break the isolated closures.
  const helpers = [compileSearchRegex, isCjkChar, queryHasCjk, isWordChar,
    codePointBefore, codePointAt, advanceCodePoint, isWholeWordMatch, collectRegexMatchesInTextblock];
  return [
    ...helpers.map((fn) => `const ${fn.name} = ${fn.toString()};`),
    `onmessage = ({ data: { projections, query, options } }) => {
      const regex = ${compileSearchRegex.name}(query, options.caseSensitive);
      if (!regex) { postMessage({ error: 'invalid_regex' }); return; }
      const matches = [];
      for (const projection of projections) {
        for (const match of ${collectRegexMatchesInTextblock.name}(projection, regex, options.wholeWord && !${queryHasCjk.name}(query))) matches.push(match);
      }
      postMessage({ matches });
    };`,
  ].join('\n');
}

export function collectSearchMatchesAsync(
  doc: ProseNode, query: string, options: SearchOptions = {}, signal?: AbortSignal,
): Promise<SearchMatch[]> {
  if (signal?.aborted) return Promise.reject(new DOMException('Search cancelled', 'AbortError'));
  if (!query || !options.useRegex) return Promise.resolve(collectSearchMatches(doc, query, options));
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(new Blob([searchWorkerSource()], { type: 'text/javascript' }));
    let worker: Worker;
    try { worker = new Worker(url); }
    catch (error) { URL.revokeObjectURL(url); reject(new Error('search_worker_failed', { cause: error })); return; }
    const finish = (error?: Error, matches: SearchMatch[] = []) => {
      worker.terminate();
      URL.revokeObjectURL(url);
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error); else resolve(matches);
    };
    const abort = () => finish(new DOMException('Search cancelled', 'AbortError'));
    const timer = setTimeout(() => finish(new Error('search_timeout')), 2000);
    signal?.addEventListener('abort', abort, { once: true });
    worker.onmessage = ({ data }) => finish(data.error ? new Error(data.error) : undefined, data.matches);
    worker.onerror = () => finish(new Error('search_worker_failed'));
    const projections: TextblockProjection[] = [];
    doc.descendants((node, pos) => {
      if (!node.isTextblock) return true;
      projections.push(projectTextblock(node, pos));
      return false;
    });
    worker.postMessage({ projections, query, options });
  });
}

/**
 * 正则替换文本展开：支持 `$1`–`$9`（捕获组）、`$&`（整体匹配）、`$$`（字面 $）。
 * 非正则匹配（无 captures）原样返回。
 */
export function expandReplacement(replacement: string, match: SearchMatch): string {
  const captures = match.captures;
  if (!captures) return replacement;
  return replacement.replace(/\$(\$|&|[1-9])/g, (_all, token: string) => {
    if (token === '$') return '$';
    if (token === '&') return captures[0] ?? '';
    return captures[Number(token)] ?? '';
  });
}

/** Apply a replace-all operation from the end of the document. */
export function replaceAllSearchMatches(
  transaction: Transaction,
  matches: SearchMatch[],
  replacement: string,
): Transaction {
  const nonOverlapping: SearchMatch[] = [];
  let previousTo = -1;
  for (const match of [...matches].sort((a, b) => a.from - b.from || a.to - b.to)) {
    if (match.from < match.to && match.from >= previousTo) {
      nonOverlapping.push(match);
      previousTo = match.to;
    }
  }

  let next = transaction;
  for (let i = nonOverlapping.length - 1; i >= 0; i--) {
    const match = nonOverlapping[i];
    const text = expandReplacement(replacement, match);
    // Keep the marks of each crossed text run (including links). Replacement is
    // plain text, never parsed as Markdown; inline atoms cannot enter these ranges.
    const nodes: ProseNode[] = [];
    let consumed = 0;
    next.doc.nodesBetween(match.from, match.to, (node, pos) => {
      if (!node.isText) return;
      const length = Math.min(match.to, pos + node.nodeSize) - Math.max(match.from, pos);
      let end = pos + node.nodeSize >= match.to ? text.length : Math.min(text.length, consumed + length);
      // A mark boundary must not split a surrogate pair in serialized Markdown.
      if (end > 0 && end < text.length && (text.codePointAt(end - 1) ?? 0) > 0xFFFF) end++;
      if (end > consumed) nodes.push(next.doc.type.schema.text(text.slice(consumed, end), node.marks));
      consumed = end;
    });
    if (text.length > consumed) {
      nodes.push(next.doc.type.schema.text(text.slice(consumed)));
    }
    next = next.replaceWith(match.from, match.to, Fragment.fromArray(nodes));
  }
  return next;
}

function buildState(
  doc: ProseNode,
  query: string,
  activeIndex: number,
  caseSensitive: boolean,
  wholeWord: boolean,
  useRegex: boolean,
  suppliedMatches?: SearchMatch[],
): SearchHighlightState {
  const matches = suppliedMatches ?? collectSearchMatches(doc, query, { caseSensitive, wholeWord, useRegex });
  const clamped = matches.length === 0 ? 0 : Math.min(Math.max(activeIndex, 0), matches.length - 1);
  const decorations = matches.length === 0
    ? DecorationSet.empty
    : DecorationSet.create(
        doc,
        matches.map((m, i) =>
          Decoration.inline(m.from, m.to, {
            class: i === clamped ? 'notes-search-match notes-search-match--active' : 'notes-search-match',
          })
        )
      );
  return { query, activeIndex: clamped, caseSensitive, wholeWord, useRegex, matches, decorations };
}

function mapHighlightState(state: SearchHighlightState, tr: Transaction): SearchHighlightState {
  if (!state.query) return state;
  const decorations = state.decorations.map(tr.mapping, tr.doc);
  const matches: SearchMatch[] = [];
  for (const m of state.matches) {
    const from = tr.mapping.map(m.from, 1);
    const to = tr.mapping.map(m.to, -1);
    if (from < to) {
      matches.push(m.captures ? { from, to, captures: m.captures } : { from, to });
    }
  }
  const activeIndex = matches.length === 0 ? 0 : Math.min(Math.max(state.activeIndex, 0), matches.length - 1);
  return { ...state, activeIndex, matches, decorations };
}

const emptyState = (): SearchHighlightState => ({
  query: '',
  activeIndex: 0,
  caseSensitive: false,
  wholeWord: false,
  useRegex: false,
  matches: [],
  decorations: DecorationSet.empty,
});

const headingFlashes = new WeakMap<EditorState, Decoration>();

/** Direct class changes on a heading can make PM reparse and replace its DOM. */
export function flashLocatedHeading(view: EditorView, pos: number): void {
  const heading = view.state.doc.nodeAt(pos);
  if (!heading || heading.type.name !== 'heading') return;
  if (headingFlashes.delete(view.state)) {
    view.updateState(view.state);
    // Restart the existing CSS animation on repeated jumps to this heading.
    const dom = view.nodeDOM(pos);
    if (dom instanceof HTMLElement) void dom.offsetWidth;
  }
  const flash = Decoration.node(pos, pos + heading.nodeSize, { class: 'crepe-heading-locate-flash' });
  headingFlashes.set(view.state, flash);
  view.updateState(view.state);
  window.setTimeout(() => {
    if (view.isDestroyed || headingFlashes.get(view.state) !== flash) return;
    headingFlashes.delete(view.state);
    view.updateState(view.state);
  }, 1300);
}

const viewHighlights = new WeakMap<EditorState, SearchHighlightState>();
/** Pure view update: metadata dispatch would run appendTransaction plugins such
 * as trailing-paragraph and can dirty an otherwise untouched read-only note. */
export function setSearchHighlight(view: EditorView, meta: SearchHighlightMeta): void {
  const previous = viewHighlights.get(view.state) ?? emptyState();
  const query = meta.query ?? previous.query;
  const caseSensitive = meta.caseSensitive ?? previous.caseSensitive;
  const wholeWord = meta.wholeWord ?? previous.wholeWord;
  const useRegex = meta.useRegex ?? previous.useRegex;
  const canReuseMatches =
    meta.matches === undefined &&
    previous.query.length > 0 &&
    query === previous.query &&
    caseSensitive === previous.caseSensitive &&
    wholeWord === previous.wholeWord &&
    useRegex === previous.useRegex;
  viewHighlights.set(
    view.state,
    query
      ? buildState(
          view.state.doc,
          query,
          meta.activeIndex ?? (query !== previous.query ? 0 : previous.activeIndex),
          caseSensitive,
          wholeWord,
          useRegex,
          meta.matches ?? (canReuseMatches ? previous.matches : undefined),
        )
      : emptyState(),
  );
  view.updateState(view.state);
}

export const searchHighlightPlugin = $prose(() =>
  new Plugin<SearchHighlightState>({
    key: searchHighlightKey,
    state: {
      init: emptyState,
      apply(tr, value, oldState, newState) {
        const flash = headingFlashes.get(oldState);
        if (flash && !tr.docChanged) headingFlashes.set(newState, flash);
        const local = viewHighlights.get(oldState);
        if (local) viewHighlights.set(newState, tr.docChanged ? mapHighlightState(local, tr) : local);
        const meta = tr.getMeta(searchHighlightKey) as SearchHighlightMeta | undefined;
        if (meta) {
          const nextQuery = meta.query ?? value.query;
          const nextCase = meta.caseSensitive ?? value.caseSensitive;
          const nextWhole = meta.wholeWord ?? value.wholeWord;
          const nextRegex = meta.useRegex ?? value.useRegex;
          // 新查询从第一个匹配开始；同查询导航沿用传入索引
          const nextIndex = meta.activeIndex ?? (nextQuery !== value.query ? 0 : value.activeIndex);
          if (!nextQuery) return emptyState();
          return buildState(tr.doc, nextQuery, nextIndex, nextCase, nextWhole, nextRegex,
            meta.matches ?? (!tr.docChanged && nextQuery === value.query && nextRegex === value.useRegex ? value.matches : undefined));
        }
        if (tr.docChanged) {
          if (!value.query) return value;
          return mapHighlightState(value, tr);
        }
        return value;
      },
    },
    props: {
      decorations(state) {
        const hits = viewHighlights.get(state)?.decorations ?? searchHighlightKey.getState(state)?.decorations ?? DecorationSet.empty;
        const flash = headingFlashes.get(state);
        return flash ? hits.add(state.doc, [flash]) : hits;
      },
    },
    view: () => {
      let docChangeTimer: ReturnType<typeof setTimeout> | null = null;
      const clearDocChangeTimer = () => {
        if (docChangeTimer !== null) {
          clearTimeout(docChangeTimer);
          docChangeTimer = null;
        }
      };
      return {
        update(view, previous) {
          if (view.state.doc !== previous.doc) {
            clearDocChangeTimer();
            docChangeTimer = setTimeout(() => {
              docChangeTimer = null;
              if (view.isDestroyed) return;
              const pluginState = searchHighlightKey.getState(view.state);
              if (pluginState?.query && !pluginState.useRegex && !viewHighlights.get(view.state)?.query) {
                view.dispatch(
                  view.state.tr
                    .setMeta(searchHighlightKey, {
                      query: pluginState.query,
                      activeIndex: pluginState.activeIndex,
                      caseSensitive: pluginState.caseSensitive,
                      wholeWord: pluginState.wholeWord,
                      useRegex: false,
                    })
                    .setMeta('addToHistory', false),
                );
              }
              notifyCrepeSearchDocumentChanged(view.dom);
            }, SEARCH_DOC_CHANGE_DEBOUNCE_MS);
          }
        },
        destroy() {
          clearDocChangeTimer();
        },
      };
    },
  })
);
