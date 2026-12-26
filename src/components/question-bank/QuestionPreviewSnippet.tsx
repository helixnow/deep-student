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

// Leave ordinary stems alone. A long imported prompt can include the entire
// reading, with no separate material field or standard heading syntax.
// Two full lines of prose at roughly 80 characters per line.
const PREVIEW_LENGTH = 160;

function questionExcerpt(text: string): string {
  if (text.length <= PREVIEW_LENGTH) return text;
  const end = text.trimEnd();
  // Only focus a standalone final question. Keep question-first prompts,
  // multiple questions and unstructured prose in their original order.
  if (end.search(/[?？؟]/) !== end.length - 1) return text;
  let start = 0;
  for (const gap of end.matchAll(/\r?\n[ \t]*\r?\n/g)) {
    start = gap.index + gap[0].length;
  }
  if (start < PREVIEW_LENGTH) return text;
  return end.slice(start).trimStart();
}

function previewMatches(text: string, excerpt: string, query: string) {
  const pattern = new RegExp(`(${escapeRegExp(query)})`, 'i');
  // Search the focused question first, but still surface passage-only hits.
  for (const source of excerpt === text ? [text] : [excerpt, text]) {
    const clean = stripPreviewMarkdownBold(source);
    const index = clean.search(pattern);
    if (index < 0) continue;
    const visible = text.length > PREVIEW_LENGTH && index > 0
      ? `…${clean.slice(index)}`
      : clean;
    return visible.split(pattern);
  }
  return null;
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
  const excerpt = useMemo(() => questionExcerpt(text), [text]);
  const parts = useMemo(
    () => (trimmedQuery ? previewMatches(text, excerpt, trimmedQuery) : null),
    [text, excerpt, trimmedQuery],
  );
  const html = useMemo(() => (parts ? null : renderQuestionPreviewHtml(excerpt)), [parts, excerpt]);
  const hasMath = Boolean(html && excerpt.includes('$'));

  useEffect(() => {
    if (hasMath) ensureKatexStyles();
  }, [hasMath]);

  const inlineMathGuardClass = cn(
    '[&_.katex]:[font-size:1em] [&_.katex]:leading-normal [&_.katex-html]:align-baseline',
    // A label may occupy the whole first line of a narrow list row.
    excerpt !== text && 'line-clamp-2 whitespace-normal',
    className,
  );

  if (parts) {
    return (
      <span className={inlineMathGuardClass}>
        {parts.map((part, i) =>
          i % 2 === 1 ? (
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

  if (!html) {
    return <span className={inlineMathGuardClass}>{excerpt}</span>;
  }

  return <span className={inlineMathGuardClass} dangerouslySetInnerHTML={{ __html: html }} />;
};

export default QuestionPreviewSnippet;
