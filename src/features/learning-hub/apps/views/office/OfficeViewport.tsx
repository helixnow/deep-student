import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollArea } from '@/components/ui/scroll-area';
import { registerEventEntries, useEventRegistry } from '@/hooks/useEventRegistry';
import { normalizeBase64, ZOOM_MAX, ZOOM_MIN } from '../previewUtils';
import { PreviewStatus } from '../PreviewStatus';
import type { OfficeClient, OfficeInfo, OfficeInput, OfficeRect, OfficeState } from './officeClient';
import {
  intersects, officeInputArea, officeLayout, officePages, officeRects, twipPoint, visibleArea,
  type OfficeScroll,
} from './officeViewportGeometry';
import { officeModifiers, useOfficeInput } from './officeViewportInput';
import { useOfficeWindow } from './officeViewportWindow';
import { createOfficePainter } from './officeViewportPaint';
import { officeSheetHeight } from './officeViewportSheet';

interface OfficeViewportProps {
  client: OfficeClient;
  info: OfficeInfo;
  base64Content?: string;
  zoom: number;
  part: number;
  jump?: { part: number; rect?: OfficeRect };
  selectionRect?: React.MutableRefObject<OfficeRect | undefined>;
  editing: boolean;
  refresh: number;
  onPartChange: (index: number) => void;
  onError: (error: unknown) => void;
  onInputError?: (error: unknown) => void;
  onZoomChange: (scale: number) => void;
}

interface Feedback {
  caret?: OfficeRect;
  cell?: OfficeRect;
  shape?: OfficeRect;
  visible: boolean;
  selection: OfficeRect[];
}

const initialFeedback: Feedback = { visible: true, selection: [] };
const emptyView: OfficeScroll = { x: 0, y: 0, width: 0, height: 0, dpr: 1 };

function readFeedback(state: OfficeState, invalidate: (rect?: OfficeRect, revision?: number) => void) {
  const next: Partial<Feedback> = {};
  // LibreOfficeKitCallbackType. Empty payloads clear the corresponding overlay.
  for (const { type, payload } of state.events) {
    switch (type) {
      case 0: invalidate(officeRects(payload)[0], state.revision); break;
      case 1: next.caret = officeRects(payload)[0]; break;
      case 2: next.selection = officeRects(payload); break;
      case 5: next.visible = payload === 'true' || payload === '1'; break;
      case 6: next.shape = officeRects(payload)[0]; break;
      case 17:
        next.cell = officeRects(payload)[0];
        if (next.cell) next.caret = undefined;
        break;
    }
  }
  return next;
}

export function OfficeViewport({
  client, info: nativeInfo, base64Content, zoom, part, jump, selectionRect, editing, refresh, onPartChange, onError, onInputError = onError, onZoomChange,
}: OfficeViewportProps) {
  const { t } = useTranslation('learningHub');
  const viewport = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const canvases = useRef(new Map<string, HTMLCanvasElement>());
  const painter = useRef<ReturnType<typeof createOfficePainter> | null>(null);
  const releaseDrag = useRef<(() => void) | null>(null);
  const lastJump = useRef<{ request: OfficeViewportProps['jump']; scrollTop: number }>();
  const errorHandler = useRef(onError);
  errorHandler.current = onError;
  const [focus, setFocus] = useState(false);
  const [painted, setPainted] = useState(false);
  const [feedback, setFeedback] = useState(initialFeedback);
  const [excerpt, setExcerpt] = useState<OfficeRect>();
  const [view, setView] = useState(emptyView);
  const writer = nativeInfo.documentType === 'text';
  const sheet = nativeInfo.documentType === 'spreadsheet';
  const activePart = writer ? 0 : nativeInfo.part;
  const sheetName = sheet ? nativeInfo.parts[activePart]?.name : undefined;
  const [extent, setExtent] = useState<{ client: OfficeClient; name: string; height: number }>();
  useEffect(() => {
    if (!base64Content || !sheetName) return;
    const controller = new AbortController();
    void officeSheetHeight(normalizeBase64(base64Content), sheetName, client.state.info.height, controller.signal)
      .then(height => {
        if (height && !controller.signal.aborted) setExtent({ client, name: sheetName, height });
      })
      .catch(() => {
        // An unavailable or nonstandard OOXML part must never disable native viewing.
      });
    return () => controller.abort();
  }, [client, base64Content, sheetName]);
  const info = useMemo(() =>
    extent?.client === client && extent.name === sheetName && extent.height > nativeInfo.height
      ? { ...nativeInfo, height: extent.height } : nativeInfo,
  [client, extent, nativeInfo, sheetName]);
  const ready = view.width > 0 && view.height > 0;
  const pages = useMemo(() => officePages(info), [info]);
  const layout = useMemo(() => officeLayout(info, zoom, view), [info, zoom, view]);
  const visible = useMemo(() => ready ? visibleArea(info, layout, view) : null, [info, ready, layout, view]);
  const area = useMemo(() => visible && officeInputArea(info, visible), [info, visible]);
  const surfaces = useMemo(() => writer ? pages : [pages[activePart] ?? pages[0]], [writer, pages, activePart]);
  const { tiles, visiblePages } = useOfficeWindow(
    surfaces, visible, activePart, zoom, view.width, !editing && !sheet, info.documentType === 'presentation',
  );
  const inputProps = useOfficeInput({
    client, viewport, input, cell: feedback.cell, info, part, zoom, editing, onError: onInputError, onZoomChange, onPartChange,
  });

  const measure = useCallback(() => {
    const node = viewport.current;
    if (!node) return;
    const width = node.clientWidth;
    const height = node.clientHeight;
    const x = node.scrollLeft;
    const y = node.scrollTop;
    const dpr = Math.max(1, Math.min(window.devicePixelRatio || 1, 2));
    setView(prev => prev.width === width && prev.height === height && prev.x === x && prev.y === y && prev.dpr === dpr
      ? prev : { x, y, width, height, dpr });
  }, []);

  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node) return;
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [measure]);
  useEventRegistry([{ target: 'window', type: 'resize', listener: measure }], [measure]);

  const wheelPoint = useRef<{ x: number; y: number } | null>(null);
  useEffect(() => {
    const node = viewport.current;
    if (!node) return;
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      event.stopPropagation();
      const next = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, zoom * Math.exp(-event.deltaY / 300)));
      if (next === zoom) return;
      const box = node.getBoundingClientRect();
      wheelPoint.current = { x: event.clientX - box.left, y: event.clientY - box.top };
      onZoomChange(next);
    };
    node.addEventListener('wheel', wheel, { passive: false });
    return () => node.removeEventListener('wheel', wheel);
  }, [onZoomChange, zoom]);

  // Scrolling reports the current Writer page but must never feed back into a jump.
  const previousLayout = useRef<{ layout: typeof layout; view: OfficeScroll } | null>(null);
  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node) return;
    node.scrollLeft = node.scrollTop = 0;
    previousLayout.current = null;
    lastJump.current = undefined;
    measure();
  }, [client, activePart, measure]);

  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node || !ready) return;
    const old = previousLayout.current;
    previousLayout.current = { layout, view };
    if (old && old.layout.scale !== layout.scale) {
      // Keep the first visible column in place on toolbar/keyboard zoom. A sheet
      // is much wider than its data, so centering it can hide the entire table.
      const point = wheelPoint.current ?? { x: sheet ? 0 : old.view.width / 2, y: 0 };
      wheelPoint.current = null;
      const ratio = layout.scale / old.layout.scale;
      node.scrollLeft = (old.view.x + point.x - old.layout.left) * ratio + layout.left - point.x;
      node.scrollTop = (old.view.y + point.y - old.layout.top) * ratio + layout.top - point.y;
    }
    if (writer && jump && jump !== lastJump.current?.request && pages[jump.part]) {
      const page = pages[jump.part];
      const rect = jump.rect && intersects(page, jump.rect) ? jump.rect : undefined;
      setExcerpt(rect);
      node.scrollTop = Math.max(0, rect
        ? layout.top + rect.y * layout.scale - view.height / 3
        : page.y * layout.scale);
      if (rect) node.scrollLeft = Math.max(0, layout.left + rect.x * layout.scale - view.width / 4);
      lastJump.current = { request: jump, scrollTop: node.scrollTop };
    }
    if (node.scrollTop !== view.y || node.scrollLeft !== view.x) {
      measure();
      return;
    }
    if (writer) {
      // A short final page may not reach the top, especially when zoomed out.
      if (lastJump.current?.scrollTop === view.y && lastJump.current.request?.part === part) return;
      const y = (view.y + Math.min(64, view.height / 3) - layout.top) / layout.scale;
      const index = pages.findIndex(page => page.y + page.height > y);
      if (index >= 0 && index !== part) onPartChange(index);
    }
  }, [layout, view, writer, sheet, pages, part, jump, ready, onPartChange, measure]);

  useEffect(() => {
    if (!excerpt) return;
    const timer = window.setTimeout(() => setExcerpt(undefined), 2400);
    return () => window.clearTimeout(timer);
  }, [excerpt]);

  useLayoutEffect(() => {
    setPainted(false);
    const renderer = createOfficePainter(client, error => errorHandler.current(error), setPainted,
      nativeInfo.documentType === 'presentation' ? activePart : undefined);
    painter.current = renderer;
    let selected = Boolean(client.state.selection);
    const initial = { ...initialFeedback, ...readFeedback(client.state, renderer.invalidate) };
    setFeedback(initial);
    if (selectionRect) selectionRect.current = initial.selection[0];
    const unsubscribe = client.subscribe(state => {
      if (state.info.documentType !== 'text' && state.info.part !== activePart) return;
      const patch = readFeedback(state, renderer.invalidate);
      if (selected && !state.selection && !patch.selection) patch.selection = [];
      if (selectionRect && patch.selection) selectionRect.current = patch.selection[0];
      selected = Boolean(state.selection);
      if (Object.keys(patch).length) setFeedback(prev => ({ ...prev, ...patch }));
    });
    return () => {
      unsubscribe();
      renderer.dispose();
      painter.current = null;
      releaseDrag.current?.();
    };
  }, [client, activePart, selectionRect, nativeInfo.documentType]);

  useLayoutEffect(() => {
    if (viewport.current && (viewport.current.scrollTop !== view.y || viewport.current.scrollLeft !== view.x)) return;
    painter.current?.update(area, tiles, canvases.current, refresh);
  }, [area, tiles, refresh, view, client, activePart, selectionRect]);

  const caret = feedback.visible ? feedback.caret : undefined;
  const target = caret ?? feedback.cell;
  const previousTarget = useRef<OfficeRect>();
  useLayoutEffect(() => {
    const node = viewport.current;
    if (target === previousTarget.current) return;
    previousTarget.current = target;
    if (!node || !target || !focus || releaseDrag.current) return;
    const y = layout.top + target.y * layout.scale;
    const x = layout.left + target.x * layout.scale;
    const bottom = y + target.height * layout.scale;
    const right = x + target.width * layout.scale;
    if (y < node.scrollTop) node.scrollTop = Math.max(0, y - 16);
    else if (bottom > node.scrollTop + node.clientHeight) node.scrollTop = bottom - node.clientHeight + 16;
    if (x < node.scrollLeft) node.scrollLeft = Math.max(0, x - 16);
    else if (right > node.scrollLeft + node.clientWidth) node.scrollLeft = right - node.clientWidth + 16;
  }, [target, focus, layout.left, layout.top, layout.scale]);

  const mouseDown = (event: React.MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey) return;
    // Calc establishes its initial grid geometry during the first native paint.
    if (event.target instanceof HTMLCanvasElement && !event.target.dataset.officePainted) return;
    if (!editing && event.detail > 1) return;
    const stage = event.currentTarget;
    const count = Math.min(3, Math.max(1, event.detail));
    const mouse = (type: 0 | 1 | 2, e: MouseEvent, extend = false): OfficeInput => {
      const box = stage.getBoundingClientRect();
      const clip = viewport.current?.getBoundingClientRect();
      const x = clip?.width ? Math.max(clip.left, Math.min(clip.right, e.clientX)) : e.clientX;
      const y = clip?.height ? Math.max(clip.top, Math.min(clip.bottom, e.clientY)) : e.clientY;
      const point = twipPoint(x - box.left, y - box.top, layout, info);
      return { op: 'mouse', type, count, buttons: 1, modifiers: extend ? 4096 : officeModifiers(e), ...point };
    };
    // Read mode must never leave a native button pressed while the pointer moves:
    // a real drag can move selected text, resize shapes or fill adjacent cells.
    const click = (e: MouseEvent, extend = false) => [mouse(0, e, extend), mouse(1, e, extend)];
    event.preventDefault();
    releaseDrag.current?.();
    input.current?.focus({ preventScroll: true });
    let last = event.nativeEvent;
    let busy = false;
    let pending = false;
    let released = false;
    let scrollFrame = 0;
    const flush = () => {
      if (busy || !pending || released) return;
      pending = false;
      busy = true;
      void client.input(editing ? [mouse(2, last)] : click(last, true)).catch(onInputError).finally(() => {
        busy = false;
        flush();
      });
    };
    const scrollAtEdge = () => {
      scrollFrame = 0;
      const node = viewport.current;
      if (released || !node) return;
      const box = node.getBoundingClientRect();
      if (!box.width || !box.height) return;
      const delta = (coordinate: number, min: number, max: number) => {
        const outside = coordinate - Math.max(min, Math.min(max, coordinate));
        return Math.sign(outside) * Math.min(36, Math.ceil(Math.abs(outside) / 2));
      };
      const x = node.scrollLeft;
      const y = node.scrollTop;
      node.scrollLeft += delta(last.clientX, box.left, box.right);
      node.scrollTop += delta(last.clientY, box.top, box.bottom);
      if (x === node.scrollLeft && y === node.scrollTop) return;
      pending = true;
      flush();
      scrollFrame = requestAnimationFrame(scrollAtEdge);
    };
    const move = (e: MouseEvent) => {
      last = e;
      pending = true;
      flush();
      if (!scrollFrame) scrollFrame = requestAnimationFrame(scrollAtEdge);
    };
    const end = (e?: MouseEvent) => {
      if (released) return;
      released = true;
      if (scrollFrame) cancelAnimationFrame(scrollFrame);
      unregister();
      releaseDrag.current = null;
      if (!editing) {
        if (pending || (e && (e.clientX !== last.clientX || e.clientY !== last.clientY))) {
          void client.input(click(e ?? last, true)).catch(onInputError);
        }
        return;
      }
      const events = pending ? [mouse(2, last)] : [];
      events.push(mouse(1, e ?? last));
      void client.input(events).catch(onInputError);
    };
    const cancel = () => end();
    releaseDrag.current = cancel;
    const unregister = registerEventEntries([
      { target: 'window', type: 'mousemove', listener: move as EventListener },
      { target: 'window', type: 'mouseup', listener: end as EventListener },
      { target: 'window', type: 'blur', listener: cancel },
    ]);
    void client.input(editing ? [mouse(0, last)] : click(last)).catch(onInputError);
  };

  // Round shared edges to the same device pixel so adjacent canvases never show a seam.
  const position = (rect: OfficeRect) => {
    const snap = (value: number) => Math.round(value * view.dpr) / view.dpr;
    const x = layout.left + rect.x * layout.scale;
    const y = layout.top + rect.y * layout.scale;
    return {
      left: snap(x), top: snap(y),
      width: Math.max(1, snap(x + rect.width * layout.scale) - snap(x)),
      height: Math.max(1, snap(y + rect.height * layout.scale) - snap(y)),
    };
  };
  const point = target ? position(target) : { left: layout.left, top: layout.top };

  return (
    <div className="relative flex h-full min-h-0 min-w-0 flex-1">
      {!painted && (
        <PreviewStatus tone="loading" title={t('officeEditor.loading')} delayMs={250}
          className="pointer-events-none absolute inset-0 z-10 bg-background" />
      )}
      <ScrollArea
        className="h-full min-h-0 flex-1 bg-muted/40"
        orientation="both"
        viewportRef={viewport}
        viewportClassName="overscroll-contain [overflow-anchor:none] has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-inset has-[:focus-visible]:ring-ring"
        viewportProps={{ onScroll: measure, role: 'region', 'aria-label': t('officeViewport.reader'), 'aria-busy': !painted }}
      >
        <div
          data-office-viewport=""
          className="relative isolate select-none overflow-hidden"
          style={{ width: layout.width, height: layout.height, cursor: sheet ? 'cell' : writer ? 'text' : 'default' }}
          onMouseDown={mouseDown}
        >
          {visiblePages.map(page => (
            <div key={page.x + ':' + page.y} aria-hidden="true"
              className={sheet ? 'absolute bg-white' : 'absolute bg-white shadow-sm ring-1 ring-border/60'}
              style={position(page)}
            />
          ))}
          {tiles.map(tile => (
            <canvas key={tile.key}
              ref={canvas => {
                if (canvas) canvases.current.set(tile.key, canvas);
                else canvases.current.delete(tile.key);
              }}
              aria-hidden="true"
              data-office-preview={tile.preview ? '' : undefined}
              className={tile.preview ? 'absolute pointer-events-none' : 'absolute'}
              style={position(tile.rect)}
              width={tile.pixelWidth}
              height={tile.pixelHeight}
            />
          ))}
          <div className="pointer-events-none absolute inset-0" aria-hidden="true">
            {excerpt && <div data-office-excerpt="" className="absolute bg-yellow-300/45" style={position(excerpt)} />}
            {area && feedback.selection.filter(rect => intersects(rect, area)).map((rect, index) => (
              <div key={index} data-office-selection="" className="absolute bg-primary/25" style={position(rect)} />
            ))}
            {feedback.cell && <div data-office-cell="" className="absolute border-2 border-primary" style={position(feedback.cell)} />}
            {feedback.shape && <div className="absolute border border-dashed border-primary" style={position(feedback.shape)} />}
            {focus && editing && caret && (
              <div data-office-caret="" className="absolute bg-black" style={{ ...position(caret), width: 1.5 }} />
            )}
          </div>
          <textarea
            ref={input}
            {...inputProps}
            aria-label={t(editing ? 'officeViewport.edit' : 'officeViewport.read')}
            onFocus={() => setFocus(true)}
            onBlur={event => { setFocus(false); inputProps.onBlur?.(event); }}
            style={{ left: point.left, top: point.top }}
            className="pointer-events-none absolute h-px w-px resize-none border-0 p-0 opacity-0"
          />
        </div>
      </ScrollArea>
    </div>
  );
}
