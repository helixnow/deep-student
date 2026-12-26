import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import { getAppKernel } from '@/ui-kernel/bootstrap';
import type { NormalizedRect, PdfSemanticAnchor } from '@/ui-kernel/contracts/interop';
import { ANCHOR_PULSE_DURATION_MS, clampRevealPage, rotateNormalizedRect, waitForPdfPageElement, waitForPdfTask } from './pdfInteropBridge';

type DegradationReason = 'out-of-range' | 'quote-unlocated' | 'page-timeout';

/** Local progress and outcome, independent of the registry's boolean handoff. */
export type PdfAnchorRevealFeedback =
  | { status: 'pending'; reason: 'document-loading'; requestedPage: number }
  | { status: 'page-only'; page: number }
  | { status: 'exact'; page: number; via: 'rect' | 'quote' }
  | { status: 'degraded'; reason: DegradationReason; page: number; requestedPage: number; targetScopeId?: string };

interface ActiveReveal {
  anchor: PdfSemanticAnchor;
  readonly resourceIds: readonly string[];
  targetScopeId?: string;
  signal?: AbortSignal;
  cancel: () => void;
}

// Only unfinished reveals compete. Explicit targets are independent of ordinary focused jumps.
const activeReveals = new Set<ActiveReveal>();

interface PdfRevealOptions {
  documentKey: unknown;
  focusScopeId?: string;
  resourceIds: readonly string[];
  containerRef: React.RefObject<HTMLElement | null>;
  viewportRef: React.RefObject<HTMLElement | null>;
  numPages: number;
  onNavigate: (page: number) => void;
  cancelPendingRef?: React.Ref<() => void>;
  onRevealFeedback?: (feedback: PdfAnchorRevealFeedback) => void;
  /** Legacy fallback for degraded reveals when onRevealFeedback is absent. */
  onPageOnly?: (page: number, requestedPage: number) => void;
}

/** 每个挂载的阅读器独立注册；回调只读取当前文档与最新导航参数。 */
export function usePdfAnchorReveal(options: PdfRevealOptions) {
  const latest = useRef(options);
  latest.current = options;
  const [overlay, setOverlay] = useState<{ page: number; rect: NormalizedRect; key: number } | null>(null);
  const pending = useRef<{ anchor: PdfSemanticAnchor; pulse: boolean } | null>(null);
  const active = useRef<ActiveReveal | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const seq = useRef(0);
  const idsKey = JSON.stringify(options.resourceIds);

  const finish = useCallback((key: number) => {
    const request = active.current;
    if (!request || key !== seq.current) return;
    request.signal?.removeEventListener('abort', request.cancel);
    activeReveals.delete(request);
    active.current = null;
  }, []);

  const cancel = useCallback(() => {
    finish(seq.current);
    seq.current += 1;
    pending.current = null;
    setOverlay(null);
    controllerRef.current?.abort();
    controllerRef.current = null;
  }, [finish]);

  // onNavigate itself interrupts the previous reading jump. Only yield to
  // subsequent input while waiting for the page, rectangle or text layer.
  useImperativeHandle(options.cancelPendingRef, () => () => {
    if (active.current && controllerRef.current) cancel();
  }, [cancel]);

  const matches = useCallback((anchor: PdfSemanticAnchor) => {
    const { resourceIds } = latest.current;
    return resourceIds.includes(anchor.resourceId)
      || Boolean(anchor.aliasResourceId && resourceIds.includes(anchor.aliasResourceId));
  }, []);
  const apply = useCallback((anchor: PdfSemanticAnchor, pulse: boolean): boolean => {
      if (!matches(anchor)) {
        cancel();
        return false;
      }
      const key = seq.current;
      if (latest.current.numPages <= 0) {
        pending.current = { anchor, pulse };
        latest.current.onRevealFeedback?.({ status: 'pending', reason: 'document-loading', requestedPage: anchor.page });
        return true;
      }
      pending.current = null;
      const page = clampRevealPage(anchor.page, latest.current.numPages);
      const degrade = (reason: DegradationReason) => {
        const targetScopeId = active.current?.targetScopeId;
        finish(key);
        const { onRevealFeedback, onPageOnly } = latest.current;
        if (onRevealFeedback) onRevealFeedback({
          status: 'degraded', reason, page, requestedPage: anchor.page, ...(targetScopeId ? { targetScopeId } : {}),
        });
        else onPageOnly?.(page, anchor.page);
      };
      latest.current.onNavigate(page);
      if (key !== seq.current) return true;
      // A rectangle from a missing page must never be painted on a different page.
      if (page !== anchor.page) {
        degrade('out-of-range');
        return true;
      }
      const rect = anchor.rect && rotateNormalizedRect(anchor.rect, 0);
      const quote = anchor.quote?.trim();
      if (!pulse || (!rect && !quote)) {
        finish(key);
        latest.current.onRevealFeedback?.({ status: 'page-only', page });
        return true;
      }
      const controller = new AbortController();
      controllerRef.current = controller;
      const { signal } = controller;
      const documentKey = latest.current.documentKey;
      const isCurrent = () => !signal.aborted && latest.current.documentKey === documentKey && matches(anchor) && key === seq.current;
      void waitForPdfPageElement(latest.current.viewportRef.current, page, { isCurrent, signal }).then((pageEl) => {
        if (!isCurrent()) return finish(key);
        if (!pageEl) {
          degrade('page-timeout');
          return;
        }
        if (rect) {
          setOverlay({ page, rect, key });
          void waitForPdfTask(ANCHOR_PULSE_DURATION_MS, signal).then(() => {
            finish(key);
            if (isCurrent()) setOverlay(null);
          });
        } else if (quote) {
          void import('../quoteFlash').then(async ({ flashQuoteOnPage }) => {
            const root = latest.current.viewportRef.current;
            if (!isCurrent() || !root) return;
            const located = await flashQuoteOnPage(root, page, quote, 3000, signal);
            if (!isCurrent()) return;
            if (!located) return degrade('quote-unlocated');
            latest.current.onRevealFeedback?.({ status: 'exact', page, via: 'quote' });
          }).finally(() => finish(key));
        }
      });
      return true;
  }, [cancel, finish, matches]);

  // Clear the previous document's pulse before the next document can paint.
  useLayoutEffect(() => cancel, [options.documentKey, cancel]);

  // A virtual row may be replaced between the page wait and the overlay
  // commit. Recheck on its next React commit while the request is pending.
  useLayoutEffect(() => {
    if (!overlay || overlay.key !== seq.current || !active.current) return;
    const viewport = latest.current.viewportRef.current;
    const pulse = viewport?.querySelector<HTMLElement>('.ds-pdf__anchor-pulse');
    if (!viewport || !pulse) return;
    const alignPulse = () => {
      if (overlay.key !== seq.current || !active.current) return false;
      const box = pulse.getBoundingClientRect();
      if (!viewport.clientWidth || !viewport.clientHeight || !box.width || !box.height) return false;
      finish(overlay.key);
      latest.current.onRevealFeedback?.({ status: 'exact', page: overlay.page, via: 'rect' });
      pulse.scrollIntoView({
        block: 'center',
        inline: box.width > viewport.clientWidth ? 'start' : 'nearest',
        behavior: 'instant',
      });
      return true;
    };
    if (alignPulse() || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((_, current) => {
      if (alignPulse()) current.disconnect();
    });
    observer.observe(viewport);
    observer.observe(pulse);
    return () => observer.disconnect();
  });

  useEffect(() => {
    const documentKey = options.documentKey;
    let disposed = false;
    const canHandle = (anchor: PdfSemanticAnchor) => !disposed && latest.current.documentKey === documentKey && matches(anchor);
    const unregister = getAppKernel().anchors.registerAnchorRevealHandler('pdf', {
      scopeId: options.focusScopeId,
      canHandle: (anchor) => {
        if (!canHandle(anchor)) return false;
        return latest.current.containerRef.current?.contains(document.activeElement) ? 'exact-focused' : 'exact-mounted';
      },
      reveal: async (anchor, ctx) => {
        if (ctx.signal?.aborted || !canHandle(anchor)) return false;
        cancel();
        const key = seq.current;
        const { signal, targetScopeId } = ctx;
        const request: ActiveReveal = {
          anchor, signal, targetScopeId,
          // VFS aliases can arrive while the document is still loading.
          get resourceIds() {
            const ids = [...latest.current.resourceIds, anchor.resourceId];
            if (anchor.aliasResourceId) ids.push(anchor.aliasResourceId);
            return ids;
          },
          cancel: () => { if (key === seq.current) cancel(); },
        };
        active.current = request;
        signal?.addEventListener('abort', request.cancel, { once: true });
        const ids = request.resourceIds;
        for (const other of activeReveals) {
          if (other.targetScopeId === targetScopeId && other.resourceIds.some(id => ids.includes(id))) {
            other.cancel();
          }
        }
        activeReveals.add(request);
        try {
          // Occluded readers stay mounted. A jump in the hidden window would
          // consume the request without ever taking the learner to the passage.
          const owner = latest.current.containerRef.current?.closest<HTMLElement>('[data-wb-window-id]');
          const windowId = owner?.dataset.wbWindowId;
          if (windowId && !owner.dataset.focused) {
            const { useWindowStore } = await import('@/features/workbench');
            if (ctx.signal?.aborted || !canHandle(anchor)) {
              finish(key);
              return false;
            }
            // A newer jump owns this reader. Don't retry the old one in another window.
            if (key !== seq.current) return true;
            useWindowStore.getState().focusWindow(windowId);
            if (key !== seq.current) return !signal?.aborted;
          }
          return apply(anchor, ctx.pulse);
        } catch (error) {
          request.cancel();
          throw error;
        }
      },
    });
    return () => {
      disposed = true;
      unregister();
    };
  }, [options.documentKey, options.focusScopeId, apply, cancel, finish, matches]);

  useEffect(() => {
    if (active.current && !matches(active.current.anchor)) cancel();
    const request = pending.current;
    if (options.numPages > 0 && request) apply(request.anchor, request.pulse);
  }, [options.numPages, idsKey, apply, cancel, matches]);
  return overlay;
}
