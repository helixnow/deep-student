import React, { useEffect, useMemo } from 'react';
import katex from 'katex';
import { cn } from '@/utils/cn';
import { ensureKatexStyles } from '@/utils/lazyStyles';

/** Inline and block math delimiters in question stems: $$...$$ or $...$ */
const QUESTION_MATH_RE = /\$\$([\s\S]+?)\$\$|\$([^$\n]+?)\$/g;

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const escapePreviewHtml = (str: string) =>
  str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const formatPreviewSegmentHtml = (segment: string): string => {
  const escaped = escapePreviewHtml(segment);
  if (!escaped.includes('**')) return escaped;
  return escaped.replace(
    /\*\*([^*\n]+?)\*\*/g,
    '<strong class="font-semibold text-foreground">$1</strong>',
  );
};

const stripPreviewMarkdownBold = (text: string): string =>
  text.includes('**') ? text.replace(/\*\*([^*\n]+?)\*\*/g, '$1') : text;

export function renderQuestionPreviewHtml(text: string): string | null {
  if (!text || (!text.includes('$') && !text.includes('**'))) return null;
  let html = '';
  let last = 0;
  let hasMath = false;
  if (text.includes('$')) {
    for (const match of text.matchAll(QUESTION_MATH_RE)) {
      const latex = (match[1] ?? match[2] ?? '').trim();
      if (!latex) continue;
      hasMath = true;
      html += formatPreviewSegmentHtml(text.slice(last, match.index));
      html += katex.renderToString(latex, {
        throwOnError: false,
        strict: false,
        trust: false,
        displayMode: false,
      });
      last = match.index! + match[0].length;
    }
  }
  const tail = formatPreviewSegmentHtml(text.slice(last));
  if (!hasMath && !tail.includes('<strong')) return null;
  return html + tail;
}

export interface QuestionPreviewSnippetProps {
  text: string;
  query?: string;
  className?: string;
}

/**
 * Renders compact question stem previews with inline KaTeX baseline alignment
 * and optional search keyword highlighting without tearing row line-height.
 */
export const QuestionPreviewSnippet: React.FC<QuestionPreviewSnippetProps> = ({
  text,
  query,
  className,
}) => {
  const trimmedQuery = query?.trim();
  const html = useMemo(
    () => (trimmedQuery ? null : renderQuestionPreviewHtml(text)),
    [text, trimmedQuery],
  );
  const hasMath = Boolean(html && text.includes('$'));

  useEffect(() => {
    if (hasMath) ensureKatexStyles();
  }, [hasMath]);

  const inlineMathGuardClass = cn(
    '[&_.katex]:[font-size:1em] [&_.katex]:leading-normal [&_.katex-html]:align-baseline',
    className,
  );

  if (trimmedQuery) {
    const cleanText = stripPreviewMarkdownBold(text);
    const parts = cleanText.split(new RegExp(`(${escapeRegExp(trimmedQuery)})`, 'ig'));
    if (parts.length > 1) {
      return (
        <span className={inlineMathGuardClass}>
          {parts.map((part, i) =>
            part.toLowerCase() === trimmedQuery.toLowerCase() ? (
              <mark key={i} className="rounded-[2px] bg-warning/30 px-0 text-inherit">
                {part}
              </mark>
            ) : (
              <React.Fragment key={i}>{part}</React.Fragment>
            ),
          )}
        </span>
      );
    }
    const fallbackHtml = renderQuestionPreviewHtml(text);
    if (fallbackHtml) {
      return (
        <span
          className={inlineMathGuardClass}
          dangerouslySetInnerHTML={{ __html: fallbackHtml }}
        />
      );
    }
    return <span className={className}>{cleanText}</span>;
  }

  if (!html) {
    return <span className={className}>{text}</span>;
  }

  return <span className={inlineMathGuardClass} dangerouslySetInnerHTML={{ __html: html }} />;
};

export default QuestionPreviewSnippet;
