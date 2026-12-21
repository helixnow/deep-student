/**
 * Anki Cloze 文本渲染
 *
 * 把 `{{c1::答案}}` / `{{c1::答案::提示}}` 标记渲染成高亮片段：
 * - revealed：高亮显示答案（背面）
 * - !revealed：显示提示或省略占位（正面）
 *
 * 无 cloze 标记时按原始文本直接输出（不包裹额外节点），
 * 保证纯文本卡片的 DOM 结构与既有行为完全一致。
 */

import React, { useMemo } from 'react';
import { renderCardFaceLatexHtml } from '@/components/anki/utils/cardFaceLatex';
import { cn } from '@/utils/cn';
import { clozeSpans } from '../../../../../../contracts/anki-cloze';
import './chat-anki-cards.css';

export function hasClozeMarkers(text: string | null | undefined): boolean {
  return typeof text === 'string' && clozeSpans(text).length > 0;
}

export type ClozeSegment =
  | { kind: 'text'; value: string }
  | { kind: 'cloze'; ordinal: number; answer: string; hint?: string };

export function parseClozeSegments(text: string): ClozeSegment[] {
  const segments: ClozeSegment[] = [];
  let lastIndex = 0;
  for (const { start, end, index, answer, hint } of clozeSpans(text)) {
    if (start < lastIndex) continue; // Nested answers are already part of the outer segment.
    if (start > lastIndex) {
      segments.push({ kind: 'text', value: text.slice(lastIndex, start) });
    }
    segments.push({ kind: 'cloze', ordinal: index, answer, hint: hint?.trim() || undefined });
    lastIndex = end;
  }
  if (lastIndex < text.length) {
    segments.push({ kind: 'text', value: text.slice(lastIndex) });
  }
  return segments;
}

const InlineMathOrText: React.FC<{ value: string }> = ({ value }) => {
  const renderedHtml = useMemo(
    () => (value.includes('$') || value.includes('\\(') || value.includes('\\[')
      ? renderCardFaceLatexHtml(value)
      : null),
    [value],
  );
  if (renderedHtml == null) return <>{value}</>;
  return <span dangerouslySetInnerHTML={{ __html: renderedHtml }} />;
};

export const ClozeText: React.FC<{
  text: string;
  /** true（默认）：显示并高亮答案；false：隐藏为提示/省略占位 */
  revealed?: boolean;
  className?: string;
}> = ({ text, revealed = true, className }) => {
  const segments = useMemo(
    () => {
      const parsed = parseClozeSegments(text);
      return parsed.some(segment => segment.kind === 'cloze') ? parsed : null;
    },
    [text],
  );

  // 无 cloze：直接输出（含行内 LaTeX 公式时交由 KaTeX 渲染）
  if (!segments) return <InlineMathOrText value={text} />;

  return (
    <span className={className}>
      {segments.map((segment, index) =>
        segment.kind === 'text' ? (
          <InlineMathOrText key={index} value={segment.value} />
        ) : (
          <mark
            key={index}
            className={cn('canki-cloze', !revealed && 'canki-cloze-hidden')}
            data-cloze-ordinal={segment.ordinal}
          >
            {revealed
              ? <InlineMathOrText value={segment.answer} />
              : `[${segment.hint ?? '…'}]`}
          </mark>
        ),
      )}
    </span>
  );
};
