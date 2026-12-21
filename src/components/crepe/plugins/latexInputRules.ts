import { InputRule } from '@milkdown/prose/inputrules';
import { Fragment, type NodeType, type Schema } from '@milkdown/prose/model';
import { TextSelection, type EditorState, type Transaction } from '@milkdown/prose/state';

const INLINE_CODE_MARK_NAMES = new Set(['inlineCode', 'code']);

/** Match only Crepe's single-dollar rule. The 7.26 pattern excludes
 * embedded atoms, but still consumes a price range and the inner dollars
 * of a display equation. Replacing it prevents a second conversion pass. */
const CREPE_DEFAULT_MATH_INLINE_SOURCES = new Set([
  /(?:\$)([^$]+)(?:\$)$/.source,
  /\$([^\s$\uFFFC](?:[^$\uFFFC]*[^\s$\uFFFC])?)\$$/.source,
]);

/**
 * 合并版安全 LaTeX 输入规则（1:1 替换默认 `mathInlineInputRule`，保持 `inputRulesCtx` 长度不变）：
 * - 分支 1（`match[1]`）：`$$...$$`（禁止前导 `$`/`\`，禁止内部含 `$` 或对象替换符 `\uFFFC`）
 * - 分支 2（`match[2]`）：`$...$`（禁止前导 `$`/`\`，禁止内部含 `$` 或对象替换符 `\uFFFC`）
 */
const SAFE_LATEX_INPUT_PATTERN = /(?<![$\\])(?:\$\$([^$\uFFFC]+?)(?<!\\)\$\$|\$([^$\uFFFC]+)(?<!\\)\$)$/;

const CURRENCY_LIKE_DOLLAR_PATTERN = /^\$\d+(?:[.,]\d+)*(?:[kKmMbB])?(?:\s|$|[),.;:!?，。；：！？）、/]|[-–—~～]|[\u3400-\u9fff])/;

/** 货币价格区间前缀（如 `区间 $5–$10`、`$5-$10`、`Price $9.99~$19.99` 敲下第二个 `$` 时） */
const PRICE_RANGE_PREFIX_PATTERN = /^\d+(?:[.,]\d+)*(?:[kKmMbB])?\s*[-–—~～]$/;

/** 紧邻前文已经是价格区间前半段（如 `$5–` 后紧跟 `$10与$` 的第二个 `$` 属于 `$10`，不可作为新公式起点） */
const PRECEDED_BY_PRICE_RANGE_HEAD_PATTERN = /(?<![$\\])\$\d+(?:[.,]\d+)*(?:[kKmMbB])?\s*[-–—~～]\s*$/;

/** 数字开头且无 LaTeX 反斜杠命令、却混有中文或货币连词的内容（如 `$10与$`、`$5购买$`）视为货币文本 */
function isCurrencyProseFalseMatch(expr: string): boolean {
  if (expr.includes('\\')) return false;
  const numPrefix = expr.match(/^\d+(?:[.,]\d+)*(?:[kKmMbB])?/);
  if (!numPrefix) return false;
  const rest = expr.slice(numPrefix[0].length);
  if (!rest) return false;
  return (
    /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/.test(rest) ||
    /(?:^|[\s,.;:!?/()+-])(?:and|or|to|vs|per|each|off|max|min|for|with|from)\b/i.test(rest)
  );
}

interface InternalInputRule {
  match: RegExp;
  handler: (
    state: EditorState,
    match: RegExpMatchArray,
    start: number,
    end: number,
  ) => Transaction | null;
  undoable?: boolean;
  inCode?: boolean | 'only';
  inCodeMark?: boolean;
}

function rangeHasInlineCodeMark(state: EditorState, from: number, to: number): boolean {
  const $from = state.doc.resolve(from);
  if ($from.marks().some((mark) => Boolean(mark.type.spec.code) || INLINE_CODE_MARK_NAMES.has(mark.type.name))) {
    return true;
  }
  let found = false;
  state.doc.nodesBetween(from, Math.min(to, state.doc.content.size), (node) => {
    if (found) return false;
    if (
      node.isInline &&
      node.marks.some((mark) => Boolean(mark.type.spec.code) || INLINE_CODE_MARK_NAMES.has(mark.type.name))
    ) {
      found = true;
      return false;
    }
    return true;
  });
  return found;
}

/**
 * 判断光标匹配起点 `start` 之前是否处于尚未闭合的 `$` 或 `$$` 数学公式内部，
 * 防止输入 `$$A^* = B^*$$` 或 `$$[[a, b]]$$` 过程中被强调/双链等行内规则半途截断。
 */
export function hasUnclosedMathDelimiterBefore(prefix: string): boolean {
  if (!prefix.includes('$')) return false;
  let inBackticks = false;
  let openMode: '$' | '$$' | null = null;

  for (let i = 0; i < prefix.length; i += 1) {
    const ch = prefix[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '`') {
      inBackticks = !inBackticks;
      continue;
    }
    if (inBackticks || ch !== '$') continue;

    if (prefix[i + 1] === '$') {
      if (openMode === null) {
        openMode = '$$';
      } else if (openMode === '$$') {
        openMode = null;
      }
      i += 1;
      continue;
    }

    if (openMode === null) {
      const nextChar = prefix[i + 1];
      if (!nextChar || /\s/.test(nextChar)) continue;
      if (CURRENCY_LIKE_DOLLAR_PATTERN.test(prefix.slice(i))) continue;
      openMode = '$';
    } else if (openMode === '$') {
      const prevChar = i > 0 ? prefix[i - 1] : '';
      if (prevChar && !/\s/.test(prevChar)) {
        openMode = null;
      }
    }
  }

  return openMode !== null;
}

export function createSafeLatexMathInputRule(
  mathInlineType: NodeType,
  codeBlockType?: NodeType,
  paragraphType?: NodeType,
): InputRule {
  return new InputRule(
    SAFE_LATEX_INPUT_PATTERN,
    (state, match, start, end) => {
      const doubleExpr = match[1];
      const singleExpr = match[2];

      if (doubleExpr !== undefined) {
        if (doubleExpr.trim().length === 0) return null;
        if (rangeHasInlineCodeMark(state, start, end)) return null;

        const expr = doubleExpr.trim();
        const $start = state.doc.resolve(start);
        const safeEnd = Math.min(end, $start.end());

        // 独立段落整行输入 `$$...$$` 时提升为块级 LaTeX（与 Crepe 块级公式存储契约一致）
        if (
          codeBlockType &&
          $start.parent.type.name === 'paragraph' &&
          $start.depth >= 1 &&
          state.doc.textBetween($start.start(), start, '', '\uFFFC').trim().length === 0 &&
          state.doc.textBetween(safeEnd, $start.end(), '', '\uFFFC').trim().length === 0
        ) {
          const parentDepth = $start.depth - 1;
          const container = $start.node(parentDepth);
          const indexInContainer = $start.index(parentDepth);
          if (container.canReplaceWith(indexInContainer, indexInContainer + 1, codeBlockType)) {
            const blockPos = $start.before($start.depth);
            const blockEnd = $start.after($start.depth);
            const codeNode = codeBlockType.create(
              { language: 'LaTeX' },
              state.schema.text(expr),
            );
            const needsTrailingParagraph =
              Boolean(paragraphType) &&
              indexInContainer === container.childCount - 1 &&
              container.canReplaceWith(indexInContainer + 1, indexInContainer + 1, paragraphType!);
            const trailingParagraph = needsTrailingParagraph ? paragraphType!.createAndFill() : null;
            const replacement = trailingParagraph
              ? Fragment.fromArray([codeNode, trailingParagraph])
              : Fragment.from(codeNode);

            const tr = state.tr.replaceWith(blockPos, blockEnd, replacement);
            const nextCursorPos = trailingParagraph
              ? blockPos + codeNode.nodeSize + 1
              : Math.min(blockPos + codeNode.nodeSize, tr.doc.content.size);
            tr.setSelection(TextSelection.near(tr.doc.resolve(nextCursorPos), 1));
            return tr;
          }
        }

        const mathNode = mathInlineType.createAndFill({ value: expr });
        if (!mathNode) return null;
        return state.tr.replaceRangeWith(start, end, mathNode);
      }

      if (singleExpr !== undefined) {
        if (/^\s|\s$/.test(singleExpr)) return null;
        if (PRICE_RANGE_PREFIX_PATTERN.test(singleExpr)) return null;
        if (isCurrencyProseFalseMatch(singleExpr)) return null;
        if (/^\d/.test(state.doc.resolve(end).nodeAfter?.text ?? '')) return null;
        const $start = state.doc.resolve(start);
        const beforeStart = state.doc.textBetween($start.start(), start, '', '\uFFFC');
        if (/^\d/.test(singleExpr) && PRECEDED_BY_PRICE_RANGE_HEAD_PATTERN.test(beforeStart)) {
          return null;
        }
        if (rangeHasInlineCodeMark(state, start, end)) return null;

        const mathNode = mathInlineType.createAndFill({ value: singleExpr });
        if (!mathNode) return null;
        return state.tr.replaceRangeWith(start, end, mathNode);
      }

      return null;
    },
    { inCodeMark: false },
  );
}

function wrapRuleWithUnclosedMathGuard(rule: InputRule): InputRule {
  const internal = rule as unknown as InternalInputRule;
  if (
    !(internal.match instanceof RegExp) ||
    typeof internal.handler !== 'function' ||
    internal.match.source.startsWith('^')
  ) {
    return rule;
  }

  return new InputRule(
    internal.match,
    (state, match, start, end) => {
      const $start = state.doc.resolve(start);
      const prefix = state.doc.textBetween($start.start(), start, '', '\uFFFC');
      if (hasUnclosedMathDelimiterBefore(prefix)) {
        return null;
      }
      return internal.handler(state, match, start, end);
    },
    {
      undoable: internal.undoable,
      inCode: internal.inCode,
      inCodeMark: internal.inCodeMark,
    },
  );
}

/**
 * 原地修补 Milkdown `inputRulesCtx` 中的 LaTeX 输入规则（1:1 替换，不改变规则总数）：
 * 1. 将 `CrepeFeature.Latex` 默认无 `$$`/`\uFFFC` 边界保护的 `/(?:\$)([^$]+)(?:\$)$/` 替换为合并安全版；
 * 2. 为其余行内规则加上未闭合 `$` / `$$` 前缀守卫。
 */
export function patchCrepeLatexInputRules(rules: InputRule[], schema: Schema): void {
  const mathInlineType = schema.nodes.math_inline;
  if (!mathInlineType || rules.length === 0) return;

  const alreadyPatched = rules.some((rule) => {
    const internal = rule as unknown as InternalInputRule;
    return internal.match?.source === SAFE_LATEX_INPUT_PATTERN.source;
  });
  if (alreadyPatched) return;

  let replaced = false;
  const safeRule = createSafeLatexMathInputRule(
    mathInlineType,
    schema.nodes.code_block,
    schema.nodes.paragraph,
  );

  const nextRules = rules.map((rule) => {
    const internal = rule as unknown as InternalInputRule;
    if (!replaced && CREPE_DEFAULT_MATH_INLINE_SOURCES.has(internal.match?.source)) {
      replaced = true;
      return safeRule;
    }
    return wrapRuleWithUnclosedMathGuard(rule);
  });

  if (!replaced) {
    nextRules.unshift(safeRule);
  } else {
    // 确保数学规则排在其余行内规则之前优先匹配
    const idx = nextRules.indexOf(safeRule);
    if (idx > 0) {
      nextRules.splice(idx, 1);
      nextRules.unshift(safeRule);
    }
  }

  rules.splice(0, rules.length, ...nextRules);
}
