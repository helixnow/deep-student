import React from 'react';

/** 安全渲染大小写不敏感子串高亮（无 dangerouslySetInnerHTML，保留原生 <mark> 语义） */
export function renderHighlightedText(text: string, query: string): React.ReactNode {
  const trimmed = query.trim();
  if (!text || !trimmed) return text;

  const lowerText = text.toLowerCase();
  const lowerQuery = trimmed.toLowerCase();
  const spans: Array<{ start: number; end: number }> = [];

  let cursor = 0;
  while (cursor < lowerText.length) {
    const idx = lowerText.indexOf(lowerQuery, cursor);
    if (idx === -1) break;
    spans.push({ start: idx, end: idx + lowerQuery.length });
    cursor = idx + lowerQuery.length;
  }

  if (spans.length === 0) {
    const tokens = Array.from(new Set(lowerQuery.split(/\s+/).filter(Boolean)))
      .sort((a, b) => b.length - a.length);
    if (tokens.length > 1) {
      const occupied = new Uint8Array(text.length);
      for (const token of tokens) {
        let pos = 0;
        while (pos < lowerText.length) {
          const idx = lowerText.indexOf(token, pos);
          if (idx === -1) break;
          let overlaps = false;
          for (let i = idx; i < idx + token.length; i += 1) {
            if (occupied[i]) {
              overlaps = true;
              break;
            }
          }
          if (!overlaps) {
            spans.push({ start: idx, end: idx + token.length });
            for (let i = idx; i < idx + token.length; i += 1) {
              occupied[i] = 1;
            }
          }
          pos = idx + token.length;
        }
      }
      spans.sort((a, b) => a.start - b.start);
    }
  }

  if (spans.length === 0) return text;

  const parts: React.ReactNode[] = [];
  let lastEnd = 0;
  for (const span of spans) {
    if (span.start > lastEnd) {
      parts.push(text.slice(lastEnd, span.start));
    }
    parts.push(
      <mark key={`${span.start}-${span.end}`} className="command-palette-highlight">
        {text.slice(span.start, span.end)}
      </mark>,
    );
    lastEnd = span.end;
  }
  if (lastEnd < text.length) {
    parts.push(text.slice(lastEnd));
  }
  return parts;
}
