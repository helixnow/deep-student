import type { Question } from '@/api/questionBankApi';
import { decodeUserAnswer } from '@/api/questionBankApi';
import { parseMatchingData, parseOrderingData } from '@/components/question-types/structured';
import i18n from '@/i18n';

const BARE_LATEX_COMMAND_SOURCE =
  '\\\\(?:frac|dfrac|tfrac|sqrt|sum|prod|int|iint|iiint|oint|lim|sin|cos|tan|cot|sec|csc|log|ln|exp|alpha|beta|gamma|delta|epsilon|varepsilon|theta|lambda|mu|pi|rho|sigma|tau|phi|varphi|omega|Delta|Gamma|Lambda|Omega|Phi|Pi|Sigma|Theta|infty|partial|nabla|cdot|times|div|pm|mp|leq|le|geq|ge|neq|ne|approx|equiv|sim|propto|subset|subseteq|supset|supseteq|in|notin|cup|cap|forall|exists|rightarrow|leftarrow|Rightarrow|Leftarrow|leftrightarrow|Leftrightarrow|to|mapsto|vec|hat|bar|overline|underline|tilde|text|mathrm|mathbf|mathbb|mathcal|left|right|begin)\\b';

const BARE_LATEX_COMMAND_RE = new RegExp(BARE_LATEX_COMMAND_SOURCE);
const BARE_LATEX_COMMAND_AT_START_RE = new RegExp(`^${BARE_LATEX_COMMAND_SOURCE}`);

const CJK_OR_FULLWIDTH_RE = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]/;
const MARKDOWN_SYNTAX_RE = /\*\*|__|~~|`|\[[^\]]+\]\([^)]+\)/;
const UNESCAPED_PERCENT_RE = /(^|[^\\])%/;
const PROSE_WORDS_RE =
  /\b(?!(?:sin|cos|tan|cot|sec|csc|log|ln|exp|lim|max|min|det|mod|gcd|lcm|arg|deg|dim|ker|hom|sup|inf|and|or)\b)[A-Za-z]{3,}\s+(?!(?:sin|cos|tan|cot|sec|csc|log|ln|exp|lim|max|min|det|mod|gcd|lcm|arg|deg|dim|ker|hom|sup|inf)\b)[A-Za-z]{2,}\b/;

const PREFIX_MATH_COMMAND_RE =
  /^\\(?:sin|cos|tan|cot|sec|csc|log|ln|exp|lim|leq|le|geq|ge|neq|ne|approx|equiv|sim|propto|pm|mp|cdot|times|div|rightarrow|leftarrow|Rightarrow|Leftarrow|leftrightarrow|Leftrightarrow|to|mapsto|in|notin|subset|subseteq|supset|supseteq|cup|cap|forall|exists)\b/;

function isMixedProseOrMarkdown(segment: string): boolean {
  if (CJK_OR_FULLWIDTH_RE.test(segment)) return true;
  if (MARKDOWN_SYNTAX_RE.test(segment)) return true;
  if (UNESCAPED_PERCENT_RE.test(segment)) return true;
  const withoutCommands = segment.replace(/\\[A-Za-z]+/g, ' ');
  return PROSE_WORDS_RE.test(withoutCommands);
}

function consumeBalancedGroup(
  text: string,
  start: number,
  openChar: string,
  closeChar: string,
): number {
  if (text[start] !== openChar) return -1;
  let depth = 0;
  let i = start;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '\\' && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return -1;
}

function consumeScriptArg(text: string, start: number): number {
  if (start >= text.length) return start;
  if (text[start] === '{') {
    const end = consumeBalancedGroup(text, start, '{', '}');
    return end !== -1 ? end : start;
  }
  const cmdMatch = /^\\[A-Za-z]+/.exec(text.slice(start));
  if (cmdMatch) return start + cmdMatch[0].length;
  if (/[A-Za-z0-9]/.test(text[start]!)) return start + 1;
  return start;
}

function consumeSingleLatexAtom(text: string, start: number): number {
  const headMatch = BARE_LATEX_COMMAND_AT_START_RE.exec(text.slice(start));
  if (!headMatch) return start;

  let pos = start + headMatch[0].length;

  // \begin{env} ... \end{env}
  if (headMatch[0] === '\\begin' && text[pos] === '{') {
    const envEnd = consumeBalancedGroup(text, pos, '{', '}');
    if (envEnd !== -1) {
      const envName = text.slice(pos + 1, envEnd - 1);
      const endToken = `\\end{${envName}}`;
      const endIdx = text.indexOf(endToken, envEnd);
      if (endIdx !== -1) {
        return endIdx + endToken.length;
      }
    }
  }

  // \left<delim> ... \right<delim>
  if (headMatch[0] === '\\left') {
    const rightIdx = text.indexOf('\\right', pos);
    if (rightIdx !== -1) {
      let afterRight = rightIdx + '\\right'.length;
      if (text[afterRight] === '\\' && afterRight + 1 < text.length) {
        afterRight += 2;
      } else if (afterRight < text.length && !/\s/.test(text[afterRight]!)) {
        afterRight += 1;
      }
      pos = afterRight;
    }
  }

  // 连续消费可选 [...]、花括号 {...} 参数与上下标 ^/_
  while (pos < text.length) {
    const ch = text[pos]!;
    if (ch === '[') {
      const next = consumeBalancedGroup(text, pos, '[', ']');
      if (next !== -1) {
        pos = next;
        continue;
      }
    }
    if (ch === '{') {
      const next = consumeBalancedGroup(text, pos, '{', '}');
      if (next !== -1) {
        pos = next;
        continue;
      }
    }
    if (ch === '^' || ch === '_') {
      const next = consumeScriptArg(text, pos + 1);
      if (next > pos + 1) {
        pos = next;
        continue;
      }
    }
    break;
  }

  return pos;
}

function consumeSimpleMathOperand(text: string, start: number): number {
  if (start >= text.length) return -1;
  const ch = text[start]!;
  if (ch === '(') {
    const end = consumeBalancedGroup(text, start, '(', ')');
    if (end === -1) return -1;
    const inner = text.slice(start + 1, end - 1);
    if (isMixedProseOrMarkdown(inner)) return -1;
    if (text[end] === '%') return -1;
    return end;
  }
  const tokenMatch = /^(?:[0-9]+(?:\.[0-9]+)?|[A-Za-z](?![A-Za-z]))/.exec(text.slice(start));
  if (!tokenMatch) return -1;
  let pos = start + tokenMatch[0].length;
  while (pos < text.length && (text[pos] === '^' || text[pos] === '_')) {
    const next = consumeScriptArg(text, pos + 1);
    if (next <= pos + 1) break;
    pos = next;
  }
  // 紧跟未转义百分号（如 75%）或紧贴英文词尾时不并入数学片段
  if (text[pos] === '%') return -1;
  return pos;
}

function wrapBareLatexFragments(text: string): string {
  let out = '';
  let i = 0;

  while (i < text.length) {
    if (text[i] === '\\' && BARE_LATEX_COMMAND_AT_START_RE.test(text.slice(i))) {
      const atomStart = i;
      let lastCmdSlice = text.slice(i);
      let end = consumeSingleLatexAtom(text, i);

      // 向后串联同一数学短语中紧邻的裸 LaTeX 命令或二元数学运算（严禁跨越中文、Markdown、%）
      while (end < text.length) {
        const rest = text.slice(end);
        // 1. 空格 + 可选单字符数学运算符（排除 ** 等 Markdown 语法）+ 空格 + 下一个裸 LaTeX 命令
        const opNextCmd = /^([ \t]*(?:[+\-=<>/:]|(?<!\*)\*(?!\*))?[ \t]*)(?=\\)/.exec(rest);
        if (opNextCmd) {
          const candidateStart = end + opNextCmd[1]!.length;
          if (BARE_LATEX_COMMAND_AT_START_RE.test(text.slice(candidateStart))) {
            lastCmdSlice = text.slice(candidateStart);
            end = consumeSingleLatexAtom(text, candidateStart);
            continue;
          }
        }
        // 2. 显式数学运算符（+ - = < >）+ 纯数学操作数（不以 % 结尾）
        const opOperand = /^([ \t]*[+\-=<>][ \t]*)/.exec(rest);
        if (opOperand) {
          const operandStart = end + opOperand[1]!.length;
          const operandEnd = consumeSimpleMathOperand(text, operandStart);
          if (operandEnd > operandStart) {
            end = operandEnd;
            lastCmdSlice = '';
            continue;
          }
        }
        // 3. 前缀数学函数/关系符（如 \sin x、\leq 1）后直接跟单个数学操作数
        if (lastCmdSlice && PREFIX_MATH_COMMAND_RE.test(lastCmdSlice)) {
          const wsMatch = /^([ \t]+)/.exec(rest);
          if (wsMatch) {
            const operandStart = end + wsMatch[1]!.length;
            const operandEnd = consumeSimpleMathOperand(text, operandStart);
            if (operandEnd > operandStart) {
              end = operandEnd;
              lastCmdSlice = '';
              continue;
            }
          }
        }
        break;
      }

      const fragment = text.slice(atomStart, end).trimEnd();
      const trailingSpaceLen = end - atomStart - fragment.length;
      out += `$${fragment}$`;
      i = end - trailingSpaceLen;
      continue;
    }
    out += text[i];
    i += 1;
  }

  return out;
}

function formatSegmentMath(segment: string): string {
  const trimmed = segment.trim();
  if (!trimmed || trimmed.includes('$') || !BARE_LATEX_COMMAND_RE.test(trimmed)) {
    return segment;
  }
  if (!isMixedProseOrMarkdown(trimmed)) {
    const leadingWs = segment.match(/^\s*/)?.[0] ?? '';
    const trailingWs = segment.match(/\s*$/)?.[0] ?? '';
    return `${leadingWs}$${trimmed}$${trailingWs}`;
  }
  return wrapBareLatexFragments(segment);
}

/**
 * 将参考答案、题干或填空作答中的 LaTeX 规范化为 MarkdownRenderer / LatexText 可直接渲染的 `$...$` / `$$...$$`：
 * - `\( ... \)` → `$...$`，`\[ ... \]` → `$$...$$`
 * - 对不含 `$` 且为纯数学公式的片段自动包裹 `$...$`
 * - 对含中文、Markdown 粗体/语法、未转义百分号或自然语言说明的混排文本，仅局部包裹裸 LaTeX 片段，避免整行误包破坏渲染
 * - 纯文本答案（如 `x`、`2`、`正确`）原样返回，不做破坏性改写
 */
export function formatAnswerMathMarkdown(raw: string): string {
  if (!raw) return '';
  const normalized = raw
    .replace(/\\\[([\s\S]+?)\\\]/g, (_m, body: string) => `$$${body.trim()}$$`)
    .replace(/\\\(([\s\S]+?)\\\)/g, (_m, body: string) => `$${body.trim()}$`);

  if (!BARE_LATEX_COMMAND_RE.test(normalized)) {
    return normalized;
  }

  return normalized
    .split('\n')
    .map((line) => {
      if (line.includes('$') || !BARE_LATEX_COMMAND_RE.test(line)) return line;
      const numbered = /^(\d+\.\s+)(.+)$/.exec(line);
      if (numbered) {
        const prefix = numbered[1]!;
        const body = numbered[2]!;
        const formattedBody = body
          .split(' / ')
          .map((part) => formatSegmentMath(part))
          .join(' / ');
        return `${prefix}${formattedBody}`;
      }
      return formatSegmentMath(line);
    })
    .join('\n');
}

export function practiceAnswerText(question: Pick<Question, 'questionType' | 'structured_data'>, raw: string): string {
  const trimmed = raw.trim();
  if (question.questionType === 'true_false' && (trimmed === 'true' || trimmed === 'false')) {
    return i18n.t(`practice:batch.${trimmed}`);
  }
  const decoded = decodeUserAnswer(question.questionType, raw);
  if (decoded?.type === 'fill_blank') return decoded.blanks.map((text, i) => `${i + 1}. ${text}`).join('\n');
  if (decoded?.type === 'matching') {
    const data = parseMatchingData(question.structured_data);
    return decoded.pairs.map(pair => `${data?.left.find(item => item.key === pair.left)?.content ?? pair.left} → ${data?.right.find(item => item.key === pair.right)?.content ?? pair.right}`).join('\n');
  }
  if (decoded?.type === 'ordering') {
    const data = parseOrderingData(question.structured_data);
    return decoded.order.map((key, i) => `${i + 1}. ${data?.items.find(item => item.key === key)?.content ?? key}`).join('\n');
  }
  return raw;
}
