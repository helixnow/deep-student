/**
 * Non-intrusive block & section transclusion Milkdown `$prose` plugin (`![[Note]]`,
 * `![[Note#Heading]]`, `![[Note#^blockId]]`).
 *
 * Design invariants:
 * 1. Zero AST / Markdown mutation: keeps the underlying paragraph lossless whether
 *    represented as `'!' + wikilink(atom)` or literal `'![[...]]'` text.
 * 2. Renders a sibling block `Decoration.widget` immediately below the paragraph,
 *    preserving full cursor editability inside the embed syntax line.
 * 3. Async resolution with TTL memory cache, in-flight request deduplication,
 *    and strict max recursion depth = 1 (nested `![[...]]` are flattened to static labels
 *    and self-referential loops are blocked).
 */

import i18next from 'i18next';
import type { Node as ProseNode } from '@milkdown/prose/model';
import { Plugin, PluginKey, type EditorState, type Transaction } from '@milkdown/prose/state';
import { Decoration, DecorationSet, type EditorView } from '@milkdown/prose/view';
import { $prose } from '@milkdown/kit/utils';
import { dispatchTypedEvent } from '@/events/registry';
import { BLOCK_LINK_OPEN_EVENT, type BlockLinkTarget } from '../blockIdentity/links';
import { BLOCK_ID_PATTERN, readBlockMarker } from '../blockIdentity/markdown';
import { defaultWikilinkGetNotes } from '../wikilink/defaultGetNotes';
import { AUTOMD_PLACEHOLDER_PATTERN, parseWikiLinkInner } from '../wikilink/format';
import {
  ensureNoteContentWatcher,
  loadNoteContent,
  onNoteContentInvalidated,
  stripMarkdownLight,
} from '../wikilink/noteContent';
import { WIKILINK_NODE_NAME } from '../wikilink/schema';
import {
  dispatchOpenNote,
  normalizeResolve,
  type WikilinkNoteCandidate,
  type WikilinkResolver,
} from '../wikilink/types';
import './transclusion.css';

export const MAX_TRANSCLUSION_DEPTH = 1;
const DEFAULT_CACHE_TTL_MS = 15_000;
const DEFAULT_MAX_CACHE_ENTRIES = 128;
const DEFAULT_MAX_PREVIEW_CHARS = 520;
const LITERAL_EMBED_LINE_RE = /^\s*!\[\[([^[\]\r\n]+?)\]\]\s*$/;
const NESTED_EMBED_TOKEN_RE = /!\[\[([^[\]\r\n]+?)\]\]/g;
const PROTECTED_MARKS = new Set(['code', 'inlineCode']);

export interface TransclusionTargetSpec {
  rawTarget: string;
  target: string;
  heading?: string;
  blockId?: string;
  label?: string;
}

export interface TransclusionDocMatch extends TransclusionTargetSpec {
  blockPos: number;
  widgetPos: number;
  key: string;
}

export interface TransclusionQuery {
  target: string;
  heading?: string;
  blockId?: string;
  label?: string;
  sourceNoteId?: string;
  depth: number;
}

export interface TransclusionResolvedEmbed {
  noteId: string;
  title: string;
  excerpt: string;
  heading?: string;
  blockId?: string;
  truncated?: boolean;
}

export interface TransclusionPluginOptions {
  /** Current note ID (or lazy getter) used for self-cycle detection */
  currentNoteId?: string | (() => string | null | undefined);
  /** Current note title (or lazy getter) used for title-based self-cycle detection */
  currentNoteTitle?: string | (() => string | null | undefined);
  /** Custom async embed resolver; falls back to DSTU note content loader */
  resolveNoteEmbed?: (query: TransclusionQuery) => Promise<TransclusionResolvedEmbed | null>;
  /** Optional wikilink resolver used by the default DSTU embed resolver */
  resolveWikilink?: WikilinkResolver;
  /** Optional note list provider used by the default DSTU embed resolver */
  getNotes?: () =>
    | readonly WikilinkNoteCandidate[]
    | Promise<readonly WikilinkNoteCandidate[]>;
  /** Custom click handler for "Jump to source"; defaults to window navigation events */
  onOpenSource?: (resolved: TransclusionResolvedEmbed) => void;
  /** Cache TTL in milliseconds (default 15,000ms) */
  cacheTtlMs?: number;
  /** Maximum LRU cache entries retained in memory (default 128) */
  maxCacheEntries?: number;
  /** Maximum characters rendered in the preview body (default 520) */
  maxPreviewChars?: number;
}

interface TransclusionPluginMeta {
  forceRebuild?: boolean;
}

interface CacheEntry {
  expiresAt: number;
  value: TransclusionResolvedEmbed | null;
}

export const transclusionPluginKey = new PluginKey<DecorationSet>('crepeTransclusion');

const embedCache = new Map<string, CacheEntry>();
const inflightRequests = new Map<string, Promise<TransclusionResolvedEmbed | null>>();
let cacheInvalidationEpoch = 0;

function setEmbedCacheEntry(
  cacheKey: string,
  entry: CacheEntry,
  maxEntries = DEFAULT_MAX_CACHE_ENTRIES,
): void {
  const cap = Math.max(1, maxEntries);
  embedCache.delete(cacheKey);
  embedCache.set(cacheKey, entry);
  while (embedCache.size > cap) {
    const oldestKey = embedCache.keys().next().value;
    if (oldestKey === undefined) break;
    embedCache.delete(oldestKey);
  }
}

/** Returns current in-memory LRU cache entry count (for diagnostics and unit tests). */
export function getTransclusionCacheSize(): number {
  return embedCache.size;
}

/** Invalidates cached transclusion entries matching a changed `noteId` (or all entries if omitted). */
export function invalidateTransclusionCacheForNote(noteId?: string): void {
  if (!noteId) {
    if (embedCache.size > 0 || inflightRequests.size > 0) {
      cacheInvalidationEpoch += 1;
    }
    embedCache.clear();
    inflightRequests.clear();
    return;
  }
  const normId = noteId.trim().toLocaleLowerCase();
  let removed = false;
  for (const [key, entry] of embedCache.entries()) {
    if (
      entry.value === null
      || entry.value.noteId === noteId
      || entry.value.noteId.toLocaleLowerCase() === normId
      || key.toLocaleLowerCase().includes(`::${normId}::`)
    ) {
      embedCache.delete(key);
      removed = true;
    }
  }
  if (removed) {
    cacheInvalidationEpoch += 1;
  }
}

onNoteContentInvalidated((noteId) => {
  invalidateTransclusionCacheForNote(noteId);
});

/** Clears the in-memory transclusion cache (useful in tests or bulk workspace updates). */
export function clearTransclusionCache(targetPrefix?: string): void {
  if (!targetPrefix) {
    if (embedCache.size > 0 || inflightRequests.size > 0) {
      cacheInvalidationEpoch += 1;
    }
    embedCache.clear();
    inflightRequests.clear();
    return;
  }
  let removed = false;
  for (const [key, entry] of embedCache.entries()) {
    if (key.includes(targetPrefix) || entry.value?.noteId === targetPrefix) {
      embedCache.delete(key);
      removed = true;
    }
  }
  if (removed) {
    cacheInvalidationEpoch += 1;
  }
}

function readStringOption(
  opt: string | (() => string | null | undefined) | undefined,
): string | undefined {
  const raw = typeof opt === 'function' ? opt() : opt;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

/**
 * Parses `Target`, `Target#Heading`, or `Target#^blockId` into structured fields.
 */
export function parseTransclusionTarget(
  rawTarget: string,
  label?: string,
): TransclusionTargetSpec | null {
  const trimmed = rawTarget.trim();
  if (!trimmed || AUTOMD_PLACEHOLDER_PATTERN.test(trimmed)) return null;

  const hashIdx = trimmed.indexOf('#');
  const cleanLabel = label?.trim() || undefined;

  if (hashIdx < 0) {
    return {
      rawTarget: trimmed,
      target: trimmed,
      ...(cleanLabel ? { label: cleanLabel } : {}),
    };
  }

  const noteTarget = trimmed.slice(0, hashIdx).trim();
  const fragment = trimmed.slice(hashIdx + 1).trim();
  if (!noteTarget) return null;

  if (fragment.startsWith('^')) {
    const blockId = fragment.slice(1).trim();
    if (!blockId) return null;
    return {
      rawTarget: trimmed,
      target: noteTarget,
      blockId,
      ...(cleanLabel ? { label: cleanLabel } : {}),
    };
  }

  return {
    rawTarget: trimmed,
    target: noteTarget,
    ...(fragment ? { heading: fragment } : {}),
    ...(cleanLabel ? { label: cleanLabel } : {}),
  };
}

function hasProtectedCodeMark(node: ProseNode): boolean {
  return node.marks.some((mark) => PROTECTED_MARKS.has(mark.type.name));
}

/**
 * Inspects a single paragraph node and returns a transclusion spec when the line
 * exclusively represents `![[Target]]` (either `'!' + wikilink` atom or plain text).
 */
export function matchParagraphTransclusion(paragraph: ProseNode): TransclusionTargetSpec | null {
  if (paragraph.type.name !== 'paragraph') return null;

  let hasWikilinkAtom = false;
  let wikilinkCount = 0;
  let wikilinkTarget = '';
  let wikilinkLabel = '';
  let prefixText = '';
  let suffixText = '';
  let plainConcat = '';
  let invalidChild = false;

  paragraph.forEach((child) => {
    if (invalidChild) return;
    if (child.isText) {
      if (hasProtectedCodeMark(child)) {
        invalidChild = true;
        return;
      }
      const txt = child.text ?? '';
      plainConcat += txt;
      if (!hasWikilinkAtom) {
        prefixText += txt;
      } else {
        suffixText += txt;
      }
      return;
    }

    if (child.type.name === WIKILINK_NODE_NAME) {
      hasWikilinkAtom = true;
      wikilinkCount += 1;
      wikilinkTarget = String(child.attrs.target ?? '');
      wikilinkLabel = String(child.attrs.label ?? '');
      return;
    }

    invalidChild = true;
  });

  if (invalidChild) return null;

  // Form A: `!` text prefix immediately followed by a single `wikilink` atom node
  if (hasWikilinkAtom) {
    if (wikilinkCount !== 1) return null;
    if (prefixText.trim() !== '!' || suffixText.trim() !== '') return null;
    // Ensure no whitespace sits between `!` and `[[...]]`
    if (!prefixText.endsWith('!')) return null;
    return parseTransclusionTarget(wikilinkTarget, wikilinkLabel);
  }

  // Form B: literal `![[Target#Heading|Label]]` plain text line
  const literalMatch = LITERAL_EMBED_LINE_RE.exec(plainConcat);
  if (!literalMatch) return null;
  const inner = literalMatch[1] ?? '';
  if (AUTOMD_PLACEHOLDER_PATTERN.test(inner)) return null;
  const parsedInner = parseWikiLinkInner(inner);
  if (!parsedInner) return null;
  return parseTransclusionTarget(parsedInner.target, parsedInner.label);
}

/**
 * Collects standalone transclusion paragraphs across the ProseMirror document.
 */
export function findTransclusionMatches(doc: ProseNode): TransclusionDocMatch[] {
  const matches: TransclusionDocMatch[] = [];
  const occurrenceByTarget = new Map<string, number>();

  doc.descendants((node, pos) => {
    if (node.type.spec.code || node.type.name === 'code_block' || node.type.name === 'fence') {
      return false;
    }
    if (node.type.name !== 'paragraph') {
      return true;
    }
    const spec = matchParagraphTransclusion(node);
    if (spec) {
      const widgetPos = pos + node.nodeSize;
      const baseIdentity = `${spec.rawTarget}::${spec.label ?? ''}`;
      const occurrence = occurrenceByTarget.get(baseIdentity) ?? 0;
      occurrenceByTarget.set(baseIdentity, occurrence + 1);
      matches.push({
        ...spec,
        blockPos: pos,
        widgetPos,
        key: `transclude:${baseIdentity}#${occurrence}`,
      });
    }
    return false;
  });

  return matches;
}

function sanitizeNestedTransclusions(line: string): string {
  return line.replace(NESTED_EMBED_TOKEN_RE, (_full, inner: string) => {
    const parsed = parseWikiLinkInner(inner);
    const label = parsed?.label || parsed?.target || inner.trim();
    return `[${label}]`;
  });
}

function stripFrontmatter(markdown: string): string {
  const fm = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(markdown);
  return fm ? markdown.slice(fm[0].length) : markdown;
}

/**
 * Extracts a clean preview snippet from source Markdown for a full note, `#Heading` section,
 * or `^blockId` block (`<!-- ds:block-id=... -->` or trailing `^blockId`), flattening any
 * nested `![[...]]` tokens so transclusion never recurses beyond depth 1.
 */
export function extractTransclusionExcerpt(
  markdown: string,
  options: {
    heading?: string;
    blockId?: string;
    maxChars?: number;
  } = {},
): { excerpt: string; truncated: boolean } | null {
  const maxChars = options.maxChars ?? DEFAULT_MAX_PREVIEW_CHARS;
  const body = stripFrontmatter(markdown).replace(/\r\n?/g, '\n');
  const rawLines = body.split('\n');

  let scopedLines: string[] = [];

  if (options.blockId) {
    const targetBlockId = options.blockId.trim();
    const trailingCaretRe = new RegExp(`(?:^|\\s)\\^${targetBlockId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`);
    let fence: string | null = null;
    let captureNextBlock = false;
    const collected: string[] = [];

    for (let i = 0; i < rawLines.length; i += 1) {
      const line = rawLines[i]!;
      const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (fenceMatch) {
        const ch = fenceMatch[1]![0]!;
        if (!fence) {
          fence = ch;
          if (captureNextBlock) collected.push(line);
          continue;
        }
        if (ch === fence) {
          fence = null;
          if (captureNextBlock) {
            collected.push(line);
            break;
          }
          continue;
        }
      }
      if (fence) {
        if (captureNextBlock) collected.push(line);
        continue;
      }

      const markerId = readBlockMarker(line);
      if (markerId) {
        if (captureNextBlock) break;
        if (markerId === targetBlockId) {
          captureNextBlock = true;
        }
        continue;
      }

      if (captureNextBlock) {
        if (!line.trim()) {
          if (collected.length > 0) break;
          continue;
        }
        collected.push(line.replace(trailingCaretRe, ''));
        if (/^ {0,3}#{1,6}\s+/.test(line)) break;
        continue;
      }

      if (trailingCaretRe.test(line)) {
        collected.push(line.replace(trailingCaretRe, ''));
        break;
      }
    }

    if (collected.length === 0) return null;
    scopedLines = collected;
  } else if (options.heading) {
    const targetHeading = options.heading.trim().toLocaleLowerCase();
    let fence: string | null = null;
    let matchedLevel = 0;

    for (const line of rawLines) {
      const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (fenceMatch) {
        const ch = fenceMatch[1]![0]!;
        if (!fence) fence = ch;
        else if (ch === fence) fence = null;
        if (matchedLevel > 0) scopedLines.push(line);
        continue;
      }
      if (fence) {
        if (matchedLevel > 0) scopedLines.push(line);
        continue;
      }

      const headingMatch = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
      if (headingMatch) {
        const level = headingMatch[1]!.length;
        const text = stripMarkdownLight(headingMatch[2]!).trim().toLocaleLowerCase();
        if (matchedLevel === 0) {
          if (text === targetHeading) {
            matchedLevel = level;
          }
          continue;
        }
        if (level <= matchedLevel) {
          break;
        }
      }

      if (matchedLevel > 0) {
        scopedLines.push(line);
      }
    }

    if (matchedLevel === 0) return null;
  } else {
    scopedLines = rawLines;
  }

  const cleanedLines: string[] = [];
  let inFence: string | null = null;
  for (const line of scopedLines) {
    if (readBlockMarker(line)) continue;
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const ch = fenceMatch[1]![0]!;
      inFence = !inFence ? ch : inFence === ch ? null : inFence;
      continue;
    }
    const flattened = sanitizeNestedTransclusions(line);
    const stripped = inFence ? flattened : stripMarkdownLight(flattened).trimEnd();
    if (!stripped.trim() && cleanedLines.length === 0) continue;
    cleanedLines.push(stripped);
    if (cleanedLines.length >= 10) break;
  }

  const joined = cleanedLines.join('\n').trim();
  if (!joined) {
    return { excerpt: '', truncated: false };
  }
  if (joined.length > maxChars) {
    return {
      excerpt: `${joined.slice(0, maxChars).trimEnd()}…`,
      truncated: true,
    };
  }
  return { excerpt: joined, truncated: false };
}

function isSelfCycleEmbed(
  spec: TransclusionTargetSpec,
  currentNoteId?: string,
  currentNoteTitle?: string,
): boolean {
  const normTarget = spec.target.trim().toLocaleLowerCase();
  const matchesId = Boolean(currentNoteId && currentNoteId.trim().toLocaleLowerCase() === normTarget);
  const matchesTitle = Boolean(
    currentNoteTitle && currentNoteTitle.trim().toLocaleLowerCase() === normTarget,
  );
  if (!matchesId && !matchesTitle) return false;
  // Whole-note self-transclusion `![[Self]]` is always an infinite loop
  return !spec.heading && !spec.blockId;
}

async function defaultResolveEmbed(
  query: TransclusionQuery,
  options: TransclusionPluginOptions,
): Promise<TransclusionResolvedEmbed | null> {
  let noteId: string | null = null;
  let resolvedTitle = query.target;

  if (options.resolveWikilink) {
    const res = normalizeResolve(options.resolveWikilink, query.target);
    if (!res.resolved) return null;
    noteId = res.noteId ?? query.target;
  }

  const getNotesFn = options.getNotes ?? defaultWikilinkGetNotes;
  try {
    const candidates = await Promise.resolve(getNotesFn());
    const norm = query.target.trim().toLocaleLowerCase();
    const matched = candidates.find(
      (n) => n.id === query.target || n.title.trim().toLocaleLowerCase() === norm,
    );
    if (matched) {
      noteId = matched.id;
      resolvedTitle = matched.title;
    }
  } catch {
    // Ignore candidate lookup errors and try direct noteId read if available
  }

  if (!noteId) return null;
  if (
    query.sourceNoteId &&
    noteId === query.sourceNoteId &&
    !query.heading &&
    !query.blockId
  ) {
    return null;
  }

  const markdown = await loadNoteContent(noteId);
  if (markdown === null) return null;

  const extracted = extractTransclusionExcerpt(markdown, {
    heading: query.heading,
    blockId: query.blockId,
    maxChars: options.maxPreviewChars ?? DEFAULT_MAX_PREVIEW_CHARS,
  });
  if (!extracted) return null;

  return {
    noteId,
    title: resolvedTitle,
    excerpt: extracted.excerpt,
    ...(query.heading ? { heading: query.heading } : {}),
    ...(query.blockId ? { blockId: query.blockId } : {}),
    truncated: extracted.truncated,
  };
}

function buildEmbedCacheKey(
  query: TransclusionQuery,
  options: TransclusionPluginOptions,
): string {
  const resolverKey = options.resolveNoteEmbed ? 'custom' : 'default';
  return `${resolverKey}::${query.sourceNoteId ?? ''}::${query.target}::${query.heading ?? ''}::${query.blockId ?? ''}`;
}

function peekCachedEmbed(
  query: TransclusionQuery,
  options: TransclusionPluginOptions,
): { hit: true; value: TransclusionResolvedEmbed | null } | { hit: false } {
  if (query.depth >= MAX_TRANSCLUSION_DEPTH) {
    return { hit: true, value: null };
  }
  const cacheKey = buildEmbedCacheKey(query, options);
  const cached = embedCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    // LRU promotion on cache hit
    embedCache.delete(cacheKey);
    embedCache.set(cacheKey, cached);
    return { hit: true, value: cached.value };
  }
  return { hit: false };
}

function resolveWithCache(
  query: TransclusionQuery,
  options: TransclusionPluginOptions,
): Promise<TransclusionResolvedEmbed | null> {
  if (query.depth >= MAX_TRANSCLUSION_DEPTH) {
    return Promise.resolve(null);
  }

  ensureNoteContentWatcher();
  const syncHit = peekCachedEmbed(query, options);
  if (syncHit.hit) {
    return Promise.resolve(syncHit.value);
  }

  const cacheKey = buildEmbedCacheKey(query, options);
  const ttlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const maxEntries = options.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES;

  const existingInflight = inflightRequests.get(cacheKey);
  if (existingInflight) return existingInflight;

  const runner = options.resolveNoteEmbed
    ? options.resolveNoteEmbed(query)
    : defaultResolveEmbed(query, options);

  const promise = Promise.resolve(runner)
    .then((result) => {
      if (!result) {
        setEmbedCacheEntry(
          cacheKey,
          { expiresAt: Date.now() + Math.min(ttlMs, 3_000), value: null },
          maxEntries,
        );
        return null;
      }
      // Enforce depth = 1 sanitization even on custom resolver excerpts
      const sanitizedExcerpt = sanitizeNestedTransclusions(result.excerpt);
      const normalized: TransclusionResolvedEmbed = {
        ...result,
        excerpt: sanitizedExcerpt,
      };
      setEmbedCacheEntry(
        cacheKey,
        { expiresAt: Date.now() + ttlMs, value: normalized },
        maxEntries,
      );
      return normalized;
    })
    .catch(() => null)
    .finally(() => {
      inflightRequests.delete(cacheKey);
    });

  inflightRequests.set(cacheKey, promise);
  return promise;
}

function defaultOpenSource({ noteId, blockId, title, heading }: TransclusionResolvedEmbed): void {
  if (blockId && BLOCK_ID_PATTERN.test(blockId)) {
    // Embed jumps are notifications. Only block link requests need a cancellation response.
    return dispatchTypedEvent(BLOCK_LINK_OPEN_EVENT, { noteId, blockId } satisfies BlockLinkTarget);
  }
  dispatchOpenNote(title, noteId, heading);
}

function buildSourcePillLabel(spec: TransclusionTargetSpec, resolvedTitle?: string): string {
  const baseTitle = spec.label || resolvedTitle || spec.target;
  if (spec.heading) return `${baseTitle} · #${spec.heading}`;
  if (spec.blockId) return `${baseTitle} · ^${spec.blockId}`;
  return baseTitle;
}

function createEmbedIconSvg(): SVGSVGElement {
  const svgNs = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNs, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('crepe-transclusion-pill-icon');

  const path = document.createElementNS(svgNs, 'path');
  path.setAttribute(
    'd',
    'M4.5 2.5h7a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1Zm1.75 3.25h3.5m-3.5 2.5h3.5m-3.5 2.5h2',
  );
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.3');
  path.setAttribute('stroke-linecap', 'round');
  svg.appendChild(path);
  return svg;
}

function applyResolvedStateToCard(
  card: HTMLElement,
  header: HTMLElement,
  pillText: HTMLElement,
  body: HTMLElement,
  match: TransclusionDocMatch,
  resolved: TransclusionResolvedEmbed | null,
  currentNoteId: string | undefined,
  options: TransclusionPluginOptions,
): void {
  if (!resolved) {
    card.setAttribute('data-embed-state', 'missing');
    body.className = 'crepe-transclusion-body crepe-transclusion-body-muted';
    body.textContent = i18next.t('notes:transclusion.unresolved', {
      target: buildSourcePillLabel(match),
      defaultValue: '未找到可嵌入的源内容：{{target}}',
    });
    return;
  }

  if (currentNoteId && resolved.noteId === currentNoteId && !match.heading && !match.blockId) {
    card.setAttribute('data-embed-state', 'cycle');
    body.className = 'crepe-transclusion-body crepe-transclusion-body-muted';
    body.textContent = i18next.t('notes:transclusion.selfCycleGuard', {
      defaultValue: '已阻止当前笔记自嵌套引用，避免循环展开。',
    });
    return;
  }

  card.setAttribute('data-embed-state', 'ready');
  pillText.textContent = buildSourcePillLabel(match, resolved.title);

  header.querySelector('[data-testid="crepe-transclusion-jump"]')?.remove();
  const jumpBtn = document.createElement('button');
  jumpBtn.type = 'button';
  jumpBtn.className = 'crepe-transclusion-jump-btn';
  jumpBtn.setAttribute('data-testid', 'crepe-transclusion-jump');
  const jumpLabel = i18next.t('notes:transclusion.openSource', {
    defaultValue: '跳转源位置',
  });
  jumpBtn.textContent = jumpLabel;
  jumpBtn.setAttribute('aria-label', `${jumpLabel}: ${resolved.title}`);
  jumpBtn.addEventListener('mousedown', (e) => {
    e.preventDefault();
    e.stopPropagation();
  });
  jumpBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (options.onOpenSource) {
      options.onOpenSource(resolved);
    } else {
      defaultOpenSource(resolved);
    }
  });
  header.appendChild(jumpBtn);

  if (resolved.excerpt.trim()) {
    body.className = 'crepe-transclusion-body';
    body.textContent = resolved.excerpt;
  } else {
    body.className = 'crepe-transclusion-body crepe-transclusion-body-muted';
    body.textContent = i18next.t('notes:transclusion.emptySection', {
      defaultValue: '源位置暂无正文内容。',
    });
  }
}

function createTransclusionWidgetDOM(
  match: TransclusionDocMatch,
  options: TransclusionPluginOptions,
): HTMLElement {
  const card = document.createElement('div');
  card.className = 'crepe-transclusion-card';
  card.setAttribute('contenteditable', 'false');
  card.setAttribute('data-testid', 'crepe-transclusion-card');
  card.setAttribute('data-embed-target', match.target);
  if (match.heading) card.setAttribute('data-embed-heading', match.heading);
  if (match.blockId) card.setAttribute('data-embed-block-id', match.blockId);

  const header = document.createElement('div');
  header.className = 'crepe-transclusion-header';

  const pill = document.createElement('span');
  pill.className = 'crepe-transclusion-pill';
  pill.appendChild(createEmbedIconSvg());

  const pillText = document.createElement('span');
  pillText.className = 'crepe-transclusion-pill-text';
  pillText.textContent = buildSourcePillLabel(match);
  pill.appendChild(pillText);

  header.appendChild(pill);
  card.appendChild(header);

  const body = document.createElement('p');
  body.className = 'crepe-transclusion-body crepe-transclusion-body-muted';

  const currentNoteId = readStringOption(options.currentNoteId);
  const currentNoteTitle = readStringOption(options.currentNoteTitle);

  if (isSelfCycleEmbed(match, currentNoteId, currentNoteTitle)) {
    card.setAttribute('data-embed-state', 'cycle');
    body.textContent = i18next.t('notes:transclusion.selfCycleGuard', {
      defaultValue: '已阻止当前笔记自嵌套引用，避免循环展开。',
    });
    card.appendChild(body);
    return card;
  }

  card.appendChild(body);

  const query: TransclusionQuery = {
    target: match.target,
    heading: match.heading,
    blockId: match.blockId,
    label: match.label,
    sourceNoteId: currentNoteId,
    depth: 0,
  };

  // Synchronous cache hit: render ready/missing/cycle state immediately with zero loading flicker.
  const syncHit = peekCachedEmbed(query, options);
  if (syncHit.hit) {
    ensureNoteContentWatcher();
    applyResolvedStateToCard(card, header, pillText, body, match, syncHit.value, currentNoteId, options);
    return card;
  }

  card.setAttribute('data-embed-state', 'loading');
  body.textContent = i18next.t('notes:transclusion.loading', {
    defaultValue: '正在加载嵌入内容…',
  });

  let disposed = false;

  void resolveWithCache(query, options).then((resolved) => {
    if (disposed) return;
    applyResolvedStateToCard(card, header, pillText, body, match, resolved, currentNoteId, options);
  });

  // Expose cleanup hook if ProseMirror destroys widget
  (card as HTMLElement & { __dsDispose?: () => void }).__dsDispose = () => {
    disposed = true;
  };

  return card;
}

function rangeContainsTransclusionParagraph(
  doc: ProseNode,
  from: number,
  to: number,
): boolean {
  const maxPos = doc.content.size;
  const clampedFrom = Math.max(0, Math.min(from, maxPos));
  const clampedTo = Math.max(clampedFrom, Math.min(to, maxPos));

  if (clampedFrom === clampedTo) {
    const $pos = doc.resolve(clampedFrom);
    for (let d = $pos.depth; d >= 1; d -= 1) {
      const ancestor = $pos.node(d);
      if (ancestor.type.name === 'paragraph') {
        return matchParagraphTransclusion(ancestor) !== null;
      }
    }
    return false;
  }

  let found = false;
  doc.nodesBetween(clampedFrom, clampedTo, (node) => {
    if (found) return false;
    if (node.type.spec.code || node.type.name === 'code_block' || node.type.name === 'fence') {
      return false;
    }
    if (node.type.name === 'paragraph') {
      if (matchParagraphTransclusion(node) !== null) {
        found = true;
      }
      return false;
    }
    return true;
  });
  return found;
}

function transactionTouchesTransclusion(
  tr: Transaction,
  oldSet: DecorationSet,
  oldState: EditorState,
  newState: EditorState,
): boolean {
  if (tr.steps.length === 0) return false;

  let touched = false;
  for (let i = 0; i < tr.mapping.maps.length && !touched; i += 1) {
    const stepMap = tr.mapping.maps[i]!;
    const invBefore = tr.mapping.slice(0, i).invert();
    const toFinal = tr.mapping.slice(i + 1);

    stepMap.forEach((oldStart, oldEnd, newStart, newEnd) => {
      if (touched) return;
      const origFrom = Math.max(0, Math.min(invBefore.map(oldStart, -1), oldState.doc.content.size));
      const origTo = Math.max(origFrom, Math.min(invBefore.map(oldEnd, 1), oldState.doc.content.size));
      const finalFrom = Math.max(0, Math.min(toFinal.map(newStart, -1), newState.doc.content.size));
      const finalTo = Math.max(finalFrom, Math.min(toFinal.map(newEnd, 1), newState.doc.content.size));

      if (origFrom < origTo && oldSet.find(origFrom, origTo).length > 0) {
        touched = true;
        return;
      }
      if (
        rangeContainsTransclusionParagraph(oldState.doc, origFrom, origTo)
        || rangeContainsTransclusionParagraph(newState.doc, finalFrom, finalTo)
      ) {
        touched = true;
      }
    });
  }

  return touched;
}

export function buildTransclusionDecorations(
  doc: ProseNode,
  options: TransclusionPluginOptions = {},
  rebuildGen = 0,
): DecorationSet {
  const matches = findTransclusionMatches(doc);
  if (matches.length === 0) return DecorationSet.empty;

  const decorations = matches.map((match) =>
    Decoration.widget(
      match.widgetPos,
      () => createTransclusionWidgetDOM(match, options),
      {
        side: -1,
        key: `${match.key}@${cacheInvalidationEpoch}:${rebuildGen}`,
        ignoreSelection: true,
        stopEvent: (event) =>
          event.target instanceof Element &&
          Boolean(event.target.closest('.crepe-transclusion-jump-btn')),
        destroy: (node) => {
          const disposable = node as HTMLElement & { __dsDispose?: () => void };
          disposable.__dsDispose?.();
        },
      },
    ),
  );

  return DecorationSet.create(doc, decorations);
}

export function createTransclusionProsePlugin(
  options: TransclusionPluginOptions = {},
): Plugin<DecorationSet> {
  let boundView: EditorView | null = null;
  let domComposing = false;
  let rebuildGen = 0;

  const isComposing = (): boolean => Boolean(domComposing || boundView?.composing);

  return new Plugin<DecorationSet>({
    key: transclusionPluginKey,
    view(editorView) {
      boundView = editorView;
      return {
        destroy() {
          if (boundView === editorView) {
            boundView = null;
          }
          domComposing = false;
        },
      };
    },
    state: {
      init: (_config, state) => buildTransclusionDecorations(state.doc, options, rebuildGen),
      apply: (tr, oldSet, oldState, newState) => {
        const meta = tr.getMeta(transclusionPluginKey) as TransclusionPluginMeta | undefined;
        if (meta?.forceRebuild) {
          if (isComposing()) {
            return oldSet.map(tr.mapping, newState.doc);
          }
          rebuildGen += 1;
          return buildTransclusionDecorations(newState.doc, options, rebuildGen);
        }

        if (!tr.docChanged) {
          return oldSet;
        }

        if (isComposing() || Boolean(tr.getMeta('composition'))) {
          return oldSet.map(tr.mapping, newState.doc);
        }

        if (!transactionTouchesTransclusion(tr, oldSet, oldState, newState)) {
          return oldSet.map(tr.mapping, newState.doc);
        }

        return buildTransclusionDecorations(newState.doc, options, rebuildGen);
      },
    },
    props: {
      decorations(state) {
        return transclusionPluginKey.getState(state) ?? DecorationSet.empty;
      },
      handleDOMEvents: {
        compositionstart() {
          domComposing = true;
          return false;
        },
        compositionend(view) {
          domComposing = false;
          queueMicrotask(() => {
            if (view.isDestroyed || view.composing || domComposing) return;
            const tr = view.state.tr
              .setMeta(transclusionPluginKey, { forceRebuild: true } satisfies TransclusionPluginMeta)
              .setMeta('addToHistory', false);
            view.dispatch(tr);
          });
          return false;
        },
      },
    },
  });
}

/**
 * Milkdown `$prose` plugin factory for non-intrusive `![[...]]` note/section/block transclusion.
 */
export function createTransclusionPlugin(options: TransclusionPluginOptions = {}) {
  return $prose(() => createTransclusionProsePlugin(options));
}

export const transclusionPlugin = createTransclusionPlugin;
