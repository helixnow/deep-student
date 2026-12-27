import React, { useEffect, useRef, useState } from 'react';
import { InlineLatex } from '../../components/shared/InlineLatex';
import { splitLongDisplayMath } from '../../utils/renderLatex';

// 同一帧进入视口的多行共享队列，避免集中创建大量公式 DOM。
const pending = new Set<() => void>();
let frame: number | undefined;
function scheduleFrame() {
  if (frame !== undefined || !pending.size) return;
  frame = requestAnimationFrame(() => {
    frame = undefined;
    const next = pending.values().next().value;
    if (!next) return;
    pending.delete(next);
    next();
    scheduleFrame();
  });
}

function DisplayFormula({ text }: { text: string }) {
  const element = useRef<HTMLSpanElement>(null);
  const [rendered, setRendered] = useState<string>();
  const ready = rendered === text;
  useEffect(() => {
    if (ready || !element.current) return;
    const show = () => setRendered(text);
    const enqueue = () => {
      pending.add(show);
      scheduleFrame();
    };
    let observer: IntersectionObserver | undefined;
    if (typeof IntersectionObserver === 'undefined') {
      enqueue();
    } else {
      observer = new IntersectionObserver(([entry]) => {
        if (entry.isIntersecting) enqueue();
        else pending.delete(show);
      });
      observer.observe(element.current);
    }
    return () => {
      observer?.disconnect();
      pending.delete(show);
      if (frame !== undefined && !pending.size) {
        cancelAnimationFrame(frame);
        frame = undefined;
      }
    };
  }, [ready, text]);

  return (
    <span className="outline-display-formula" ref={element}>
      {ready ? <InlineLatex text={text} /> : text}
    </span>
  );
}

export const OutlineNote = React.memo(function OutlineNote({
  text, firstLine,
}: { text: string; firstLine: boolean }) {
  const parts = splitLongDisplayMath(text);
  if (!parts) return <InlineLatex text={text} />;
  // 单行预览的裁剪区可能让观察器误判后续所有块可见。编辑和提示仍使用完整原文。
  const first = parts[0];
  if (firstLine && !first.display) {
    return (
      <>
        <InlineLatex text={first.text} />
        <span aria-hidden="true" style={{ display: 'block' }}>…</span>
      </>
    );
  }
  const visible = firstLine ? [first] : parts;
  return <>{visible.map(part => part.display
    ? <DisplayFormula key={part.start} text={part.text} />
    : <InlineLatex key={part.start} text={part.text} />)}</>;
});
