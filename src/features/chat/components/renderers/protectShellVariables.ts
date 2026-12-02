import { computeExcludedRanges, isIndexExcluded } from './sanitizeDanglingMarkdown';
import type { Range } from './sanitizeDanglingMarkdown';

type Replacement = { start: number; end: number; value: string };

const applyReplacements = (text: string, replacements: Replacement[]): string => {
  if (replacements.length === 0) return text;
  const ordered = [...replacements].sort((a, b) => b.start - a.start);
  let result = text;
  for (const rep of ordered) {
    result = result.slice(0, rep.start) + rep.value + result.slice(rep.end);
  }
  return result;
};

/**
 * 保护正文与思考块中的 Shell / awk 变量（$0、$1、$2、$HOME、$PATH、$NF、${VAR}、$?、$#、$@、$*），
 * 避免同一行出现多个未包裹在反引号里的 Shell/awk 变量时被 remark-math 误配对为行内公式导致 KaTeX 报红。
 * 跳过代码块、行内反引号代码段以及 $$...$$ 块级数学区，同时放行合法数学如 $0$、$0 < x$、$1 + 2 = 3$。
 */
// 仅匹配至少含 2 个连续大写字母且不以 `_` 结尾的环境变量（如 $HOME、$PATH、$MY_VAR、$NF），
// 绝不误伤 LaTeX 数学下标/转置/矩阵符号如 $E_{max}$、$R_1$、$V_{out}$、$AA^T$、$AA^T\succeq 0$、$QK^T$。
const SHELL_ENV_VAR_RE =
  /(?<![\\$A-Za-z0-9_])\$(?=(?:[A-Z]{2,}(?:[A-Z0-9_]*[A-Z0-9])?(?![A-Za-z0-9_${^\\])|[?#*@!](?![A-Za-z0-9_$])|\{[A-Za-z_][A-Za-z0-9_:-]*\}))/g;

// 匹配 Shell 位置参数（$0、$1、$2 等），放行紧接小数点、反斜杠、花括号或算符的数学表达（如 $0.40\ \mathrm{m}$、$3.7\sim 4.0$、$4\ \mathrm{mL}$）。
const SHELL_POS_VAR_RE =
  /(^|[\s,，、。；：:;([{'""「（/=+~!&|])\$(?=[0-9](?![0-9A-Za-z_$.\\{}])(?:\s*(?:==|!=|!~|~)|(?![0-9A-Za-z_$.\\{}])(?!\s*[+\-*/=<>^_\\|{}])))/gm;

const AWK_SCRIPT_LINE_RE = /\b(?:g?awk|mawk|nawk|perl|sed)\b/;
const AWK_FIELD_IN_SCRIPT_RE = /(?<![\\$A-Za-z0-9_])\$(?=(?:[0-9]+|NF|NR|FNR|FS|OFS)(?![A-Za-z0-9_$]))/g;

const INLINE_LATEX_MATH_INDICATOR_RE =
  /\\(?:[a-z]+|Delta|Gamma|Lambda|Omega|Phi|Pi|Psi|Sigma|Theta|Upsilon|Xi|[,;:! ])|\^|_(?:\{|[0-9]|[a-z])/;

const computeDisplayMathRanges = (content: string, codeExcluded: Range[]): Range[] => {
  const ranges: Range[] = [];
  let openStart: number | null = null;
  for (let i = 0; i < content.length - 1; i++) {
    if (isIndexExcluded(i, codeExcluded)) continue;
    if (content[i] === '\\') {
      i += 1;
      continue;
    }
    if (content[i] === '$' && content[i + 1] === '$') {
      if (openStart === null) {
        openStart = i;
      } else {
        ranges.push({ start: openStart, end: i + 2 });
        openStart = null;
      }
      i += 1;
    }
  }
  return ranges;
};

/** 查找从 dollarIndex 起同行首个未转义的闭合 `$` 在 rest 中的索引 */
const findClosingInlineDollar = (rest: string): number => {
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === '\\') {
      i += 1;
      continue;
    }
    if (rest[i] === '$') {
      return i;
    }
  }
  return -1;
};

/** 判断从 dollarIndex 起向后到行尾是否存在合法的行内数学闭合（如 $0, 1, 2$、$0.40\ \mathrm{m}$、$3.7\sim 4.0$、$AA^T\succeq 0$） */
const looksLikeCleanInlineMath = (content: string, dollarIndex: number): boolean => {
  const lineEnd = content.indexOf('\n', dollarIndex + 1);
  const rest = lineEnd === -1 ? content.slice(dollarIndex + 1) : content.slice(dollarIndex + 1, lineEnd);
  const closeIdx = findClosingInlineDollar(rest);
  if (closeIdx <= 0) return false;
  const afterClose = rest[closeIdx + 1] ?? '';
  if (/[0-9A-Z_?#@*!]/.test(afterClose)) return false;
  const inner = rest.slice(0, closeIdx);
  if (/['"`;]/.test(inner)) return false;
  if (/\b(?:awk|printf|print|index|substr|gsub|sub|split|match|tolower|toupper|length|grep|sed|echo)\b/.test(inner)) {
    return false;
  }
  const prevChar = dollarIndex > 0 ? content[dollarIndex - 1] : '';
  if (prevChar === '(' && inner.startsWith('0,')) return false;
  if (INLINE_LATEX_MATH_INDICATOR_RE.test(inner)) {
    return true;
  }
  if (/[{}]/.test(inner)) return false;
  return /^[0-9\s,+\-*/=<>^_.,:()[\]]+$/.test(inner.trim());
};

export const protectShellVariablesFromMath = (content: string): string => {
  if (!content || !content.includes('$')) return content;
  const codeExcluded = computeExcludedRanges(content);
  const mathExcluded = computeDisplayMathRanges(content, codeExcluded);
  const excluded: Range[] = [...codeExcluded, ...mathExcluded];
  const escapeIndices = new Set<number>();

  SHELL_ENV_VAR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SHELL_ENV_VAR_RE.exec(content)) !== null) {
    if (!isIndexExcluded(match.index, excluded) && !looksLikeCleanInlineMath(content, match.index)) {
      escapeIndices.add(match.index);
    }
  }

  SHELL_POS_VAR_RE.lastIndex = 0;
  while ((match = SHELL_POS_VAR_RE.exec(content)) !== null) {
    const dollarIndex = match.index + match[1].length;
    if (!isIndexExcluded(dollarIndex, excluded) && !looksLikeCleanInlineMath(content, dollarIndex)) {
      escapeIndices.add(dollarIndex);
    }
  }

  let lineOffset = 0;
  for (const line of content.split('\n')) {
    if (line.includes('$') && AWK_SCRIPT_LINE_RE.test(line)) {
      AWK_FIELD_IN_SCRIPT_RE.lastIndex = 0;
      let awkMatch: RegExpExecArray | null;
      while ((awkMatch = AWK_FIELD_IN_SCRIPT_RE.exec(line)) !== null) {
        const absIndex = lineOffset + awkMatch.index;
        if (!isIndexExcluded(absIndex, excluded)) {
          escapeIndices.add(absIndex);
        }
      }
    }
    lineOffset += line.length + 1;
  }

  if (escapeIndices.size === 0) return content;
  const replacements: Replacement[] = Array.from(escapeIndices).map((idx) => ({
    start: idx,
    end: idx + 1,
    value: '\\$',
  }));
  return applyReplacements(content, replacements);
};
