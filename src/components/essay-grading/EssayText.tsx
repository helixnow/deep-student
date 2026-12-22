import React from 'react';
import './EssayText.css';

// 只组合常见的短量词，避免长编号、URL 或大段连续数字成为不可断行的块。
// 保留作者写入的空格，不向原文插入 NBSP、零宽字符或额外换行。
const MEASURE = /(?<![\d.,A-Za-z零〇一二三四五六七八九十百千万两])(?:[+−-]?(?:\d{1,2},\d{3}|\d{1,5})(?:\.\d{1,2})?|[零〇一二三四五六七八九十百千万两]{1,5}[多余]?)[ \u00a0\u202f]?(?:平方米|千瓦时|千瓦|瓦特|千米|公里|厘米|毫米|公斤|千克|毫升|小时|分钟|秒钟|个月|摄氏度|[年月日天时分秒点岁米克吨升瓦元角度页字次人万亿%％℃]|(?:[μµ]g\/m³|km\/h|kWh|km|cm|mm|kg|mg|ml|ms|min|kW|W|m|g|h|s|L|°C)(?![A-Za-z]))/gu;

/** 短语保留在原来的 marker 内。无命中时不增加 DOM 节点。 */
export function EssayWords({ text }: { text?: string }) {
  if (!text) return null;
  const parts: React.ReactNode[] = [];
  let start = 0;
  for (const match of text.matchAll(MEASURE)) {
    if (match.index > start) parts.push(text.slice(start, match.index));
    parts.push(<span key={match.index} className="essay-measure">{match[0]}</span>);
    start = match.index + match[0].length;
  }
  if (!start) return <>{text}</>;
  if (start < text.length) parts.push(text.slice(start));
  return <>{parts}</>;
}

/** 短批注平衡换行。较长的解释用常规段落断行，避免反复计算整段行宽。 */
export function EssayExcerpt({ text }: { text?: string }) {
  if (!text) return null;
  return (
    <span className="essay-excerpt" data-selectable="true" data-short={text.length <= 56}>
      <EssayWords text={text} />
    </span>
  );
}

/** 一次指针拖选结束时浏览器也会发出 click。仅抑制本次拖动，保留键盘与普通点击。 */
export function useEssaySelectionGuard() {
  const origin = React.useRef<{ x: number; y: number } | null>(null);
  return {
    onPointerDownCapture(event: React.PointerEvent) {
      origin.current = { x: event.clientX, y: event.clientY };
    },
    onClickCapture(event: React.MouseEvent) {
      const start = origin.current;
      origin.current = null;
      if (!start || !event.detail || Math.hypot(event.clientX - start.x, event.clientY - start.y) < 3) return;
      const selected = event.currentTarget.ownerDocument.getSelection();
      if (selected && !selected.isCollapsed && selected.containsNode(event.currentTarget, true)) {
        event.stopPropagation();
      }
    },
  };
}
