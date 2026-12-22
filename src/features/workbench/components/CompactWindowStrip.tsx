import React, { useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { useWindowStore } from '../core/windowStore';
import { getSortedWindows } from '../core/windowListCache';
import { appRegistry } from '../core/appRegistry';
import { WorkbenchAppIcon } from './WorkbenchAppIcon';
import './CompactWindowStrip.css';

/** Stable creation order keeps the other document under the same pointer. */
export function CompactWindowStrip() {
  const { t } = useTranslation('workbench');
  const windows = useWindowStore((s) => s.windows);
  const current = useWindowStore((s) => s.focusStack.at(-1));
  const list = getSortedWindows(windows).filter((w) => !w.minimized);
  const strip = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = strip.current;
    const selected = el?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!el || !selected) return;
    // Scroll only this row, on activation or width changes. A manual scroll
    // to inspect the other tabs must not bounce back to the active window.
    let width = 0;
    const reveal = () => {
      if (width === el.clientWidth) return;
      width = el.clientWidth;
      const left = selected.offsetLeft;
      const right = left + selected.offsetWidth;
      if (left < el.scrollLeft) el.scrollLeft = left;
      else if (right > el.scrollLeft + width) el.scrollLeft = right - width;
    };
    reveal();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(reveal);
    observer.observe(el);
    return () => observer.disconnect();
  }, [current, list.length]);

  if (list.length < 2) return null;
  return (
    <div ref={strip} role="group" aria-label={t('switcher.title')} className="wb-compact-windows">
      {list.map((win) => {
        const def = appRegistry.get(win.typeId);
        const label = win.title || (def ? t(def.nameKey, win.typeId) : win.typeId);
        return (
          <DsButton
            key={win.id}
            size="sm"
            variant="ghost"
            className="wb-compact-window"
            title={label}
            aria-pressed={current === win.id}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => useWindowStore.getState().focusWindow(win.id)}
          >
            <WorkbenchAppIcon typeId={win.typeId} className="size-4 shrink-0" />
            <span className="truncate">{label}</span>
          </DsButton>
        );
      })}
    </div>
  );
}
