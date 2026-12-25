/**
 * Native browser surface lifecycle & DOM occlusion synchronization hook.
 *
 * Bridges the browser window page slot rect and workbench DOM occluders to the
 * host WebView bounds/visibility IPC while preserving flicker-free hide handoff
 * and strict session/mode isolation.
 */
import type React from 'react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { registerEventEntries, type EventRegistryEntry } from '@/hooks/useEventRegistry';
import {
  BROWSER_CONTENT_USER_INPUT_EVENT,
  browserApi,
  browserSurfaceBoundsFromRect,
  shouldShowBrowserSurface,
  useBrowserSessionStore,
  type BrowserSurfaceHostMode,
} from '@/features/browser';
import { hubListenKeyed } from '../../core/eventHub';
import {
  addNativeSurfaceLayoutListener,
  type NativeSurfaceLayoutEventDetail,
} from '../../core/nativeSurfaceEvents';
import { useWindowStore } from '../../core/windowStore';
import {
  computeBrowserSurfaceOcclusions,
  DOM_SURFACE_OBSERVED_ATTRIBUTES,
  isSurfaceOccluderNode,
  isTauriRuntime,
  isWorkbenchShellMotionActive,
  nextSurfaceSequence,
  serializeSurfaceBoundsKey,
} from './domSurfaceOcclusion';

export interface NativeBrowserSurfaceOptions {
  windowId: string;
  slotRef: React.RefObject<HTMLDivElement | null>;
  sessionId: string | null;
  activeTabId?: string | null;
  currentUrl?: string;
  loading?: boolean;
  gatesDisabled?: boolean;
  isVisible: boolean;
  overlayOpen: boolean;
}

export interface NativeBrowserSurfaceHandle {
  hostMode: BrowserSurfaceHostMode | null;
  domOccluded: boolean;
  recordHostMode: (mode: BrowserSurfaceHostMode) => void;
  refreshHostMode: () => Promise<BrowserSurfaceHostMode | null>;
}

/**
 * Tracks active CSS transitions for a matching element and re-measures every
 * animation frame until all matching transitions finish or cancel.
 */
function createTransitionMeasureTracker(
  matches: (event: TransitionEvent) => boolean,
  scheduleMeasure: () => void,
) {
  let rafId: number | null = null;
  let activeCount = 0;

  const tick = () => {
    scheduleMeasure();
    if (activeCount > 0) {
      rafId = requestAnimationFrame(tick);
    } else {
      rafId = null;
    }
  };

  const onRun = (rawEvent: Event) => {
    const event = rawEvent as TransitionEvent;
    if (!matches(event)) return;
    activeCount += 1;
    if (rafId == null) {
      rafId = requestAnimationFrame(tick);
    }
  };

  const onDone = (rawEvent: Event) => {
    const event = rawEvent as TransitionEvent;
    if (!matches(event)) return;
    activeCount = Math.max(0, activeCount - 1);
    scheduleMeasure();
  };

  const dispose = () => {
    activeCount = 0;
    if (rafId != null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  };

  return { onRun, onDone, dispose };
}

export function useNativeBrowserSurface({
  windowId,
  slotRef,
  sessionId,
  activeTabId = null,
  currentUrl = '',
  loading = false,
  gatesDisabled = false,
  isVisible,
  overlayOpen,
}: NativeBrowserSurfaceOptions): NativeBrowserSurfaceHandle {
  const setCachedSurfaceSnapshotUrl = useBrowserSessionStore(
    (s) => s.setCachedSurfaceSnapshotUrl,
  );
  const [suspended, setSuspended] = useState(false);
  const [domOccluded, setDomOccluded] = useState(false);
  const [shellMotionSuspended, setShellMotionSuspended] = useState(() =>
    isWorkbenchShellMotionActive(slotRef.current),
  );
  const [hostMode, setHostMode] = useState<BrowserSurfaceHostMode | null>(null);
  // 后台与投屏会话由用户操作显式切换。普通布局回调不能提前显示原生窗口。
  const hostModeRef = useRef<BrowserSurfaceHostMode | null>(null);
  const canLayoutNativeSurface = useCallback(
    () => hostModeRef.current === 'embedded' || hostModeRef.current === 'detached',
    [],
  );
  const mountedRef = useRef(true);
  const frameRef = useRef<number | null>(null);
  const hideDeferRafRef = useRef<number | null>(null);
  const scheduleMeasureRef = useRef<() => void>(() => undefined);
  const lastBoundsKeyRef = useRef('');
  const latestBoundsKeyRef = useRef('');
  const boundsInFlightRef = useRef(false);
  const boundsPendingRef = useRef(false);
  const lastVisibilityRef = useRef<{ sessionId: string; visible: boolean } | null>(null);
  const visibilityQueueRef = useRef<Promise<void>>(Promise.resolve());
  const reportedErrorRef = useRef(false);
  const previousSessionRef = useRef<string | null>(null);
  const layoutSuspensionsRef = useRef(new Set<string>());
  const inputShieldActiveRef = useRef(false);

  const desiredVisible = shouldShowBrowserSurface({
    isVisible,
    hasSession: Boolean(sessionId),
    overlayOpen,
    suspended: suspended || shellMotionSuspended,
  });
  const stateRef = useRef({ sessionId, desiredVisible });
  stateRef.current = { sessionId, desiredVisible };

  const recordMode = useCallback((mode: BrowserSurfaceHostMode) => {
    const changed = hostModeRef.current !== mode;
    hostModeRef.current = mode;
    if (mountedRef.current) {
      setHostMode(mode);
      if (changed) {
        lastBoundsKeyRef.current = '';
        lastVisibilityRef.current = null;
        scheduleMeasureRef.current();
      }
    }
    reportedErrorRef.current = false;
  }, []);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let cancelled = false;
    void browserApi
      .getSurfaceHostMode()
      .then((mode) => {
        if (!cancelled && stateRef.current.sessionId === sessionId) recordMode(mode);
      })
      .catch(() => {
        // 旧后端没有模式查询时，仍由首次原生布局回执确定模式。
        if (!cancelled && stateRef.current.sessionId === sessionId && hostModeRef.current === null) {
          recordMode('embedded');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [recordMode, sessionId]);

  const reportSurfaceError = useCallback((operation: string, error: unknown) => {
    if (reportedErrorRef.current) return;
    reportedErrorRef.current = true;
    console.warn(`[BrowserSurface] ${operation} failed:`, error);
  }, []);

  const requestVisibility = useCallback(
    (targetSessionId: string, visible: boolean, focus = false) => {
      if (!canLayoutNativeSurface()) return;
      const last = lastVisibilityRef.current;
      if (!focus && last?.sessionId === targetSessionId && last.visible === visible) return;
      lastVisibilityRef.current = { sessionId: targetSessionId, visible };

      visibilityQueueRef.current = visibilityQueueRef.current
        .catch(() => undefined)
        .then(async () => {
          // A pending show must still belong to the visible native session.
          // A hide already queued for the previous session must still reach it.
          const latest = stateRef.current;
          if (
            visible &&
            (targetSessionId !== latest.sessionId || !latest.desiredVisible || !mountedRef.current)
          ) {
            return;
          }
          if (targetSessionId === latest.sessionId && !canLayoutNativeSurface()) return;
          try {
            const mode = await browserApi.setSurfaceVisibility(targetSessionId, visible, focus);
            if (stateRef.current.sessionId === targetSessionId && canLayoutNativeSurface()) {
              recordMode(mode);
            }
          } catch (error) {
            if (stateRef.current.sessionId !== targetSessionId) return;
            const current = lastVisibilityRef.current;
            if (current?.sessionId === targetSessionId && current.visible === visible) {
              lastVisibilityRef.current = null;
            }
            reportSurfaceError('visibility update', error);
          }
        });
    },
    [canLayoutNativeSurface, recordMode, reportSurfaceError],
  );

  const measureAndReveal = useCallback(() => {
    if (!canLayoutNativeSurface()) return;
    const current = stateRef.current;
    if (!current.sessionId || !current.desiredVisible) return;
    const slot = slotRef.current;
    if (!slot) return;

    const slotRect = slot.getBoundingClientRect();
    const baseBounds = browserSurfaceBoundsFromRect(slotRect, {
      width: window.innerWidth,
      height: window.innerHeight,
    });
    if (!baseBounds) {
      latestBoundsKeyRef.current = '';
      boundsPendingRef.current = false;
      requestVisibility(current.sessionId, false);
      return;
    }

    const { blocksBrowserInput, ...surfaceLayers } = computeBrowserSurfaceOcclusions(slot, slotRect);
    const hasVisualOcclusion = blocksBrowserInput || surfaceLayers.occlusions.length > 0;
    setDomOccluded((prev) => (prev === hasVisualOcclusion ? prev : hasVisualOcclusion));
    if (blocksBrowserInput !== inputShieldActiveRef.current) {
      inputShieldActiveRef.current = blocksBrowserInput;
      if (blocksBrowserInput) {
        void browserApi.releaseSurfaceFocus(current.sessionId).catch((error: unknown) => {
          reportSurfaceError('keyboard focus handoff', error);
        });
      }
    }

    const bounds = { ...baseBounds, ...surfaceLayers };
    const boundsKey = serializeSurfaceBoundsKey(current.sessionId, bounds);
    latestBoundsKeyRef.current = boundsKey;
    if (boundsInFlightRef.current) {
      boundsPendingRef.current = true;
      return;
    }
    if (boundsKey === lastBoundsKeyRef.current) {
      requestVisibility(current.sessionId, true);
      return;
    }

    lastBoundsKeyRef.current = boundsKey;
    boundsInFlightRef.current = true;

    void browserApi
      .setSurfaceBounds(current.sessionId, bounds, nextSurfaceSequence())
      .then((mode) => {
        const latest = stateRef.current;
        if (latest.sessionId !== current.sessionId || !canLayoutNativeSurface()) return;
        recordMode(mode);
        if (latest.desiredVisible && latestBoundsKeyRef.current === boundsKey) {
          requestVisibility(current.sessionId, true);
        }
      })
      .catch((error: unknown) => {
        if (stateRef.current.sessionId !== current.sessionId || !canLayoutNativeSurface()) return;
        if (lastBoundsKeyRef.current === boundsKey) lastBoundsKeyRef.current = '';
        if (latestBoundsKeyRef.current === boundsKey) latestBoundsKeyRef.current = '';
        requestVisibility(current.sessionId, false);
        reportSurfaceError('bounds update', error);
      })
      .finally(() => {
        if (stateRef.current.sessionId !== current.sessionId) return;
        boundsInFlightRef.current = false;
        if (!boundsPendingRef.current) return;
        boundsPendingRef.current = false;
        scheduleMeasureRef.current();
      });
  }, [canLayoutNativeSurface, recordMode, reportSurfaceError, requestVisibility, slotRef]);

  useLayoutEffect(() => {
    if (!isTauriRuntime()) return;
    const slot = slotRef.current;
    if (!slot) return;

    const scheduleMeasure = () => {
      if (frameRef.current != null) return;
      frameRef.current = requestAnimationFrame(() => {
        frameRef.current = null;
        measureAndReveal();
      });
    };
    scheduleMeasureRef.current = scheduleMeasure;

    const resizeObserver =
      typeof ResizeObserver === 'function' ? new ResizeObserver(scheduleMeasure) : null;
    resizeObserver?.observe(slot);

    const dock = document.querySelector<HTMLElement>('[data-testid="wb-dock"]');
    if (dock) resizeObserver?.observe(dock);
    const dockObserver =
      dock && typeof MutationObserver === 'function' ? new MutationObserver(scheduleMeasure) : null;
    if (dock && dockObserver) {
      dockObserver.observe(dock, {
        attributes: true,
        attributeFilter: ['class', 'data-autohide', 'data-hidden'],
      });
    }

    // Single unified body observer covers overlay/dialog/snap/menu DOM changes.
    const bodyObserver =
      typeof MutationObserver === 'function' ? new MutationObserver(scheduleMeasure) : null;
    bodyObserver?.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: [...DOM_SURFACE_OBSERVED_ATTRIBUTES],
    });

    const dockTransition = createTransitionMeasureTracker(
      (event) =>
        Boolean(
          dock &&
            event.target instanceof Element &&
            dock.contains(event.target) &&
            (event.propertyName === 'transform' || event.propertyName === 'opacity'),
        ),
      scheduleMeasure,
    );
    const snapTransition = createTransitionMeasureTracker(
      (event) =>
        event.target instanceof Element &&
        Boolean(event.target.closest('[data-testid="wb-snap-preview"]')),
      scheduleMeasure,
    );

    const onOccluderTransition: EventListener = (event) => {
      if (!isSurfaceOccluderNode(event.target)) return;
      scheduleMeasure();
    };

    const entries: EventRegistryEntry[] = [
      { target: 'document', type: 'transitionrun', listener: snapTransition.onRun, options: true },
      { target: 'document', type: 'transitionend', listener: snapTransition.onDone, options: true },
      {
        target: 'document',
        type: 'transitioncancel',
        listener: snapTransition.onDone,
        options: true,
      },
      { target: 'document', type: 'transitionrun', listener: onOccluderTransition, options: true },
      { target: 'document', type: 'transitionend', listener: onOccluderTransition, options: true },
      {
        target: 'document',
        type: 'transitioncancel',
        listener: onOccluderTransition,
        options: true,
      },
      {
        target: 'document',
        type: 'animationstart',
        listener: onOccluderTransition,
        options: true,
      },
      { target: 'document', type: 'animationend', listener: onOccluderTransition, options: true },
      {
        target: 'document',
        type: 'animationcancel',
        listener: onOccluderTransition,
        options: true,
      },
      { target: 'window', type: 'resize', listener: scheduleMeasure },
    ];
    if (dock) {
      entries.push(
        { target: dock, type: 'transitionrun', listener: dockTransition.onRun },
        { target: dock, type: 'transitionend', listener: dockTransition.onDone },
        { target: dock, type: 'transitioncancel', listener: dockTransition.onDone },
        { target: dock, type: 'pointerenter', listener: scheduleMeasure },
        { target: dock, type: 'pointerleave', listener: scheduleMeasure },
        { target: dock, type: 'focusin', listener: scheduleMeasure },
        { target: dock, type: 'focusout', listener: scheduleMeasure },
      );
    }
    const disposeEvents = registerEventEntries(entries);
    scheduleMeasure();

    return () => {
      resizeObserver?.disconnect();
      dockObserver?.disconnect();
      bodyObserver?.disconnect();
      disposeEvents();
      dockTransition.dispose();
      snapTransition.dispose();
      if (frameRef.current != null) cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
      scheduleMeasureRef.current = () => undefined;
    };
  }, [measureAndReveal, slotRef]);

  useLayoutEffect(() => {
    if (!isTauriRuntime()) return;
    if (hideDeferRafRef.current != null) {
      cancelAnimationFrame(hideDeferRafRef.current);
      hideDeferRafRef.current = null;
    }
    const previousSession = previousSessionRef.current;
    if (previousSession !== sessionId) {
      if (previousSession) requestVisibility(previousSession, false);
      hostModeRef.current = null;
      setHostMode(null);
      setDomOccluded(false);
      lastVisibilityRef.current = null;
      boundsInFlightRef.current = false;
      lastBoundsKeyRef.current = '';
      latestBoundsKeyRef.current = '';
      boundsPendingRef.current = false;
      inputShieldActiveRef.current = false;
    }
    previousSessionRef.current = sessionId;

    if (!sessionId || !canLayoutNativeSurface()) return;
    if (!desiredVisible) {
      if (frameRef.current != null) cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
      latestBoundsKeyRef.current = '';
      boundsPendingRef.current = false;
      const hideAndRelease = (targetSession: string) => {
        requestVisibility(targetSession, false);
        void browserApi.releaseSurfaceFocus(targetSession).catch((error: unknown) => {
          reportSurfaceError('keyboard focus handoff', error);
        });
      };
      // 跨平台零闪烁遮挡：先让 pageSlotRef 渲染缓存静帧替身完成 1 帧提交，再隐藏原生视图并释放焦点。
      if (typeof requestAnimationFrame === 'function') {
        const targetSession = sessionId;
        hideDeferRafRef.current = requestAnimationFrame(() => {
          hideDeferRafRef.current = null;
          if (!mountedRef.current || stateRef.current.desiredVisible) return;
          hideAndRelease(targetSession);
        });
      } else {
        hideAndRelease(sessionId);
      }
      return;
    }
    scheduleMeasureRef.current();
  }, [
    canLayoutNativeSurface,
    desiredVisible,
    hostMode,
    reportSurfaceError,
    requestVisibility,
    sessionId,
  ]);

  useEffect(() => {
    if (!isTauriRuntime() || typeof MutationObserver !== 'function') return;
    const root = document.documentElement;
    const syncMotionState = () => {
      const nextSuspended = isWorkbenchShellMotionActive(slotRef.current);
      setShellMotionSuspended((prev) => (prev === nextSuspended ? prev : nextSuspended));
    };
    const observer = new MutationObserver(syncMotionState);
    observer.observe(root, {
      attributes: true,
      attributeFilter: ['data-wb-dragging', 'data-wb-settling'],
    });
    syncMotionState();
    return () => observer.disconnect();
  }, [slotRef]);

  useEffect(() => {
    if (!isTauriRuntime() || !sessionId) return;
    return hubListenKeyed<{ kind?: unknown }>(
      BROWSER_CONTENT_USER_INPUT_EVENT,
      sessionId,
      ({ kind }) => {
        if (kind !== 'pointerdown' && kind !== 'keydown' && kind !== 'compositionstart') return;
        const state = useWindowStore.getState();
        const browserWindow = state.windows[windowId];
        if (!browserWindow || browserWindow.minimized) return;
        if (state.focusStack.at(-1) !== windowId) state.focusWindow(windowId);
      },
    );
  }, [sessionId, windowId]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    const onLayout = (detail: NativeSurfaceLayoutEventDetail) => {
      const scope = detail.scope ?? 'window';
      const appliesToSurface = scope === 'all' || detail.windowId === windowId;
      if (!appliesToSurface && detail.phase !== 'sync') {
        scheduleMeasureRef.current();
        return;
      }
      const suspensionKey = `${scope}:${detail.windowId}`;
      if (detail.phase === 'suspend') {
        layoutSuspensionsRef.current.add(suspensionKey);
        stateRef.current = { ...stateRef.current, desiredVisible: false };
        latestBoundsKeyRef.current = '';
        boundsPendingRef.current = false;
        setSuspended(true);
        const currentSessionId = stateRef.current.sessionId;
        if (currentSessionId) requestVisibility(currentSessionId, false);
        return;
      }
      if (detail.phase === 'resume') {
        layoutSuspensionsRef.current.delete(suspensionKey);
        setSuspended(layoutSuspensionsRef.current.size > 0);
      }
      scheduleMeasureRef.current();
    };
    // 注册式监听：维护消费者计数，使无 browser 窗时拖拽每帧的 sync 直接短路
    return addNativeSurfaceLayoutListener(onLayout);
  }, [requestVisibility, windowId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const currentSessionId = stateRef.current.sessionId;
      stateRef.current = { ...stateRef.current, desiredVisible: false };
      if (hideDeferRafRef.current != null) {
        cancelAnimationFrame(hideDeferRafRef.current);
        hideDeferRafRef.current = null;
      }
      if (currentSessionId && isTauriRuntime()) {
        requestVisibility(currentSessionId, false);
      }
    };
  }, [requestVisibility]);

  const snapshotPageKey = `${sessionId ?? ''}\0${activeTabId ?? ''}\0${currentUrl}`;
  const prevSnapshotPageKeyRef = useRef(snapshotPageKey);
  useLayoutEffect(() => {
    if (prevSnapshotPageKeyRef.current !== snapshotPageKey) {
      prevSnapshotPageKeyRef.current = snapshotPageKey;
      setCachedSurfaceSnapshotUrl(null);
    }
  }, [setCachedSurfaceSnapshotUrl, snapshotPageKey]);

  const effectiveHostMode = previousSessionRef.current === sessionId ? hostMode : null;

  // 页面稳定后在浏览器空闲期缓存视口静帧，供模态框/浮层遮挡时零闪烁替身显示
  useEffect(() => {
    if (
      gatesDisabled ||
      !sessionId ||
      loading ||
      effectiveHostMode !== 'embedded' ||
      overlayOpen ||
      domOccluded ||
      typeof window === 'undefined' ||
      typeof window.requestIdleCallback !== 'function'
    ) {
      return undefined;
    }
    const targetSessionId = sessionId;
    let cancelled = false;
    const idleId = window.requestIdleCallback(
      () => {
        void browserApi
          .captureViewportSnapshot(targetSessionId)
          .then((shot) => {
            if (!cancelled && shot.ok && shot.dataUrl) {
              setCachedSurfaceSnapshotUrl(shot.dataUrl);
            }
          })
          .catch(() => undefined);
      },
      { timeout: 800 },
    );
    return () => {
      cancelled = true;
      if (typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleId);
      }
    };
  }, [
    activeTabId,
    currentUrl,
    domOccluded,
    effectiveHostMode,
    gatesDisabled,
    loading,
    overlayOpen,
    sessionId,
    setCachedSurfaceSnapshotUrl,
  ]);

  const recordHostMode = useCallback(
    (mode: BrowserSurfaceHostMode) => {
      if (stateRef.current.sessionId === sessionId) recordMode(mode);
    },
    [recordMode, sessionId],
  );

  const refreshHostMode = useCallback(async (): Promise<BrowserSurfaceHostMode | null> => {
    if (!isTauriRuntime() || stateRef.current.sessionId !== sessionId) return null;
    try {
      const mode = await browserApi.getSurfaceHostMode();
      recordHostMode(mode);
      return mode;
    } catch {
      return hostModeRef.current;
    }
  }, [recordHostMode, sessionId]);

  return {
    hostMode: effectiveHostMode,
    domOccluded,
    recordHostMode,
    refreshHostMode,
  };
}
