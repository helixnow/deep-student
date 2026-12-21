import i18n from '@/i18n';
import { unified } from 'unified';
import remarkParse from 'remark-parse';

export const DEFAULT_INITIAL_LINE_WINDOW = 600;
export const MIN_INITIAL_LINE_WINDOW = 100;
export const MAX_INITIAL_LINE_WINDOW = 5000;
export const DEFAULT_LOAD_MORE_PRELOAD_PX = 1200;

export type MarkdownWindow = {
  loadedMarkdown: string;
  loadedLineCount: number;
  totalLineCount: number;
  hasMore: boolean;
};

export type MarkdownLoadMoreResult = MarkdownWindow;

export type ViewportMetrics = {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
};

const FENCE_RE = /^(`{3,}|~{3,})/;
const DISPLAY_MATH_RE = /^\$\$$/;
const TABLE_SEPARATOR_RE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/;
const LIST_MARKER_RE = /^\s*(?:[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)/;
const HTML_BLOCK_START_RE = /^<(div|section|article|table|details|ul|ol|li|pre|blockquote|math)(?:\s|>|$)/i;

export function clampInitialLineWindow(value: unknown): number {
  if (value === undefined || value === null) {
    return DEFAULT_INITIAL_LINE_WINDOW;
  }

  const parsed = typeof value === 'number' ? value : Number.parseFloat(String(value).trim());
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_INITIAL_LINE_WINDOW;
  }

  const floored = Math.floor(parsed);
  return Math.min(MAX_INITIAL_LINE_WINDOW, Math.max(MIN_INITIAL_LINE_WINDOW, floored));
}

export function getLoadMoreLineChunk(initialLineWindow: number): number {
  return Math.max(300, Math.floor(clampInitialLineWindow(initialLineWindow) / 2));
}

export function shouldWindowMarkdown(totalLineCount: number, initialLineWindow: number): boolean {
  const initial = clampInitialLineWindow(initialLineWindow);
  return totalLineCount > initial + getLoadMoreLineChunk(initial);
}

export function createMarkdownWindow(markdown: string, requestedLines: number): MarkdownWindow {
  const lines = markdown.split('\n');
  const totalLineCount = lines.length;
  const requestedBoundary = Math.min(clampInitialLineWindow(requestedLines), totalLineCount);
  const loadedLineCount = adjustMarkdownBoundary(lines, requestedBoundary);

  return {
    loadedMarkdown: lines.slice(0, loadedLineCount).join('\n'),
    loadedLineCount,
    totalLineCount,
    hasMore: loadedLineCount < totalLineCount,
  };
}

export function expandMarkdownWindow(
  originalMarkdown: string,
  currentLoadedMarkdown: string,
  loadedLineCount: number,
  linesToAppend: number,
): MarkdownLoadMoreResult {
  const lines = originalMarkdown.split('\n');
  const totalLineCount = lines.length;
  const appendCount = Math.max(0, Math.floor(Number(linesToAppend)));
  const safeLoadedLineCount = Math.min(Math.max(0, loadedLineCount), totalLineCount);
  const requestedBoundary = Math.min(safeLoadedLineCount + appendCount, totalLineCount);
  const nextBoundary = adjustMarkdownBoundary(lines, requestedBoundary);
  const appendedLines = lines.slice(safeLoadedLineCount, nextBoundary);
  const loadedMarkdown = joinWindowWithSuffixLines(currentLoadedMarkdown, appendedLines, safeLoadedLineCount > 0);

  return {
    loadedMarkdown,
    loadedLineCount: nextBoundary,
    totalLineCount,
    hasMore: nextBoundary < totalLineCount,
  };
}

export function composeWindowedSave(
  editorMarkdown: string,
  originalMarkdown: string,
  loadedLineCount: number,
  hasMore: boolean,
): string {
  if (!hasMore) {
    return editorMarkdown;
  }

  const originalLines = originalMarkdown.split('\n');
  const safeLoadedLineCount = Math.min(Math.max(0, loadedLineCount), originalLines.length);
  const suffixLines = originalLines.slice(safeLoadedLineCount);
  if (suffixLines.length === 0) {
    return editorMarkdown;
  }

  return joinWindowWithSuffixLines(editorMarkdown, suffixLines, safeLoadedLineCount > 0);
}

/** Retain edits made while the parent fetched/expanded a window (its backing cursor already advanced). */
export function mergeExpandedMarkdown(source: string, current: string, expanded: string): string {
  if (current === source) return expanded;
  if (expanded === source) return current;
  if (expanded.startsWith(`${source}\n`)) return current + expanded.slice(source.length);
  // Empty source can represent a window containing no lines (the parent's join omits a separator).
  if (!source) return current ? `${current}\n${expanded}` : expanded;
  throw new Error(i18n.t('notes:fullDocument.errors.window_changed'));
}

export function shouldRequestLoadMore(
  metrics: ViewportMetrics,
  preloadPx = DEFAULT_LOAD_MORE_PRELOAD_PX,
): boolean {
  const safePreloadPx = Math.max(0, Math.floor(Number(preloadPx) || 0));
  return metrics.scrollTop + metrics.clientHeight >= metrics.scrollHeight - safePreloadPx;
}

/**
 * 合并窗口内容（可能已被编辑器修改）与同一原始行数组的后续行切片。
 *
 * N02（2026-09-07 审阅）：两个相邻行切片之间的分隔符恒为恰好一个 '\n'
 * （窗口末行与 suffix 首行之间的那个原换行）。不能用 left 是否以 '\n'
 * 结尾猜测——左片末行为空行时 left 已以 '\n' 结尾，猜测会吞掉边界换行，
 * 无修改 round-trip 不再保持原文。按行数组传递（而非 join 后的字符串）
 * 同时消除「right === "" 是没有行还是单个空行」的歧义。
 */
function joinWindowWithSuffixLines(left: string, rightLines: string[], hasLeftLines = true): string {
  if (rightLines.length === 0) {
    return left;
  }
  const right = rightLines.join('\n');
  if (!hasLeftLines && !left) {
    return right;
  }
  return `${left}\n${right}`;
}

function adjustMarkdownBoundary(lines: string[], requestedBoundary: number): number {
  let boundary = Math.min(Math.max(0, requestedBoundary), lines.length);
  const containers = protectedContainerSpans(lines);

  for (let guard = 0; guard < lines.length && boundary < lines.length; guard += 1) {
    const nextBoundary = Math.max(
      boundary,
      extendFenceBoundary(lines, boundary),
      extendDisplayMathBoundary(lines, boundary),
      extendHtmlBoundary(lines, boundary),
      extendTableBoundary(lines, boundary),
      extendContinuationBoundary(lines, boundary),
      ...containers.filter(span => span.start < boundary && boundary < span.end).map(span => span.end),
    );

    if (nextBoundary === boundary) {
      break;
    }
    boundary = Math.min(nextBoundary, lines.length);
  }

  return boundary;
}

const boundaryParser = unified().use(remarkParse);
/** Source positions keep lazy/nested quote bodies and whole layout envelopes
 * together. Fenced/escaped delimiter lookalikes are not root paragraphs. */
function protectedContainerSpans(lines: string[]): Array<{ start: number; end: number }> {
  const source = lines.join('\n');
  if (!/^(?: {0,3}>|:::ds-columns|<!-- ds:block-id=)/m.test(source)) return [];
  const nodes = boundaryParser.parse(source).children;
  const spans: Array<{ start: number; end: number }> = [];
  const marker = (node: typeof nodes[number]) => node.type === 'paragraph' && node.children.length === 1
    && node.children[0].type === 'text' && node.position
    && source.slice(node.position.start.offset, node.position.end.offset) === node.children[0].value
      ? node.children[0].value : '';
  let columnsStart: number | undefined;
  let columnsDepth = 0;
  nodes.forEach((node, index) => {
    if (!node.position) return;
    if (node.type === 'blockquote') spans.push({ start: node.position.start.line - 1, end: node.position.end.line });
    const delimiter = marker(node);
    if (delimiter.startsWith(':::ds-columns')) {
      if (columnsDepth++ === 0) columnsStart = node.position.start.line - 1;
    } else if (delimiter === ':::end-ds-columns' && columnsDepth > 0 && --columnsDepth === 0) {
      spans.push({ start: columnsStart!, end: node.position.end.line });
      columnsStart = undefined;
    }
    if (node.type === 'html' && /^<!-- ds:block-id=[A-Za-z0-9_-]+ -->\s*$/.test(node.value) && nodes[index + 1]?.position) {
      spans.push({ start: node.position.start.line - 1, end: nodes[index + 1].position!.end.line });
    }
  });
  if (columnsStart !== undefined) spans.push({ start: columnsStart, end: lines.length });
  return spans;
}

function extendFenceBoundary(lines: string[], boundary: number): number {
  let openFence: string | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    if (i >= boundary && !openFence) return boundary;
    const trimmed = lines[i].trim();
    const marker = FENCE_RE.exec(trimmed)?.[0];
    if (!marker) continue;
    if (!openFence) {
      if (marker[0] === '`' && trimmed.includes('`', marker.length)) continue;
      openFence = marker;
    } else if (trimmed === marker && marker.startsWith(openFence)) {
      // Literal shorter fences and info strings inside an example are code.
      openFence = null;
      if (i >= boundary) return i + 1;
    }
  }
  return lines.length;
}

function extendDisplayMathBoundary(lines: string[], boundary: number): number {
  let inMath = false;
  for (let i = 0; i < boundary; i += 1) {
    if (DISPLAY_MATH_RE.test(lines[i].trim())) {
      inMath = !inMath;
    }
  }

  if (!inMath) {
    return boundary;
  }

  for (let i = boundary; i < lines.length; i += 1) {
    if (DISPLAY_MATH_RE.test(lines[i].trim())) {
      return i + 1;
    }
  }
  return lines.length;
}

function extendHtmlBoundary(lines: string[], boundary: number): number {
  let openTag: string | null = null;

  for (let i = 0; i < boundary; i += 1) {
    const trimmed = lines[i].trim();
    if (!openTag) {
      const match = trimmed.match(HTML_BLOCK_START_RE);
      if (match && !trimmed.includes(`</${match[1].toLowerCase()}>`)) {
        openTag = match[1].toLowerCase();
      }
      continue;
    }

    if (trimmed === '' || trimmed.toLowerCase().includes(`</${openTag}>`)) {
      openTag = null;
    }
  }

  if (!openTag) {
    return boundary;
  }

  for (let i = boundary; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed === '' || trimmed.toLowerCase().includes(`</${openTag}>`)) {
      return i + 1;
    }
  }
  return lines.length;
}

function extendTableBoundary(lines: string[], boundary: number): number {
  const previousIndex = boundary - 1;
  const nextIndex = boundary;
  if (!isTableCandidate(lines[previousIndex]) && !isTableCandidate(lines[nextIndex])) {
    return boundary;
  }

  let start = Math.max(0, previousIndex);
  while (start > 0 && isTableCandidate(lines[start - 1])) {
    start -= 1;
  }

  let end = Math.max(nextIndex, start);
  while (end < lines.length && isTableCandidate(lines[end])) {
    end += 1;
  }

  const tableLines = lines.slice(start, end);
  const hasSeparator = tableLines.some((line) => TABLE_SEPARATOR_RE.test(line));
  const cutsTable = hasSeparator && start < boundary && boundary < end;
  return cutsTable ? end : boundary;
}

function extendContinuationBoundary(lines: string[], boundary: number): number {
  const previous = lines[boundary - 1] ?? '';
  const next = lines[boundary] ?? '';

  if (!isContinuationLine(next) && !continuesListThroughBlank(lines, boundary)) {
    return boundary;
  }

  const previousLooksStructured = isListLike(previous) || isContinuationLine(previous) || previous.trim() === '';
  const nextStartsStructured = isListLike(next) || next.trim() === '' || isIndentedContinuation(next);
  if (!previousLooksStructured && !nextStartsStructured) {
    return boundary;
  }

  let end = boundary;
  while (end < lines.length) {
    const line = lines[end];
    const following = lines[end + 1] ?? '';
    if (isContinuationLine(line)) {
      end += 1;
      continue;
    }
    if (line.trim() === '' && (isContinuationLine(following) || isListLike(following))) {
      end += 1;
      continue;
    }
    break;
  }
  return end;
}

function isTableCandidate(line: string | undefined): boolean {
  return typeof line === 'string' && line.includes('|') && line.trim().length > 0;
}

function isContinuationLine(line: string): boolean {
  return isIndentedContinuation(line) || isListLike(line) || line.trim().startsWith('>');
}

function isIndentedContinuation(line: string): boolean {
  return /^( {2,}|\t)/.test(line);
}

function isListLike(line: string): boolean {
  return LIST_MARKER_RE.test(line);
}

function continuesListThroughBlank(lines: string[], boundary: number): boolean {
  const previous = lines[boundary - 1] ?? '';
  const next = lines[boundary] ?? '';
  const following = lines[boundary + 1] ?? '';
  return previous.trim() === '' && next.trim() === '' && (isListLike(following) || isContinuationLine(following));
}
