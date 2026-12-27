/**
 * 将简单 Markdown 列表/标题解析为节点森林（供粘贴为子树）
 *
 * 支持：
 * - 无序（- * + • ‣ ◦）/ 有序（1. 1)）列表与 # 标题层级；
 * - 任务列表 `- [ ]` / `- [x]`（解析为节点 completed 状态）；
 * - tab 缩进与 2/3/4 空格等任意缩进步长（按整篇文本的缩进公约数自适应）；
 * - 无标记的缩进续行并入上一节点（`> ` 前缀会被剥离，成为备注）；
 * - 代码围栏（``` / ~~~）及成对的独行 $$ 公式并入上一节点备注，块内的 `- x` 不成节点；
 * - 节点标题去掉行内标记（**粗体** / __粗体__ / `代码` / [链接](url)），整行粗体转为粗体样式；
 *   `$…$` 公式原样保留（节点支持 LaTeX 渲染）。
 */

import i18n from 'i18next';
import katex from 'katex';
import 'katex/contrib/mhchem';
import { nanoid } from 'nanoid';
import type { MindMapNode } from '../types';

const MAX_PASTE_DEPTH = 100;
const MAX_PASTE_NODES = 10000;
const MAX_CONFLICT_LENGTH = 4096;
const MAX_CONFLICT_CHARS = 512 * 1024;

export interface MarkdownOutline {
  readonly rawLines: readonly string[];
  readonly fenced: readonly (FencedLine | undefined)[];
}

function outlineLines(text: string): string[] {
  // 空标题与任务仍有分隔空格，公式的尾随空格也要保留至块归属确定。
  return text.split(/\r\n?|\n/).map(line => line.replace(/\t/g, '    '));
}

function scanMarkdown(text: string): MarkdownOutline {
  const rawLines = outlineLines(text);
  return { rawLines, fenced: markFencedLines(rawLines) };
}

export function looksLikeMarkdownList(text: string): boolean {
  return isList(scanMarkdown(text));
}

interface PreparedPaste {
  firstLine: string;
  markdown: MarkdownOutline;
}

// 只有大纲输入框会把纯文本首行接到光标处。降级前后共用一次校验预算。
function* readPaste(text: string, editor?: { html: string }): Generator<void, PreparedPaste | null> {
  const check = createFormulaCheck();
  function* scan(source: string) {
    const rawLines = outlineLines(source);
    return { rawLines, fenced: yield* scanFences(rawLines, false, check) };
  }

  const markdown = yield* scan(text);
  if (isList(markdown)) return { markdown, firstLine: '' };
  if (!editor) return null;
  const html = htmlOutlineToMarkdown(editor.html);
  if (html) return { markdown: yield* scan(html), firstLine: '' };
  const lines = text.split(/\r\n?|\n/);
  const first = lines.findIndex(line => line.trim());
  if (first < 0 || !lines.slice(first + 1).some(line => line.trim())) return null;
  // 只整理普通行，不能把已识别公式里的空行、行末转义和相对缩进裁掉。
  if (!markdown.fenced[first]) {
    const rawLines = markdown.rawLines.slice(first + 1);
    const fenced = markdown.fenced.slice(first + 1);
    return {
      firstLine: lines[first],
      markdown: { rawLines: rawLines.map((line, i) => fenced[i] ? line : line.trim()), fenced },
    };
  }
  const rest = lines.slice(first + 1).map(line => line.trim()).filter(Boolean).join('\n');
  return { firstLine: lines[first], markdown: yield* scan(rest) };
}

/** 普通粘贴同步完成。大量有歧义的公式逐段校验，期间允许浏览器处理输入。 */
export function prepareMarkdownPaste(text: string, editor?: { html: string; isCurrent: () => boolean }) {
  const scan = readPaste(text, editor);
  function advance(): PreparedPaste | null | Promise<PreparedPaste | null> {
    const deadline = performance.now() + 8;
    let step = scan.next();
    while (!step.done) {
      if (performance.now() >= deadline) {
        return new Promise<void>(resolve => setTimeout(resolve, 0)).then(() =>
          editor && !editor.isCurrent() ? null : advance());
      }
      step = scan.next();
    }
    return step.value;
  }
  return advance();
}

function isList({ rawLines, fenced }: MarkdownOutline): boolean {
  const lines = rawLines.filter((line, index) => !fenced[index] && line.trim().length > 0);
  if (lines.length === 0) return false;

  // 单行也识别显式列表项 / 标题（如 `- item`），粘贴为单个节点
  if (lines.length === 1) {
    return /^\s*(?:[-*+•‣◦]|#{1,6}|\d+[.)])\s/.test(lines[0]);
  }

  let bulletOrHeading = 0;
  let ordered = 0;
  for (const line of lines) {
    if (/^\s*(?:[-*+•‣◦]|#{1,6})\s/.test(line)) {
      bulletOrHeading += 1;
    } else if (/^\s*\d+[.)]\s/.test(line)) {
      ordered += 1;
    }
  }

  // 无序/标题：≥2 行，或 1 行 + 缩进续行
  if (bulletOrHeading >= 2) return true;
  if (bulletOrHeading >= 1 && lines.some((l) => /^\s{2,}\S/.test(l))) return true;

  // 编号后有分隔空格即可为空项，但仍要求每行都是标题或列表项，避免误判带续写的散文。
  if (ordered + bulletOrHeading === lines.length) return true;

  // 纯文本大纲常只有缩进，没有项目符号；要求至少一行顶格、一行缩进。
  const hasRootLine = lines.some((line) => /^\S/.test(line));
  const hasIndentedLine = lines.some((line) => /^\s{2,}\S/.test(line));
  if (bulletOrHeading === 0 && ordered === 0 && hasRootLine && hasIndentedLine) return true;

  return false;
}

/**
 * 从办公文档/网页剪贴板 HTML 中提取标题与列表，转换成现有 Markdown 树解析器可读的文本。
 * 返回 null 表示 HTML 不包含可识别的结构，调用方应保留普通行内粘贴。
 */
export function htmlOutlineToMarkdown(html: string): string | null {
  if (!html.trim() || typeof DOMParser === 'undefined') return null;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const lines: string[] = [];

  const cleanText = (value: string | null | undefined) =>
    (value ?? '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();

  const appendList = (list: Element, depth: number) => {
    const ordered = list.tagName.toLowerCase() === 'ol';
    const items = Array.from(list.children).filter(
      (child) => child.tagName.toLowerCase() === 'li',
    );
    items.forEach((item, index) => {
      const clone = item.cloneNode(true) as Element;
      clone.querySelectorAll('ul, ol').forEach((nested) => nested.remove());
      const text = cleanText(clone.textContent);
      if (text) {
        const marker = ordered ? `${index + 1}.` : '-';
        lines.push(`${'  '.repeat(depth)}${marker} ${text}`);
      }
      Array.from(item.children)
        .filter((child) => /^(UL|OL)$/i.test(child.tagName))
        .forEach((nested) => appendList(nested, depth + 1));
    });
  };

  const appendElement = (element: Element) => {
    const heading = element.tagName.match(/^H([1-6])$/i);
    if (heading) {
      const text = cleanText(element.textContent);
      if (text) lines.push(`${'#'.repeat(Number(heading[1]))} ${text}`);
      return;
    }
    if (/^(UL|OL)$/i.test(element.tagName)) {
      appendList(element, 0);
      return;
    }

    // 办公文档可能会把列表复制成带 mso-list/MsoListParagraph 的段落。
    if (element.tagName.toLowerCase() === 'p') {
      const className = element.getAttribute('class') ?? '';
      const style = element.getAttribute('style') ?? '';
      if (/MsoListParagraph/i.test(className) || /mso-list/i.test(style)) {
        const margin = Number(style.match(/margin-left:\s*([\d.]+)pt/i)?.[1] ?? 0);
        const depth = Math.max(0, Math.round(margin / 36) - 1);
        const text = cleanText(element.textContent).replace(/^[-*+•‣◦]\s*/, '');
        if (text) lines.push(`${'  '.repeat(depth)}- ${text}`);
      }
      return;
    }

    Array.from(element.children).forEach(appendElement);
  };

  Array.from(doc.body.children).forEach(appendElement);

  return lines.length > 0 ? lines.join('\n') : null;
}

interface ParsedLine {
  level: number;
  text: string;
  /** 整行是 **粗体** / __粗体__ */
  bold?: boolean;
  /** 任务列表项：`- [ ]` → false，`- [x]` → true；非任务项为 undefined */
  completed?: boolean;
}

/**
 * 根据整篇文本实际出现的缩进宽度推断缩进步长（公约数）。
 * 兼容 2/3/4 空格与 tab（tab 已预先展开为 4 空格）；无缩进时默认 2。
 */
function computeIndentUnit(indents: number[]): number {
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  let unit = 0;
  for (const indent of indents) {
    if (indent > 0) unit = gcd(unit, indent);
  }
  return unit > 0 ? unit : 2;
}

// 用行内代码保护普通标题开头的任务标记。
export function formatMarkdownListItem(text: string, completed?: boolean): string {
  if (typeof completed === 'boolean') return `- [${completed ? 'x' : ' '}] ${text}`;
  return '- ' + text.replace(/^(\s*)(\[[ xX]\])(?=\s|$)/, '$1`$2`');
}

// 解析前会去掉行尾空格，单独的标记也需可逆。已有反斜线只增减一层。
const NOTE_MARKER = /^\\*(?:(?:[-*+•‣◦]|\d+[.)])(?:\s|$)|>)/;

export function escapeMarkdownNoteLine(line: string): string {
  const text = line.trimStart();
  // 单独未配对的分隔符用引用续行，避免与另一个节点的公式配对。
  if (text.trimEnd() === '$$') return '> ' + line;
  return NOTE_MARKER.test(text) ? line.slice(0, line.length - text.length) + '\\' + text : line;
}

function unescapeContinuationLine(line: string): string {
  return line.startsWith('\\') && NOTE_MARKER.test(line) ? line.slice(1) : line;
}

/** 提取任务列表标记：`[ ] 文本` / `[x] 文本` → { completed, text } */
function extractTaskMarker(text: string): { text: string; completed?: boolean } {
  const taskMatch = text.match(/^\[([ xX])\]\s(.*)$/);
  if (!taskMatch) return { text };
  return { text: taskMatch[2], completed: taskMatch[1] !== ' ' };
}

const FENCE_RE = /^\s*(`{3,}|~{3,})/;
const OUTLINE_BOUNDARY = /^\s*(?:#{1,6}|[•‣◦]|\d+[.)]|[-+*]\s+\[[ xX]\])(?:\s|$)/;

type FencedLine = 'code' | 'unclosed' | { mathIndent: string };

// 任务或编号只有在数学环境内才可能是公式行。子题代码示例中的命令不参与配对。
// 环境名、分组和参数由公式引擎校验。
function insideMath(lines: string[]): boolean {
  const ticks = new Map<number, number[]>();
  let offset = 0;
  for (const line of lines) {
    for (const match of line.matchAll(/`+/g)) {
      const width = match[0].length;
      const positions = ticks.get(width) ?? [];
      positions.push(offset + match.index);
      ticks.set(width, positions);
    }
    offset += line.length;
  }
  for (const positions of ticks.values()) positions.reverse();
  offset = 0;
  let depth = 0;
  let codeEnd = 0;
  let crossed = false;
  for (const line of lines) {
    if (OUTLINE_BOUNDARY.test(line)) {
      if (depth <= 0) return false;
      crossed = true;
    }
    for (const { 0: token, index } of line.matchAll(/\\verb(?:\*|(?![a-zA-Z@]))(.).*?\1|\\(?:[a-zA-Z@]+|.)|%.*|`+/g)) {
      const pos = offset + index;
      if (pos < codeEnd) continue;
      if (token === '\\begin') depth++;
      if (token === '\\end') depth--;
      if (crossed && token[0] === '`') {
        const positions = ticks.get(token.length);
        while (positions?.length && positions.at(-1)! <= pos) positions.pop();
        const close = positions?.pop();
        if (close !== undefined) codeEnd = close + token.length;
      }
    }
    offset += line.length;
  }
  return depth === 0;
}

// 仅在简单对齐式及参数为纯字母数字的分式中复用等宽编号的校验结果。
// 缓存键不参与渲染，首次校验始终使用原始正文。
function formulaKey(body: string): string {
  if (!/\d/.test(body)) return body;
  const plain = body.replace(/\\(?:begin|end)\{aligned\}|\\\\(?!\s*(?:\[|%))|\\[dt]?frac\s*\{[a-zA-Z0-9]+\}\s*\{[a-zA-Z0-9]+\}/g, '');
  return /[^a-zA-Z0-9 \n%#+&=.,[\]`-]/.test(plain) ? body : body.replace(/\d/g, '0');
}

function createFormulaCheck() {
  const checks = new Map<string, boolean>();
  let remaining = MAX_CONFLICT_CHARS;
  return (lines: string[]) => {
    const body = lines.join('\n');
    const key = formulaKey(body);
    const cached = checks.get(key);
    if (cached !== undefined) return cached;
    if (body.length > remaining || body.includes('$$') || !insideMath(lines)) return false;
    remaining -= body.length;
    let valid = false;
    try {
      katex.renderToString(body.trim(), {
        displayMode: true, strict: false, trust: false, throwOnError: true, maxExpand: 1000,
      });
      valid = true;
    } catch {
      // 无法确认公式时保留子题和完成状态。
    }
    checks.set(key, valid);
    return valid;
  };
}

/** 文件导出、层级判断和备注清理共用块边界。未配对的 $$ 不影响后续列表。 */
export function markFencedLines(lines: string[], inNote = false): (FencedLine | undefined)[] {
  const scan = scanFences(lines, inNote);
  let step = scan.next();
  while (!step.done) step = scan.next();
  return step.value;
}

function* scanFences(lines: string[], inNote: boolean, checkFormula?: ReturnType<typeof createFormulaCheck>) {
  const fenced = new Array<FencedLine | undefined>(lines.length);
  let open: string | null = null;
  let codeStart = -1;
  let listIndent = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.match(FENCE_RE)?.[1];
    if (open) {
      fenced[i] = 'code';
      if (fence && fence[0] === open[0] && fence.length >= open.length && line.trim() === fence) open = null;
    } else if (fence) {
      codeStart = i;
      fenced[i] = 'code';
      open = fence;
    } else if (line.trim() === '$$') {
      const mathIndent = line.match(/^\s*/)?.[0] ?? '';
      let hasBody = false;
      const prefix = mathIndent.slice(0, Math.max(0, listIndent) + 2);
      const body: string[] = [];
      let size = 0;
      let crossesOutline = false;
      for (let end = i + 1; end < lines.length; end++) {
        const next = lines[end];
        const value = next.trim();
        if (value === '$$') {
          if (next.trimEnd() !== mathIndent + '$$') break;
          if (crossesOutline) {
            yield;
            checkFormula ??= createFormulaCheck();
            if (!checkFormula(body)) break;
          }
          fenced.fill({ mathIndent }, i, end + 1);
          i = end;
          break;
        }
        if (!inNote && size <= MAX_CONFLICT_LENGTH) {
          const content = next.startsWith(prefix) ? next.slice(prefix.length) : next;
          size += content.length + (body.length ? 1 : 0);
          if (size <= MAX_CONFLICT_LENGTH) body.push(content);
        }
        if (!inNote && OUTLINE_BOUNDARY.test(next)) {
          if (value.startsWith('#') || next.length - next.trimStart().length < mathIndent.length) break;
          crossesOutline = true;
        }
        if (crossesOutline && size > MAX_CONFLICT_LENGTH) break;
        if (!value) continue;
        // 列表内的退级项和同级新项不能被未闭合的公式吸收。
        const operator = next.match(/^(\s*)[-+*]\s/);
        if (!inNote && operator && listIndent >= 0 &&
          (operator[1].length < mathIndent.length || (!hasBody && operator[1].length <= listIndent))) break;
        // 有正文后才允许用波浪号表示公式间距，不能借用后面节点的代码围栏。
        if (FENCE_RE.test(next) && !(hasBody && /^~{3,}$/.test(value))) break;
        hasBody = true;
      }
    } else if (/^#{1,6}\s/.test(line)) {
      listIndent = -1;
    } else {
      const item = line.match(/^(\s*)(?:[-+*•‣◦]|\d+[.)])\s/);
      if (item) listIndent = item[1].length;
    }
  }
  if (open) fenced.fill('unclosed', codeStart);
  return fenced;
}

/** 节点标题去行内 Markdown 标记与 HTML 换行标签；`$…$` 公式段原样保留 */
export function stripInlineMarkdown(text: string): { text: string; bold: boolean } {
  const normalized = text.replace(/<br\s*\/?>/gi, ' ').trim();
  const wholeBold = normalized.match(/^(\*\*|__)(?=\S)(.+?)(?<=\S)\1$/);
  const source = wholeBold && !/(\*\*|__)/.test(wholeBold[2]) ? wholeBold[2] : normalized;
  // 粗体可能包住公式（**$k|A|$**），对整串处理；LaTeX 里不会出现 ** / __
  const stripped = source
    .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, '$2')
    .split(/(\$\$[^$]+\$\$|\$[^$\n]+\$)/)
    .map((part, index) => (index % 2 === 1
      ? part
      : part
          .replace(/`([^`]+)`/g, '$1')
          .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')))
    .join('')
    .trim();
  return { text: stripped || normalized || text, bold: Boolean(wholeBold) && source !== normalized };
}

/** 清理节点备注行中的 `<br />` 与行内 Markdown 标记，同时完整保留代码围栏与 `$…$` 公式 */
function cleanNoteLines(lines: string[]): string | undefined {
  const fenced = markFencedLines(lines, true);
  const cleaned: string[] = [];
  for (const [index, rawLine] of lines.entries()) {
    if (fenced[index]) {
      cleaned.push(rawLine);
      continue;
    }
    const expanded = rawLine.trimEnd().replace(/<br\s*\/?>/gi, '\n').replace(/\\$/, '');
    let indent = rawLine.match(/^\s*/)?.[0] ?? '';
    for (const seg of expanded.split('\n')) {
      const trimmed = seg.trim();
      if (!trimmed) continue;
      cleaned.push(indent + stripInlineMarkdown(trimmed).text);
      indent = '';
    }
  }
  return cleaned.length > 0 ? cleaned.join('\n') : undefined;
}

function parseMarkdownLines({ rawLines, fenced }: MarkdownOutline): ParsedLine[] {
  // 结构判断（标记探测、缩进推断）只看围栏外的行
  const lines = rawLines.filter((_, index) => !fenced[index]);
  const parsed: ParsedLine[] = [];
  let lastHeadingLevel = 0;
  let noteIndent = 2;
  const hasExplicitMarkers = lines.some((line) =>
    /^\s*(?:#{1,6}\s+|[-*+•‣◦]\s+|\d+[.)]\s+)/.test(line),
  );

  // 预扫描所有会生成节点的行的缩进宽度，推断缩进步长（tab / 3 空格等容错）
  const indentSamples: number[] = [];
  for (const line of lines) {
    if (!line) continue;
    const marked = line.match(/^(\s*)(?:[-*+•‣◦]|\d+[.)])\s/);
    if (marked) {
      indentSamples.push(marked[1].length);
    } else if (!hasExplicitMarkers) {
      const plain = line.match(/^(\s*)\S/);
      if (plain) indentSamples.push(plain[1].length);
    }
  }
  const indentUnit = computeIndentUnit(indentSamples);
  const indentToLevel = (indent: number): number =>
    indent <= 0 ? 0 : Math.round(indent / indentUnit);

  for (let index = 0; index < rawLines.length; index += 1) {
    const raw = rawLines[index];
    const block = fenced[index];
    if (block) {
      if (typeof block === 'object' && parsed.length === 0) {
        parsed.push({ level: 0, text: i18n.t('mindmap:import.unnamedTopic') });
      }
      // 只去掉公式块随大纲导出时增加的缩进，保留矩阵行内的空格和反斜线。
      const prefix = typeof block === 'object' ? block.mathIndent.slice(0, noteIndent) : '';
      const line = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
      if (parsed.length > 0) parsed[parsed.length - 1].text += '\n' + line;
      continue;
    }
    if (!raw.trim()) continue;

    const headingMatch = raw.match(/^(#{1,6})\s(.*)$/);
    if (headingMatch) {
      const level = headingMatch[1].length - 1;
      lastHeadingLevel = level;
      noteIndent = 2;
      parsed.push({ level, text: headingMatch[2] });
      continue;
    }

    const listMatch = raw.match(/^(\s*)(?:[-*+•‣◦]|\d+[.)])\s(.*)$/);
    if (listMatch) {
      const indent = listMatch[1].length;
      noteIndent = indent + 2;
      const level = lastHeadingLevel + 1 + indentToLevel(indent);
      const { text, completed } = extractTaskMarker(listMatch[2].trimStart() || listMatch[2]);
      parsed.push({ level, text, completed });
      continue;
    }

    if (!hasExplicitMarkers) {
      const indentMatch = raw.match(/^(\s*)(.+)$/);
      if (indentMatch) {
        parsed.push({
          level: indentToLevel(indentMatch[1].length),
          text: indentMatch[2],
        });
      }
      continue;
    }

    // 剪贴板用 `> ` 标记备注，正文没有文件导出添加的转义。
    if (parsed.length > 0) {
      const indentMatch = raw.match(/^(\s*)(.+)$/);
      if (!indentMatch) continue;
      const [, indent, content] = indentMatch;
      if (content.startsWith('>')) {
        parsed[parsed.length - 1].text += '\n' + content.replace(/^> ?/, '');
        continue;
      }
      const note = unescapeContinuationLine(content);
      // 转义行仅剥离大纲层级的缩进，保留备注自身的空格。
      const padding = note === content ? '' : indent.slice(noteIndent);
      parsed[parsed.length - 1].text += '\n' + padding + note;
    }
  }

  return parsed;
}

function createNodeFromLine(line: ParsedLine): MindMapNode {
  const parts = line.text.split('\n');
  const title = stripInlineMarkdown(parts[0] ?? '');
  return {
    id: `node_${nanoid(10)}`,
    text: title.text,
    note: parts.length > 1 ? cleanNoteLines(parts.slice(1)) : undefined,
    children: [],
    ...(title.bold ? { style: { fontWeight: 'bold' as const } } : {}),
    ...(line.completed !== undefined ? { completed: line.completed } : {}),
  };
}

/**
 * 解析 Markdown 列表/标题为节点森林（相对最小缩进归一化）。
 * 不创建虚拟根；返回的数组可直接作为某节点的 children 追加。
 */
export function markdownListToNodes(md: string | MarkdownOutline): MindMapNode[] {
  const parsed = parseMarkdownLines(typeof md === 'string' ? scanMarkdown(md) : md);
  if (parsed.length === 0) return [];

  const minLevel = Math.min(...parsed.map((line) => line.level));
  const roots: MindMapNode[] = [];
  const stack: { node: MindMapNode; level: number }[] = [];
  let nodeCount = 0;

  for (const line of parsed) {
    const level = line.level - minLevel;
    if (level > MAX_PASTE_DEPTH) {
      throw new Error(`Markdown depth exceeds maximum limit (${MAX_PASTE_DEPTH})`);
    }

    nodeCount += 1;
    if (nodeCount > MAX_PASTE_NODES) {
      throw new Error(`Node count exceeds maximum limit (${MAX_PASTE_NODES})`);
    }

    const newNode = createNodeFromLine(line);

    while (stack.length > 0 && stack[stack.length - 1].level >= level) {
      stack.pop();
    }

    if (stack.length === 0) {
      roots.push(newNode);
    } else {
      stack[stack.length - 1].node.children.push(newNode);
    }

    stack.push({ node: newNode, level });
  }

  return roots;
}
