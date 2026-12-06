/**
 * 零 DOM 回流字形预测量与折行估算引擎
 *
 * 设计要点：
 * 1. 优先复用单例 OffscreenCanvas（回退隐藏离屏 <canvas>）2D 上下文测量真实字形宽度，
 *    自动探测 jsdom 等无图形后端环境（measureText('M').width <= 0），无缝切换至高精度 UTF-16 比例字宽表。
 * 2. 双层有界无分配缓存：外层按 fontKey 分桶，内层维护 32,768 槽 LRU Map（覆盖 10,000 节点导图全树正文与公式分段工作集，避免顺序遍历触发 Bélády 循环抖动），
 *    5,000~10,000 节点热缓存查询耗时 < 1ms 且零 DOM 回流。
 * 3. 针对学习型导图高频出现的行内/块级 LaTeX 公式（$...$ 与 $$...$$），
 *    在测量前按数学排版规则折算分式、根式、上下标堆叠、希腊字母与运算符的视觉等效宽度，
 *    消除源码长度造成的 2~5 倍节点虚胖。
 */

const DEFAULT_FONT_FAMILY =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';

/** 每个 fontKey 桶的最大分段宽度缓存槽数（容纳 10,000 节点导图全树文本与 LaTeX 切片工作集，消除循环淘汰抖动） */
export const MAX_GLYPH_LRU_CAPACITY = 32768;
/** 每个折行参数桶的最大多行排版缓存槽数 */
const MAX_WRAP_LRU_CAPACITY = 16384;
/** 超长文本绕过段级缓存的保护上限（避免单段超大字符串常驻内存） */
const MAX_CACHEABLE_TEXT_LENGTH = 512;

interface Canvas2DMeasureLike {
  font: string;
  measureText(text: string): { width: number };
}

/**
 * 预计算的 0..127 ASCII 比例字宽系数表（相对于 fontSize 的倍数，对齐现代无衬线字体实测均值）
 */
const ASCII_WIDTH_RATIOS = (() => {
  const table = new Float32Array(128);
  table.fill(0.56);

  // 控制字符不占视觉宽度
  for (let i = 0; i < 32; i++) {
    table[i] = 0;
  }
  table[9] = 1.12; // \t
  table[32] = 0.28; // space

  // 极窄标点与细竖线字符
  for (const ch of "!'|.,:;`ilI") {
    table[ch.charCodeAt(0)] = 0.30;
  }
  for (const ch of '()[]{}jft') {
    table[ch.charCodeAt(0)] = 0.36;
  }
  for (const ch of '"r-\\/^*') {
    table[ch.charCodeAt(0)] = 0.42;
  }

  // 数字（等宽/半比例均值）
  table['1'.charCodeAt(0)] = 0.50;
  for (const ch of '023456789') {
    table[ch.charCodeAt(0)] = 0.56;
  }

  // 常规小写字母
  for (const ch of 'abcdeghknopqsuvxyz') {
    table[ch.charCodeAt(0)] = 0.56;
  }
  table['m'.charCodeAt(0)] = 0.84;
  table['w'.charCodeAt(0)] = 0.80;

  // 运算符与符号
  for (const ch of '+=<>~$?&_#') {
    table[ch.charCodeAt(0)] = 0.58;
  }
  table['%'.charCodeAt(0)] = 0.86;
  table['@'.charCodeAt(0)] = 0.92;

  // 常规大写字母
  for (const ch of 'ABCDEFGHJKLNOPQRSTUVXYZ') {
    table[ch.charCodeAt(0)] = 0.68;
  }
  table['M'.charCodeAt(0)] = 0.88;
  table['W'.charCodeAt(0)] = 0.92;

  return table;
})();

/** 判断 BMP 非 ASCII 码点是否属于东亚全角宽字符（1.0 em） */
function isFullWidthBmpCode(code: number): boolean {
  if (code < 0x2e80) return false;
  return (
    code <= 0x9fff || // CJK 部首、标点 (3000..303F)、平片假名、注音、扩展 A、统一表意文字 (4E00..9FFF)
    (code >= 0xac00 && code <= 0xd7af) || // 韩文音节
    (code >= 0xf900 && code <= 0xfaff) || // CJK 兼容表意文字
    (code >= 0xfe30 && code <= 0xfe4f) || // CJK 竖排兼容标点
    (code >= 0xff00 && code <= 0xff60) || // 全角 ASCII 与全角标点
    (code >= 0xffe0 && code <= 0xffe6)    // 全角货币符号
  );
}

function isBoldWeight(fontWeight?: string): boolean {
  if (!fontWeight) return false;
  if (fontWeight === 'bold' || fontWeight === 'bolder') return true;
  const numeric = Number.parseInt(fontWeight, 10);
  return Number.isFinite(numeric) && numeric >= 600;
}

function normalizeFontWeight(fontWeight?: string): string {
  if (!fontWeight) return '400';
  const trimmed = fontWeight.trim();
  return trimmed.length > 0 ? trimmed : '400';
}

// ============================================================================
// 单例 2D Canvas 探测与管理
// ============================================================================

let sharedMeasureCtx: Canvas2DMeasureLike | null = null;
let canvasBackendProbed = false;
let activeCtxFont = '';

function getCanvasMeasureContext(): Canvas2DMeasureLike | null {
  if (canvasBackendProbed) {
    return sharedMeasureCtx;
  }
  canvasBackendProbed = true;

  let candidate: Canvas2DMeasureLike | null = null;
  try {
    if (typeof OffscreenCanvas !== 'undefined') {
      const offscreen = new OffscreenCanvas(1, 1);
      candidate = offscreen.getContext('2d') as Canvas2DMeasureLike | null;
    }
  } catch {
    candidate = null;
  }

  if (!candidate) {
    try {
      if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
        const canvas = document.createElement('canvas');
        canvas.width = 1;
        canvas.height = 1;
        candidate = canvas.getContext('2d') as Canvas2DMeasureLike | null;
      }
    } catch {
      candidate = null;
    }
  }

  if (candidate) {
    try {
      candidate.font = `400 16px ${DEFAULT_FONT_FAMILY}`;
      const mWidth = candidate.measureText('M').width;
      if (typeof mWidth === 'number' && Number.isFinite(mWidth) && mWidth > 0) {
        sharedMeasureCtx = candidate;
        activeCtxFont = candidate.font;
      } else {
        sharedMeasureCtx = null;
      }
    } catch {
      sharedMeasureCtx = null;
    }
  }

  return sharedMeasureCtx;
}

/**
 * 纯 UTF-16 比例字宽表回退测量（支持区间切片 [start, end)，零子串分配）
 */
function measureSliceByTable(
  text: string,
  start: number,
  end: number,
  fontSize: number,
  bold: boolean,
): number {
  const latinScale = bold ? fontSize * 1.05 : fontSize;
  const cjkScale = bold ? fontSize * 1.02 : fontSize;
  let width = 0;

  for (let i = start; i < end; i++) {
    const code = text.charCodeAt(i);
    if (code < 128) {
      width += ASCII_WIDTH_RATIOS[code] * latinScale;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < end) {
        const low = text.charCodeAt(i + 1);
        if (low >= 0xdc00 && low <= 0xdfff) {
          i++;
        }
      }
      width += cjkScale;
    } else if (isFullWidthBmpCode(code)) {
      width += cjkScale;
    } else if (code >= 0xff61 && code <= 0xffdc) {
      // 半角片假名
      width += 0.5 * cjkScale;
    } else {
      width += 0.58 * latinScale;
    }
  }

  return width;
}

// ============================================================================
// LaTeX 公式视觉等效宽度估算器
// ============================================================================

const ZERO_WIDTH_LATEX_COMMANDS = new Set([
  'left',
  'right',
  'bigl',
  'bigr',
  'Bigl',
  'Bigr',
  'biggl',
  'biggr',
  'Biggl',
  'Biggr',
  'big',
  'Big',
  'bigg',
  'Bigg',
  'displaystyle',
  'textstyle',
  'scriptstyle',
  'scriptscriptstyle',
  'limits',
  'nolimits',
  'nonumber',
  'notag',
  'strut',
  'mathstrut',
  'relax',
]);

const ACCENT_LATEX_COMMANDS = new Set([
  'hat',
  'check',
  'tilde',
  'acute',
  'grave',
  'dot',
  'ddot',
  'breve',
  'bar',
  'vec',
  'widehat',
  'widetilde',
  'overline',
  'underline',
  'overbrace',
  'underbrace',
  'overrightarrow',
  'overleftarrow',
]);

const WRAPPER_LATEX_COMMANDS = new Set([
  'text',
  'textbf',
  'textit',
  'textrm',
  'textsf',
  'texttt',
  'mathrm',
  'mathbf',
  'mathit',
  'mathsf',
  'mathtt',
  'mathcal',
  'mathbb',
  'mathfrak',
  'mathscr',
  'operatorname',
  'boldsymbol',
  'bm',
  'boxed',
  'cancel',
  'bcancel',
  'xcancel',
  'ce',
]);

const FUNCTION_LATEX_COMMANDS = new Set([
  'sin',
  'cos',
  'tan',
  'cot',
  'sec',
  'csc',
  'arcsin',
  'arccos',
  'arctan',
  'sinh',
  'cosh',
  'tanh',
  'ln',
  'log',
  'lg',
  'exp',
  'lim',
  'limsup',
  'liminf',
  'sup',
  'inf',
  'max',
  'min',
  'det',
  'dim',
  'ker',
  'deg',
  'gcd',
  'hom',
  'arg',
  'Pr',
  'mod',
]);

const BIG_OP_LATEX_COMMANDS = new Set([
  'sum',
  'prod',
  'coprod',
  'int',
  'iint',
  'iiint',
  'oint',
  'bigcup',
  'bigcap',
  'bigoplus',
  'bigotimes',
  'bigsqcup',
  'bigvee',
  'bigwedge',
]);

const ARROW_LATEX_COMMANDS = new Set([
  'rightarrow',
  'leftarrow',
  'Rightarrow',
  'Leftarrow',
  'leftrightarrow',
  'Leftrightarrow',
  'iff',
  'implies',
  'impliedby',
  'mapsto',
  'longrightarrow',
  'longleftarrow',
  'Longrightarrow',
  'Longleftarrow',
  'longleftrightarrow',
  'Longleftrightarrow',
  'longmapsto',
  'hookrightarrow',
  'hookleftarrow',
  'uparrow',
  'downarrow',
  'Uparrow',
  'Downarrow',
]);

const BINARY_REL_LATEX_COMMANDS = new Set([
  'leq',
  'le',
  'geq',
  'ge',
  'neq',
  'ne',
  'approx',
  'equiv',
  'sim',
  'simeq',
  'cong',
  'propto',
  'pm',
  'mp',
  'times',
  'div',
  'cdot',
  'ast',
  'star',
  'circ',
  'bullet',
  'oplus',
  'ominus',
  'otimes',
  'oslash',
  'odot',
  'in',
  'notin',
  'ni',
  'subset',
  'subseteq',
  'supset',
  'supseteq',
  'cup',
  'cap',
  'setminus',
  'vee',
  'land',
  'lor',
  'wedge',
  'perp',
  'parallel',
  'mid',
  'vdash',
  'models',
]);

function skipLatexSpaces(src: string, idx: number, end: number): number {
  let pos = idx;
  while (pos < end) {
    const c = src.charCodeAt(pos);
    if (c === 32 || c === 9 || c === 10 || c === 13) pos++;
    else break;
  }
  return pos;
}

/** 查找配对花括号 `{...}` 或方括号 `[...]` 的起止区间 */
function matchBalancedGroup(
  src: string,
  idx: number,
  end: number,
  openCode: number,
  closeCode: number,
): { contentStart: number; contentEnd: number; nextIndex: number } | null {
  const pos = skipLatexSpaces(src, idx, end);
  if (pos >= end || src.charCodeAt(pos) !== openCode) return null;
  let depth = 1;
  let cursor = pos + 1;
  while (cursor < end && depth > 0) {
    const ch = src.charCodeAt(cursor);
    if (ch === 92) {
      // 跳过转义字符 \{ \}
      cursor += 2;
      continue;
    }
    if (ch === openCode) depth++;
    else if (ch === closeCode) depth--;
    cursor++;
  }
  if (depth !== 0) {
    return { contentStart: pos + 1, contentEnd: end, nextIndex: end };
  }
  return { contentStart: pos + 1, contentEnd: cursor - 1, nextIndex: cursor };
}

/** 读取单个 LaTeX 参数（花括号组或单个原子 token）并返回其视觉 em 宽度与新游标 */
function measureLatexArgEm(src: string, idx: number, end: number): { em: number; nextIndex: number } {
  const pos = skipLatexSpaces(src, idx, end);
  if (pos >= end) return { em: 0, nextIndex: end };

  const group = matchBalancedGroup(src, pos, end, 123, 125); // { ... }
  if (group) {
    return {
      em: estimateLatexSliceEm(src, group.contentStart, group.contentEnd, false),
      nextIndex: group.nextIndex,
    };
  }

  if (src.charCodeAt(pos) === 92) {
    return measureLatexCommandEm(src, pos, end);
  }

  const code = src.charCodeAt(pos);
  if (code >= 0xd800 && code <= 0xdbff && pos + 1 < end) {
    return { em: 1.0, nextIndex: pos + 2 };
  }
  return {
    em: code < 128 ? Math.max(0.35, ASCII_WIDTH_RATIOS[code]) : isFullWidthBmpCode(code) ? 1.0 : 0.6,
    nextIndex: pos + 1,
  };
}

function measureLatexCommandEm(
  src: string,
  backslashPos: number,
  end: number,
): { em: number; nextIndex: number } {
  let cursor = backslashPos + 1;
  if (cursor >= end) return { em: 0, nextIndex: end };

  const firstCode = src.charCodeAt(cursor);
  // 单字符控制序列：\, \; \: \! \{ \} \% \$ \& \_ \
  if (!((firstCode >= 65 && firstCode <= 90) || (firstCode >= 97 && firstCode <= 122))) {
    cursor++;
    if (firstCode === 44) return { em: 0.17, nextIndex: cursor }; // \,
    if (firstCode === 58 || firstCode === 59) return { em: 0.28, nextIndex: cursor }; // \: \;
    if (firstCode === 33) return { em: -0.12, nextIndex: cursor }; // \!
    if (firstCode === 32) return { em: 0.33, nextIndex: cursor }; // \<space>
    if (firstCode === 124) return { em: 0.50, nextIndex: cursor }; // \|
    return { em: 0.52, nextIndex: cursor }; // \{ \} \$ \% \& \# \_
  }

  while (cursor < end) {
    const c = src.charCodeAt(cursor);
    if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) cursor++;
    else break;
  }
  const cmd = src.slice(backslashPos + 1, cursor);

  if (ZERO_WIDTH_LATEX_COMMANDS.has(cmd)) {
    // 若是 \left. 或 \right. 空定界符，连同紧随的 '.' 一并消去
    const nextNonSpace = skipLatexSpaces(src, cursor, end);
    if ((cmd === 'left' || cmd === 'right') && nextNonSpace < end && src.charCodeAt(nextNonSpace) === 46) {
      return { em: 0, nextIndex: nextNonSpace + 1 };
    }
    return { em: 0, nextIndex: cursor };
  }

  // 分式：\frac{num}{den} / \dfrac / \tfrac / \cfrac
  if (cmd === 'frac' || cmd === 'dfrac' || cmd === 'tfrac' || cmd === 'cfrac') {
    const num = measureLatexArgEm(src, cursor, end);
    const den = measureLatexArgEm(src, num.nextIndex, end);
    const scale = cmd === 'tfrac' ? 0.82 : 0.92;
    return {
      em: Math.max(num.em, den.em) * scale + 0.34,
      nextIndex: den.nextIndex,
    };
  }

  // 二项式系数：\binom{n}{k} / \dbinom / \tbinom
  if (cmd === 'binom' || cmd === 'dbinom' || cmd === 'tbinom') {
    const top = measureLatexArgEm(src, cursor, end);
    const bottom = measureLatexArgEm(src, top.nextIndex, end);
    return {
      em: Math.max(top.em, bottom.em) * 0.9 + 0.76,
      nextIndex: bottom.nextIndex,
    };
  }

  // 根式：\sqrt[n]{x} 或 \sqrt{x}
  if (cmd === 'sqrt') {
    let afterOpt = cursor;
    let indexEm = 0;
    const optGroup = matchBalancedGroup(src, cursor, end, 91, 93); // [ ... ]
    if (optGroup) {
      indexEm = Math.max(0, estimateLatexSliceEm(src, optGroup.contentStart, optGroup.contentEnd, false) * 0.5 - 0.25);
      afterOpt = optGroup.nextIndex;
    }
    const radicand = measureLatexArgEm(src, afterOpt, end);
    return {
      em: 0.82 + indexEm + radicand.em,
      nextIndex: radicand.nextIndex,
    };
  }

  // 上下修饰符：\hat{x}, \vec{v}, \overline{AB} 等（修饰符叠在上方/下方，不增加水平字符数）
  if (ACCENT_LATEX_COMMANDS.has(cmd)) {
    const arg = measureLatexArgEm(src, cursor, end);
    return { em: Math.max(0.55, arg.em), nextIndex: arg.nextIndex };
  }

  // 文本与字体包装器：\text{中文 abc} 保留空格模式，\mathbb{R} 等测内部内容
  if (WRAPPER_LATEX_COMMANDS.has(cmd)) {
    const group = matchBalancedGroup(src, cursor, end, 123, 125);
    if (group) {
      const keepSpaces = cmd.startsWith('text');
      const innerEm = estimateLatexSliceEm(src, group.contentStart, group.contentEnd, keepSpaces);
      const pad = cmd === 'boxed' ? 0.5 : 0;
      return { em: innerEm + pad, nextIndex: group.nextIndex };
    }
    const arg = measureLatexArgEm(src, cursor, end);
    return { em: arg.em, nextIndex: arg.nextIndex };
  }

  // 颜色声明：\color{red} 本身零宽度，仅吞掉颜色名参数；\textcolor{red}{x} 只计第二个参数
  if (cmd === 'color') {
    const colorGroup = matchBalancedGroup(src, cursor, end, 123, 125);
    return { em: 0, nextIndex: colorGroup ? colorGroup.nextIndex : cursor };
  }
  if (cmd === 'textcolor') {
    const colorGroup = matchBalancedGroup(src, cursor, end, 123, 125);
    const body = measureLatexArgEm(src, colorGroup ? colorGroup.nextIndex : cursor, end);
    return { em: body.em, nextIndex: body.nextIndex };
  }

  // 堆叠命令：\overset{top}{base} / \underset{bot}{base} / \stackrel{top}{base}
  if (cmd === 'overset' || cmd === 'underset' || cmd === 'stackrel') {
    const a = measureLatexArgEm(src, cursor, end);
    const b = measureLatexArgEm(src, a.nextIndex, end);
    return { em: Math.max(a.em * 0.72, b.em), nextIndex: b.nextIndex };
  }

  // 矩阵 / 方程组环境：\begin{pmatrix} ... \end{pmatrix}
  if (cmd === 'begin') {
    const envGroup = matchBalancedGroup(src, cursor, end, 123, 125);
    if (envGroup) {
      const envName = src.slice(envGroup.contentStart, envGroup.contentEnd).trim();
      const closeTag = `\\end{${envName}}`;
      const closeIdx = src.indexOf(closeTag, envGroup.nextIndex);
      const bodyEnd = closeIdx !== -1 && closeIdx <= end ? closeIdx : end;
      const nextIdx = closeIdx !== -1 && closeIdx <= end ? closeIdx + closeTag.length : end;
      const body = src.slice(envGroup.nextIndex, bodyEnd);
      const rows = body.split('\\\\');
      let maxRowEm = 0;
      for (let r = 0; r < rows.length; r++) {
        const cells = rows[r].split('&');
        let rowEm = 0;
        for (let c = 0; c < cells.length; c++) {
          const cell = cells[c];
          rowEm += estimateLatexSliceEm(cell, 0, cell.length, false);
          if (c > 0) rowEm += 0.85;
        }
        if (rowEm > maxRowEm) maxRowEm = rowEm;
      }
      const bracketPad = envName.includes('matrix') || envName === 'cases' ? 1.0 : 0.3;
      return { em: maxRowEm + bracketPad, nextIndex: nextIdx };
    }
  }

  if (cmd === 'quad') return { em: 1.0, nextIndex: cursor };
  if (cmd === 'qquad') return { em: 2.0, nextIndex: cursor };
  if (cmd === 'dots' || cmd === 'cdots' || cmd === 'ldots' || cmd === 'ddots' || cmd === 'vdots') {
    return { em: 1.0, nextIndex: cursor };
  }
  if (cmd === 'to' || cmd === 'gets') return { em: 0.85, nextIndex: cursor };
  if (ARROW_LATEX_COMMANDS.has(cmd)) return { em: 1.10, nextIndex: cursor };
  if (BINARY_REL_LATEX_COMMANDS.has(cmd)) return { em: 0.82, nextIndex: cursor };
  if (BIG_OP_LATEX_COMMANDS.has(cmd)) return { em: 1.12, nextIndex: cursor };
  if (FUNCTION_LATEX_COMMANDS.has(cmd)) {
    return { em: cmd.length * 0.52 + 0.16, nextIndex: cursor };
  }

  // 其余命令（如 \alpha..\omega、\Gamma..\Omega、\partial、\nabla、\infty、\forall、\exists 等单符号）
  return { em: 0.66, nextIndex: cursor };
}

/** 估算 LaTeX 片段 [start, end) 的视觉等效 em 宽度 */
function estimateLatexSliceEm(
  src: string,
  start: number,
  end: number,
  preserveSpaces: boolean,
): number {
  let totalEm = 0;
  let i = start;

  while (i < end) {
    const code = src.charCodeAt(i);

    if (code === 32 || code === 9 || code === 10 || code === 13) {
      if (preserveSpaces) totalEm += 0.28;
      i++;
      continue;
    }

    // 花括号分组
    if (code === 123) {
      const group = matchBalancedGroup(src, i, end, 123, 125);
      if (group) {
        totalEm += estimateLatexSliceEm(src, group.contentStart, group.contentEnd, preserveSpaces);
        i = group.nextIndex;
        continue;
      }
      i++;
      continue;
    }
    if (code === 125) {
      i++;
      continue;
    }

    // 上下标堆叠：同时出现 _{...} 与 ^{...} 时按垂直叠放取 max(sub, sup)，而非线性相加
    if (code === 94 || code === 95) {
      const firstKind = code;
      const firstArg = measureLatexArgEm(src, i + 1, end);
      let scriptEm = firstArg.em * 0.70;
      let nextPos = skipLatexSpaces(src, firstArg.nextIndex, end);
      if (nextPos < end) {
        const secondCode = src.charCodeAt(nextPos);
        if ((secondCode === 94 || secondCode === 95) && secondCode !== firstKind) {
          const secondArg = measureLatexArgEm(src, nextPos + 1, end);
          scriptEm = Math.max(scriptEm, secondArg.em * 0.70);
          nextPos = secondArg.nextIndex;
        }
      }
      totalEm += scriptEm;
      i = nextPos;
      continue;
    }

    // 控制序列 \cmd
    if (code === 92) {
      const cmdRes = measureLatexCommandEm(src, i, end);
      totalEm += cmdRes.em;
      i = cmdRes.nextIndex;
      continue;
    }

    // 二元运算符在数学模式下自带两侧间距
    if (!preserveSpaces && (code === 43 || code === 61 || code === 60 || code === 62)) {
      totalEm += 0.80;
      i++;
      continue;
    }
    if (!preserveSpaces && code === 45) {
      totalEm += 0.72;
      i++;
      continue;
    }

    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < end) {
        const low = src.charCodeAt(i + 1);
        if (low >= 0xdc00 && low <= 0xdfff) i++;
      }
      totalEm += 1.0;
      i++;
      continue;
    }

    if (code < 128) {
      totalEm += ASCII_WIDTH_RATIOS[code];
    } else if (isFullWidthBmpCode(code)) {
      totalEm += 1.0;
    } else {
      totalEm += 0.6;
    }
    i++;
  }

  return Math.max(0, totalEm);
}

interface LatexSpan {
  start: number;
  end: number;
  bodyStart: number;
  bodyEnd: number;
  displayMode: boolean;
}

/**
 * 扫描文本中的 LaTeX 公式区间（严格对齐 renderLatex.ts 的 Pandoc 货币区分规则）：
 * - $$...$$ 块级公式
 * - $...$ 行内公式：开 $ 未被 \ 转义、紧跟非空白，闭 $ 前为非空白、未转义且后不紧跟数字，不跨行。
 */
function scanLatexSpans(text: string): LatexSpan[] | null {
  const firstDollar = text.indexOf('$');
  if (firstDollar === -1) return null;

  const len = text.length;
  let spans: LatexSpan[] | null = null;
  let i = firstDollar;

  while (i < len) {
    if (text.charCodeAt(i) !== 36) {
      i++;
      continue;
    }
    // 被反斜杠转义的 \$ 不作为公式定界符
    if (i > 0 && text.charCodeAt(i - 1) === 92) {
      i++;
      continue;
    }

    // 分支 1：$$...$$
    if (i + 1 < len && text.charCodeAt(i + 1) === 36) {
      let close = i + 2;
      let found = -1;
      while (close + 1 < len) {
        if (
          text.charCodeAt(close) === 36 &&
          text.charCodeAt(close + 1) === 36 &&
          text.charCodeAt(close - 1) !== 92
        ) {
          found = close;
          break;
        }
        close++;
      }
      if (found !== -1 && found > i + 2) {
        if (!spans) spans = [];
        spans.push({
          start: i,
          end: found + 2,
          bodyStart: i + 2,
          bodyEnd: found,
          displayMode: true,
        });
        i = found + 2;
        continue;
      }
      i += 2;
      continue;
    }

    // 分支 2：$...$（Pandoc 规则）
    if (i + 1 < len) {
      const afterOpen = text.charCodeAt(i + 1);
      const isOpenSpace = afterOpen === 32 || afterOpen === 9 || afterOpen === 10 || afterOpen === 13;
      if (!isOpenSpace && afterOpen !== 36) {
        let close = i + 2;
        let found = -1;
        while (close < len) {
          const ch = text.charCodeAt(close);
          if (ch === 10 || ch === 13) break;
          if (ch === 36 && text.charCodeAt(close - 1) !== 92) {
            const beforeClose = text.charCodeAt(close - 1);
            const isBeforeSpace = beforeClose === 32 || beforeClose === 9;
            const afterClose = close + 1 < len ? text.charCodeAt(close + 1) : 0;
            const isAfterDigit = afterClose >= 48 && afterClose <= 57;
            if (!isBeforeSpace && !isAfterDigit) {
              found = close;
            }
            break;
          }
          close++;
        }
        if (found !== -1) {
          if (!spans) spans = [];
          spans.push({
            start: i,
            end: found + 1,
            bodyStart: i + 1,
            bodyEnd: found,
            displayMode: false,
          });
          i = found + 1;
          continue;
        }
      }
    }

    i++;
  }

  return spans;
}

// ============================================================================
// 双层有界 LRU 字形宽度与折行缓存
// ============================================================================

const widthBuckets = new Map<string, Map<string, number>>();
let lastFontKey = '';
let lastWidthBucket: Map<string, number> | null = null;

interface WrappedLineMetrics {
  lines: number;
  maxLineWidth: number;
}

const wrapBuckets = new Map<string, Map<string, WrappedLineMetrics>>();
let lastWrapKey = '';
let lastWrapBucket: Map<string, WrappedLineMetrics> | null = null;

function getWidthBucket(fontKey: string): Map<string, number> {
  if (fontKey === lastFontKey && lastWidthBucket !== null) {
    return lastWidthBucket;
  }
  let bucket = widthBuckets.get(fontKey);
  if (!bucket) {
    if (widthBuckets.size >= 16) {
      const oldestFont = widthBuckets.keys().next().value;
      if (oldestFont !== undefined) widthBuckets.delete(oldestFont);
    }
    bucket = new Map();
    widthBuckets.set(fontKey, bucket);
  }
  lastFontKey = fontKey;
  lastWidthBucket = bucket;
  return bucket;
}

function getWrapBucket(wrapKey: string): Map<string, WrappedLineMetrics> {
  if (wrapKey === lastWrapKey && lastWrapBucket !== null) {
    return lastWrapBucket;
  }
  let bucket = wrapBuckets.get(wrapKey);
  if (!bucket) {
    if (wrapBuckets.size >= 32) {
      const oldestKey = wrapBuckets.keys().next().value;
      if (oldestKey !== undefined) wrapBuckets.delete(oldestKey);
    }
    bucket = new Map();
    wrapBuckets.set(wrapKey, bucket);
  }
  lastWrapKey = wrapKey;
  lastWrapBucket = bucket;
  return bucket;
}

function readLruNumber(bucket: Map<string, number>, key: string): number | undefined {
  const value = bucket.get(key);
  if (value === undefined) return undefined;
  bucket.delete(key);
  bucket.set(key, value);
  return value;
}

function writeLruNumber(bucket: Map<string, number>, key: string, value: number): void {
  if (bucket.size >= MAX_GLYPH_LRU_CAPACITY && !bucket.has(key)) {
    const oldest = bucket.keys().next().value;
    if (oldest !== undefined) bucket.delete(oldest);
  }
  bucket.set(key, value);
}

/** 测量不含 LaTeX 的纯文本段宽度 */
function measurePlainSegmentUncached(
  segment: string,
  fontSize: number,
  weight: string,
  bold: boolean,
): number {
  if (!segment) return 0;
  const ctx = getCanvasMeasureContext();
  if (ctx) {
    const targetFont = `${weight} ${fontSize}px ${DEFAULT_FONT_FAMILY}`;
    if (activeCtxFont !== targetFont) {
      ctx.font = targetFont;
      activeCtxFont = targetFont;
    }
    const measured = ctx.measureText(segment).width;
    if (typeof measured === 'number' && Number.isFinite(measured) && measured > 0) {
      return measured;
    }
  }
  return measureSliceByTable(segment, 0, segment.length, fontSize, bold);
}

function measurePlainSegmentCached(
  segment: string,
  fontSize: number,
  weight: string,
  bold: boolean,
  bucket: Map<string, number>,
): number {
  if (!segment) return 0;
  if (segment.length <= MAX_CACHEABLE_TEXT_LENGTH) {
    const hit = readLruNumber(bucket, segment);
    if (hit !== undefined) return hit;
    const width = measurePlainSegmentUncached(segment, fontSize, weight, bold);
    writeLruNumber(bucket, segment, width);
    return width;
  }
  return measurePlainSegmentUncached(segment, fontSize, weight, bold);
}

/**
 * 测量单段思维导图文本（自动处理行内/块级 LaTeX 视觉折算与字形缓存）的像素宽度
 */
export function measureMindMapTextWidth(
  text: string,
  fontSize: number,
  fontWeight?: string,
): number {
  if (!text || !(fontSize > 0)) {
    return 0;
  }

  const weight = normalizeFontWeight(fontWeight);
  const fontKey = `${weight}|${fontSize}`;
  const bucket = getWidthBucket(fontKey);

  if (text.length <= MAX_CACHEABLE_TEXT_LENGTH) {
    const cached = readLruNumber(bucket, text);
    if (cached !== undefined) {
      return cached;
    }
  }

  const bold = isBoldWeight(weight);
  const latexSpans = scanLatexSpans(text);
  let totalWidth = 0;

  if (!latexSpans) {
    totalWidth = measurePlainSegmentUncached(text, fontSize, weight, bold);
  } else {
    let cursor = 0;
    for (let i = 0; i < latexSpans.length; i++) {
      const span = latexSpans[i];
      if (span.start > cursor) {
        totalWidth += measurePlainSegmentCached(
          text.slice(cursor, span.start),
          fontSize,
          weight,
          bold,
          bucket,
        );
      }
      // KaTeX 默认字号系数约为外层正文字号的 1.05~1.10 倍（displayMode 约 1.18 倍）
      const mathScale = span.displayMode ? fontSize * 1.18 : fontSize * 1.06;
      const latexEm = estimateLatexSliceEm(text, span.bodyStart, span.bodyEnd, false);
      totalWidth += latexEm * mathScale;
      cursor = span.end;
    }
    if (cursor < text.length) {
      totalWidth += measurePlainSegmentCached(
        text.slice(cursor),
        fontSize,
        weight,
        bold,
        bucket,
      );
    }
  }

  if (text.length <= MAX_CACHEABLE_TEXT_LENGTH) {
    writeLruNumber(bucket, text, totalWidth);
  }

  return totalWidth;
}

function isBreakableCjkOrSymbol(code: number): boolean {
  return code >= 0x2e80;
}

/**
 * 模拟 CSS `white-space: pre-wrap; overflow-wrap: break-word` 对单段无换行符文本做词元/汉字/公式折行度量
 */
function layoutParagraphLines(
  paragraph: string,
  maxWidth: number,
  fontSize: number,
  weight: string,
  bold: boolean,
  bucket: Map<string, number>,
): WrappedLineMetrics {
  if (!paragraph) {
    return { lines: 1, maxLineWidth: 0 };
  }

  // 单段整体宽度未超限时 O(1) 短路，无需分词扫描
  const fullWidth = measureMindMapTextWidth(paragraph, fontSize, weight);
  if (fullWidth <= maxWidth) {
    return { lines: 1, maxLineWidth: fullWidth };
  }

  const latexSpans = scanLatexSpans(paragraph);
  let spanIdx = 0;
  let lines = 1;
  let currentLineWidth = 0;
  let maxLineWidth = 0;
  const len = paragraph.length;
  let i = 0;

  const pushAtomWidth = (atomWidth: number, isTrailingSpace: boolean) => {
    if (atomWidth <= 0) return;
    if (currentLineWidth === 0) {
      if (atomWidth <= maxWidth) {
        currentLineWidth = atomWidth;
      } else {
        // 超长不可分原子（如超长无空格 URL / 巨型公式）触发 break-word 折行
        const fullChunks = Math.floor(atomWidth / maxWidth);
        const remainder = atomWidth - fullChunks * maxWidth;
        maxLineWidth = maxWidth;
        if (remainder > 1e-6) {
          lines += fullChunks;
          currentLineWidth = remainder;
        } else {
          lines += Math.max(0, fullChunks - 1);
          currentLineWidth = maxWidth;
        }
      }
      return;
    }

    if (currentLineWidth + atomWidth <= maxWidth) {
      currentLineWidth += atomWidth;
      return;
    }

    if (currentLineWidth > maxLineWidth) {
      maxLineWidth = currentLineWidth;
    }
    lines += 1;

    if (isTrailingSpace) {
      // 行尾溢出的空白折入下一行起首或折叠，保守计入新行
      currentLineWidth = Math.min(atomWidth, maxWidth);
      return;
    }

    if (atomWidth <= maxWidth) {
      currentLineWidth = atomWidth;
    } else {
      const fullChunks = Math.floor(atomWidth / maxWidth);
      const remainder = atomWidth - fullChunks * maxWidth;
      maxLineWidth = maxWidth;
      if (remainder > 1e-6) {
        lines += fullChunks;
        currentLineWidth = remainder;
      } else {
        lines += Math.max(0, fullChunks - 1);
        currentLineWidth = maxWidth;
      }
    }
  };

  while (i < len) {
    if (latexSpans && spanIdx < latexSpans.length && i === latexSpans[spanIdx].start) {
      const span = latexSpans[spanIdx++];
      const mathScale = span.displayMode ? fontSize * 1.18 : fontSize * 1.06;
      const formulaWidth = estimateLatexSliceEm(paragraph, span.bodyStart, span.bodyEnd, false) * mathScale;
      pushAtomWidth(formulaWidth, false);
      i = span.end;
      continue;
    }

    const nextSpanStart = latexSpans && spanIdx < latexSpans.length ? latexSpans[spanIdx].start : len;
    const code = paragraph.charCodeAt(i);

    // 空白串
    if (code === 32 || code === 9) {
      let end = i + 1;
      while (end < nextSpanStart) {
        const c = paragraph.charCodeAt(end);
        if (c === 32 || c === 9) end++;
        else break;
      }
      const spaceWidth = measurePlainSegmentCached(paragraph.slice(i, end), fontSize, weight, bold, bucket);
      pushAtomWidth(spaceWidth, true);
      i = end;
      continue;
    }

    // 代理对宽字符（单字可断行）
    if (code >= 0xd800 && code <= 0xdbff) {
      let end = i + 1;
      if (end < nextSpanStart) {
        const low = paragraph.charCodeAt(end);
        if (low >= 0xdc00 && low <= 0xdfff) end++;
      }
      const charWidth = measurePlainSegmentCached(paragraph.slice(i, end), fontSize, weight, bold, bucket);
      pushAtomWidth(charWidth, false);
      i = end;
      continue;
    }

    // CJK 与东亚标点（单字可断行）
    if (isBreakableCjkOrSymbol(code)) {
      const charWidth = measurePlainSegmentCached(paragraph.slice(i, i + 1), fontSize, weight, bold, bucket);
      pushAtomWidth(charWidth, false);
      i += 1;
      continue;
    }

    // 西文连续单词（在空白、连字符或 CJK 边界处断词）
    let wordEnd = i + 1;
    while (wordEnd < nextSpanStart) {
      const c = paragraph.charCodeAt(wordEnd);
      if (c === 32 || c === 9 || isBreakableCjkOrSymbol(c) || (c >= 0xd800 && c <= 0xdbff)) {
        break;
      }
      if (paragraph.charCodeAt(wordEnd - 1) === 45) {
        // 连字符 '-' 后允许自然折行
        break;
      }
      wordEnd++;
    }
    const word = paragraph.slice(i, wordEnd);
    const wordWidth = measurePlainSegmentCached(word, fontSize, weight, bold, bucket);
    if (wordWidth <= maxWidth) {
      pushAtomWidth(wordWidth, false);
    } else {
      // 超长西文串逐字符执行 overflow-wrap: break-word
      for (let k = i; k < wordEnd; k++) {
        const cw = measurePlainSegmentCached(paragraph.slice(k, k + 1), fontSize, weight, bold, bucket);
        pushAtomWidth(cw, false);
      }
    }
    i = wordEnd;
  }

  if (currentLineWidth > maxLineWidth) {
    maxLineWidth = currentLineWidth;
  }

  return {
    lines,
    maxLineWidth: Math.min(maxWidth, maxLineWidth),
  };
}

/**
 * 估算文本在给定最大内容宽度下的折行行数与最宽行像素宽度（带多槽有界 LRU 缓存，零 DOM 回流）
 */
export function measureMindMapWrappedLines(
  text: string,
  maxWidth: number,
  fontSize: number,
  fontWeight?: string,
): { lines: number; maxLineWidth: number } {
  if (!text || !(fontSize > 0)) {
    return { lines: 0, maxLineWidth: 0 };
  }

  const safeMaxWidth = Math.max(1, maxWidth);
  const weight = normalizeFontWeight(fontWeight);
  const wrapKey = `${weight}|${fontSize}|${safeMaxWidth}`;
  const wrapBucket = getWrapBucket(wrapKey);

  if (text.length <= MAX_CACHEABLE_TEXT_LENGTH) {
    const hit = wrapBucket.get(text);
    if (hit !== undefined) {
      wrapBucket.delete(text);
      wrapBucket.set(text, hit);
      return hit;
    }
  }

  let result: WrappedLineMetrics;
  if (text.indexOf('\n') === -1) {
    const singleWidth = measureMindMapTextWidth(text, fontSize, weight);
    if (singleWidth <= safeMaxWidth) {
      result = { lines: 1, maxLineWidth: singleWidth };
    } else {
      const widthBucket = getWidthBucket(`${weight}|${fontSize}`);
      result = layoutParagraphLines(text, safeMaxWidth, fontSize, weight, isBoldWeight(weight), widthBucket);
    }
  } else {
    const widthBucket = getWidthBucket(`${weight}|${fontSize}`);
    const bold = isBoldWeight(weight);
    const paragraphs = text.split('\n');
    let totalLines = 0;
    let widest = 0;
    for (let i = 0; i < paragraphs.length; i++) {
      const pMetrics = layoutParagraphLines(paragraphs[i], safeMaxWidth, fontSize, weight, bold, widthBucket);
      totalLines += pMetrics.lines;
      if (pMetrics.maxLineWidth > widest) {
        widest = pMetrics.maxLineWidth;
      }
    }
    result = { lines: totalLines, maxLineWidth: widest };
  }

  if (text.length <= MAX_CACHEABLE_TEXT_LENGTH) {
    if (wrapBucket.size >= MAX_WRAP_LRU_CAPACITY && !wrapBucket.has(text)) {
      const oldest = wrapBucket.keys().next().value;
      if (oldest !== undefined) wrapBucket.delete(oldest);
    }
    wrapBucket.set(text, result);
  }

  return result;
}

/**
 * 重置字形测量后端探测状态与全部缓存（仅供单元测试验证 OffscreenCanvas 与 UTF-16 表回退路径）
 */
export function resetGlyphMeasureCacheForTesting(): void {
  sharedMeasureCtx = null;
  canvasBackendProbed = false;
  activeCtxFont = '';
  widthBuckets.clear();
  lastFontKey = '';
  lastWidthBucket = null;
  wrapBuckets.clear();
  lastWrapKey = '';
  lastWrapBucket = null;
}
