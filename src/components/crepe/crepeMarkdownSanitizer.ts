/**
 * Crepe Markdown 纯函数清洗工具
 *
 * 负责：
 * 1. IME 空段落零宽占位符（U+200B）的剔除，避免序列化或隐藏保存时污染笔记；
 * 2. 初始化前规范化历史遗留的 asset:// URL（双重编码、双斜杠、绝对 notes_assets 路径还原为相对路径）；
 * 3. 基于真实 CommonMark + GFM + Math AST（unified / remark-parse）精准定位散文文本块，
 *    保护所有嵌套层级的围栏/缩进代码块、HTML 块与链接 URL，同时对非公式货币 `$` 转义保护。
 */
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import type { Root, Nodes } from 'mdast';

/**
 * IME 空段落占位（见 CrepeEditor handleCompositionStart）：
 * 桌面 WebView 下空 textblock + IME 合成会走慢路径，合成开始时插入零宽空格占位、合成结束再清理。
 * Android 不启用：软键盘几乎每个词都会开合成，compositionstart 时改文档会与 ProseMirror 的
 * DOM 观察/输入法合成区打架（重复字、丢字、光标跳），且占位清理在选区移走时会漏删。
 */
export const IME_PLACEHOLDER_ZWS = '\u200b';

/**
 * 剔除 Markdown 中残留的 IME 零宽占位字符。
 */
export function stripImePlaceholder(markdown: string): string {
  if (!markdown || !markdown.includes(IME_PLACEHOLDER_ZWS)) return markdown;
  return markdown.split(IME_PLACEHOLDER_ZWS).join('');
}

const structureAstParser = unified().use(remarkParse).use(remarkGfm);
const mathAstParser = unified().use(remarkParse).use(remarkGfm).use(remarkMath);

interface ByteRange {
  start: number;
  end: number;
}

function mergeSortedRanges(ranges: ByteRange[]): ByteRange[] {
  if (ranges.length <= 1) return ranges;
  ranges.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: ByteRange[] = [{ start: ranges[0]!.start, end: ranges[0]!.end }];
  for (let i = 1; i < ranges.length; i += 1) {
    const cur = ranges[i]!;
    const last = merged[merged.length - 1]!;
    if (cur.start <= last.end) {
      if (cur.end > last.end) last.end = cur.end;
    } else {
      merged.push({ start: cur.start, end: cur.end });
    }
  }
  return merged;
}

function collectCodeAndInlineCodeRanges(node: Nodes, out: ByteRange[]): void {
  if (node.type === 'code' || node.type === 'inlineCode') {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start != null && end != null && end > start) {
      out.push({ start, end });
    }
    return;
  }
  if ('children' in node && Array.isArray(node.children)) {
    for (const child of node.children as Nodes[]) {
      collectCodeAndInlineCodeRanges(child, out);
    }
  }
}

function collectCodeAndHtmlBlockRanges(node: Nodes, out: ByteRange[]): void {
  if (node.type === 'code' || node.type === 'html') {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start != null && end != null && end > start) {
      out.push({ start, end });
    }
    return;
  }
  if ('children' in node && Array.isArray(node.children)) {
    for (const child of node.children as Nodes[]) {
      collectCodeAndHtmlBlockRanges(child, out);
    }
  }
}

/**
 * 预处理传给 Crepe 的 Markdown 中的 `asset://` URL：
 * - 保持 `notes_assets/...` 相对路径原样，交由 ImageBlock.proxyDomURL 在渲染期转换；
 * - 修复历史双重编码（`%2F` / `%5C`）；
 * - 修复 `asset://localhost//...` 多余斜杠；
 * - 将历史绝对 `asset://localhost/.../notes_assets/...` 还原为相对 `notes_assets/...` 路径，
 *   避免数据空间目录差异导致后端安全校验拒绝访问；
 * - 基于 CommonMark AST 严格跳过围栏代码块、缩进代码块与行内代码，不篡改代码示例文本。
 */
export function sanitizeAssetUrlsForCrepe(markdown: string): string {
  if (!markdown || (!markdown.includes('asset://') && !markdown.includes('tauri://'))) {
    return markdown;
  }

  const rawCodeRanges: ByteRange[] = [];
  collectCodeAndInlineCodeRanges(structureAstParser.parse(markdown), rawCodeRanges);
  const protectedCodeRanges = mergeSortedRanges(rawCodeRanges);

  return markdown.replace(/((?:asset|tauri):\/\/[^)\s"'>`]+)/gi, (match, _p1, offset: number) => {
    if (isOffsetInsideRanges(offset, protectedCodeRanges)) {
      return match;
    }

    let fixed = match;

    // 1. 修复双重编码问题
    if (/%2f|%5c/i.test(fixed)) {
      fixed = fixed
        .replace(/%2F/gi, '/')
        .replace(/%5C/gi, '/');
    }

    // 2. 修复双斜杠问题（asset://localhost//Users -> asset://localhost/Users）
    fixed = fixed.replace(/^((?:asset|tauri):\/\/localhost)\/+/i, '$1/');

    // 3. 历史兼容：将绝对 asset://.../notes_assets/... 还原成相对路径
    const notesAssetsMatch = fixed.match(
      /^(?:asset|tauri):\/\/localhost\/.*?(notes_assets\/[^)\s"'>`]+)$/i,
    );
    if (notesAssetsMatch?.[1]) {
      fixed = notesAssetsMatch[1];
    }

    return fixed;
  });
}

function collectMathBlockRanges(node: Nodes, out: ByteRange[]): void {
  if (node.type === 'math') {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start != null && end != null && end > start) {
      out.push({ start, end });
    }
    return;
  }
  if ('children' in node && Array.isArray(node.children)) {
    for (const child of node.children as Nodes[]) {
      collectMathBlockRanges(child, out);
    }
  }
}

function collectProtectedBlockRanges(node: Nodes, out: ByteRange[]): void {
  if (node.type === 'code' || node.type === 'html' || node.type === 'math') {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start != null && end != null && end > start) {
      out.push({ start, end });
    }
    return;
  }
  if ('children' in node && Array.isArray(node.children)) {
    for (const child of node.children as Nodes[]) {
      collectProtectedBlockRanges(child, out);
    }
  }
}

function isOffsetInsideRanges(offset: number, ranges: readonly ByteRange[]): boolean {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = ranges[mid]!;
    if (offset < r.start) {
      hi = mid - 1;
    } else if (offset >= r.end) {
      lo = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

/**
 * 将独立成行的单行 `$$...$$` 公式规范化为多行块级 math 语法（`$$\n...\n$$`）：
 * remark-math 默认把单行 `$$expr$$` 识别为 inlineMath（左对齐行内公式），
 * 展开为标准多行块级形式后，Milkdown Crepe 内置的 LaTeX 块插件即可按
 * KaTeX `displayMode: true`（`.katex-display`）居中渲染。
 *
 * 基于真实 CommonMark AST 跳过所有围栏/缩进代码块、HTML 块、已有的多行 `$$` 块，
 * 以及含正文混排或多个 `$$` 片段的行。
 */
export function normalizeSingleLineDisplayMath(markdown: string): string {
  if (!markdown || !markdown.includes('$$')) return markdown;

  const tree = mathAstParser.parse(markdown);
  const rawProtectedRanges: ByteRange[] = [];
  collectProtectedBlockRanges(tree, rawProtectedRanges);
  const protectedRanges = mergeSortedRanges(rawProtectedRanges);

  const lineEnding = markdown.includes('\r\n') ? '\r\n' : '\n';
  const out: string[] = [];
  let changed = false;
  let lineStart = 0;

  while (lineStart <= markdown.length) {
    const nlIdx = markdown.indexOf('\n', lineStart);
    const rawLineEnd = nlIdx < 0 ? markdown.length : nlIdx;
    const hasCr = rawLineEnd > lineStart && markdown[rawLineEnd - 1] === '\r';
    const lineContentEnd = hasCr ? rawLineEnd - 1 : rawLineEnd;
    const line = markdown.slice(lineStart, lineContentEnd);

    if (!isOffsetInsideRanges(lineStart, protectedRanges) && line.includes('$$')) {
      const singleLineMatch = line.match(/^([ \t]*(?:>[ \t]*)*)\$\$(.+?)\$\$[ \t]*$/);
      if (singleLineMatch) {
        const prefix = singleLineMatch[1] ?? '';
        const expr = singleLineMatch[2]!.trim();
        if (expr.length > 0 && !expr.includes('$$')) {
          changed = true;
          out.push(`${prefix}$$`, `${prefix}${expr}`, `${prefix}$$`);
          if (nlIdx < 0) break;
          lineStart = nlIdx + 1;
          continue;
        }
      }
    }

    out.push(line);
    if (nlIdx < 0) break;
    lineStart = nlIdx + 1;
  }

  return changed ? out.join(lineEnding) : markdown;
}

/** 价格区间开头（如 `$5–$10`、`$5-$10`、`$9.99~$19.99`、`$1,000 - $2,500`） */
const PRICE_RANGE_START_RE =
  /^\$(\d+(?:[.,]\d+)*(?:[kKmMbB])?)(\s*[-–—~～]\s*)\$(\d+(?:[.,]\d+)*(?:[kKmMbB])?)(?!\$)/;

/** 悬空价格区间前缀（如 `5–`、`10-`） */
const DANGLING_PRICE_PREFIX_RE = /^\d+(?:[.,]\d+)*(?:[kKmMbB])?\s*[-–—~～]\s*$/;

/** 以数字开头的候选表达式中若不含 LaTeX 反斜杠命令但含中日韩文字或自然语言连词，则判定为货币金额而非公式 */
const CJK_OR_FULLWIDTH_RE = /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/;
const CURRENCY_PROSE_WORD_RE =
  /(?:^|[\s,.;:!?/()+-])(?:and|or|to|vs|per|each|off|max|min|for|with|from|in|at|on|is|are|was|were|of|the)\b/i;

function hasNegativeBracketBalance(text: string): boolean {
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
      if (depth < 0) return true;
    }
  }
  return false;
}

function isLikelyCurrencySpanContent(expr: string): boolean {
  if (expr.includes('\\')) return false;
  const leadingNum = expr.match(/^\d+(?:[.,]\d+)*(?:[kKmMbB])?/);
  if (!leadingNum) return false;
  const rest = expr.slice(leadingNum[0].length);
  if (rest.length === 0) return false; // 保留单独 `$5$` / `$3.14$` 数学常量语义
  if (DANGLING_PRICE_PREFIX_RE.test(expr)) return true;
  if (hasNegativeBracketBalance(rest)) return true;
  if ((rest.match(/\|/g)?.length ?? 0) % 2 === 1) return true;
  if (/^\s+\|/.test(rest) && expr.endsWith('|')) return true;
  if (CJK_OR_FULLWIDTH_RE.test(rest)) return true;
  if (CURRENCY_PROSE_WORD_RE.test(rest)) return true;
  return false;
}

function collectCurrencyDollarIndicesInSegment(segment: string): number[] {
  const indices: number[] = [];
  if (!segment.includes('$')) return indices;
  let i = 0;

  while (i < segment.length) {
    const ch = segment[i];

    // 1. 已转义字符（如 \$、\`、\\）原样跳过，保证函数幂等
    if (ch === '\\') {
      i += 2;
      continue;
    }

    // 2. 行内代码反引号区段 `...` 原样跳过
    if (ch === '`') {
      let ticks = 1;
      while (segment[i + ticks] === '`') ticks += 1;
      const fence = segment.slice(i, i + ticks);
      let searchFrom = i + ticks;
      let closePos = -1;
      while (searchFrom < segment.length) {
        const candidate = segment.indexOf(fence, searchFrom);
        if (candidate < 0) break;
        const beforeOk = candidate === 0 || segment[candidate - 1] !== '`';
        const afterOk = segment[candidate + ticks] !== '`';
        if (beforeOk && afterOk) {
          closePos = candidate;
          break;
        }
        searchFrom = candidate + 1;
      }
      i = closePos >= 0 ? closePos + ticks : i + ticks;
      continue;
    }

    // 3. HTML 注释 <!-- ... --> 原样跳过
    if (ch === '<' && segment.startsWith('<!--', i)) {
      const endComment = segment.indexOf('-->', i + 4);
      if (endComment >= 0) {
        i = endComment + 3;
        continue;
      }
    }

    // 4. Autolink <https://...> 原样跳过
    if (ch === '<') {
      const autoMatch = segment.slice(i).match(/^<(?:https?:\/\/|mailto:)[^>\s]+>/i);
      if (autoMatch) {
        i += autoMatch[0].length;
        continue;
      }
    }

    if (ch !== '$') {
      i += 1;
      continue;
    }

    // 5. 双美元 $$...$$ 行内/单行公式原样跳过
    if (segment[i + 1] === '$') {
      if (segment[i + 2] === '$') {
        let run = 3;
        while (segment[i + run] === '$') run += 1;
        i += run;
        continue;
      }
      let j = i + 2;
      let closeDouble = -1;
      while (j < segment.length - 1) {
        if (segment[j] === '\\') {
          j += 2;
          continue;
        }
        if (segment[j] === '$' && segment[j + 1] === '$') {
          closeDouble = j;
          break;
        }
        j += 1;
      }
      i = closeDouble >= 0 ? closeDouble + 2 : i + 2;
      continue;
    }

    // 6. 单美元 $：优先识别显式价格区间 `$5–$10` / `$5-$10` / `$9.99~$19.99`
    const rangeMatch = segment.slice(i).match(PRICE_RANGE_START_RE);
    if (rangeMatch) {
      const secondDollarIdx = i + 1 + rangeMatch[1]!.length + rangeMatch[2]!.length;
      indices.push(i, secondDollarIdx);
      i += rangeMatch[0].length;
      continue;
    }

    // 7. 紧跟空白或段尾的单 `$` 无法开启行内公式，转义保护以防被前序 `$` 误配对
    const afterOpen = segment[i + 1];
    if (!afterOpen || /\s/.test(afterOpen)) {
      indices.push(i);
      i += 1;
      continue;
    }

    // 8. 查找同一段内最近一个未转义单 `$` 作为候选闭合定界符
    let closeIdx = -1;
    for (let j = i + 1; j < segment.length; j += 1) {
      if (segment[j] === '\\') {
        j += 1;
        continue;
      }
      if (segment[j] === '`') {
        break;
      }
      if (segment[j] === '$') {
        if (segment[j + 1] === '$') break;
        closeIdx = j;
        break;
      }
    }

    if (closeIdx < 0) {
      indices.push(i);
      i += 1;
      continue;
    }

    const beforeClose = segment[closeIdx - 1] ?? '';
    const afterClose = segment[closeIdx + 1] ?? '';
    const expr = segment.slice(i + 1, closeIdx);

    if (/\s/.test(beforeClose) || /^\d/.test(afterClose) || isLikelyCurrencySpanContent(expr)) {
      indices.push(i);
      i += 1;
      continue;
    }

    i = closeIdx + 1;
  }

  return indices;
}

function findClosingBracket(markdown: string, openBracketOffset: number, endOffset: number): number {
  if (markdown[openBracketOffset] !== '[') {
    return -1;
  }
  let depth = 1;
  let pos = openBracketOffset + 1;
  while (pos < endOffset) {
    const ch = markdown[pos];
    if (ch === '\\') {
      pos += 2;
      continue;
    }
    if (ch === '[') {
      depth += 1;
    } else if (ch === ']') {
      depth -= 1;
      if (depth === 0) return pos;
    }
    pos += 1;
  }
  return -1;
}

function findImageAltClosingBracket(markdown: string, startOffset: number, endOffset: number): number {
  if (markdown[startOffset] !== '!' || markdown[startOffset + 1] !== '[') {
    return -1;
  }
  return findClosingBracket(markdown, startOffset + 1, endOffset);
}

function findNextUnescapedCloseBracket(markdown: string, fromOffset: number, endOffset: number): number {
  let pos = fromOffset;
  while (pos < endOffset) {
    const ch = markdown[pos];
    if (ch === '\\') {
      pos += 2;
      continue;
    }
    if (ch === ']') return pos;
    pos += 1;
  }
  return -1;
}

interface ReferenceOccurrence {
  identifier: string;
  referenceType: 'shortcut' | 'collapsed' | 'full';
  labelRange: ByteRange;
  nodeEnd: number;
}

interface TextEdit {
  start: number;
  end: number;
  replacement: string;
}

function normalizeCommonMarkLabelIdentifier(rawLabel: string): string {
  const parsed = structureAstParser.parse(`[${rawLabel}]: /u`);
  const first = parsed.children[0];
  return first?.type === 'definition' ? first.identifier : rawLabel.trim().replace(/[ \t\r\n]+/g, ' ').toLowerCase();
}

function collectInlineRanges(
  markdown: string,
  node: Nodes,
  protectedOut: ByteRange[],
  refOccurrencesOut: ReferenceOccurrence[],
): void {
  if (node.type === 'html') {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start != null && end != null && end > start) {
      protectedOut.push({ start, end });
    }
    return;
  }
  if (node.type === 'image') {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start != null && end != null && end > start) {
      const altClose = findImageAltClosingBracket(markdown, start, end);
      protectedOut.push({ start: altClose >= 0 ? altClose : start, end });
    }
    return;
  }
  if (node.type === 'imageReference') {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start != null && end != null && end > start) {
      const altClose = findImageAltClosingBracket(markdown, start, end);
      if (node.referenceType !== 'full') {
        protectedOut.push({ start, end });
        if (altClose > start + 2) {
          refOccurrencesOut.push({
            identifier: node.identifier,
            referenceType: node.referenceType,
            labelRange: { start: start + 2, end: altClose },
            nodeEnd: end,
          });
        }
        return;
      }
      protectedOut.push({ start: altClose >= 0 ? altClose : start, end });
      if (altClose >= 0 && markdown[altClose + 1] === '[' && markdown[end - 1] === ']' && end - 1 > altClose + 2) {
        refOccurrencesOut.push({
          identifier: node.identifier,
          referenceType: 'full',
          labelRange: { start: altClose + 2, end: end - 1 },
          nodeEnd: end,
        });
      }
    }
    return;
  }
  if (node.type === 'linkReference') {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start != null && end != null && end > start) {
      const lastChild = node.children.length > 0 ? node.children[node.children.length - 1] : undefined;
      const searchFrom = lastChild?.position?.end.offset ?? start + 1;
      const firstClose = findNextUnescapedCloseBracket(markdown, searchFrom, end);
      if (node.referenceType !== 'full') {
        protectedOut.push({ start, end });
        if (firstClose > start + 1) {
          refOccurrencesOut.push({
            identifier: node.identifier,
            referenceType: node.referenceType,
            labelRange: { start: start + 1, end: firstClose },
            nodeEnd: end,
          });
        }
        return;
      }
      if (firstClose >= 0 && firstClose < end) {
        protectedOut.push({ start: firstClose, end });
        if (markdown[firstClose + 1] === '[' && markdown[end - 1] === ']' && end - 1 > firstClose + 2) {
          refOccurrencesOut.push({
            identifier: node.identifier,
            referenceType: 'full',
            labelRange: { start: firstClose + 2, end: end - 1 },
            nodeEnd: end,
          });
        }
      }
    }
  }
  if (node.type === 'link') {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start != null && end != null && end > start) {
      if (node.children.length === 0) {
        protectedOut.push({ start, end });
      } else {
        const firstChild = node.children[0]!;
        const lastChild = node.children[node.children.length - 1]!;
        // Autolink `<https://...>` has 1 text child whose offset starts right after `<`
        if (
          node.children.length === 1 &&
          firstChild.type === 'text' &&
          firstChild.value === node.url &&
          firstChild.position?.start.offset === start + 1 &&
          firstChild.position?.end.offset === end - 1
        ) {
          protectedOut.push({ start, end });
          return;
        }
        const tailStart = lastChild.position?.end.offset;
        if (tailStart != null && tailStart < end) {
          protectedOut.push({ start: tailStart, end });
        }
      }
    }
  }
  if ('children' in node && Array.isArray(node.children)) {
    for (const child of node.children as Nodes[]) {
      collectInlineRanges(markdown, child, protectedOut, refOccurrencesOut);
    }
  }
}

/**
 * 在已知的 AST 散文块（`paragraph` / `heading` / `tableCell`）内构造逻辑文本及偏移映射：
 * - 首行已由 AST `start.offset` 精确定位到容器标记之后；
 * - 续行若处于 `blockquoteDepth > 0` 的引用容器内，剥离至多 `blockquoteDepth` 层行首 `>` 延续前缀，
 *   从而完整还原含惰性延续及恢复显式 `>`（如 `> Compute $x\ny\n> z$ here`）的多行段落逻辑文本；
 * - 将内联 HTML 与链接目标 `(url)` 掩码为中性字符 `'a'`，避免误触 URL 内的 `$`。
 */
function buildLogicalBlockSegment(
  markdown: string,
  startOffset: number,
  endOffset: number,
  blockquoteDepth: number,
  protectedInline: readonly ByteRange[],
): { segment: string; offsetMap: number[] } {
  const offsetMap: number[] = [];
  const chars: string[] = [];
  let pos = startOffset;

  while (pos < endOffset) {
    const ch = markdown[pos]!;
    if (isOffsetInsideRanges(pos, protectedInline)) {
      chars.push('a');
      offsetMap.push(pos);
      pos += 1;
      continue;
    }

    chars.push(ch);
    offsetMap.push(pos);
    pos += 1;

    if (ch === '\n' && blockquoteDepth > 0 && pos < endOffset) {
      let strippedQuotes = 0;
      while (strippedQuotes < blockquoteDepth && pos < endOffset) {
        let probe = pos;
        let spacesBefore = 0;
        while (probe < endOffset && (markdown[probe] === ' ' || markdown[probe] === '\t')) {
          spacesBefore += 1;
          // 首层延续允许列表缩进空白，后续嵌套 `>` 遵循 CommonMark §5.1 最多 3 空格限制
          if (strippedQuotes > 0 && spacesBefore > 3) break;
          probe += 1;
        }
        if (
          (strippedQuotes === 0 || spacesBefore <= 3) &&
          probe < endOffset &&
          markdown[probe] === '>'
        ) {
          strippedQuotes += 1;
          probe += 1;
          if (probe < endOffset && (markdown[probe] === ' ' || markdown[probe] === '\t')) {
            probe += 1;
          }
          pos = probe;
        } else {
          break;
        }
      }
    }
  }

  return { segment: chars.join(''), offsetMap };
}

/**
 * 在送入 remark-math 解析前对非数学公式的货币 `$`（如多价格区间 `区间 $5–$10 与 $10-$20`、
 * 多独立金额 `花费 $5 与 $10` / `价格 $5、$10`）添加字符级反斜杠转义保护。
 *
 * 基于真实 CommonMark + GFM + Math AST（unified / remark-parse）定位散文节点，
 * 100% 保护任意列表/引用嵌套下的围栏代码块与 4 空格缩进代码块、`$$...$$` 块公式、HTML 块与链接 URL，
 * 同时完整保留多行公式（含惰性延续与恢复显式 `>` 的引用段落），对超长段落无栈溢出且完全幂等。
 */
export function escapeCurrencyDollarsForMath(markdown: string): string {
  if (!markdown || !markdown.includes('$')) return markdown;

  const tree: Root = structureAstParser.parse(markdown);
  const mathBlockRanges: ByteRange[] = [];
  if (markdown.includes('$$')) {
    collectMathBlockRanges(mathAstParser.parse(markdown), mathBlockRanges);
  }
  const mergedMathBlocks = mergeSortedRanges(mathBlockRanges);
  const edits: TextEdit[] = [];

  const computeRangeEscapes = (
    rangeStart: number,
    rangeEnd: number,
    blockquoteDepth: number,
    protectedSubranges: readonly ByteRange[],
  ): number[] => {
    if (rangeEnd <= rangeStart || !markdown.slice(rangeStart, rangeEnd).includes('$')) return [];
    const { segment, offsetMap } = buildLogicalBlockSegment(
      markdown,
      rangeStart,
      rangeEnd,
      blockquoteDepth,
      protectedSubranges,
    );
    const localIndices = collectCurrencyDollarIndicesInSegment(segment);
    const rawOffsets: number[] = [];
    for (let k = 0; k < localIndices.length; k += 1) {
      const rawOffset = offsetMap[localIndices[k]!];
      if (rawOffset != null && markdown[rawOffset] === '$') {
        rawOffsets.push(rawOffset);
      }
    }
    return rawOffsets;
  };

  const escapeRange = (
    rangeStart: number,
    rangeEnd: number,
    blockquoteDepth: number,
    protectedSubranges: readonly ByteRange[],
  ): void => {
    const rawOffsets = computeRangeEscapes(rangeStart, rangeEnd, blockquoteDepth, protectedSubranges);
    for (let k = 0; k < rawOffsets.length; k += 1) {
      const off = rawOffsets[k]!;
      edits.push({ start: off, end: off, replacement: '\\' });
    }
  };

  const applyLocalEscapes = (rangeStart: number, rangeEnd: number, rawOffsets: readonly number[]): string => {
    if (rawOffsets.length === 0) return markdown.slice(rangeStart, rangeEnd);
    const parts: string[] = [];
    let cur = rangeStart;
    for (let k = 0; k < rawOffsets.length; k += 1) {
      const off = rawOffsets[k]!;
      if (off < cur || off >= rangeEnd) continue;
      parts.push(markdown.slice(cur, off), '\\');
      cur = off;
    }
    parts.push(markdown.slice(cur, rangeEnd));
    return parts.join('');
  };

  // Pre-scan all reference definitions so escaping `fig$1` never collides with an existing `fig\$1` definition
  interface DefInfo {
    identifier: string;
    labelStart: number;
    labelEnd: number;
    blockquoteDepth: number;
  }
  const defInfos: DefInfo[] = [];
  const reservedDefIds = new Set<string>();
  const collectDefs = (node: Nodes, blockquoteDepth: number): void => {
    if (node.type === 'code' || node.type === 'math' || node.type === 'html') return;
    if (node.type === 'definition') {
      reservedDefIds.add(node.identifier);
      const startOffset = node.position?.start.offset;
      const endOffset = node.position?.end.offset;
      if (startOffset != null && endOffset != null && endOffset > startOffset && markdown[startOffset] === '[') {
        const labelClose = findNextUnescapedCloseBracket(markdown, startOffset + 1, endOffset);
        if (labelClose > startOffset + 1) {
          defInfos.push({
            identifier: node.identifier,
            labelStart: startOffset + 1,
            labelEnd: labelClose,
            blockquoteDepth,
          });
        }
      }
      return;
    }
    if (node.type === 'blockquote') {
      for (const child of node.children) collectDefs(child, blockquoteDepth + 1);
      return;
    }
    if ('children' in node && Array.isArray(node.children)) {
      for (const child of node.children as Nodes[]) collectDefs(child, blockquoteDepth);
    }
  };
  collectDefs(tree, 0);

  const disambiguatedDefLabels = new Map<string, string>();
  const processedDefIds = new Set<string>();
  for (const def of defInfos) {
    const rawOffsets = computeRangeEscapes(def.labelStart, def.labelEnd, def.blockquoteDepth, []);
    if (processedDefIds.has(def.identifier)) {
      const existingDisambiguated = disambiguatedDefLabels.get(def.identifier);
      if (existingDisambiguated !== undefined) {
        edits.push({ start: def.labelStart, end: def.labelEnd, replacement: existingDisambiguated });
      } else {
        for (let k = 0; k < rawOffsets.length; k += 1) {
          const off = rawOffsets[k]!;
          edits.push({ start: off, end: off, replacement: '\\' });
        }
      }
      continue;
    }
    processedDefIds.add(def.identifier);
    if (rawOffsets.length === 0) continue;
    const escapedLabel = applyLocalEscapes(def.labelStart, def.labelEnd, rawOffsets);
    const escapedId = normalizeCommonMarkLabelIdentifier(escapedLabel);
    if (escapedId !== def.identifier && reservedDefIds.has(escapedId)) {
      let suffix = 1;
      let candidateLabel = `${escapedLabel}-ref${suffix}`;
      let candidateId = normalizeCommonMarkLabelIdentifier(candidateLabel);
      while (reservedDefIds.has(candidateId)) {
        suffix += 1;
        candidateLabel = `${escapedLabel}-ref${suffix}`;
        candidateId = normalizeCommonMarkLabelIdentifier(candidateLabel);
      }
      reservedDefIds.add(candidateId);
      disambiguatedDefLabels.set(def.identifier, candidateLabel);
      edits.push({ start: def.labelStart, end: def.labelEnd, replacement: candidateLabel });
    } else {
      reservedDefIds.add(escapedId);
      for (let k = 0; k < rawOffsets.length; k += 1) {
        const off = rawOffsets[k]!;
        edits.push({ start: off, end: off, replacement: '\\' });
      }
    }
  }

  /**
   * 检测单个 `tableCell` 是否因公式内部含有尚未转义的裸 `|`（如 `$P(A | B)$`）而被 `remark-gfm`
   * 截断为左半段：仅当未闭合单 `$` 后紧跟非空白且非数字字符（排除 `$25` 等货币金额）时返回 true。
   */
  const hasUnclosedNonCurrencyMathOpener = (cellSlice: string): boolean => {
    if (!cellSlice.includes('$')) return false;
    let unclosedNonCurrency = false;
    let openAt = -1;
    let idx = 0;
    while (idx < cellSlice.length) {
      const ch = cellSlice[idx]!;
      if (ch === '\\') {
        idx += 2;
        continue;
      }
      if (ch === '`') {
        let ticks = 1;
        while (cellSlice[idx + ticks] === '`') ticks += 1;
        const fence = cellSlice.slice(idx, idx + ticks);
        let searchFrom = idx + ticks;
        let closePos = -1;
        while (searchFrom < cellSlice.length) {
          const candidate = cellSlice.indexOf(fence, searchFrom);
          if (candidate < 0) break;
          const beforeOk = candidate === 0 || cellSlice[candidate - 1] !== '`';
          const afterOk = cellSlice[candidate + ticks] !== '`';
          if (beforeOk && afterOk) {
            closePos = candidate;
            break;
          }
          searchFrom = candidate + 1;
        }
        idx = closePos >= 0 ? closePos + ticks : idx + ticks;
        continue;
      }
      if (ch === '$' && cellSlice[idx + 1] === '$') {
        const closeDouble = cellSlice.indexOf('$$', idx + 2);
        idx = closeDouble >= 0 ? closeDouble + 2 : idx + 2;
        continue;
      }
      if (ch === '$') {
        if (!unclosedNonCurrency) {
          const nextCh = cellSlice[idx + 1];
          if (nextCh && !/[\s\d]/.test(nextCh)) {
            unclosedNonCurrency = true;
            openAt = idx;
          }
        } else if (idx > openAt + 1 && !/\s/.test(cellSlice[idx - 1] ?? '')) {
          unclosedNonCurrency = false;
          openAt = -1;
        }
      }
      idx += 1;
    }
    return unclosedNonCurrency;
  };

  const escapeAstBlockRange = (
    startOffset: number | undefined,
    endOffset: number | undefined,
    children: readonly Nodes[],
    blockquoteDepth: number,
  ): void => {
    if (startOffset == null || endOffset == null || endOffset <= startOffset) return;
    if (!markdown.slice(startOffset, endOffset).includes('$')) return;

    const rawProtectedInline: ByteRange[] = [];
    const refOccurrences: ReferenceOccurrence[] = [];
    for (const r of mergedMathBlocks) {
      if (r.end > startOffset && r.start < endOffset) {
        rawProtectedInline.push({
          start: Math.max(startOffset, r.start),
          end: Math.min(endOffset, r.end),
        });
      }
    }
    for (const child of children) {
      collectInlineRanges(markdown, child, rawProtectedInline, refOccurrences);
    }
    const protectedInline = mergeSortedRanges(rawProtectedInline);

    escapeRange(startOffset, endOffset, blockquoteDepth, protectedInline);
    for (const ref of refOccurrences) {
      const disambiguated = disambiguatedDefLabels.get(ref.identifier);
      if (disambiguated !== undefined) {
        if (ref.referenceType === 'full') {
          edits.push({ start: ref.labelRange.start, end: ref.labelRange.end, replacement: disambiguated });
        } else if (ref.referenceType === 'collapsed') {
          escapeRange(ref.labelRange.start, ref.labelRange.end, blockquoteDepth, []);
          edits.push({ start: ref.labelRange.end + 1, end: ref.nodeEnd, replacement: `[${disambiguated}]` });
        } else {
          escapeRange(ref.labelRange.start, ref.labelRange.end, blockquoteDepth, []);
          edits.push({ start: ref.nodeEnd, end: ref.nodeEnd, replacement: `[${disambiguated}]` });
        }
      } else {
        escapeRange(ref.labelRange.start, ref.labelRange.end, blockquoteDepth, []);
      }
    }
  };

  const visit = (node: Nodes, blockquoteDepth: number): void => {
    if (node.type === 'code' || node.type === 'math' || node.type === 'html' || node.type === 'definition') {
      return;
    }
    if (node.type === 'blockquote') {
      for (const child of node.children) {
        visit(child, blockquoteDepth + 1);
      }
      return;
    }
    if (node.type === 'paragraph' || node.type === 'heading' || node.type === 'tableCell') {
      escapeAstBlockRange(
        node.position?.start.offset,
        node.position?.end.offset,
        node.children as Nodes[],
        blockquoteDepth,
      );
      return;
    }
    if (node.type === 'tableRow') {
      const cells = node.children;
      let cellIdx = 0;
      while (cellIdx < cells.length) {
        const cell = cells[cellIdx]!;
        const cStart = cell.position?.start.offset;
        const cEnd = cell.position?.end.offset;
        if (
          cStart != null &&
          cEnd != null &&
          cEnd > cStart &&
          cellIdx + 1 < cells.length &&
          hasUnclosedNonCurrencyMathOpener(markdown.slice(cStart, cEnd))
        ) {
          let mergedEnd = cEnd;
          const mergedChildren: Nodes[] = [...(cell.children as Nodes[])];
          let probeIdx = cellIdx + 1;
          let closedSplitMath = false;
          while (probeIdx < cells.length) {
            const nextCell = cells[probeIdx]!;
            const nEnd = nextCell.position?.end.offset;
            if (nEnd == null || nEnd <= mergedEnd) break;
            mergedEnd = nEnd;
            mergedChildren.push(...(nextCell.children as Nodes[]));
            probeIdx += 1;
            if (!hasUnclosedNonCurrencyMathOpener(markdown.slice(cStart, mergedEnd))) {
              closedSplitMath = true;
              break;
            }
          }
          if (closedSplitMath) {
            escapeAstBlockRange(cStart, mergedEnd, mergedChildren, blockquoteDepth);
            cellIdx = probeIdx;
            continue;
          }
        }
        visit(cell, blockquoteDepth);
        cellIdx += 1;
      }
      return;
    }
    if ('children' in node && Array.isArray(node.children)) {
      for (const child of node.children as Nodes[]) {
        visit(child, blockquoteDepth);
      }
    }
  };

  visit(tree, 0);

  if (edits.length === 0) return markdown;

  edits.sort((a, b) => a.start - b.start || a.end - b.end);
  const chunks: string[] = [];
  let cursor = 0;
  for (let k = 0; k < edits.length; k += 1) {
    const edit = edits[k]!;
    if (edit.start < cursor) continue;
    chunks.push(markdown.slice(cursor, edit.start), edit.replacement);
    cursor = edit.end;
  }
  chunks.push(markdown.slice(cursor));
  return chunks.join('');
}

/**
 * 将 LaTeX 数学表达式内部的裸 `|` 与双竖线范数 `\|` 转义为 `\vert` / `\Vert`，
 * 避免 GFM 表格序列化或二次解析时将公式内部的竖线误判为单元格分隔符。
 */
export function escapeTableMathLatex(latex: string): string {
  if (!latex || !latex.includes('|')) return latex;

  let out = '';
  for (let i = 0; i < latex.length; i += 1) {
    const ch = latex[i]!;
    if (ch === '\\') {
      const next = latex[i + 1];
      if (next === '\\') {
        out += '\\\\';
        i += 1;
        continue;
      }
      if (next === '|') {
        const after = latex[i + 2] ?? '';
        out += /[A-Za-z]/.test(after) ? '\\Vert ' : '\\Vert';
        i += 1;
        continue;
      }
      if (next && /[A-Za-z]/.test(next)) {
        let end = i + 1;
        while (end < latex.length && /[A-Za-z]/.test(latex[end]!)) {
          end += 1;
        }
        out += latex.slice(i, end);
        i = end - 1;
        continue;
      }
      if (next !== undefined) {
        out += ch + next;
        i += 1;
        continue;
      }
      out += ch;
      continue;
    }

    if (ch === '|') {
      const after = latex[i + 1] ?? '';
      out += /[A-Za-z]/.test(after) ? '\\vert ' : '\\vert';
      continue;
    }

    out += ch;
  }

  return out;
}

function stripLeadingBlockquoteMarkers(line: string): {
  prefix: string;
  rest: string;
  quoteDepth: number;
} {
  let pos = 0;
  let quoteDepth = 0;
  while (pos < line.length) {
    let probe = pos;
    let spaces = 0;
    while (probe < line.length && line[probe] === ' ' && spaces < 3) {
      spaces += 1;
      probe += 1;
    }
    if (probe < line.length && line[probe] === '>') {
      quoteDepth += 1;
      probe += 1;
      if (probe < line.length && (line[probe] === ' ' || line[probe] === '\t')) {
        probe += 1;
      }
      pos = probe;
    } else {
      break;
    }
  }
  return {
    prefix: line.slice(0, pos),
    rest: line.slice(pos),
    quoteDepth,
  };
}

/**
 * 识别单列或多列 GFM 表格对齐分隔行（如 `| --- |`、`--- | ---`、`| :--- | ---: |`）。
 * 必须至少包含一个 `|`，从而与普通水平分割线 `---` 严格区分。
 */
function isGfmTableDelimiterRest(rest: string): boolean {
  const trimmed = rest.trim();
  if (!trimmed.includes('|')) return false;
  return /^\|?\s*:?-+:\s*(?:\|\s*:?-+:?\s*)*\|?$/.test(trimmed)
    || /^\|?\s*:?-+\s*(?:\|\s*:?-+:?\s*)*\|?$/.test(trimmed);
}

/**
 * 对单行 GFM 表格行内的真实 Pandoc 数学公式执行 `|` -> `\vert` 转义：
 * - 严格遵守 Pandoc 行内公式首尾紧邻非空白、闭合 `$` 后不紧跟数字的语法边界；
 * - 跳过已转义 `\$`、精确等长多反引号行内代码、HTML 注释、Autolink 与价格区间/货币金额片段，
 *   确保同行多列货币（如 `| 教材 | $25 | $50 |`）绝不跨列配对吞噬单元格分隔符 `|`。
 */
export function sanitizeTableMarkdownLine(line: string): string {
  if (!line.includes('$') || !line.includes('|')) return line;
  const { prefix, rest } = stripLeadingBlockquoteMarkers(line);
  const trimmed = rest.trim();
  if (!trimmed.includes('|')) {
    return line;
  }

  let out = '';
  let i = 0;
  while (i < rest.length) {
    const ch = rest[i]!;

    if (ch === '\\' && i + 1 < rest.length) {
      out += rest.slice(i, i + 2);
      i += 2;
      continue;
    }

    if (ch === '`') {
      let ticks = 1;
      while (rest[i + ticks] === '`') ticks += 1;
      const fence = rest.slice(i, i + ticks);
      let searchFrom = i + ticks;
      let closePos = -1;
      while (searchFrom < rest.length) {
        const candidate = rest.indexOf(fence, searchFrom);
        if (candidate < 0) break;
        const beforeOk = candidate === 0 || rest[candidate - 1] !== '`';
        const afterOk = rest[candidate + ticks] !== '`';
        if (beforeOk && afterOk) {
          closePos = candidate;
          break;
        }
        searchFrom = candidate + 1;
      }
      if (closePos < 0) {
        out += rest.slice(i, i + ticks);
        i += ticks;
        continue;
      }
      out += rest.slice(i, closePos + ticks);
      i = closePos + ticks;
      continue;
    }

    if (ch === '<' && rest.startsWith('<!--', i)) {
      const endComment = rest.indexOf('-->', i + 4);
      if (endComment >= 0) {
        out += rest.slice(i, endComment + 3);
        i = endComment + 3;
        continue;
      }
    }

    if (ch === '<') {
      const autoMatch = rest.slice(i).match(/^<(?:https?:\/\/|mailto:)[^>\s]+>/i);
      if (autoMatch) {
        out += autoMatch[0];
        i += autoMatch[0].length;
        continue;
      }
    }

    if (ch !== '$') {
      out += ch;
      i += 1;
      continue;
    }

    // 双美元 $$...$$ 同行公式
    if (rest[i + 1] === '$') {
      if (rest[i + 2] === '$') {
        let run = 3;
        while (rest[i + run] === '$') run += 1;
        out += rest.slice(i, i + run);
        i += run;
        continue;
      }
      let j = i + 2;
      let closeDouble = -1;
      while (j < rest.length - 1) {
        if (rest[j] === '\\') {
          j += 2;
          continue;
        }
        if (rest[j] === '`') break;
        if (rest[j] === '$' && rest[j + 1] === '$') {
          closeDouble = j;
          break;
        }
        j += 1;
      }
      if (closeDouble > i + 2) {
        const inner = rest.slice(i + 2, closeDouble);
        out += `$$${escapeTableMathLatex(inner)}$$`;
        i = closeDouble + 2;
        continue;
      }
      out += '$$';
      i += 2;
      continue;
    }

    // 显式价格区间（如 `$5–$10` / `$9.99~$19.99`）原样跳过
    const rangeMatch = rest.slice(i).match(PRICE_RANGE_START_RE);
    if (rangeMatch) {
      out += rangeMatch[0];
      i += rangeMatch[0].length;
      continue;
    }

    const afterOpen = rest[i + 1];
    if (!afterOpen || /\s/.test(afterOpen)) {
      out += '$';
      i += 1;
      continue;
    }

    let closeIdx = -1;
    for (let j = i + 1; j < rest.length; j += 1) {
      if (rest[j] === '\\') {
        j += 1;
        continue;
      }
      if (rest[j] === '`') break;
      if (rest[j] === '$') {
        if (rest[j + 1] === '$') break;
        closeIdx = j;
        break;
      }
    }

    if (closeIdx < 0) {
      out += '$';
      i += 1;
      continue;
    }

    const beforeClose = rest[closeIdx - 1] ?? '';
    const afterClose = rest[closeIdx + 1] ?? '';
    const expr = rest.slice(i + 1, closeIdx);

    if (/\s/.test(beforeClose) || /^\d/.test(afterClose) || isLikelyCurrencySpanContent(expr)) {
      out += '$';
      i += 1;
      continue;
    }

    out += `$${escapeTableMathLatex(expr)}$`;
    i = closeIdx + 1;
  }

  return `${prefix}${out}`;
}

interface ScannedMarkdownLine {
  raw: string;
  startOffset: number;
  prefix: string;
  rest: string;
  quoteDepth: number;
  inProtectedBlock: boolean;
}

function scanLinesWithAstProtection(markdown: string): ScannedMarkdownLine[] {
  const rawProtected: ByteRange[] = [];
  collectCodeAndHtmlBlockRanges(structureAstParser.parse(markdown), rawProtected);
  const protectedRanges = mergeSortedRanges(rawProtected);

  const scanned: ScannedMarkdownLine[] = [];
  let lineStart = 0;

  while (lineStart <= markdown.length) {
    const nlIdx = markdown.indexOf('\n', lineStart);
    const rawLineEnd = nlIdx < 0 ? markdown.length : nlIdx;
    const hasCr = rawLineEnd > lineStart && markdown[rawLineEnd - 1] === '\r';
    const lineContentEnd = hasCr ? rawLineEnd - 1 : rawLineEnd;
    const raw = markdown.slice(lineStart, lineContentEnd);
    const { prefix, rest, quoteDepth } = stripLeadingBlockquoteMarkers(raw);
    const contentOffset = lineStart + prefix.length;
    const inProtectedBlock =
      isOffsetInsideRanges(lineStart, protectedRanges)
      || (contentOffset < lineContentEnd && isOffsetInsideRanges(contentOffset, protectedRanges))
      || /^ {4,}|\t/.test(rest);

    scanned.push({
      raw,
      startOffset: lineStart,
      prefix,
      rest,
      quoteDepth,
      inProtectedBlock,
    });

    if (nlIdx < 0) break;
    lineStart = nlIdx + 1;
  }

  return scanned;
}

/**
 * 对表格行内数学表达式中的裸 `|` 进行无损转义，同时基于 CommonMark AST 保护围栏/缩进代码块、
 * 行内多反引号与货币金额 `$`。
 */
export function escapeUnescapedPipesInTableMath(markdown: string): string {
  if (!markdown || !markdown.includes('|') || !markdown.includes('$')) {
    return markdown;
  }

  const lineEnding = markdown.includes('\r\n') ? '\r\n' : '\n';
  const scanned = scanLinesWithAstProtection(markdown);
  let changed = false;

  const nextLines = scanned.map((entry) => {
    if (entry.inProtectedBlock) return entry.raw;
    if (/^\s*\[![\w-]+\]/.test(entry.rest)) return entry.raw;
    const updated = sanitizeTableMarkdownLine(entry.raw);
    if (updated !== entry.raw) changed = true;
    return updated;
  });

  return changed ? nextLines.join(lineEnding) : markdown;
}

/**
 * 仅对真正的 GFM 表格块（支持单列与多列对齐分隔行 `| --- |`、嵌套在 `>` 引用块或 `> [!note]` /
 * `> [!toggle]` 容器内的表格）执行单元格公式竖线转义，严禁误改普通段落中的绝对值 `$|x|$`、
 * 围栏代码块（遵循 CommonMark §4.5 闭合行仅允许空白规则）、4 空格缩进代码块及行内多反引号代码。
 */
export function sanitizeGfmTableMathPipes(markdown: string): string {
  if (!markdown || !markdown.includes('|') || !markdown.includes('$')) {
    return markdown;
  }

  const lineEnding = markdown.includes('\r\n') ? '\r\n' : '\n';
  const scanned = scanLinesWithAstProtection(markdown);
  const hasDelimiter = scanned.some(
    (entry) => !entry.inProtectedBlock && isGfmTableDelimiterRest(entry.rest),
  );
  if (!hasDelimiter) {
    return markdown;
  }

  const isTableRowCandidate = (idx: number, expectedQuoteDepth: number): boolean => {
    if (idx < 0 || idx >= scanned.length) return false;
    const entry = scanned[idx]!;
    if (entry.inProtectedBlock || entry.quoteDepth !== expectedQuoteDepth) return false;
    if (/^\s*\[![\w-]+\]/.test(entry.rest)) return false;
    const trimmed = entry.rest.trim();
    return trimmed.length > 0 && trimmed.includes('|');
  };

  const outputLines = scanned.map((entry) => entry.raw);
  let changed = false;
  let idx = 1;

  while (idx < scanned.length) {
    const delimEntry = scanned[idx]!;
    if (delimEntry.inProtectedBlock || !isGfmTableDelimiterRest(delimEntry.rest)) {
      idx += 1;
      continue;
    }

    const quoteDepth = delimEntry.quoteDepth;
    const headerIdx = idx - 1;
    if (
      !isTableRowCandidate(headerIdx, quoteDepth)
      || isGfmTableDelimiterRest(scanned[headerIdx]!.rest)
    ) {
      idx += 1;
      continue;
    }

    let endIdx = idx + 1;
    while (
      endIdx < scanned.length
      && isTableRowCandidate(endIdx, quoteDepth)
      && !isGfmTableDelimiterRest(scanned[endIdx]!.rest)
    ) {
      endIdx += 1;
    }

    const sanitizeRowAt = (rowIdx: number) => {
      const orig = outputLines[rowIdx]!;
      const sanitized = sanitizeTableMarkdownLine(orig);
      if (sanitized !== orig) {
        outputLines[rowIdx] = sanitized;
        changed = true;
      }
    };

    sanitizeRowAt(headerIdx);
    for (let bodyIdx = idx + 1; bodyIdx < endIdx; bodyIdx += 1) {
      sanitizeRowAt(bodyIdx);
    }

    idx = endIdx;
  }

  return changed ? outputLines.join(lineEnding) : markdown;
}

export interface CrepeMarkdownPreprocessOptions {
  /** 是否启用 LaTeX 公式相关预处理（单行 `$$...$$` 展开、货币 `$` 转义、表格公式 `|` 转义），默认 `true`。 */
  enableMathTransforms?: boolean;
  /** 是否启用 GFM 表格单元格内公式 `|` -> `\vert` 保护，默认 `true`。 */
  protectTableMathPipes?: boolean;
}

/**
 * 统一的 Crepe Markdown 输入规范化纯函数管道：
 * 在 `canonicalDocumentPlugin`、`normalizeMarkdown` 与 `createOfficialDiffAdapter` 三处 100% 同构调用，
 * 依次串联：
 * 1. `sanitizeAssetUrlsForCrepe`（修复历史 `asset://` URL，跳过代码块与行内代码）
 * 2. `normalizeSingleLineDisplayMath`（单行独立 `$$...$$` 展开为标准块级公式）
 * 3. `escapeCurrencyDollarsForMath`（AST 级货币 `$` 反斜杠转义保护，优先保护同行多列货币表格）
 * 4. `sanitizeGfmTableMathPipes`（GFM 表格公式内裸 `|` -> `\vert` 转义，支持引用块/Callout/单列表格）
 */
export function preprocessMarkdownForCrepe(
  markdown: string,
  options?: CrepeMarkdownPreprocessOptions,
): string {
  if (!markdown) return markdown;

  let next = sanitizeAssetUrlsForCrepe(markdown);
  if (options?.enableMathTransforms === false) {
    return next;
  }

  next = normalizeSingleLineDisplayMath(next);
  next = escapeCurrencyDollarsForMath(next);
  if (options?.protectTableMathPipes !== false) {
    next = sanitizeGfmTableMathPipes(next);
  }
  return next;
}
