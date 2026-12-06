import React, { useEffect, useState } from 'react';
import { hasLoadedNoteAppearance, useNoteIcon } from '../noteAppearance';

const SCROLL_SETTLE_MS = 56;
let scrollActiveUntil = 0;
let scrollListenerAttached = false;
const settleCallbacks = new Set<() => void>();
let settleTimer: ReturnType<typeof setTimeout> | null = null;

function ensureGlobalScrollTracker(): void {
  if (scrollListenerAttached || typeof window === 'undefined') return;
  scrollListenerAttached = true;
  window.addEventListener(
    'scroll',
    () => {
      scrollActiveUntil = Date.now() + SCROLL_SETTLE_MS;
      if (settleTimer !== null) clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        settleTimer = null;
        scrollActiveUntil = 0;
        const pending = Array.from(settleCallbacks);
        settleCallbacks.clear();
        pending.forEach((cb) => cb());
      }, SCROLL_SETTLE_MS);
    },
    { capture: true, passive: true },
  );
}

export interface NoteGlyphProps {
  noteId?: string;
  size?: number;
  fallback: React.ReactNode;
  className?: string;
}

/**
 * 页面单色图标优先、否则回退到类型图标——标签/侧栏/面包屑与页头一致。
 * 快速滚动期间暂缓新挂载行的未命中缓存加载，待滚动停稳后再入微批次队列，根治千级树滚动 IPC 风暴。
 */
const NoteGlyphInner: React.FC<NoteGlyphProps> = ({ noteId, size = 15, fallback, className }) => {
  const cachedReady = hasLoadedNoteAppearance(noteId);
  const [allowLoad, setAllowLoad] = useState<boolean>(() => cachedReady || Date.now() >= scrollActiveUntil);

  useEffect(() => {
    if (!noteId || cachedReady) {
      setAllowLoad(true);
      return;
    }
    ensureGlobalScrollTracker();
    if (Date.now() >= scrollActiveUntil) {
      setAllowLoad(true);
      return;
    }
    setAllowLoad(false);
    const wake = () => setAllowLoad(true);
    settleCallbacks.add(wake);
    return () => {
      settleCallbacks.delete(wake);
    };
  }, [noteId, cachedReady]);

  const icon = useNoteIcon(noteId, cachedReady || allowLoad);
  if (!icon) return <>{fallback}</>;
  return (
    <span
      className={className ? `notes-page-glyph ${className}` : 'notes-page-glyph'}
      aria-hidden="true"
      style={{
        fontSize: Math.round(size * 0.95),
        width: size,
        height: size,
        lineHeight: `${size}px`,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
      }}
    >
      {icon}
    </span>
  );
};

export const NoteGlyph = React.memo(NoteGlyphInner);
NoteGlyph.displayName = 'NoteGlyph';
