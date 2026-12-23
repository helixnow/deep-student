import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  getNodesBounds,
  useReactFlow,
  useViewportStore,
  ViewportPortal,
  type Node,
  type OnSelectionChangeParams,
  type ReactFlowInstance,
} from '@xyflow/react';
import { useTranslation } from 'react-i18next';
import {
  CornersOut,
  Hand,
  House,
  Minus,
  Pencil,
  Plus,
  Selection,
  Trash,
  X,
} from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/shad/Tooltip';
import { UiPresence } from '@/components/ui/UiPresence';
import { readCssDurationMs } from '@/hooks/useMotionPresence';
import { cn } from '@/utils/cn';
import { isMacOS } from '@/utils/platform';
import { prefersReducedMotion } from '@/styles/motion-springs';
import { normalizeMindMapViewport } from '../../utils/viewport';
import type { CanvasDragMode } from '../../hooks/useCanvasDragMode';
import type { IStyleTheme } from '../../registry/types';
import type { LayoutDirection, MindMapNode, MindMapSummaryBrace } from '../../types';
import type { MindMapStoreApi } from '../../store';
import type { DropPreviewRect } from '../../utils/dragLayoutPreview';
import type { DropMode } from '../../utils/dropTarget';
import { getNodeScreenBounds, isNodeIntersectingViewport, type ExcerptCanvasDropTarget } from './hooks/useCanvasExcerptDrop';
import { TOUCH_READING_MIN_ZOOM } from './hooks/touchReadingViewport';
import { CanvasZoomIndicator } from './CanvasZoomIndicator';
import { MobileNodeToolbar, type MobileToolbarPanel } from './MobileNodeToolbar';
import { MobileSelectionToolbar } from './MobileSelectionToolbar';
import { SummaryBraceOverlay } from './SummaryBraceOverlay';

export interface UseCanvasTouchToolbarOptions {
  canvasContainerRef: React.RefObject<HTMLDivElement | null>;
  reactFlowInstance: ReactFlowInstance;
  storeApi: MindMapStoreApi;
  isCanvasActive: boolean;
  isCoarsePointer: boolean;
  touchMultiSelectMode?: boolean;
  touchMoveTargetPending?: boolean;
  reciteMode: boolean;
  presentationMode?: boolean;
  associatingFromId: string | null;
  selectedAssociationId?: string | null;
  isDragging: boolean;
  onCancelDrag?: () => void;
  focusedNodeId: string | null;
  focusedLayoutNode?: Node;
  restoreViewport?: boolean;
  layoutNodeById?: ReadonlyMap<string, Node>;
  selectionLength: number;
  summaries?: readonly MindMapSummaryBrace[];
  editingNodeId: string | null;
  editingNoteNodeId: string | null;
  prevFocusedNodeIdRef: React.MutableRefObject<string | null>;
}

/**
 * 触屏交互与底部工具条协调 Hook：
 * - 单指长按（450ms）打开底部节点工具条 + 吞掉紧随的 click
 * - 工具条出现时若遮挡节点则轻量上移视口
 * - 移动端虚拟键盘弹出时上移画布避免遮挡编辑节点
 */
export function useCanvasTouchToolbar({
  canvasContainerRef,
  reactFlowInstance,
  storeApi,
  isCanvasActive,
  isCoarsePointer,
  touchMultiSelectMode = false,
  touchMoveTargetPending = false,
  reciteMode,
  presentationMode = false,
  associatingFromId,
  selectedAssociationId,
  isDragging,
  onCancelDrag,
  focusedNodeId,
  focusedLayoutNode,
  restoreViewport,
  layoutNodeById,
  selectionLength,
  summaries,
  editingNodeId,
  editingNoteNodeId,
  prevFocusedNodeIdRef,
}: UseCanvasTouchToolbarOptions) {
  const [mobileToolbarPanel, setMobileToolbarPanel] = useState<MobileToolbarPanel>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressOriginRef = useRef<{ x: number; y: number } | null>(null);
  const openedDuringTouchRef = useRef(false);
  const suppressNodeClickRef = useRef(false);
  const lastMobileToolbarNodeIdRef = useRef<string | null>(null);

  if (focusedNodeId) lastMobileToolbarNodeIdRef.current = focusedNodeId;

  const cancelLongPress = useCallback(() => {
    if (longPressTimerRef.current != null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    longPressOriginRef.current = null;
  }, []);

  useEffect(() => () => cancelLongPress(), [cancelLongPress]);

  const suppressNextNodeClick = useCallback(() => {
    suppressNodeClickRef.current = true;
    window.setTimeout(() => {
      suppressNodeClickRef.current = false;
    }, 350);
  }, []);

  const openMobileNodeActions = useCallback(
    (nodeId: string) => {
      const state = storeApi.getState();
      if (state.touchMultiSelectMode) return;
      openedDuringTouchRef.current = true;
      prevFocusedNodeIdRef.current = nodeId;
      state.setSelection([nodeId]);
      state.setFocusedNodeId(nodeId);
      setMobileToolbarPanel('more');
    },
    [prevFocusedNodeIdRef, storeApi],
  );

  const handleContainerTouchStart = useCallback(
    (e: React.TouchEvent) => {
      openedDuringTouchRef.current = false;
      suppressNodeClickRef.current = false;
      if (e.touches.length !== 1) {
        cancelLongPress();
        // 先撤销应用内的拖放意图，防止底层的 dragstop 改树。RF 的多指 touchmove
        // 会直接中断拖动，跳过 dragstop、自动平移清理，导致下一次拖同一节点失效。
        onCancelDrag?.();
        if (isDragging) {
          // 只结束节点上的 d3-drag，不冒泡到负责双指缩放的画布。d3 通过
          // changedTouches 的 identifier 匹配手势，部分 WebView 无 TouchEvent 构造器。
          for (const touch of Array.from(e.touches)) {
            const node = (touch.target as Element).closest?.('.react-flow__node');
            node?.dispatchEvent(Object.assign(new Event('touchcancel'), {
              changedTouches: [touch], touches: [], targetTouches: [],
            }));
          }
        }
        return;
      }
      const target = e.target as HTMLElement;
      // 首指已在空白处时，让新触点直接命中画布。等到第二指 touchstart
      // 再处理时，浏览器已将它分派给选中节点上的 d3-drag。
      if (isCoarsePointer && selectionLength > 0 && target.classList?.contains('react-flow__pane')) {
        canvasContainerRef.current?.setAttribute('data-mm-pane-touch', '');
      }
      if (!isCoarsePointer || touchMultiSelectMode || reciteMode || presentationMode || associatingFromId) return;
      if (target.closest?.('textarea, input, [contenteditable="true"], .mm-collapse-btn')) return;
      const nodeEl = target.closest?.('.react-flow__node');
      const nodeId = nodeEl?.getAttribute('data-id');
      if (!nodeId) return;
      const touch = e.touches[0];
      longPressOriginRef.current = { x: touch.clientX, y: touch.clientY };
      if (longPressTimerRef.current != null) window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = window.setTimeout(() => {
        longPressTimerRef.current = null;
        suppressNextNodeClick();
        openMobileNodeActions(nodeId);
      }, 450);
    },
    [
      canvasContainerRef,
      selectionLength,
      isCoarsePointer,
      touchMultiSelectMode,
      reciteMode,
      presentationMode,
      associatingFromId,
      cancelLongPress,
      isDragging,
      onCancelDrag,
      suppressNextNodeClick,
      openMobileNodeActions,
    ],
  );

  const handleContainerTouchMove = useCallback(
    (e: React.TouchEvent) => {
      const origin = longPressOriginRef.current;
      if (!origin || longPressTimerRef.current == null) return;
      const touch = e.touches[0];
      if (Math.hypot(touch.clientX - origin.x, touch.clientY - origin.y) > 10) {
        cancelLongPress();
      }
    },
    [cancelLongPress],
  );

  const handleContainerTouchEnd = useCallback(
    (event: React.TouchEvent) => {
      if (event.type === 'touchcancel' || event.touches.length === 0) {
        canvasContainerRef.current?.removeAttribute('data-mm-pane-touch');
      }
      if (event.type === 'touchcancel') onCancelDrag?.();
      // 长按可能把菜单移到手指下方。松手合成的 click 会直接命中菜单或空白处，
      // 无法只靠节点的 onClick 识别。只消费已打开菜单的本次触摸。
      if (openedDuringTouchRef.current && event.cancelable) event.preventDefault();
      openedDuringTouchRef.current = false;
      cancelLongPress();
    },
    [canvasContainerRef, cancelLongPress, onCancelDrag],
  );

  const canShowToolbar =
    isCanvasActive &&
    isCoarsePointer &&
    !editingNodeId &&
    !editingNoteNodeId &&
    !reciteMode &&
    !presentationMode &&
    !associatingFromId &&
    !selectedAssociationId;
  const showMobileToolbar = canShowToolbar && !isDragging && !touchMultiSelectMode && !!focusedNodeId && selectionLength === 1;
  const showSelectionToolbar = canShowToolbar && touchMultiSelectMode;
  const revealRestoredGroup = useRef(false);

  useEffect(() => {
    const state = storeApi.getState();
    if (!canShowToolbar && state.touchMultiSelectMode) {
      revealRestoredGroup.current = false;
      storeApi.setState({ touchMultiSelectMode: false, touchMoveTargetPending: false, touchMoveTargetInvalid: false });
    } else if (canShowToolbar && state.currentView === 'mindmap' && selectionLength > 1 && !state.touchMultiSelectMode) {
      // 从大纲切入或撤销移动后，沿用多选，不让下一次轻点重置整组。
      revealRestoredGroup.current = true;
      state.setTouchMultiSelectMode(true);
    }
  }, [canShowToolbar, selectionLength, storeApi, touchMultiSelectMode]);

  useEffect(() => {
    if (!showMobileToolbar) setMobileToolbarPanel(null);
  }, [showMobileToolbar]);

  // 归纳在分支外侧。只在多选后新增、或点开变宽的输入框时避让，阅读时不跟随平移。
  const summaryCount = summaries?.length ?? 0;
  const previousSummaryCount = useRef(summaryCount);
  const addedSummary = summaryCount === previousSummaryCount.current + 1;
  useEffect(() => {
    previousSummaryCount.current = summaryCount;
    const canvas = canvasContainerRef.current;
    if (!canvas || !summaryCount || !isCoarsePointer || !isCanvasActive || reciteMode || presentationMode) return;
    const reveal = (pill: Element) => {
      const bounds = canvas.getBoundingClientRect();
      const rect = pill.getBoundingClientRect();
      if (!bounds.width || !bounds.height || !rect.width) return;
      const actions = canvas.querySelector<HTMLElement>('.mm-mobile-selection-toolbar, .mm-canvas-touch-actions');
      const bottom = (actions?.getBoundingClientRect().top ?? bounds.bottom) - 12;
      const dx = rect.left < bounds.left + 12
        ? bounds.left + 12 - rect.left : Math.min(0, bounds.right - 12 - rect.right);
      const dy = rect.top < bounds.top + 12
        ? bounds.top + 12 - rect.top : Math.min(0, bottom - rect.bottom);
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
      const viewport = reactFlowInstance.getViewport();
      void reactFlowInstance.setViewport({ ...viewport, x: viewport.x + dx, y: viewport.y + dy });
    };
    if (addedSummary && selectionLength >= 2) {
      const last = canvas.querySelector<HTMLElement>('.mm-mn5-summary-pill:last-child');
      if (last && last.dataset.summaryId === summaries?.[summaryCount - 1]?.id) reveal(last);
    }
    const onFocus = (event: FocusEvent) => {
      if (!(event.target instanceof HTMLInputElement)) return;
      const pill = event.target.closest('.mm-mn5-summary-pill');
      if (pill) reveal(pill);
    };
    canvas.addEventListener('focusin', onFocus);
    return () => canvas.removeEventListener('focusin', onFocus);
  }, [addedSummary, canvasContainerRef, isCanvasActive, isCoarsePointer, presentationMode, reactFlowInstance, reciteMode, selectionLength, summaries, summaryCount]);

  // 拖放后分支可能已被裁剪或还在做位移动画。用最终布局定位，只平移越界的距离。
  const previousBranch = useRef<Node | undefined>(undefined);
  // 切回导图时保留手势落点。只有新选中、拖放或节点位置改变才需要再次避让。
  const restoredFocus = useRef(restoreViewport ? focusedNodeId : null);
  const avoidToolbar = showMobileToolbar || (showSelectionToolbar && !isDragging && !touchMoveTargetPending);
  useEffect(() => {
    if (!showMobileToolbar || mobileToolbarPanel || restoredFocus.current !== focusedNodeId) {
      restoredFocus.current = null;
    }
    if (isDragging && touchMultiSelectMode) revealRestoredGroup.current = true;
    if (addedSummary && touchMultiSelectMode) return;
    if (!avoidToolbar || (!focusedLayoutNode && !revealRestoredGroup.current)) {
      previousBranch.current = undefined;
      return;
    }
    const frame = requestAnimationFrame(() => {
      const container = canvasContainerRef.current;
      const toolbar = container?.querySelector<HTMLElement>(
        touchMultiSelectMode ? '.mm-mobile-selection-toolbar' : '.mm-mobile-node-toolbar',
      );
      if (!container || !toolbar) return;
      const viewport = reactFlowInstance.getViewport();
      const prev = previousBranch.current;
      previousBranch.current = focusedLayoutNode;
      // 大纲切入、拖放结束或撤销改变同一分支位置时找回整组，手动平移时不跟随。
      const moved = prev && focusedLayoutNode && prev.id === focusedLayoutNode.id &&
        (prev.position.x !== focusedLayoutNode.position.x || prev.position.y !== focusedLayoutNode.position.y);
      if (restoredFocus.current && (!prev || (!moved && prev.data.collapsed === focusedLayoutNode?.data.collapsed))) return;
      restoredFocus.current = null;
      const restored = (revealRestoredGroup.current || moved) && touchMultiSelectMode && layoutNodeById
        ? storeApi.getState().selection.flatMap(id => layoutNodeById.get(id) ?? [])
        : [];
      revealRestoredGroup.current = false;
      const bounds = container.getBoundingClientRect();
      const bottom = bounds.bottom - toolbar.offsetHeight - 12;
      const top = bounds.top + 12;
      if (bottom <= top || viewport.zoom < TOUCH_READING_MIN_ZOOM) return;
      const groupBounds = restored.length ? getNodesBounds(restored) : null;
      // 整组超出可用空间时优先露出手指抓住的分支。
      const group = groupBounds && focusedLayoutNode &&
        (groupBounds.width * viewport.zoom > bounds.width - 24 || groupBounds.height * viewport.zoom > bottom - top)
        ? null : groupBounds;
      const origin = group ?? focusedLayoutNode?.position;
      if (!origin) return;
      // 折叠和撤销会重排整棵树。让同一分支留在手指下，再避让工具条。
      const anchor = !group && focusedLayoutNode && prev?.id === focusedLayoutNode.id && prev.data.collapsed !== focusedLayoutNode.data.collapsed
        ? prev.position : origin;
      const measured = group ?? (focusedLayoutNode && reactFlowInstance.getNode(focusedLayoutNode.id)?.measured);
      const rect = getNodeScreenBounds(
        reactFlowInstance.flowToScreenPosition, anchor,
        measured?.width ?? focusedLayoutNode?.width ?? 140,
        measured?.height ?? focusedLayoutNode?.height ?? 36,
      );
      // 分支的折叠按钮位于卡片外侧，给它留出 4px 间隙和至少 20px 的图标宽度。
      if (!group && focusedLayoutNode?.type === 'branchNode' && focusedLayoutNode.data.hasChildren) {
        const side = focusedLayoutNode.data.sourcePosition ?? 'right';
        const offset = (focusedLayoutNode.data.collapsed ? 36 : 24) * viewport.zoom;
        if (side === 'left') rect.left -= offset;
        if (side === 'right') rect.right += offset;
        if (side === 'top') rect.top -= offset;
        if (side === 'bottom') rect.bottom += offset;
      }
      const insetX = rect.left < bounds.left + 12
        ? bounds.left + 12 - rect.left
        : Math.min(0, bounds.right - 12 - rect.right);
      const insetY = rect.top < top ? top - rect.top : Math.min(0, bottom - rect.bottom);
      const dx = insetX + (anchor.x - origin.x) * viewport.zoom;
      const dy = insetY + (anchor.y - origin.y) * viewport.zoom;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
      // 平移时保持当前比例，避免默认插值短暂跌入鸟瞰模式、隐藏折叠按钮。
      void reactFlowInstance.setViewport(
        { ...viewport, x: viewport.x + dx, y: viewport.y + dy },
        { duration: prefersReducedMotion() ? 0 : 160, interpolate: 'linear' },
      );
    });
    return () => cancelAnimationFrame(frame);
  }, [addedSummary, canvasContainerRef, focusedLayoutNode, focusedNodeId, showMobileToolbar, isDragging, layoutNodeById, mobileToolbarPanel, reactFlowInstance, avoidToolbar, touchMultiSelectMode, storeApi]);

  // 长标题和备注在编辑框内滚动。Android adjustResize 会缩短容器，iOS 可能仅缩短视觉视口。
  useEffect(() => {
    const canvas = canvasContainerRef.current;
    const editingId = editingNodeId ?? editingNoteNodeId;
    if (!canvas || !isCanvasActive || !editingId) return;
    const vv = window.visualViewport;
    let frame: number | undefined;
    let constrained: HTMLElement | null = null;
    let previousHeight = 0;
    const adjust = () => {
      frame = undefined;
      const bounds = canvas.getBoundingClientRect();
      const shrank = bounds.height < previousHeight;
      previousHeight = bounds.height;
      const visibleTop = Math.max(bounds.top, vv?.offsetTop ?? 0);
      const visibleBottom = Math.min(bounds.bottom, vv ? vv.offsetTop + vv.height : window.innerHeight);
      const bar = canvas.querySelector<HTMLElement>('.mm-title-toolbar');
      if (bar) bar.style.bottom = `${Math.max(0, bounds.bottom - visibleBottom)}px`;
      if (bar?.classList.contains('mm-note-editor')) {
        bar.style.maxHeight = `${Math.max(0, visibleBottom - visibleTop)}px`;
      }

      const input = canvas.querySelector<HTMLTextAreaElement>('.react-flow__node textarea:focus');
      if (!input) {
        // 键盘缩屏可能先触发 RF 裁剪，已无法读取输入框。只在画布刚缩短且
        // 编辑节点完全离屏时找回它，避免干预手动平移或缩放。
        if (!shrank || bounds.height <= 1) return;
        const node = reactFlowInstance.getNode(editingId);
        if (!node) return;
        const width = node.measured?.width || node.width || 100;
        const height = node.measured?.height || node.height || 36;
        if (!isNodeIntersectingViewport(reactFlowInstance.flowToScreenPosition, node.position, width, height, bounds)) {
          void reactFlowInstance.setCenter(node.position.x + width / 2, node.position.y + height / 2, {
            zoom: reactFlowInstance.getZoom(), duration: 0,
          });
        }
        return;
      }
      observer?.observe(input);
      const viewport = reactFlowInstance.getViewport();
      const top = visibleTop + 12;
      const bottom = visibleBottom - (bar?.offsetHeight ?? 0) - 12;
      if (bottom <= top) return;
      constrained = input.closest<HTMLElement>('.mm-title-editor-wrap') ?? input;
      constrained.style.maxHeight = `${(bottom - top) / viewport.zoom}px`;
      const rect = input.getBoundingClientRect();
      const dy = rect.top < top ? top - rect.top : Math.min(0, bottom - rect.bottom);
      const dx = rect.left < bounds.left + 12
        ? bounds.left + 12 - rect.left
        : Math.min(0, bounds.right - 12 - rect.right);
      if (Math.abs(dy) >= 1 || Math.abs(dx) >= 1) {
        void reactFlowInstance.setViewport({ ...viewport, x: viewport.x + dx, y: viewport.y + dy });
      }
    };
    const schedule = () => {
      if (frame === undefined) frame = requestAnimationFrame(adjust);
    };
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
    observer?.observe(canvas);
    canvas.addEventListener('focusin', schedule);
    vv?.addEventListener('resize', schedule);
    vv?.addEventListener('scroll', schedule);
    schedule();
    return () => {
      observer?.disconnect();
      canvas.removeEventListener('focusin', schedule);
      vv?.removeEventListener('resize', schedule);
      vv?.removeEventListener('scroll', schedule);
      if (frame !== undefined) cancelAnimationFrame(frame);
      constrained?.style.removeProperty('max-height');
    };
  }, [canvasContainerRef, isCanvasActive, editingNodeId, editingNoteNodeId, reactFlowInstance]);

  const closeMobileToolbar = useCallback(() => {
    setMobileToolbarPanel(null);
    const state = storeApi.getState();
    state.setFocusedNodeId(null);
    state.setSelection([]);
  }, [storeApi]);

  return {
    mobileToolbarPanel,
    setMobileToolbarPanel,
    showMobileToolbar,
    showSelectionToolbar,
    lastMobileToolbarNodeIdRef,
    suppressNodeClickRef,
    cancelLongPress,
    suppressNextNodeClick,
    openMobileNodeActions,
    handleContainerTouchStart,
    handleContainerTouchMove,
    handleContainerTouchEnd,
    closeMobileToolbar,
  };
}

/**
 * 画布级缩放快捷键 Hook：
 * - Mod+0：适应画布
 * - Mod+1：缩放到 100%
 * - Mod+= / Mod++：放大
 * - Mod+-：缩小
 * 严格跳过可编辑输入区与 IME 组合态（含 Safari/WKWebView compositionend 100ms 守卫）。
 */
export function useCanvasZoomShortcuts(params: {
  isCanvasActive: boolean;
  fitVisibleNodes: (duration: number) => boolean;
  reactFlowInstance: ReactFlowInstance;
  lastCompositionEndAtRef: React.MutableRefObject<number>;
}) {
  const { isCanvasActive, fitVisibleNodes, reactFlowInstance, lastCompositionEndAtRef } = params;
  useEffect(() => {
    if (!isCanvasActive) return;
    const handleZoomKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (Date.now() - lastCompositionEndAtRef.current < 100) return;
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;

      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || target?.isContentEditable) return;

      const reduced = prefersReducedMotion();
      if (e.key === '0') {
        e.preventDefault();
        e.stopPropagation();
        fitVisibleNodes(reduced ? 0 : 300);
      } else if (e.key === '1') {
        e.preventDefault();
        e.stopPropagation();
        void reactFlowInstance.zoomTo(1, { duration: reduced ? 0 : 200 });
      } else if (e.key === '=' || e.key === '+') {
        e.preventDefault();
        e.stopPropagation();
        void reactFlowInstance.zoomIn({ duration: reduced ? 0 : 180 });
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        e.stopPropagation();
        void reactFlowInstance.zoomOut({ duration: reduced ? 0 : 180 });
      }
    };
      window.document.addEventListener('keydown', handleZoomKeyDown, true);
    return () => window.document.removeEventListener('keydown', handleZoomKeyDown, true);
  }, [isCanvasActive, fitVisibleNodes, reactFlowInstance, lastCompositionEndAtRef]);
}

const EDIT_AUTO_ZOOM_THRESHOLD = 0.55;
const EDIT_AUTO_ZOOM_TARGET = 0.85;

/** 触屏上更早拉近到原始字号，赶在键盘调整视口前完成。退出编辑时保留用户当前视口。 */
export function useCanvasEditAutoZoom(params: {
  editingNodeId: string | null;
  isCoarsePointer?: boolean;
  isCanvasReady?: boolean;
  layoutNodeById?: ReadonlyMap<string, Node>;
  reactFlowInstance: ReactFlowInstance;
  ensureNodeVisible: (nodeId: string, mode?: 'intersecting' | 'fully') => void;
}) {
  const {
    editingNodeId,
    isCoarsePointer = false,
    isCanvasReady = true,
    layoutNodeById,
    reactFlowInstance,
    ensureNodeVisible,
  } = params;
  const { getNode, getZoom, setCenter } = reactFlowInstance;
  const layoutNodeByIdRef = useRef(layoutNodeById);
  layoutNodeByIdRef.current = layoutNodeById;
  // 输入换行会更新布局和可见性回调，不应重新执行入场缩放、覆盖用户刚调整的视口。
  const ensureNodeVisibleRef = useRef(ensureNodeVisible);
  ensureNodeVisibleRef.current = ensureNodeVisible;

  useEffect(() => {
    if (!editingNodeId || !isCanvasReady) return;
    let cancelled = false;
    let retryTimer: number | null = null;
    const run = (attempt: number) => {
      if (cancelled) return;
      const layoutNode = layoutNodeByIdRef.current?.get(editingNodeId);
      const rfNode = getNode(editingNodeId);
      const targetNode = layoutNode ?? rfNode;
      if (!targetNode && attempt < 1) {
        retryTimer = window.setTimeout(() => run(attempt + 1), 60);
        return;
      }
      if (!targetNode) return;
      const currentZoom = normalizeMindMapViewport({ x: 0, y: 0, zoom: getZoom() })?.zoom ?? 1;
      if (currentZoom < (isCoarsePointer ? EDIT_AUTO_ZOOM_TARGET : EDIT_AUTO_ZOOM_THRESHOLD)) {
        const position = layoutNode?.position ?? targetNode.position;
        const nodeWidth =
          rfNode?.measured?.width ||
          rfNode?.width ||
          targetNode.measured?.width ||
          targetNode.width ||
          100;
        const nodeHeight =
          rfNode?.measured?.height ||
          rfNode?.height ||
          targetNode.measured?.height ||
          targetNode.height ||
          36;
        setCenter(position.x + nodeWidth / 2, position.y + nodeHeight / 2, {
          zoom: isCoarsePointer ? 1 : EDIT_AUTO_ZOOM_TARGET,
          duration: isCoarsePointer || prefersReducedMotion() ? 0 : 240,
        });
        return;
      }
      ensureNodeVisibleRef.current(editingNodeId, 'fully');
    };
    const timer = window.setTimeout(() => run(0), isCoarsePointer ? 0 : 80);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      if (retryTimer != null) window.clearTimeout(retryTimer);
    };
  }, [editingNodeId, isCanvasReady, isCoarsePointer, getNode, getZoom, setCenter]);
}

/**
 * 解析画布容器内联主题 CSS 变量：
 * 除基础背景/边色外，当用户在亮色应用模式下显式选择 `dark` / `*-dark` 导图主题时，
 * 补充暗色文字、次级文字、边框与浮层底色令牌，避免亮暗令牌撕裂。
 */
export function buildCanvasThemeVars(
  activeTheme: IStyleTheme | undefined,
  isDark: boolean,
): React.CSSProperties {
  const vars: Record<string, string> = {};
  if (activeTheme?.canvas?.background) vars['--mm-bg'] = activeTheme.canvas.background;
  if (activeTheme?.edge?.stroke) vars['--mm-edge'] = activeTheme.edge.stroke;
  if (activeTheme?.edge?.strokeActive) vars['--mm-edge-active'] = activeTheme.edge.strokeActive;
  if (activeTheme?.node?.root) {
    const rootStyle = activeTheme.node.root;
    if (rootStyle.background) vars['--mm-root-bg'] = rootStyle.background;
    if (rootStyle.foreground) vars['--mm-root-fg'] = rootStyle.foreground;
    if (rootStyle.border) vars['--mm-root-border'] = rootStyle.border;
    if (rootStyle.shadow) vars['--mm-root-shadow'] = rootStyle.shadow;
  }
  if (activeTheme?.node?.branch) {
    const branchStyle = activeTheme.node.branch;
    if (branchStyle.background) vars['--mm-branch-bg'] = branchStyle.background;
    if (branchStyle.foreground) vars['--mm-branch-fg'] = branchStyle.foreground;
    if (branchStyle.border) vars['--mm-branch-border'] = branchStyle.border;
    if (branchStyle.shadow) vars['--mm-branch-shadow'] = branchStyle.shadow;
  }
  if (activeTheme?.node?.leaf?.foreground) {
    vars['--mm-leaf-fg'] = activeTheme.node.leaf.foreground;
  }
  const isExplicitDarkTheme =
    activeTheme?.id === 'dark' || Boolean(activeTheme?.id?.endsWith('-dark'));
  if (isExplicitDarkTheme && !isDark) {
    const text = activeTheme?.node?.branch?.foreground;
    const textSecondary = activeTheme?.node?.leaf?.foreground;
    const bgElevated = activeTheme?.node?.branch?.background;
    const border = activeTheme?.edge?.stroke;
    if (text) vars['--mm-text'] = text;
    if (textSecondary) {
      vars['--mm-text-secondary'] = textSecondary;
      vars['--mm-text-muted'] = `color-mix(in srgb, ${textSecondary} 82%, transparent)`;
    }
    if (border) {
      vars['--mm-border'] = border;
      if (text) vars['--mm-border-strong'] = `color-mix(in srgb, ${text} 28%, ${border})`;
    }
    if (bgElevated) {
      vars['--mm-bg-elevated'] = bgElevated;
      if (text) vars['--mm-bg-hover'] = `color-mix(in srgb, ${text} 10%, ${bgElevated})`;
    }
  }
  return vars as React.CSSProperties;
}

/**
 * Spotlight 分支演示模式镜头控制 Hook：
 * - 通过 ref 读取 spotlightActiveIds，避免演示中编辑文档引发重跑抢镜头；
 * - 聚焦分支时置 hasFitViewRef = true，避免与初始 fitView(0) 竞态；
 * - 仍在演示模式且分支从非空切回 null（全图总览）时平滑复位镜头。
 */
export function useCanvasSpotlightCamera(params: {
  presentationMode: boolean;
  presentationBranchId: string | null;
  isCanvasReady: boolean;
  spotlightActiveIds: Set<string> | null;
  nodesRef: React.MutableRefObject<Node[]>;
  hasFitViewRef: React.MutableRefObject<boolean>;
  fitView: ReactFlowInstance['fitView'];
  fitVisibleNodes: (duration: number) => boolean;
}) {
  const {
    presentationMode,
    presentationBranchId,
    isCanvasReady,
    spotlightActiveIds,
    nodesRef,
    hasFitViewRef,
    fitView,
    fitVisibleNodes,
  } = params;
  const spotlightActiveIdsRef = useRef(spotlightActiveIds);
  spotlightActiveIdsRef.current = spotlightActiveIds;
  const prevPresentationBranchIdRef = useRef<string | null>(null);

  useEffect(() => {
    const prevBranchId = prevPresentationBranchIdRef.current;
    if (!presentationMode) {
      prevPresentationBranchIdRef.current = null;
      return;
    }
    if (!isCanvasReady) return;

    prevPresentationBranchIdRef.current = presentationBranchId;
    if (!presentationBranchId) {
      if (prevBranchId !== null) {
        hasFitViewRef.current = true;
        const timer = window.setTimeout(() => {
          fitVisibleNodes(prefersReducedMotion() ? 0 : 320);
        }, 40);
        return () => window.clearTimeout(timer);
      }
      return;
    }

    const activeIds = spotlightActiveIdsRef.current;
    if (!activeIds) return;
    const activeBranchFlowNodes = nodesRef.current.filter((n) => activeIds.has(n.id));
    if (activeBranchFlowNodes.length === 0) return;
    hasFitViewRef.current = true;
    const timer = window.setTimeout(() => {
      void fitView({
        nodes: activeBranchFlowNodes,
        padding: '10.94%',
        duration: prefersReducedMotion() ? 0 : 320,
        maxZoom: 1.25,
      });
    }, 40);
    return () => window.clearTimeout(timer);
  }, [
    presentationMode,
    presentationBranchId,
    isCanvasReady,
    fitView,
    fitVisibleNodes,
    nodesRef,
    hasFitViewRef,
  ]);
}

/** 画布容器可见性/尺寸就绪监测 + Safari/WKWebView compositionend 时间戳守卫 */
export function useCanvasReadiness(canvasContainerRef: React.RefObject<HTMLDivElement | null>) {
  const [isCanvasReady, setIsCanvasReady] = useState(false);
  const [isNarrowContainer, setIsNarrowContainer] = useState(false);
  const lastCompositionEndAtRef = useRef(0);

  useEffect(() => {
    const onCompositionEnd = () => {
      lastCompositionEndAtRef.current = Date.now();
    };
    window.document.addEventListener('compositionend', onCompositionEnd, true);
    return () => window.document.removeEventListener('compositionend', onCompositionEnd, true);
  }, []);

  useEffect(() => {
    const element = canvasContainerRef.current;
    if (!element) return;
    const applySize = (width: number, height: number) => {
      setIsCanvasReady(
        window.document.visibilityState !== 'hidden' && width > 1 && height > 1,
      );
      setIsNarrowContainer(width > 0 && width < 700);
    };
    const measureFromDom = () => {
      if (window.document.visibilityState === 'hidden') {
        setIsCanvasReady(false);
        return;
      }
      const rect = element.getBoundingClientRect();
      applySize(rect.width, rect.height);
    };
    measureFromDom();
    let rafId = 0;
    const scheduleSize = (width: number, height: number) => {
      if (typeof requestAnimationFrame !== 'function') {
        applySize(width, height);
        return;
      }
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        applySize(width, height);
      });
    };
    const observer =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver((entries) => {
            const entry = entries[entries.length - 1];
            const box = entry?.borderBoxSize?.[0];
            if (box && Number.isFinite(box.inlineSize) && Number.isFinite(box.blockSize)) {
              scheduleSize(box.inlineSize, box.blockSize);
              return;
            }
            if (entry?.contentRect) {
              scheduleSize(entry.contentRect.width, entry.contentRect.height);
              return;
            }
            measureFromDom();
          });
    observer?.observe(element);
    window.document.addEventListener('visibilitychange', measureFromDom);
    if (!observer) {
      window.addEventListener('resize', measureFromDom);
    }
    return () => {
      if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
      observer?.disconnect();
      window.document.removeEventListener('visibilitychange', measureFromDom);
      if (!observer) {
        window.removeEventListener('resize', measureFromDom);
      }
    };
  }, [canvasContainerRef]);

  return { isCanvasReady, isNarrowContainer, lastCompositionEndAtRef };
}

/** 框选进行中：给 RF 选框元素挂实时选中数量徽标 */
export function useCanvasMarqueeBadge(params: {
  canvasContainerRef: React.RefObject<HTMLDivElement | null>;
  selectionLength: number;
  associatingFromId: string | null;
  onClearSelectedAssociation: () => void;
  onMarqueeSelectionChangeRaw: (params: OnSelectionChangeParams) => void;
}) {
  const {
    canvasContainerRef,
    selectionLength,
    associatingFromId,
    onClearSelectedAssociation,
    onMarqueeSelectionChangeRaw,
  } = params;
  const [isMarqueeActive, setIsMarqueeActive] = useState(false);
  const isMarqueeActiveRef = useRef(false);

  const onSelectionStart = useCallback(() => {
    isMarqueeActiveRef.current = true;
    setIsMarqueeActive(true);
  }, []);

  const onSelectionEnd = useCallback(() => {
    queueMicrotask(() => {
      isMarqueeActiveRef.current = false;
      setIsMarqueeActive(false);
    });
  }, []);

  const onMarqueeSelectionChange = useCallback(
    (change: OnSelectionChangeParams) => {
      if (associatingFromId || !isMarqueeActiveRef.current) return;
      if (change.nodes.length > 0) onClearSelectedAssociation();
      onMarqueeSelectionChangeRaw(change);
    },
    [associatingFromId, onClearSelectedAssociation, onMarqueeSelectionChangeRaw],
  );

  useEffect(() => {
    if (!isMarqueeActive) return;
    const selectionEl = canvasContainerRef.current?.querySelector<HTMLElement>(
      '.react-flow__selection',
    );
    if (!selectionEl) return;
    if (selectionLength > 0) {
      selectionEl.setAttribute('data-mm-selection-count', String(selectionLength));
    } else {
      selectionEl.removeAttribute('data-mm-selection-count');
    }
  }, [canvasContainerRef, isMarqueeActive, selectionLength]);

  return { onSelectionStart, onSelectionEnd, onMarqueeSelectionChange };
}

/** 右键菜单状态（宿主失活/离开视口自动收起 + 右键平移防误弹） */
export function useCanvasContextMenuState(params: {
  canvasContainerRef: React.RefObject<HTMLDivElement | null>;
  isCanvasActive: boolean;
  reciteMode: boolean;
  isCoarsePointer: boolean;
}) {
  const { canvasContainerRef, isCanvasActive, reciteMode, isCoarsePointer } = params;
  const [contextMenu, setContextMenu] = useState<{
    isOpen: boolean;
    position: { x: number; y: number };
    nodeId: string | null;
    associationId: string | null;
    pane: boolean;
  }>({ isOpen: false, position: { x: 0, y: 0 }, nodeId: null, associationId: null, pane: false });
  const rightButtonDownPosRef = useRef<{ x: number; y: number } | null>(null);

  const closeContextMenu = useCallback(() => {
    setContextMenu((prev) => (prev.isOpen ? { ...prev, isOpen: false } : prev));
  }, []);

  // 菜单退场动画结束后清理残留 nodeId / associationId / pane，释放已删除或旧目标引用
  useEffect(() => {
    if (contextMenu.isOpen) return undefined;
    if (contextMenu.nodeId === null && contextMenu.associationId === null && !contextMenu.pane) {
      return undefined;
    }
    const exitMs = readCssDurationMs('--dropdown-close-dur', 150);
    const timer = window.setTimeout(() => {
      setContextMenu((prev) =>
        prev.isOpen ? prev : { ...prev, nodeId: null, associationId: null, pane: false },
      );
    }, exitMs + 16);
    return () => window.clearTimeout(timer);
  }, [contextMenu.associationId, contextMenu.isOpen, contextMenu.nodeId, contextMenu.pane]);

  useEffect(() => {
    if (!contextMenu.isOpen) return undefined;
    if (!isCanvasActive) {
      closeContextMenu();
      return undefined;
    }
    const container = canvasContainerRef.current;
    if (!container) return undefined;
    const observer = new IntersectionObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry && !entry.isIntersecting) closeContextMenu();
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [canvasContainerRef, closeContextMenu, contextMenu.isOpen, isCanvasActive]);

  const handleContainerMouseDownCapture = useCallback((event: React.MouseEvent) => {
    if (event.button === 2) {
      rightButtonDownPosRef.current = { x: event.clientX, y: event.clientY };
    }
  }, []);

  const onPaneContextMenu = useCallback(
    (event: React.MouseEvent | MouseEvent) => {
      event.preventDefault();
      if (reciteMode || isCoarsePointer) return;
      const downPos = rightButtonDownPosRef.current;
      rightButtonDownPosRef.current = null;
      if (downPos && Math.hypot(event.clientX - downPos.x, event.clientY - downPos.y) > 5) return;
      setContextMenu({
        isOpen: true,
        position: { x: event.clientX, y: event.clientY },
        nodeId: null,
        associationId: null,
        pane: true,
      });
    },
    [reciteMode, isCoarsePointer],
  );

  return {
    contextMenu,
    setContextMenu,
    closeContextMenu,
    handleContainerMouseDownCapture,
    onPaneContextMenu,
  };
}

export interface CanvasTopBannersProps {
  dropTarget?: MindMapNode;
  dropMode: DropMode;
  breadcrumbPath: MindMapNode[];
  onSetViewRootId: (id: string | null) => void;
  associatingFromId: string | null;
  isCoarsePointer: boolean;
  onClearAssociationMode: () => void;
}

/** 画布顶部浮层条：拖动层级提示、分支聚焦面包屑、关联线创建提示 */
export const CanvasTopBanners: React.FC<CanvasTopBannersProps> = ({
  dropTarget,
  dropMode,
  breadcrumbPath,
  onSetViewRootId,
  associatingFromId,
  isCoarsePointer,
  onClearAssociationMode,
}) => {
  const { t } = useTranslation('mindmap');
  return (
    <>
      {dropTarget ? (
        <div className="mm-drop-announcement" role="status">
          <strong>
            {dropMode === 'child'
              ? t('canvas.dropChild')
              : dropMode === 'sibling-before' ? t('canvas.dropBefore') : t('canvas.dropAfter')}
          </strong>
          <span className="truncate">{dropTarget.text || t('outline.untitled')}</span>
        </div>
      ) : breadcrumbPath.length > 1 && (
        <div className="mm-canvas-breadcrumb">
          <Tooltip>
            <TooltipTrigger asChild>
              <DsButton
                variant="ghost"
                size="icon"
                onClick={() => onSetViewRootId(null)}
                className="rounded hover:bg-[var(--mm-bg-hover)]"
                aria-label={t('outline.exitFocusMode')}
              >
                <House size={14} />
              </DsButton>
            </TooltipTrigger>
            <TooltipContent side="bottom">{t('outline.exitFocusMode')}</TooltipContent>
          </Tooltip>
          {breadcrumbPath.map((node, index) => (
            <React.Fragment key={node.id}>
              <span className="text-[var(--mm-text-muted)]">/</span>
              <DsButton
                variant="ghost"
                onClick={() => onSetViewRootId(node.id)}
                className={cn(
                  'px-1 py-0.5 rounded hover:bg-[var(--mm-bg-hover)] max-w-[100px]',
                  index === breadcrumbPath.length - 1 ? 'text-[var(--mm-text)] font-medium' : '',
                )}
              >
                <span className="truncate">{node.text || t('outline.untitled')}</span>
              </DsButton>
            </React.Fragment>
          ))}
        </div>
      )}
      {associatingFromId && (
        <div className="mm-association-hint" role="status">
          <span>{t('association.pickTarget', { defaultValue: '点击目标节点' })}</span>
          {isCoarsePointer ? (
            <DsButton
              variant="ghost"
              className="mm-association-cancel"
              onClick={onClearAssociationMode}
            >
              {t('association.cancel', { defaultValue: '取消' })}
            </DsButton>
          ) : (
            <kbd>Esc</kbd>
          )}
        </div>
      )}
    </>
  );
};

export interface CanvasViewportPortalsProps {
  dropPreview: DropPreviewRect | null;
  isDragging: boolean;
  dragCount: number;
  dragNodeId: string | null;
  dragPositionOverride: Record<string, { x: number; y: number }>;
  dragNodeSize: { width: number; height: number };
  summaries?: readonly MindMapSummaryBrace[];
  root: MindMapNode;
  layoutNodeById: Map<string, Node>;
  layoutDirection: LayoutDirection;
  readonlySummary: boolean;
  onUpdateSummaryLabel: (id: string, label: string) => void;
  onRemoveSummary: (id: string) => void;
  excerptDropTarget: ExcerptCanvasDropTarget | null;
  associatingFromId: string | null;
  associationSourceCenter: { x: number; y: number } | null;
  associationPointer: { x: number; y: number } | null;
}

/** 画布 ViewportPortal 叠加层（拖拽预览线/角标、概括括号、摘录幽灵胶囊、关联线预览） */
export const CanvasViewportPortals: React.FC<CanvasViewportPortalsProps> = ({
  dropPreview,
  isDragging,
  dragCount,
  dragNodeId,
  dragPositionOverride,
  dragNodeSize,
  summaries,
  root,
  layoutNodeById,
  layoutDirection,
  readonlySummary,
  onUpdateSummaryLabel,
  onRemoveSummary,
  excerptDropTarget,
  associatingFromId,
  associationSourceCenter,
  associationPointer,
}) => {
  const draggedPos = dragNodeId ? dragPositionOverride[dragNodeId] : undefined;
  return (
    <>
      {(dropPreview || (isDragging && dragCount > 1)) && (
        <ViewportPortal>
          {dropPreview && (
            <div
              className={cn(
                'mm-drop-insert-line',
                dropPreview.axis === 'h'
                  ? 'mm-drop-insert-line--h'
                  : 'mm-drop-insert-line--v',
                dropPreview.kind === 'child-link' && 'mm-drop-insert-line--child-link',
              )}
              style={{
                left: dropPreview.left,
                top: dropPreview.top,
                width: dropPreview.width,
                height: dropPreview.height,
              }}
            />
          )}
          {isDragging && dragCount > 1 && draggedPos && (
            <span
              className="mm-canvas-drag-count-badge"
              style={{
                left: draggedPos.x + dragNodeSize.width,
                top: draggedPos.y,
              }}
            >
              {dragCount}
            </span>
          )}
        </ViewportPortal>
      )}
      {summaries && summaries.length > 0 && (
        <ViewportPortal>
          <SummaryBraceOverlay
            summaries={summaries}
            root={root}
            layoutNodeById={layoutNodeById}
            direction={layoutDirection}
            readonly={readonlySummary}
            onUpdateLabel={onUpdateSummaryLabel}
            onRemove={onRemoveSummary}
          />
        </ViewportPortal>
      )}
      {excerptDropTarget?.kind === 'pane' && (
        <ViewportPortal>
          <div
            className="mm-mn5-drop-branch-ghost"
            style={{ left: excerptDropTarget.flowX, top: excerptDropTarget.flowY }}
            aria-hidden="true"
          />
        </ViewportPortal>
      )}
      {associatingFromId && associationSourceCenter && associationPointer && (
        <ViewportPortal>
          <svg
            style={{
              position: 'absolute',
              left: 0,
              top: 0,
              width: 1,
              height: 1,
              overflow: 'visible',
              pointerEvents: 'none',
            }}
          >
            <line
              className="mm-association-preview-line"
              x1={associationSourceCenter.x}
              y1={associationSourceCenter.y}
              x2={associationPointer.x}
              y2={associationPointer.y}
            />
          </svg>
        </ViewportPortal>
      )}
    </>
  );
};

export interface CanvasBottomControlsProps {
  isCoarsePointer: boolean;
  rootNode?: Node;
  isBranchFocused?: boolean;
  reciteMode: boolean;
  presentationMode?: boolean;
  showMobileToolbar: boolean;
  dragMode: CanvasDragMode;
  setDragMode: (mode: CanvasDragMode) => void;
  onFitView: () => void;
  onAddTopic: () => void;
}

/** 根节点离屏时可能已被虚拟化。直接使用当前分支的布局坐标，平移时只订阅显隐变化。 */
const TouchReturnToRoot: React.FC<{ root: Node; isBranchFocused: boolean }> = ({ root, isBranchFocused }) => {
  const { t } = useTranslation('mindmap');
  const { setCenter } = useReactFlow();
  const [pressing, setPressing] = useState(false);
  const releaseFrame = useRef(0);
  useEffect(() => () => cancelAnimationFrame(releaseFrame.current), []);
  const rootWidth = root.measured?.width ?? root.width ?? 140;
  const rootHeight = root.measured?.height ?? root.height ?? 36;
  const x = root.position.x + rootWidth / 2;
  const y = root.position.y + rootHeight / 2;
  const show = useViewportStore(({ width, height, transform: [tx, ty, zoom] }) => {
    if (!width || !height) return false;
    const cx = x * zoom + tx;
    const cy = y * zoom + ty;
    // 主题边缘被裁切时也提供入口。超宽标题在居中后不再提示重复回根。
    const marginX = Math.min(width, rootWidth * zoom) / 2;
    const marginY = Math.min(height, rootHeight * zoom) / 2;
    return zoom < TOUCH_READING_MIN_ZOOM || cx < marginX || cy < marginY ||
      cx > width - marginX || cy > height - marginY;
  });
  // 缩放动画可能在按下和松开之间越过阅读阈值。保留按钮到原生 click，
  // 让浏览器识别滑出、取消和多指手势，未产生 click 时下一帧解除保留。
  if (!show && !pressing) return null;
  const startPress = () => {
    cancelAnimationFrame(releaseFrame.current);
    setPressing(true);
  };
  const endPress = () => {
    releaseFrame.current = requestAnimationFrame(() => setPressing(false));
  };
  return (
    <DsButton
      variant="ghost"
      size="sm"
      iconOnly
      className="mm-canvas-touch-button mm-canvas-return-root nopan"
      aria-label={isBranchFocused
        ? t('canvas.returnToBranch', { defaultValue: '定位当前分支' })
        : t('canvas.returnToRoot', { defaultValue: '回到中心主题' })}
      onPointerDown={(e) => { if (e.isPrimary && e.button === 0) startPress(); }}
      onPointerUp={(e) => { if (e.isPrimary) endPress(); }}
      onPointerCancel={() => setPressing(false)}
      onPointerLeave={(e) => { if (e.pointerType === 'mouse' && e.buttons) setPressing(false); }}
      onKeyDown={(e) => { if (e.key === ' ') startPress(); }}
      onKeyUp={(e) => { if (e.key === ' ') endPress(); }}
      onBlur={() => setPressing(false)}
      onClick={() => {
        setPressing(false);
        void setCenter(x, y, {
          zoom: 1, duration: prefersReducedMotion() ? 0 : 200, interpolate: 'linear',
        });
      }}
    >
      <House size={18} aria-hidden />
    </DsButton>
  );
};

/**
 * 画布内底部控制区（须渲染在 `<ReactFlow>` 子树内）：
 * 触屏用双指缩放，比例按钮恢复 100%；桌面保留完整的模式、缩放和适应视图控件。
 */
export const CanvasBottomControls: React.FC<CanvasBottomControlsProps> = ({
  isCoarsePointer,
  rootNode,
  isBranchFocused = false,
  reciteMode,
  presentationMode = false,
  showMobileToolbar,
  dragMode,
  setDragMode,
  onFitView,
  onAddTopic,
}) => {
  const { t } = useTranslation('mindmap');
  const { zoomIn, zoomOut } = useReactFlow();
  const fitShortcut = isMacOS() ? '⌘0' : 'Ctrl+0';
  const zoomDuration = prefersReducedMotion() ? 0 : 180;

  return (
    <>
      {!presentationMode && isCoarsePointer && (
        <div
          className="mm-canvas-touch-actions"
          role="group"
          aria-label={t('canvas.touchActions', { defaultValue: '画布快捷操作' })}
        >
          <CanvasZoomIndicator touch />
          {!reciteMode && !showMobileToolbar && (
            <>
              <span className="mm-canvas-mode-divider" aria-hidden="true" />
              <DsButton
                variant="ghost"
                size="sm"
                className="mm-canvas-touch-button"
                onClick={onAddTopic}
              >
                <Plus size={15} />
                <span>{t('contextMenu.addTopic', { defaultValue: '新建主题' })}</span>
              </DsButton>
            </>
          )}
          {rootNode && <TouchReturnToRoot key={rootNode.id} root={rootNode} isBranchFocused={isBranchFocused} />}
        </div>
      )}
      {!presentationMode && !isCoarsePointer && (
        <div
          className="mm-canvas-mode-switch"
          role="group"
          aria-label={t('canvas.dragModeGroup', { defaultValue: '画布拖拽模式' })}
        >
          <Tooltip>
            <TooltipTrigger asChild>
              <DsButton
                variant="ghost"
                size="sm"
                className={cn('mm-canvas-mode-button !min-w-0 !px-1.5', dragMode === 'select' && 'is-active')}
                onClick={() => setDragMode('select')}
                aria-label={t('canvas.selectMode', { defaultValue: '框选' })}
                aria-pressed={dragMode === 'select'}
              >
                <Selection size={14} weight={dragMode === 'select' ? 'bold' : 'regular'} />
              </DsButton>
            </TooltipTrigger>
            <TooltipContent side="top">
              {t('canvas.dragModeSelect', {
                defaultValue: '框选模式：拖拽空白框选（Space/中键/右键拖拽平移）',
              })}
            </TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <DsButton
                variant="ghost"
                size="sm"
                className={cn('mm-canvas-mode-button !min-w-0 !px-1.5', dragMode === 'pan' && 'is-active')}
                onClick={() => setDragMode('pan')}
                aria-label={t('canvas.panMode', { defaultValue: '拖动画布' })}
                aria-pressed={dragMode === 'pan'}
              >
                <Hand size={14} weight={dragMode === 'pan' ? 'fill' : 'regular'} />
              </DsButton>
            </TooltipTrigger>
            <TooltipContent side="top">
              {t('canvas.dragModePan', {
                defaultValue: '拖动画布模式：拖拽空白移动画布（Shift+拖拽框选）',
              })}
            </TooltipContent>
          </Tooltip>
          <span className="mm-canvas-mode-divider" aria-hidden="true" />
          <Tooltip>
            <TooltipTrigger asChild>
              <DsButton
                variant="ghost"
                size="sm"
                className="mm-canvas-mode-button !min-w-0 !px-1.5"
                onClick={() => void zoomOut({ duration: zoomDuration })}
                aria-label={t('embed.zoomOut', { defaultValue: '缩小' })}
              >
                <Minus size={13} />
              </DsButton>
            </TooltipTrigger>
            <TooltipContent side="top">
              {t('embed.zoomOut', { defaultValue: '缩小' })}
            </TooltipContent>
          </Tooltip>
          <CanvasZoomIndicator />
          <Tooltip>
            <TooltipTrigger asChild>
              <DsButton
                variant="ghost"
                size="sm"
                className="mm-canvas-mode-button !min-w-0 !px-1.5"
                onClick={() => void zoomIn({ duration: zoomDuration })}
                aria-label={t('embed.zoomIn', { defaultValue: '放大' })}
              >
                <Plus size={13} />
              </DsButton>
            </TooltipTrigger>
            <TooltipContent side="top">
              {t('embed.zoomIn', { defaultValue: '放大' })}
            </TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <DsButton
                variant="ghost"
                size="sm"
                className="mm-canvas-mode-button !min-w-0 !px-1.5"
                onClick={onFitView}
                aria-label={t('contextMenu.fitView', { defaultValue: '适应视图' })}
              >
                <CornersOut size={14} />
              </DsButton>
            </TooltipTrigger>
            <TooltipContent side="top" shortcut={fitShortcut}>
              {t('contextMenu.fitView', { defaultValue: '适应视图' })}
            </TooltipContent>
          </Tooltip>
        </div>
      )}
    </>
  );
};

export interface CanvasMobileToolbarsProps {
  showSelectionToolbar?: boolean;
  isCoarsePointer: boolean;
  reciteMode: boolean;
  selectedAssociationId: string | null;
  editingAssociationId: string | null;
  lastAssociationIdRef: React.MutableRefObject<string | null>;
  onEditAssociationLabel: (id: string | null) => void;
  onDeleteAssociation: (id: string) => void;
  onClearSelectedAssociation: () => void;
  showMobileToolbar: boolean;
  focusedNodeId: string | null;
  lastMobileToolbarNodeIdRef: React.MutableRefObject<string | null>;
  mobileToolbarPanel: MobileToolbarPanel;
  onMobileToolbarPanelChange: (panel: MobileToolbarPanel) => void;
  onCloseMobileToolbar: () => void;
  onOpenResourcePicker: (nodeId: string) => void;
  onStartAssociation: (nodeId: string) => void;
  onFocusBranch: (nodeId: string) => void;
  excerptDropTarget: ExcerptCanvasDropTarget | null;
}

/** 触屏底部内联工具条组合 + 摘录投放提示条，渲染在 `<ReactFlow>` 外部 */
export const CanvasMobileToolbars: React.FC<CanvasMobileToolbarsProps> = ({
  showSelectionToolbar,
  isCoarsePointer,
  reciteMode,
  selectedAssociationId,
  editingAssociationId,
  lastAssociationIdRef,
  onEditAssociationLabel,
  onDeleteAssociation,
  onClearSelectedAssociation,
  showMobileToolbar,
  focusedNodeId,
  lastMobileToolbarNodeIdRef,
  mobileToolbarPanel,
  onMobileToolbarPanelChange,
  onCloseMobileToolbar,
  onOpenResourcePicker,
  onStartAssociation,
  onFocusBranch,
  excerptDropTarget,
}) => {
  const { t } = useTranslation('mindmap');
  const activeMobileNodeId = focusedNodeId ?? lastMobileToolbarNodeIdRef.current;

  if (showSelectionToolbar) return <MobileSelectionToolbar />;

  return (
    <>
      {excerptDropTarget && (
        <div className="mm-mn5-drop-hint" role="status" data-testid="mm-excerpt-drop-hint">
          <span className="mm-mn5-drop-hint-dot" aria-hidden="true" />
          <span>
            {excerptDropTarget.kind === 'pane'
              ? t('mn5.dropNewBranchHint')
              : excerptDropTarget.merge
                ? t('mn5.dropMergeHint')
                : t('mn5.dropAsChildHint')}
          </span>
        </div>
      )}

      {isCoarsePointer && !reciteMode && (
        <UiPresence
          open={Boolean(selectedAssociationId && !editingAssociationId)}
          inClass=""
          outClass=""
          exitMs={150}
        >
          <div
            className="mm-mobile-node-toolbar"
            role="toolbar"
            aria-label={t('association.menuLabel', { defaultValue: '关联线菜单' })}
          >
            <div className="mm-mobile-toolbar-row">
              <DsButton
                variant="ghost"
                className="mm-mobile-toolbar-btn"
                onClick={() =>
                  onEditAssociationLabel(selectedAssociationId ?? lastAssociationIdRef.current)
                }
              >
                <Pencil size={18} />
                <span>{t('association.editLabel', { defaultValue: '编辑标签' })}</span>
              </DsButton>
              <DsButton
                variant="ghost"
                className="mm-mobile-toolbar-btn destructive"
                onClick={() => {
                  const id = selectedAssociationId ?? lastAssociationIdRef.current;
                  if (!id) return;
                  onDeleteAssociation(id);
                }}
              >
                <Trash size={18} />
                <span>{t('association.delete', { defaultValue: '删除关联线' })}</span>
              </DsButton>
              <DsButton
                variant="ghost"
                className="mm-mobile-toolbar-btn"
                onClick={onClearSelectedAssociation}
                aria-label={t('association.closeActions', { defaultValue: '关闭操作栏' })}
              >
                <X size={18} />
                <span>{t('association.closeActions', { defaultValue: '关闭' })}</span>
              </DsButton>
            </div>
          </div>
        </UiPresence>
      )}

      <UiPresence
        open={Boolean(showMobileToolbar && focusedNodeId)}
        inClass=""
        outClass=""
        exitMs={150}
      >
        {activeMobileNodeId ? (
          <MobileNodeToolbar
            nodeId={activeMobileNodeId}
            panel={mobileToolbarPanel}
            onPanelChange={onMobileToolbarPanelChange}
            onClose={onCloseMobileToolbar}
            onOpenResourcePicker={onOpenResourcePicker}
            onStartAssociation={onStartAssociation}
            onFocusBranch={onFocusBranch}
          />
        ) : null}
      </UiPresence>
    </>
  );
};
