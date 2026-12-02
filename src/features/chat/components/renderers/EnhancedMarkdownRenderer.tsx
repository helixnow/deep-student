import React, { memo, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Brain } from '@phosphor-icons/react';
import { MarkdownRenderer } from './MarkdownRenderer';
import { handleMarkdownCopyEvent } from './markdownCopyFidelity';
import { FlowTokenMarkdownRenderer } from './FlowTokenMarkdownRenderer';
import { canUseDirectFlowTokenMarkdown } from './flowTokenEligibility';
import { shallowEqualSpans, makeUncertaintyHighlightPlugin } from './rendererUtils';
import { sanitizeDanglingMarkdown, computeExcludedRanges, isIndexExcluded } from './sanitizeDanglingMarkdown';
import type { Range } from './sanitizeDanglingMarkdown';
import './streaming.css';

interface BaseStreamingProps {
  content: string;
  isStreaming: boolean;
  chainOfThought?: {
    enabled: boolean;
    details?: any;
  };
  onLinkClick?: (url: string) => void;
  highlightSpans?: Array<{ start: number; end: number; reason?: string }>;
}

export type RendererMode = 'legacy' | 'enhanced';

type Replacement = { start: number; end: number; value: string };

type PrepareResult = {
  content: string;
  meta: {
    hasPartialMath: boolean;
    touchedMarkdown: boolean;
  };
};

const normalizeLineEndings = (content: string) => content.replace(/\r\n/g, '\n');

const trimTrailingWhitespace = (content: string) => content.replace(/[ \t]+$/gm, '');

const cleanupMatrix = (content: string) =>
  content.replace(/\\begin{bmatrix}([\s\S]*?)\\end{bmatrix}/g, (_, matrix) => {
    let cleaned = matrix.replace(/\s*\\\\\s*/g, ' \\\\ ');
    cleaned = cleaned.replace(/\s*&\s*/g, '&');
    cleaned = cleaned.split(' \\\\ ').map((row: string) => row.trim()).join(' \\\\ ');
    return `\\begin{bmatrix}${cleaned}\\end{bmatrix}`;
  });

const baseNormalize = (content: string) => {
  let processed = content ?? '';
  processed = normalizeLineEndings(processed);
  processed = cleanupMatrix(processed);
  processed = trimTrailingWhitespace(processed);
  return processed;
};

const stripUiPlaceholderTags = (content: string): string => {
  // Some models occasionally print ChatAnki UI placeholders as literal text.
  // The actual preview block is event-driven and should not be shown in markdown.
  return content.replace(
    /^[ \t]*<anki_cards\b[^>\n]*\bid="blk_[^"\n]+"\b[^>\n]*\bdocumentId="[^"\n]+"\b[^>\n]*\/>[ \t]*$/gim,
    ''
  );
};

const applyReplacements = (text: string, replacements: Replacement[]): string => {
  if (replacements.length === 0) return text;
  const ordered = [...replacements].sort((a, b) => b.start - a.start);
  let result = text;
  for (const rep of ordered) {
    result = result.slice(0, rep.start) + rep.value + result.slice(rep.end);
  }
  return result;
};

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const looksLikeMathContinuation = (segment: string) => {
  if (!segment) return false;
  const sample = segment.substring(0, 48);
  if (/[a-zA-Z\\^_]/.test(sample)) return true;
  if (/\\(frac|sum|int|begin|left|right|mathrm|mathbb)/.test(sample)) return true;
  return false;
};

const sanitizeDanglingMath = (content: string, streaming: boolean) => {
  if (!streaming) {
    return { text: content, hasPartialMath: false };
  }

  const excluded = computeExcludedRanges(content);
  const replacements: Replacement[] = [];
  let hasPartialMath = false;

  const tokens: Array<{ type: 'inline' | 'display'; index: number; length: number }> = [];
  for (let i = 0; i < content.length; i++) {
    if (isIndexExcluded(i, excluded)) continue;
    const char = content[i];
    if (char === '\\') {
      i += 1;
      continue;
    }
    if (char === '$') {
      if (content[i + 1] === '$') {
        tokens.push({ type: 'display', index: i, length: 2 });
        i += 1;
      } else {
        tokens.push({ type: 'inline', index: i, length: 1 });
      }
    }
  }

  const displayTokens = tokens.filter(token => token.type === 'display');
  if (displayTokens.length % 2 === 1) {
    const last = displayTokens[displayTokens.length - 1];
    replacements.push({ start: last.index, end: last.index + last.length, value: '\\$\\$' });
    hasPartialMath = true;
  }

  const inlineTokens = tokens.filter(token => token.type === 'inline');
  if (inlineTokens.length % 2 === 1) {
    const last = inlineTokens[inlineTokens.length - 1];
    const continuation = content.slice(last.index + last.length);
    if (looksLikeMathContinuation(continuation)) {
      replacements.push({ start: last.index, end: last.index + last.length, value: '\\$' });
      hasPartialMath = true;
    }
  }

  const openParenRegex = /\\\(/g;
  const closeParenRegex = /\\\)/g;
  const openBracketRegex = /\\\[/g;
  const closeBracketRegex = /\\\]/g;

  const collect = (regex: RegExp) => {
    const indexes: number[] = [];
    let match: RegExpExecArray | null;
    while ((match = regex.exec(content)) !== null) {
      if (!isIndexExcluded(match.index, excluded)) {
        indexes.push(match.index);
      }
    }
    return indexes;
  };

  const openParens = collect(openParenRegex);
  const closeParens = collect(closeParenRegex);
  if (openParens.length > closeParens.length) {
    const last = openParens[openParens.length - 1];
    replacements.push({ start: last, end: last + 2, value: '(' });
    hasPartialMath = true;
  }

  const openBrackets = collect(openBracketRegex);
  const closeBrackets = collect(closeBracketRegex);
  if (openBrackets.length > closeBrackets.length) {
    const last = openBrackets[openBrackets.length - 1];
    replacements.push({ start: last, end: last + 2, value: '[' });
    hasPartialMath = true;
  }

  const beginRegex = /\\begin\{([^}]+)\}/g;
  let beginMatch: RegExpExecArray | null;
  const begins: Array<{ index: number; full: string; env: string }> = [];
  while ((beginMatch = beginRegex.exec(content)) !== null) {
    if (!isIndexExcluded(beginMatch.index, excluded)) {
      begins.push({ index: beginMatch.index, full: beginMatch[0], env: beginMatch[1] });
    }
  }
  if (begins.length > 0) {
    const last = begins[begins.length - 1];
    const after = content.slice(last.index + last.full.length);
    const endRegex = new RegExp(`\\\\end\\{${escapeRegex(last.env)}\\}`);
    if (!endRegex.test(after)) {
      replacements.push({ start: last.index, end: content.length, value: '' });
      hasPartialMath = true;
    }
  }

  const sanitized = applyReplacements(content, replacements);
  return { text: sanitized, hasPartialMath };
};

/**
 * 保护正文与思考块中的 Shell 变量（$0、$1、$2、$HOME、$PATH、${VAR}、$?、$#、$@、$*），
 * 避免同一行出现多个未包裹在反引号里的 Shell 变量时被 remark-math 误配对为行内公式导致 KaTeX 报红。
 * 跳过代码块、行内反引号代码段以及 $$...$$ 块级数学区，同时放行合法单变量数学如 $0$、$0 < x$。
 */
const SHELL_ENV_VAR_RE =
  /(?<![\\$A-Za-z0-9_])\$(?=(?:[A-Z][A-Z0-9_]{1,}(?![A-Za-z0-9_$])|[?#*@!](?![A-Za-z0-9_$])|\{[A-Za-z0-9_][A-Za-z0-9_:-]*\}))/g;

const SHELL_POS_VAR_RE =
  /(^|[\s,，、。；：:([{'"「（/=+])\$(?=[0-9](?![0-9A-Za-z_$])(?!\s*[+\-*/=<>^_\\|]))/gm;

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

export const protectShellVariablesFromMath = (content: string): string => {
  if (!content || !content.includes('$')) return content;
  const codeExcluded = computeExcludedRanges(content);
  const mathExcluded = computeDisplayMathRanges(content, codeExcluded);
  const excluded: Range[] = [...codeExcluded, ...mathExcluded];
  const escapeIndices = new Set<number>();

  SHELL_ENV_VAR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SHELL_ENV_VAR_RE.exec(content)) !== null) {
    if (!isIndexExcluded(match.index, excluded)) {
      escapeIndices.add(match.index);
    }
  }

  SHELL_POS_VAR_RE.lastIndex = 0;
  while ((match = SHELL_POS_VAR_RE.exec(content)) !== null) {
    const dollarIndex = match.index + match[1].length;
    if (!isIndexExcluded(dollarIndex, excluded)) {
      escapeIndices.add(dollarIndex);
    }
  }

  if (escapeIndices.size === 0) return content;
  const replacements: Replacement[] = Array.from(escapeIndices).map((idx) => ({
    start: idx,
    end: idx + 1,
    value: '\\$',
  }));
  return applyReplacements(content, replacements);
};

const prepareContent = (content: string, streaming: boolean): PrepareResult => {
  if (!content) {
    return { content: '', meta: { hasPartialMath: false, touchedMarkdown: false } };
  }
  const normalized = protectShellVariablesFromMath(stripUiPlaceholderTags(baseNormalize(content)));
  // 悬垂标记补全只应发生在流式期间；对已完成内容补尾会把
  // 正文里合法的单个 `*` / `_`（如 "3 * 4"）改写成带多余闭合符的文本。
  const markdownResult = streaming
    ? sanitizeDanglingMarkdown(normalized)
    : { text: normalized, touched: false };
  const mathResult = sanitizeDanglingMath(markdownResult.text, streaming);
  return {
    content: mathResult.text,
    meta: {
      hasPartialMath: mathResult.hasPartialMath,
      touchedMarkdown: markdownResult.touched,
    },
  };
};

export type EnhancedMarkdownRendererProps = React.ComponentProps<typeof MarkdownRenderer>;

export const EnhancedMarkdownRenderer: React.FC<EnhancedMarkdownRendererProps> = ({ content, ...rest }) => {
  const prepared = useMemo(() => prepareContent(content, Boolean(rest.isStreaming)), [content, rest.isStreaming]);
  return <MarkdownRenderer {...rest} content={prepared.content} />;
};

const parseChainOfThought = (content: string) => {
  if (!content) return null;
  const tryMatch = (src: string, tag: 'thinking' | 'think') =>
    src.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>\\s*`, 'i'));

  let thinkingMatch = tryMatch(content, 'thinking');
  if (!thinkingMatch) thinkingMatch = tryMatch(content, 'think');
  if (thinkingMatch) {
    const thinkingContent = (thinkingMatch[1] || '').trim();
    const mainContent = content.replace(thinkingMatch[0], '').trim();
    return { thinkingContent, mainContent };
  }
  return null;
};

const preprocessStreaming = (content: string, streaming: boolean) => prepareContent(content, streaming);

// 模块级空数组：稳定引用，避免每次渲染的新 [] 击穿 MarkdownRenderer 的 memo
const EMPTY_REMARK_PLUGINS: any[] = [];

export const EnhancedStreamingMarkdownRenderer: React.FC<BaseStreamingProps> = memo(({
  content,
  isStreaming,
  onLinkClick,
  highlightSpans
}) => {
  const { t } = useTranslation('chatV2');
  // 🔧 P1修复：使用 useMemo 替代 useEffect+setState，避免额外渲染周期
  const prepared = useMemo(() => preprocessStreaming(content, isStreaming), [content, isStreaming]);
  const displayContent = prepared.content;
  // 行业最优解：未闭合数学不再裁剪，由 remark-math 自然降级为原文，KaTeX 在闭合时接管。
  // 因此不再需要 partial-math-indicator。
  const hasVisibleContent = displayContent.trim().length > 0;

  // 🔧 P1修复：使用稳定引用比较替代 JSON.stringify
  const highlightSpansRef = React.useRef(highlightSpans);
  if (!shallowEqualSpans(highlightSpansRef.current, highlightSpans)) {
    highlightSpansRef.current = highlightSpans;
  }

  const parsed = useMemo(() => parseChainOfThought(displayContent), [displayContent]);
  const stableHighlightSpans = highlightSpansRef.current;

  const renderedContent = useMemo(() => {
    if (!displayContent) return null;
    const extraPlugins = (!isStreaming && Array.isArray(stableHighlightSpans) && stableHighlightSpans.length > 0)
      ? [makeUncertaintyHighlightPlugin(displayContent, stableHighlightSpans, t('renderer.uncertain'))]
      : [];
    return <MarkdownRenderer content={displayContent} isStreaming={isStreaming} onLinkClick={onLinkClick} extraRemarkPlugins={extraPlugins} />;
  }, [displayContent, isStreaming, onLinkClick, stableHighlightSpans, t]);

  return (
    <div
      className="streaming-markdown"
      data-streaming={isStreaming ? 'true' : 'false'}
      data-has-visible-content={hasVisibleContent ? 'true' : 'false'}
      onCopy={handleMarkdownCopyEvent}
    >
      {parsed ? (
        <>
          {parsed.thinkingContent && (
            <div className="chain-of-thought">
              <div className="chain-header">
                <span className="chain-icon" aria-hidden="true"><Brain size={15} weight="duotone" /></span>
                <span className="chain-title">{t('renderer.aiThinkingProcess')}</span>
              </div>
              <div className="thinking-content">
                {isStreaming &&
                !parsed.thinkingContent.includes('\n') &&
                canUseDirectFlowTokenMarkdown(parsed.thinkingContent, false) ? (
                  <FlowTokenMarkdownRenderer
                    content={parsed.thinkingContent}
                    isStreaming
                    onLinkClick={onLinkClick}
                  />
                ) : (
                  <MarkdownRenderer
                    content={parsed.thinkingContent}
                    isStreaming={isStreaming}
                    onLinkClick={onLinkClick}
                  />
                )}
              </div>
            </div>
          )}

          <div className="main-content">
            {parsed.mainContent ? (
              <MarkdownRenderer
                content={parsed.mainContent}
                isStreaming={isStreaming}
                onLinkClick={onLinkClick}
                extraRemarkPlugins={(!isStreaming && Array.isArray(stableHighlightSpans) && stableHighlightSpans.length > 0) ? [makeUncertaintyHighlightPlugin(parsed.mainContent, stableHighlightSpans, t('renderer.uncertain'))] : EMPTY_REMARK_PLUGINS}
              />
            ) : (
              renderedContent
            )}
          </div>
        </>
      ) : (
        <div className="normal-content">
          {renderedContent}
        </div>
      )}
    </div>
  );
}, (prev, next) => (
  prev.content === next.content &&
  prev.isStreaming === next.isStreaming &&
  shallowEqualSpans(prev.highlightSpans, next.highlightSpans)
));
