import React, { useRef, useEffect, useLayoutEffect, useCallback, useState, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { createPortal } from 'react-dom';
import {
  DndContext,
  useDndContext,
  closestCenter,
  DragStartEvent,
  DragEndEvent,
  DragOverEvent,
  DragMoveEvent,
  DragOverlay,
  MeasuringStrategy,
  UniqueIdentifier,
  defaultDropAnimationSideEffects,
  DropAnimation,
} from '@dnd-kit/core';
import { useTouchFriendlyDndSensors, SHELL_SAFE_AUTO_SCROLL } from '@/hooks/useTouchFriendlyDndSensors';
import {
  BACK_PRIORITY,
  registerBackHandler,
} from '@/app/navigation/androidBackCoordinator';
import { useMindMapStore, useMindMapStoreApi } from '../store';
import type { MindMapStoreState } from '../store/mindmapStoreTypes';
import { cn } from '@/utils/cn';
import { ListBullets } from '@phosphor-icons/react';
import type { MindMapNode } from '../types';
import { MindMapResourcePicker } from '../components/mindmap/MindMapResourcePicker';
import { findNodeById, findParentNode, isDescendantOf } from '../utils/node/find';
import {
  createOutlineCaretController,
  isOutlineCompositionActive,
  parseOutlineAltCollapseLevel,
  resolveGoalEntryOffset,
} from '../utils/outlineCaret';
import {
  consumeOutlineResumeIntent,
  ensureOutlineFocusTargetVisible,
} from '../utils/viewContinuity';
import { collectTopLevelNodeIds, getAncestors } from '../utils/node/traverse';
import { NODE_LOCATE_REQUEST_TTL_MS } from '../utils/nodeTarget';
import { getNodeExcerptMetaMap } from '../utils/nodeAnchors';
import {
  flattenOutlineTree,
  resolveSearchPathIds,
} from '../utils/searchFilter';
import { resolveVisibleFocusId } from '../utils/hideCompleted';
import { writeMindMapClipboard } from '../utils/clipboardCodec';
import { useMindMapIsActive } from '../MindMapActiveContext';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import '../styles/outline-enhancements.css';
import '../styles/mn5-excerpt.css';
import { hasExcerptMime, readExcerptDrag } from '@/ui-sdk';
import { clearActiveExcerptDrag } from '@/ui-kernel/services/excerpt-dnd';
import {
  computeNodeDropZone,
  consumeActiveStagingExcerptDragId,
  createExcerptDragDepthTracker,
  type NodeExcerptDropZone,
} from '../utils/excerptIngest';
import type { MindMapDescriptionPreview, MindMapKeymap } from '../utils/mindmapPreferences';
import {
  LEVEL_INDENT,
  OutlineRowEnvContext,
  useSharedOutlineCoarsePointer,
  type DropPosition,
  type FlatNode,
  type OutlineRowEnv,
} from './outline/outlineShared';
import {
  computeOutlineWindow,
  createOutlineHeightIndex,
  shouldVirtualizeOutline,
} from './outline/outlineVirtual';
import {
  SortableOutlineNode,
  type OutlineNavigateDirection,
} from './outline/SortableOutlineNode';
import { OutlineBreadcrumb } from './outline/OutlineBreadcrumb';
import { OutlineMultiselectBar } from './outline/OutlineMultiselectBar';
import { OutlineDragOverlayContent } from './outline/OutlineDragOverlay';
import {
  canOutdentOutlineNode,
  filterOutdentableNodeIds,
  toggleOutlineSelection,
} from './outline/outlineStructureActions';

const EMPTY_ENTERING_IDS: ReadonlySet<string> = new Set();
const MAX_ENTERING_ANIMATED_ROWS = 40;
const EMPTY_DROPPABLE_IDS: UniqueIdentifier[] = [];
/** 视口尚未完成首次布局测量（如无头环境 clientHeight=0）时的保守默认视口高度 */
const DEFAULT_FALLBACK_VIEWPORT_HEIGHT = 600;

const dropAnimationConfig: DropAnimation = {
  sideEffects: defaultDropAnimationSideEffects({
    styles: { active: { opacity: '0.4' } },
  }),
};

/**
 * 拖拽期随虚拟窗口滑动按需重新测量当前挂载的 ~45 个 Droppable，
 * 替代 MeasuringStrategy.Always 在非拖拽期造成的同步 getBoundingClientRect 回流。
 */
const OutlineDndWindowMeasurer: React.FC<{
  isDragging: boolean;
  windowKey: string;
}> = React.memo(function OutlineDndWindowMeasurer({ isDragging, windowKey }) {
  const { measureDroppableContainers } = useDndContext();
  useLayoutEffect(() => {
    if (!isDragging) return;
    measureDroppableContainers(EMPTY_DROPPABLE_IDS);
  }, [isDragging, windowKey, measureDroppableContainers]);
  return null;
});

/** 基于当前可见 flat 列表做 Shift 范围选 */
function getVisibleRangeIds(
  flatNodes: FlatNode[],
  fromId: string,
  toId: string,
  options?: { excludeRoot?: boolean; indexById?: ReadonlyMap<string, number> }
): string[] {
  const fromIdx = options?.indexById?.get(fromId) ?? flatNodes.findIndex((n) => n.id === fromId);
  const toIdx = options?.indexById?.get(toId) ?? flatNodes.findIndex((n) => n.id === toId);
  if (fromIdx < 0 || toIdx < 0) return [toId];
  const start = Math.min(fromIdx, toIdx);
  const end = Math.max(fromIdx, toIdx);
  return flatNodes
    .slice(start, end + 1)
    .filter((n) => !(options?.excludeRoot && n.level === 0))
    .map((n) => n.id);
}

// 获取从根节点到目标节点的路径（含目标节点自身）
function getPathToNode(root: MindMapNode, targetId: string): MindMapNode[] {
  const ancestors = getAncestors(root, targetId);
  const target = findNodeById(root, targetId);
  return target ? [...ancestors, target] : ancestors;
}

export interface OutlineScrollToIndexOptions {
  align?: 'center' | 'nearest';
  behavior?: ScrollBehavior;
}

export interface OutlineViewHandle {
  getScrollTop: () => number;
  setScrollTop: (top: number) => void;
  scrollToIndex: (index: number, options?: OutlineScrollToIndexOptions) => number;
  scrollFocusedIntoView: () => void;
}

export interface OutlineViewProps {
  /** 切回大纲时恢复的 scrollTop；若目标焦点行不在该视口内则自动居中定位 */
  initialScrollTop?: number | null;
  keymap?: MindMapKeymap;
  descriptionPreview?: MindMapDescriptionPreview;
}

export const OutlineView = React.forwardRef<OutlineViewHandle, OutlineViewProps>(
  function OutlineView({ initialScrollTop, keymap = 'deep-student', descriptionPreview = 'full' }, ref) {
  const { t } = useTranslation('mindmap');
  const storeApi = useMindMapStoreApi();
  const caret = useMemo(() => createOutlineCaretController(storeApi), [storeApi]);
  const document = useMindMapStore(state => state.document);
  const hideCompleted = useMindMapStore(state => state.hideCompleted);
  const searchResults = useMindMapStore(state => state.searchResults);
  const searchQuery = useMindMapStore(state => state.searchQuery);
  const searchOptions = useMindMapStore(state => state.searchOptions);
  const currentSearchIndex = useMindMapStore(state => state.currentSearchIndex);
  const searchFilterMode = useMindMapStore(state => state.searchFilterMode);
  const moveNodes = useMindMapStore(state => state.moveNodes);
  const addNode = useMindMapStore(state => state.addNode);
  const setFocusedNodeId = useMindMapStore(state => state.setFocusedNodeId);
  const addNodeRef = useMindMapStore(state => state.addNodeRef);
  const selection = useMindMapStore(state => state.selection);
  const setSelection = useMindMapStore(state => state.setSelection);
  const focusedNodeId = useMindMapStore(state => state.focusedNodeId);
  const viewRootId = useMindMapStore(state => state.viewRootId);
  const setViewRootId = useMindMapStore(state => state.setViewRootId);
  const reciteMode = useMindMapStore(state => state.reciteMode);
  const agentEnteringIds = useMindMapStore(state => state.agentEnteringIds);
  const agentExitingIds = useMindMapStore(state => state.agentExitingIds);
  const agentUpdatedIds = useMindMapStore(state => state.agentUpdatedIds);
  const nodeLocateRequest = useMindMapStore(state => state.nodeLocateRequest);

  const isCoarsePointer = useSharedOutlineCoarsePointer();

  const [activeId, setActiveId] = useState<UniqueIdentifier | null>(null);
  const [dragGroupIds, setDragGroupIds] = useState<string[]>([]);
  const [overId, setOverId] = useState<UniqueIdentifier | null>(null);
  const [dropPosition, setDropPosition] = useState<DropPosition>('inside');
  const [projectedLevel, setProjectedLevel] = useState<number | null>(null);
  const [resourcePickerNodeId, setResourcePickerNodeId] = useState<string | null>(null);
  const [touchSelectMode, setTouchSelectMode] = useState(false);
  const touchSelectModeRef = useRef(touchSelectMode);
  touchSelectModeRef.current = touchSelectMode;

  const containerRef = useRef<HTMLDivElement>(null);
  const scrollViewportRef = useRef<HTMLDivElement | null>(null);
  const [viewportEl, setViewportEl] = useState<HTMLDivElement | null>(null);

  const hasExplicitScrollContinuity = initialScrollTop !== undefined;
  const resumeIntentRef = useRef<boolean | null>(null);
  if (resumeIntentRef.current === null) {
    resumeIntentRef.current = consumeOutlineResumeIntent(focusedNodeId);
  }

  const validInitialScrollTop =
    initialScrollTop != null && Number.isFinite(initialScrollTop) && initialScrollTop >= 0
      ? initialScrollTop
      : null;

  // 初始窗口直接使用历史保存的 scrollTop，杜绝首帧 scrollOffset = 0 冲掉历史记忆位置
  const [scrollWindowState, setScrollWindowState] = useState(() => ({
    top: validInitialScrollTop ?? 0,
    height: DEFAULT_FALLBACK_VIEWPORT_HEIGHT,
  }));
  const lastValidScrollTopRef = useRef<number>(validInitialScrollTop ?? 0);
  const restoredScrollRef = useRef(false);
  const pendingScrollTopRef = useRef<number | null>(validInitialScrollTop);
  /** OverlayScrollbars 在子组件 useEffect 初始化时可能重置 viewport.scrollTop=0，父级 useEffect 二次锚定 */
  const postOverlayScrollTopRef = useRef<number | null>(validInitialScrollTop);

  // 可变行高实测缓存 + 64 行分块前缀和索引 + 单一共享 ResizeObserver
  const measuredHeightsRef = useRef<Map<string, number>>(new Map());
  const heightIndexRef = useRef(createOutlineHeightIndex(measuredHeightsRef.current));
  const [heightVersion, setHeightVersion] = useState(0);
  const prevPreviewModeRef = useRef(descriptionPreview);
  const lastViewportWidthRef = useRef(0);
  const rowElementsRef = useRef<Map<string, HTMLElement>>(new Map());
  const resizeObserverRef = useRef<ResizeObserver | null>(null);
  const virtualEnabledRef = useRef(false);

  if (prevPreviewModeRef.current !== descriptionPreview) {
    prevPreviewModeRef.current = descriptionPreview;
    measuredHeightsRef.current.clear();
  }

  const sensors = useTouchFriendlyDndSensors();

  const displayRoot = useMemo(() => {
    if (!viewRootId) return document.root;
    return findNodeById(document.root, viewRootId) || document.root;
  }, [document.root, viewRootId]);

  const breadcrumbPath = useMemo(() => {
    if (!viewRootId) return [];
    return getPathToNode(document.root, viewRootId);
  }, [document.root, viewRootId]);

  const searchPathIds = useMemo(() => {
    return resolveSearchPathIds(displayRoot, {
      enabled: searchFilterMode,
      query: searchQuery,
      matchIds: searchResults,
    });
  }, [searchFilterMode, searchQuery, searchResults, displayRoot]);

  const allFlatNodes = useMemo(
    () =>
      flattenOutlineTree(displayRoot, {
        hideCompleted,
        pathIds: searchPathIds,
      }),
    [displayRoot, hideCompleted, searchPathIds]
  );
  const allFlatNodeById = useMemo(
    () => new Map(allFlatNodes.map((node) => [node.id, node])),
    [allFlatNodes],
  );
  const allFlatNodeIndexById = useMemo(
    () => new Map(allFlatNodes.map((node, index) => [node.id, index])),
    [allFlatNodes],
  );

  const excerptById = useMemo(
    () => getNodeExcerptMetaMap(document.root),
    [document.root],
  );

  // 焦点落在被隐藏的已完成节点时，上移到可见祖先
  useEffect(() => {
    if (!hideCompleted || searchPathIds !== null || !focusedNodeId) return;
    const next = resolveVisibleFocusId(document.root, focusedNodeId, true);
    if (next && next !== focusedNodeId) {
      setFocusedNodeId(next);
    }
  }, [hideCompleted, searchPathIds, focusedNodeId, document.root, setFocusedNodeId]);

  // 追踪新出现的节点（展开动画，超过 40 行自动熔断跳过逐行动画）
  const isInitialRender = useRef(true);
  const prevNodeIdsRef = useRef<Set<string>>(new Set());
  const enteringViewRootRef = useRef(viewRootId);
  const enteringNodeIds = useMemo<ReadonlySet<string>>(() => {
    const zoomChanged = enteringViewRootRef.current !== viewRootId;
    let entering: Set<string> | null = null;
    if (!isInitialRender.current && !zoomChanged) {
      const prev = prevNodeIdsRef.current;
      for (let i = 0; i < allFlatNodes.length; i += 1) {
        const id = allFlatNodes[i]!.id;
        if (!prev.has(id)) {
          if (!entering) entering = new Set<string>();
          entering.add(id);
          if (entering.size > MAX_ENTERING_ANIMATED_ROWS) {
            entering = null;
            break;
          }
        }
      }
    }
    if (agentEnteringIds.size > 0 && agentEnteringIds.size <= MAX_ENTERING_ANIMATED_ROWS) {
      if (!entering) entering = new Set<string>();
      agentEnteringIds.forEach((id) => entering!.add(id));
    }
    return entering ?? EMPTY_ENTERING_IDS;
  }, [allFlatNodes, agentEnteringIds, viewRootId]);

  useEffect(() => {
    isInitialRender.current = false;
    enteringViewRootRef.current = viewRootId;
    const prev = prevNodeIdsRef.current;
    if (prev.size === allFlatNodes.length) {
      let identical = true;
      for (let i = 0; i < allFlatNodes.length; i += 1) {
        if (!prev.has(allFlatNodes[i]!.id)) {
          identical = false;
          break;
        }
      }
      if (identical) return;
    }
    prevNodeIdsRef.current = new Set(allFlatNodes.map((fn) => fn.id));
  }, [allFlatNodes, viewRootId]);

  const dragHiddenIds = useMemo(() => {
    if (!activeId) return new Set<string>();
    const ids = new Set<string>();
    const collect = (n: MindMapNode) => {
      n.children?.forEach(child => { ids.add(child.id); collect(child); });
    };
    const group = dragGroupIds.length > 0 ? dragGroupIds : [String(activeId)];
    for (const gid of group) {
      const node = allFlatNodeById.get(gid)?.node;
      if (!node) continue;
      if (gid !== String(activeId)) ids.add(gid);
      collect(node);
    }
    return ids;
  }, [activeId, dragGroupIds, allFlatNodeById]);

  const flatNodes = useMemo(() => {
    if (dragHiddenIds.size === 0) return allFlatNodes;
    return allFlatNodes.filter(fn => !dragHiddenIds.has(fn.id));
  }, [allFlatNodes, dragHiddenIds]);

  const flatNodeById = useMemo(
    () => new Map(flatNodes.map((node) => [node.id, node])),
    [flatNodes],
  );
  const flatNodeIndexById = useMemo(
    () => new Map(flatNodes.map((node, index) => [node.id, index])),
    [flatNodes],
  );

  const allFlatNodesRef = useRef(allFlatNodes);
  allFlatNodesRef.current = allFlatNodes;
  const allFlatNodeByIdRef = useRef(allFlatNodeById);
  allFlatNodeByIdRef.current = allFlatNodeById;
  const allFlatNodeIndexByIdRef = useRef(allFlatNodeIndexById);
  allFlatNodeIndexByIdRef.current = allFlatNodeIndexById;
  const flatNodesRef = useRef(flatNodes);
  flatNodesRef.current = flatNodes;
  const flatNodeByIdRef = useRef(flatNodeById);
  flatNodeByIdRef.current = flatNodeById;
  const flatNodeIndexByIdRef = useRef(flatNodeIndexById);
  flatNodeIndexByIdRef.current = flatNodeIndexById;

  const virtualEnabled = shouldVirtualizeOutline(flatNodes.length);
  virtualEnabledRef.current = virtualEnabled;

  // 树结构或预览模式变化时同步重建 64 行分块前缀和索引
  const heightIndex = useMemo(() => {
    const idx = heightIndexRef.current;
    idx.syncNodes(flatNodes, { isCoarsePointer, descriptionPreview });
    return idx;
  }, [flatNodes, isCoarsePointer, descriptionPreview]);

  // 单一共享 ResizeObserver：读取 borderBoxSize 零强制回流更新实测行高，并做上方滚动锚点补偿
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    let rafId = 0;

    const observer = new ResizeObserver((entries) => {
      let hasChange = false;
      let anchorCompensation = 0;
      const vp = scrollViewportRef.current;
      const anchorIndex =
        virtualEnabledRef.current && vp && vp.scrollTop > 0
          ? heightIndexRef.current.findIndexAtOffset(vp.scrollTop)
          : -1;

      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i]!;
        const el = entry.target as HTMLElement;
        const nodeId = el.dataset.nodeId;
        if (!nodeId) continue;
        const borderSize = entry.borderBoxSize?.[0]?.blockSize;
        const measured =
          typeof borderSize === 'number' && borderSize > 0
            ? borderSize
            : entry.contentRect.height;
        if (measured <= 0) continue;

        const diff = heightIndexRef.current.updateMeasuredHeight(nodeId, measured);
        if (diff) {
          hasChange = true;
          if (anchorIndex > 0 && diff.index < anchorIndex) {
            anchorCompensation += diff.delta;
          }
        }
      }

      if (!hasChange || !virtualEnabledRef.current) return;

      if (anchorCompensation !== 0 && vp) {
        const compensated = Math.max(0, vp.scrollTop + anchorCompensation);
        vp.scrollTop = compensated;
        lastValidScrollTopRef.current = compensated;
      }

      if (!rafId) {
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          const liveVp = scrollViewportRef.current;
          if (liveVp) {
            const top = liveVp.scrollTop;
            const height =
              liveVp.clientHeight > 0 ? liveVp.clientHeight : DEFAULT_FALLBACK_VIEWPORT_HEIGHT;
            lastValidScrollTopRef.current = top;
            setScrollWindowState((prev) =>
              prev.top === top && prev.height === height ? prev : { top, height },
            );
          }
          setHeightVersion((v) => v + 1);
        });
      }
    });

    resizeObserverRef.current = observer;
    rowElementsRef.current.forEach((el) => observer.observe(el));

    return () => {
      observer.disconnect();
      resizeObserverRef.current = null;
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, []);

  const measureRowRef = useCallback((nodeId: string, el: HTMLElement | null) => {
    const map = rowElementsRef.current;
    const prev = map.get(nodeId);
    if (prev === el) return;
    if (prev) {
      resizeObserverRef.current?.unobserve(prev);
      map.delete(nodeId);
    }
    if (el) {
      map.set(nodeId, el);
      resizeObserverRef.current?.observe(el);
    }
  }, []);

  /**
   * 虚拟列表核心定位原语：先将 scrollWindowState 与真实视口同步就位，使目标窗口挂载。
   */
  const scrollToIndex = useCallback(
    (index: number, options?: OutlineScrollToIndexOptions): number => {
      const align = options?.align ?? 'center';
      const el = scrollViewportRef.current;
      const viewHeight =
        el && el.clientHeight > 0 ? el.clientHeight : DEFAULT_FALLBACK_VIEWPORT_HEIGHT;
      const currentTop = el ? el.scrollTop : lastValidScrollTopRef.current;
      const nextTop = heightIndexRef.current.getScrollTopForIndex(
        index,
        viewHeight,
        align,
        currentTop,
      );
      lastValidScrollTopRef.current = nextTop;
      postOverlayScrollTopRef.current = nextTop;
      if (el) {
        el.scrollTop = nextTop;
      }
      setScrollWindowState((prev) =>
        prev.top === nextTop && prev.height === viewHeight
          ? prev
          : { top: nextTop, height: viewHeight },
      );
      return nextTop;
    },
    [],
  );

  const isIndexVisibleInScrollRange = useCallback(
    (index: number, scrollTop: number, viewportHeight: number): boolean => {
      const count = heightIndexRef.current.getCount();
      if (index < 0 || index >= count) return false;
      const rowTop = heightIndexRef.current.getOffsetBefore(index);
      const rowBottom = rowTop + heightIndexRef.current.getRowHeight(index);
      const effectiveHeight =
        viewportHeight > 0 ? viewportHeight : DEFAULT_FALLBACK_VIEWPORT_HEIGHT;
      return rowBottom > scrollTop && rowTop < scrollTop + effectiveHeight;
    },
    [],
  );

  const scrollRowIntoViewById = useCallback(
    (
      id: string,
      options?: { behavior?: ScrollBehavior; onlyIfOutside?: boolean },
    ) => {
      const root = containerRef.current;
      if (!root || !id) return;
      const behavior = options?.behavior ?? 'auto';
      const onlyIfOutside = options?.onlyIfOutside ?? false;
      const el = scrollViewportRef.current;
      const viewHeight =
        el && el.clientHeight > 0 ? el.clientHeight : DEFAULT_FALLBACK_VIEWPORT_HEIGHT;
      const currentTop = el ? el.scrollTop : lastValidScrollTopRef.current;

      const index = flatNodeIndexByIdRef.current?.get(id);
      if (
        onlyIfOutside &&
        index !== undefined &&
        isIndexVisibleInScrollRange(index, currentTop, viewHeight)
      ) {
        return;
      }

      const escaped =
        typeof globalThis.CSS?.escape === 'function'
          ? globalThis.CSS.escape(id)
          : id.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const existingRow = root.querySelector<HTMLElement>(`[data-node-id="${escaped}"]`);
      if (existingRow && !virtualEnabledRef.current) {
        existingRow.scrollIntoView?.({ block: 'center', behavior });
        return;
      }

      if (index !== undefined) {
        scrollToIndex(index, { align: 'center', behavior });
      } else if (existingRow) {
        existingRow.scrollIntoView?.({ block: 'center', behavior });
        return;
      }

      // 第二阶段：目标窗口挂载后精确居中校准
      requestAnimationFrame(() => {
        const mountedRow = containerRef.current?.querySelector<HTMLElement>(
          `[data-node-id="${escaped}"]`,
        );
        if (mountedRow && el && el.clientHeight > 0) {
          mountedRow.scrollIntoView?.({ block: 'center', behavior: 'auto' });
          lastValidScrollTopRef.current = el.scrollTop;
        }
      });
    },
    [isIndexVisibleInScrollRange, scrollToIndex],
  );

  const scrollFocusedRowIntoView = useCallback(() => {
    const id = storeApi.getState().focusedNodeId;
    if (!id) return;
    // 确保折叠祖先已展开，随后在保持已可见视口的前提下居中视口外目标行
    const resolvedId =
      ensureOutlineFocusTargetVisible(storeApi, id, {
        expandCollapsedAncestors: !storeApi.getState().reciteMode,
      }) ?? id;
    scrollRowIntoViewById(resolvedId, {
      behavior: 'auto',
      onlyIfOutside: restoredScrollRef.current && lastValidScrollTopRef.current > 0,
    });
  }, [scrollRowIntoViewById, storeApi]);

  const restoreScrollIfNeeded = useCallback(
    (el: HTMLDivElement | null) => {
      if (!el || restoredScrollRef.current) return;
      restoredScrollRef.current = true;
      const savedTop = pendingScrollTopRef.current;
      pendingScrollTopRef.current = null;
      const viewHeight =
        el.clientHeight > 0 ? el.clientHeight : DEFAULT_FALLBACK_VIEWPORT_HEIGHT;

      if (savedTop != null) {
        el.scrollTop = savedTop;
        lastValidScrollTopRef.current = savedTop;
        setScrollWindowState((prev) =>
          prev.top === savedTop && prev.height === viewHeight
            ? prev
            : { top: savedTop, height: viewHeight },
        );
      }

      const id = storeApi.getState().focusedNodeId;
      if (!id) return;

      const resolvedId =
        ensureOutlineFocusTargetVisible(storeApi, id, {
          expandCollapsedAncestors: !storeApi.getState().reciteMode,
        }) ?? id;
      const index = flatNodeIndexByIdRef.current?.get(resolvedId);
      if (
        index !== undefined &&
        (hasExplicitScrollContinuity || resumeIntentRef.current === true || el.clientHeight > 0)
      ) {
        const baseTop = savedTop ?? el.scrollTop;
        if (!isIndexVisibleInScrollRange(index, baseTop, viewHeight)) {
          scrollToIndex(index, { align: 'center' });
        }
      }
    },
    [hasExplicitScrollContinuity, isIndexVisibleInScrollRange, scrollToIndex, storeApi],
  );

  const setScrollViewport = useCallback(
    (el: HTMLDivElement | null) => {
      scrollViewportRef.current = el;
      setViewportEl(el);
      if (el) {
        lastViewportWidthRef.current = el.clientWidth;
      }
      restoreScrollIfNeeded(el);
    },
    [restoreScrollIfNeeded],
  );

  React.useImperativeHandle(ref, () => ({
    getScrollTop: () => {
      const el = scrollViewportRef.current;
      return el ? el.scrollTop : lastValidScrollTopRef.current;
    },
    setScrollTop: (top: number) => {
      const safeTop = Math.max(0, top);
      lastValidScrollTopRef.current = safeTop;
      postOverlayScrollTopRef.current = safeTop;
      const el = scrollViewportRef.current;
      const viewHeight =
        el && el.clientHeight > 0 ? el.clientHeight : DEFAULT_FALLBACK_VIEWPORT_HEIGHT;
      if (el) {
        el.scrollTop = safeTop;
      }
      setScrollWindowState((prev) =>
        prev.top === safeTop && prev.height === viewHeight
          ? prev
          : { top: safeTop, height: viewHeight },
      );
    },
    scrollToIndex,
    scrollFocusedIntoView: scrollFocusedRowIntoView,
  }), [scrollFocusedRowIntoView, scrollToIndex]);

  // 布局阶段同步恢复历史 scrollTop，彻底阻断被动 scroll 事件用 0 覆盖历史位置
  useLayoutEffect(() => {
    restoreScrollIfNeeded(scrollViewportRef.current);
  }, [restoreScrollIfNeeded]);

  /**
   * 双模切换与焦点连续性零竞态收敛：
   * - 初次挂载或外部改变 focusedNodeId 时，若目标节点被折叠祖先遮挡，自动无痕展开祖先链；
   * - 展开后在布局阶段先通过 scrollToIndex(..., { align: 'center' }) 将虚拟窗口稳定就位，再聚焦目标行；
   * - 若用户在大纲内主动折叠父分支（focusedNodeId 未变但节点从可见列表消失），则不反向展开，而是上移焦点至最近可见祖先。
   */
  const prevContinuityFocusRef = useRef<string | null | undefined>(undefined);
  const pendingCenterAfterExpandRef = useRef<string | null>(null);

  useLayoutEffect(() => {
    const prevFocus = prevContinuityFocusRef.current;
    const isMountOrExternalFocusChange = prevFocus !== focusedNodeId;
    prevContinuityFocusRef.current = focusedNodeId;

    if (!focusedNodeId || searchPathIds !== null) {
      pendingCenterAfterExpandRef.current = null;
      return;
    }

    const visibleIndex = flatNodeIndexById.get(focusedNodeId);
    if (visibleIndex === undefined) {
      if (isMountOrExternalFocusChange) {
        pendingCenterAfterExpandRef.current = focusedNodeId;
        ensureOutlineFocusTargetVisible(storeApi, focusedNodeId, {
          expandCollapsedAncestors: !reciteMode,
        });
      } else {
        // 用户在当前焦点子树主动触发了折叠（如点击折叠三角或 Alt+1..5）：焦点安全上移至可见祖先
        ensureOutlineFocusTargetVisible(storeApi, focusedNodeId, {
          expandCollapsedAncestors: false,
        });
      }
      return;
    }

    const el = scrollViewportRef.current;
    const shouldCenterNow =
      pendingCenterAfterExpandRef.current === focusedNodeId ||
      (prevFocus === undefined &&
        (hasExplicitScrollContinuity ||
          resumeIntentRef.current === true ||
          (el?.clientHeight ?? 0) > 0) &&
        !isIndexVisibleInScrollRange(
          visibleIndex,
          lastValidScrollTopRef.current,
          el?.clientHeight ?? DEFAULT_FALLBACK_VIEWPORT_HEIGHT,
        ));

    if (shouldCenterNow) {
      pendingCenterAfterExpandRef.current = null;
      scrollToIndex(visibleIndex, { align: 'center' });
    }
  }, [
    focusedNodeId,
    flatNodeIndexById,
    hasExplicitScrollContinuity,
    isIndexVisibleInScrollRange,
    reciteMode,
    scrollToIndex,
    searchPathIds,
    storeApi,
  ]);

  // 移动端虚拟键盘弹起适配
  useEffect(() => {
    if (!window.matchMedia?.('(pointer: coarse)').matches) return;
    const vv = window.visualViewport;
    if (!vv) return;
    const handleResize = () => {
      const active = globalThis.document.activeElement as HTMLElement | null;
      if (
        active &&
        (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT') &&
        containerRef.current?.contains(active)
      ) {
        active.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
      }
    };
    vv.addEventListener('resize', handleResize);
    return () => vv.removeEventListener('resize', handleResize);
  }, []);

  useEffect(() => {
    if (!virtualEnabled || !viewportEl) return;
    let raf = 0;

    // 子组件 ScrollArea 的 useEffect(initializeOverlay) 先于父组件 useEffect 执行，
    // 初始化期间可能把 viewport.scrollTop 归零；此处在初始化之后立即回写目标偏移。
    if (postOverlayScrollTopRef.current !== null) {
      const targetTop = postOverlayScrollTopRef.current;
      postOverlayScrollTopRef.current = null;
      if (targetTop > 0 && viewportEl.scrollTop !== targetTop) {
        viewportEl.scrollTop = targetTop;
      }
      lastValidScrollTopRef.current = targetTop;
      const initHeight =
        viewportEl.clientHeight > 0 ? viewportEl.clientHeight : DEFAULT_FALLBACK_VIEWPORT_HEIGHT;
      setScrollWindowState((prev) =>
        prev.top === targetTop && prev.height === initHeight
          ? prev
          : { top: targetTop, height: initHeight },
      );
    }

    const syncScrollState = () => {
      raf = 0;
      const width = viewportEl.clientWidth;
      if (
        width > 0 &&
        lastViewportWidthRef.current > 0 &&
        Math.abs(width - lastViewportWidthRef.current) > 2
      ) {
        lastViewportWidthRef.current = width;
        measuredHeightsRef.current.clear();
        heightIndexRef.current.syncNodes(flatNodesRef.current, {
          isCoarsePointer,
          descriptionPreview,
        });
        setHeightVersion((v) => v + 1);
      } else if (width > 0) {
        lastViewportWidthRef.current = width;
      }
      const top = viewportEl.scrollTop;
      const height =
        viewportEl.clientHeight > 0 ? viewportEl.clientHeight : DEFAULT_FALLBACK_VIEWPORT_HEIGHT;
      lastValidScrollTopRef.current = top;
      setScrollWindowState((prev) =>
        prev.top === top && prev.height === height ? prev : { top, height },
      );
    };
    const onScroll = () => {
      postOverlayScrollTopRef.current = null;
      if (!raf) raf = requestAnimationFrame(syncScrollState);
    };
    viewportEl.addEventListener('scroll', onScroll, { passive: true });
    const resizeObserver =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(onScroll) : null;
    resizeObserver?.observe(viewportEl);
    return () => {
      viewportEl.removeEventListener('scroll', onScroll);
      resizeObserver?.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [virtualEnabled, viewportEl, isCoarsePointer, descriptionPreview]);

  const pinnedIndices = useMemo(() => {
    if (!virtualEnabled) return null;
    const pins: number[] = [];
    if (focusedNodeId != null) {
      const fIdx = flatNodeIndexById.get(focusedNodeId);
      if (fIdx !== undefined) pins.push(fIdx);
    }
    if (activeId != null) {
      const aIdx = flatNodeIndexById.get(String(activeId));
      if (aIdx !== undefined && !pins.includes(aIdx)) pins.push(aIdx);
    }
    return pins;
  }, [virtualEnabled, focusedNodeId, activeId, flatNodeIndexById]);

  const outlineWindow = useMemo(() => {
    if (!virtualEnabled) return null;
    void heightVersion;
    return computeOutlineWindow({
      totalCount: flatNodes.length,
      scrollTop: scrollWindowState.top,
      viewportHeight: scrollWindowState.height,
      pinnedIndices,
      heightLookup: heightIndex,
    });
  }, [virtualEnabled, flatNodes.length, scrollWindowState, pinnedIndices, heightIndex, heightVersion]);

  const dndWindowKey = outlineWindow
    ? `${outlineWindow.startIndex}:${outlineWindow.endIndex}:${flatNodes.length}`
    : `all:${flatNodes.length}`;

  const rowEnv = useMemo<OutlineRowEnv>(
    () => ({
      reciteMode,
      isCoarsePointer,
      searchOptions: searchOptions ?? {},
      excerptById,
      caret,
      measureRowRef,
    }),
    [reciteMode, isCoarsePointer, searchOptions, excerptById, caret, measureRowRef],
  );

  const outlineKeyboardActive = useMindMapIsActive();

  // 大纲视图级大师快捷键兜底（非输入框聚焦态下同样响应 Alt+0..5 层级折叠与 Alt+Shift+↑/↓ 兄弟调序，严守 IME 护栏）
  useEffect(() => {
    if (!outlineKeyboardActive || reciteMode) return;
    const handleGlobalOutlineShortcuts = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (isOutlineCompositionActive(e)) return;
      if (
        globalThis.document.querySelector(
          '[data-wb-apps-open="true"], [role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]',
        )
      ) {
        return;
      }
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        // 活跃大纲行 <textarea> 已在行级 handleKeyDown 内处理并 stopPropagation；其余外部输入框不劫持
        return;
      }

      const altLevel = parseOutlineAltCollapseLevel(e);
      if (altLevel !== null) {
        e.preventDefault();
        e.stopPropagation();
        const state = storeApi.getState() as MindMapStoreState & {
          collapseToLevel?: (lvl: number) => void;
        };
        if (altLevel === 0) {
          state.expandAll();
        } else if (typeof state.collapseToLevel === 'function') {
          state.collapseToLevel(altLevel);
        } else {
          state.collapseToDepth(altLevel);
        }
        const liveFocus = storeApi.getState().focusedNodeId;
        if (liveFocus) {
          ensureOutlineFocusTargetVisible(storeApi, liveFocus, {
            expandCollapsedAncestors: false,
          });
        }
        return;
      }

      if (
        !e.metaKey &&
        !e.ctrlKey &&
        e.altKey &&
        e.shiftKey &&
        (e.key === 'ArrowUp' || e.key === 'ArrowDown')
      ) {
        const focusedId = storeApi.getState().focusedNodeId;
        if (!focusedId) return;
        e.preventDefault();
        e.stopPropagation();
        const moved = storeApi
          .getState()
          .moveNodeBySiblingOffset(focusedId, e.key === 'ArrowUp' ? -1 : 1);
        if (moved) {
          storeApi.getState().setFocusedNodeId(focusedId);
        }
      }
    };
    globalThis.document.addEventListener('keydown', handleGlobalOutlineShortcuts);
    return () => globalThis.document.removeEventListener('keydown', handleGlobalOutlineShortcuts);
  }, [outlineKeyboardActive, reciteMode, storeApi]);

  // 无焦点节点时的键盘入口：↓/Enter 聚焦首行、↑ 聚焦末行
  useEffect(() => {
    if (!outlineKeyboardActive || reciteMode) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (isOutlineCompositionActive(e)) return;
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (
        globalThis.document.querySelector(
          '[data-wb-apps-open="true"], [role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]',
        )
      ) {
        return;
      }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Enter') return;
      if (storeApi.getState().focusedNodeId) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return;
      }
      const list = flatNodesRef.current;
      if (list.length === 0) return;
      e.preventDefault();
      const entry = e.key === 'ArrowUp' ? list[list.length - 1] : list[0];
      setFocusedNodeId(entry.id);
    };
    globalThis.document.addEventListener('keydown', handleKeyDown);
    return () => globalThis.document.removeEventListener('keydown', handleKeyDown);
  }, [outlineKeyboardActive, reciteMode, setFocusedNodeId, storeApi]);

  // 有焦点但输入框未挂载/未聚焦时：Enter = 同级，Tab/Shift+Tab = 缩进/反缩进
  useEffect(() => {
    if (!outlineKeyboardActive || reciteMode) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (isOutlineCompositionActive(e)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (
        globalThis.document.querySelector(
          '[data-wb-apps-open="true"], [role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]',
        )
      ) {
        return;
      }
      const key = e.key;
      if (key !== 'Enter' && key !== 'Tab') return;
      const state = storeApi.getState();
      const focusedId = state.focusedNodeId;
      if (!focusedId) return;
      if (state.selection.length > 1) return;

      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return;
      }

      const root = state.document.root;
      if (key === 'Tab') {
        e.preventDefault();
        e.stopPropagation();
        if (e.shiftKey) {
          if (canOutdentOutlineNode(root, focusedId, state.viewRootId)) {
            state.outdentNode(focusedId);
          }
        } else {
          state.indentNode(focusedId);
        }
        return;
      }

      if (e.shiftKey) return;
      e.preventDefault();
      e.stopPropagation();
      if (focusedId === root.id || focusedId === state.viewRootId) {
        const newId = state.addNode(focusedId, 0);
        if (newId) state.setFocusedNodeId(newId);
        return;
      }
      const parent = findParentNode(root, focusedId);
      if (!parent) return;
      const idx = parent.children.findIndex((c) => c.id === focusedId);
      const newId = state.addNode(parent.id, idx + 1);
      if (newId) state.setFocusedNodeId(newId);
    };
    globalThis.document.addEventListener('keydown', onKeyDown);
    return () => globalThis.document.removeEventListener('keydown', onKeyDown);
  }, [outlineKeyboardActive, reciteMode, storeApi]);

  const selectionSet = useMemo(() => new Set(selection), [selection]);
  const searchResultSet = useMemo(() => new Set(searchResults), [searchResults]);
  const currentSearchResultId =
    currentSearchIndex >= 0 ? (searchResults[currentSearchIndex] ?? null) : null;
  const isMultiSelectActive = selection.length > 1;
  const isBatchSelectActive =
    isMultiSelectActive || (touchSelectMode && selection.length > 0);
  const rowsBlockEdit = isMultiSelectActive || touchSelectMode;

  useEffect(() => {
    if (touchSelectMode && (selection.length === 0 || reciteMode)) {
      setTouchSelectMode(false);
    }
  }, [touchSelectMode, selection.length, reciteMode]);

  useEffect(() => {
    if (
      !outlineKeyboardActive ||
      reciteMode ||
      (!focusedNodeId && selection.length === 0 && !touchSelectMode)
    ) {
      return;
    }
    return registerBackHandler(() => {
      setTouchSelectMode(false);
      setFocusedNodeId(null);
      setSelection([]);
      return true;
    }, BACK_PRIORITY.overlay);
  }, [
    focusedNodeId,
    outlineKeyboardActive,
    reciteMode,
    selection.length,
    touchSelectMode,
    setFocusedNodeId,
    setSelection,
  ]);

  // 搜索命中定位：二阶段精确居中滚动
  useEffect(() => {
    if (!currentSearchResultId) return;
    const raf = requestAnimationFrame(() => {
      const prefersReduced =
        !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      scrollRowIntoViewById(currentSearchResultId, {
        behavior: prefersReduced ? 'auto' : 'smooth',
      });
    });
    return () => cancelAnimationFrame(raf);
  }, [currentSearchResultId, scrollRowIntoViewById]);

  // 引用回链定位
  const handledLocateNonceRef = useRef(0);
  useEffect(() => {
    const request = nodeLocateRequest;
    if (!request || request.nonce === handledLocateNonceRef.current) return;
    handledLocateNonceRef.current = request.nonce;
    if (Date.now() - request.requestedAt > NODE_LOCATE_REQUEST_TTL_MS) return;
    const timer = setTimeout(() => {
      const id = storeApi.getState().focusedNodeId;
      if (id) {
        const resolved =
          ensureOutlineFocusTargetVisible(storeApi, id, { expandCollapsedAncestors: true }) ?? id;
        scrollRowIntoViewById(resolved, { behavior: 'auto' });
      }
    }, 60);
    return () => clearTimeout(timer);
  }, [nodeLocateRequest, scrollRowIntoViewById, storeApi]);

  // 背诵复习导航
  useEffect(() => {
    if (!reciteMode || !focusedNodeId) return;
    const raf = requestAnimationFrame(() =>
      scrollRowIntoViewById(focusedNodeId, { behavior: 'auto' }),
    );
    return () => cancelAnimationFrame(raf);
  }, [reciteMode, focusedNodeId, scrollRowIntoViewById]);

  // 专注模式 Esc 逐级返回
  useEffect(() => {
    if (!outlineKeyboardActive || reciteMode) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isOutlineCompositionActive(e)) return;
      if (e.key !== 'Escape' || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (e.defaultPrevented) return;
      if (
        globalThis.document.querySelector(
          '[data-wb-apps-open="true"], [role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]',
        )
      ) {
        return;
      }
      const state = storeApi.getState();
      if (!state.viewRootId) return;
      if (state.focusedNodeId || state.selection.length > 0) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      const parent = getAncestors(state.document.root, state.viewRootId).at(-1);
      state.setViewRootId(
        parent && parent.id !== state.document.root.id ? parent.id : null,
      );
    };
    globalThis.document.addEventListener('keydown', handleKeyDown);
    return () => globalThis.document.removeEventListener('keydown', handleKeyDown);
  }, [outlineKeyboardActive, reciteMode, storeApi]);

  const handleRowSelect = useCallback((nodeId: string, e: React.MouseEvent) => {
    const state = storeApi.getState();
    const flat = allFlatNodesRef.current;
    const isRootRow = allFlatNodeByIdRef.current.get(nodeId)?.level === 0;

    if (e.shiftKey) {
      const anchor = state.selectionAnchorId || state.focusedNodeId || nodeId;
      const rangeIds = getVisibleRangeIds(flat, anchor, nodeId, {
        excludeRoot: true,
        indexById: allFlatNodeIndexByIdRef.current,
      });
      state.setSelection(rangeIds.length > 0 ? rangeIds : (isRootRow ? [] : [nodeId]));
      state.setFocusedNodeId(nodeId);
      return;
    }

    if (e.metaKey || e.ctrlKey) {
      if (isRootRow) {
        state.setFocusedNodeId(nodeId);
        return;
      }
      const scopeRootId = state.viewRootId ?? state.document.root.id;
      state.setSelection(toggleOutlineSelection(state.selection, nodeId, scopeRootId));
      state.setSelectionAnchorId(nodeId);
      state.setFocusedNodeId(nodeId);
      return;
    }

    if (touchSelectModeRef.current) {
      if (isRootRow) return;
      const scopeRootId = state.viewRootId ?? state.document.root.id;
      state.setSelection(toggleOutlineSelection(state.selection, nodeId, scopeRootId));
      state.setSelectionAnchorId(nodeId);
      return;
    }

    state.setSelection(isRootRow ? [] : [nodeId]);
    state.setSelectionAnchorId(nodeId);
    state.setFocusedNodeId(nodeId);
  }, [storeApi]);

  const getTopLevelSelectedIds = useCallback(() => {
    const state = storeApi.getState();
    return collectTopLevelNodeIds(state.document.root, state.selection, {
      excludeRoot: true,
    });
  }, [storeApi]);

  const handleBatchDelete = useCallback(() => {
    const ids = getTopLevelSelectedIds();
    if (ids.length === 0) return;
    const state = storeApi.getState();
    state.deleteNodes(ids);
    state.setSelection([]);
  }, [getTopLevelSelectedIds, storeApi]);

  const handleBatchIndent = useCallback(() => {
    storeApi.getState().indentNodes(getTopLevelSelectedIds());
  }, [getTopLevelSelectedIds, storeApi]);

  const handleBatchOutdent = useCallback(() => {
    const state = storeApi.getState();
    const ids = filterOutdentableNodeIds(
      state.document.root,
      getTopLevelSelectedIds(),
      state.viewRootId,
    );
    if (ids.length > 0) {
      state.outdentNodes(ids);
    }
  }, [getTopLevelSelectedIds, storeApi]);

  const handleBatchComplete = useCallback(() => {
    const state = storeApi.getState();
    state.toggleCompleted(state.selection);
  }, [storeApi]);

  const handleBatchCollapse = useCallback(() => {
    const state = storeApi.getState();
    const branchIds = getTopLevelSelectedIds().filter((id) => {
      if (id === state.viewRootId) return false;
      const n = findNodeById(state.document.root, id);
      return !!n && (n.children?.length ?? 0) > 0;
    });
    if (branchIds.length === 0) return;
    const uncollapsedIds = branchIds.filter((id) => {
      const n = findNodeById(state.document.root, id);
      return !!n && !n.collapsed;
    });
    if (uncollapsedIds.length > 0) {
      state.updateNodesBatch(uncollapsedIds, { collapsed: true });
    } else {
      state.updateNodesBatch(branchIds, { collapsed: false });
    }
  }, [getTopLevelSelectedIds, storeApi]);

  const handleBatchCopy = useCallback(() => {
    const state = storeApi.getState();
    const ids = collectTopLevelNodeIds(state.document.root, state.selection, {
      excludeRoot: true,
    });
    if (ids.length === 0) return;
    state.copyNodes(ids);
    const nodes = ids
      .map((id) => findNodeById(state.document.root, id))
      .filter((n): n is MindMapNode => !!n);
    if (nodes.length > 0) void writeMindMapClipboard(nodes);
  }, [storeApi]);

  const handleClearSelection = useCallback(() => {
    setTouchSelectMode(false);
    setSelection([]);
  }, [setSelection]);

  const handleEnterSelectMode = useCallback((nodeId: string) => {
    const state = storeApi.getState();
    if (nodeId === state.document.root.id || nodeId === state.viewRootId) return;
    setTouchSelectMode(true);
    state.setFocusedNodeId(null);
    state.setSelection([nodeId]);
    state.setSelectionAnchorId(nodeId);
  }, [storeApi]);

  // 多选时 document 级快捷键
  useEffect(() => {
    if (!isBatchSelectActive) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (isOutlineCompositionActive(e)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (
        globalThis.document.querySelector(
          '[data-wb-apps-open="true"], [role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]',
        )
      ) {
        return;
      }
      const target = e.target as HTMLElement;
      const inEditable =
        target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.isContentEditable;
      const isOutlineInput = target.dataset?.mmOutlineInput === 'true';
      if (inEditable && !isOutlineInput) return;
      const root = containerRef.current;
      if (root && inEditable && isOutlineInput && !root.contains(target)) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setTouchSelectMode(false);
        setSelection([]);
        return;
      }
      if (e.key === 'Tab' && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        handleBatchIndent();
        return;
      }
      if (e.key === 'Tab' && e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        handleBatchOutdent();
        return;
      }
      if (e.key === 'Backspace' || e.key === 'Delete') {
        e.preventDefault();
        e.stopPropagation();
        handleBatchDelete();
      }
    };

    globalThis.document.addEventListener('keydown', onKeyDown, true);
    return () => globalThis.document.removeEventListener('keydown', onKeyDown, true);
  }, [isBatchSelectActive, handleBatchIndent, handleBatchOutdent, handleBatchDelete, setSelection]);

  const handleNavigate = useCallback((
    nodeId: string,
    direction: OutlineNavigateDirection,
    caretHint?: number,
  ) => {
    const list = flatNodesRef.current;
    const index = flatNodeIndexByIdRef.current.get(nodeId) ?? -1;
    if (index < 0) return;
    const focus = storeApi.getState().setFocusedNodeId;

    if (direction === 'up' || direction === 'down') {
      const targetIndex = direction === 'up' ? index - 1 : index + 1;
      const target = list[targetIndex];
      if (!target) return;
      const visual = caret.getOutlineGoalVisual();
      const offset = resolveGoalEntryOffset(
        target.node.text || '',
        direction === 'up' ? 'last-line' : 'first-line',
        {
          column: caretHint ?? null,
          px: visual?.px ?? null,
          font: visual?.font ?? null,
        },
      );
      caret.requestOutlineCaret(target.id, offset);
      scrollToIndex(targetIndex, { align: 'nearest' });
      focus(target.id);
      return;
    }
    if (direction === 'prevEnd') {
      const prevIndex = index - 1;
      const prev = list[prevIndex];
      if (!prev) return;
      caret.requestOutlineCaret(prev.id, (prev.node.text || '').length);
      scrollToIndex(prevIndex, { align: 'nearest' });
      focus(prev.id);
      return;
    }
    const nextIndex = index + 1;
    const next = list[nextIndex];
    if (!next) return;
    caret.requestOutlineCaret(next.id, 0);
    scrollToIndex(nextIndex, { align: 'nearest' });
    focus(next.id);
  }, [storeApi, caret, scrollToIndex]);

  const handleZoomIn = useCallback((nodeId: string) => {
    storeApi.getState().setViewRootId(nodeId);
  }, [storeApi]);

  const handleZoomOut = useCallback(() => {
    const state = storeApi.getState();
    if (!state.viewRootId) return;
    const parent = getAncestors(state.document.root, state.viewRootId).at(-1);
    state.setViewRootId(
      parent && parent.id !== state.document.root.id ? parent.id : null,
    );
  }, [storeApi]);

  const handleOpenResourcePicker = useCallback((nodeId: string) => {
    setResourcePickerNodeId(nodeId);
  }, []);

  const handleGhostRowClick = useCallback(() => {
    const state = storeApi.getState();
    const root = state.viewRootId
      ? findNodeById(state.document.root, state.viewRootId) || state.document.root
      : state.document.root;
    const newId = state.addNode(root.id, root.children.length);
    if (newId) state.setFocusedNodeId(newId);
  }, [storeApi]);

  const focusGuide = useMemo(() => {
    if (!focusedNodeId) return null;
    const entry = allFlatNodeById.get(focusedNodeId);
    if (!entry || entry.node.collapsed) return null;
    if ((entry.node.children?.length ?? 0) === 0) return null;
    const ids = new Set<string>();
    const walk = (n: MindMapNode) => {
      n.children?.forEach((child) => {
        ids.add(child.id);
        walk(child);
      });
    };
    walk(entry.node);
    return { ids, guideIndex: entry.level };
  }, [focusedNodeId, allFlatNodeById]);

  const contentRef = useRef<HTMLDivElement | null>(null);
  const prevViewRootIdRef = useRef<string | null | undefined>(viewRootId);
  useEffect(() => {
    if (prevViewRootIdRef.current === viewRootId) return;
    prevViewRootIdRef.current = viewRootId;
    const el = contentRef.current;
    if (!el || typeof el.animate !== 'function') return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const durRaw = getComputedStyle(el).getPropertyValue('--mm-dur-enter').trim();
    const duration = durRaw.endsWith('ms')
      ? Number.parseFloat(durRaw)
      : durRaw.endsWith('s')
        ? Number.parseFloat(durRaw) * 1000
        : 150;
    el.animate(
      [
        { opacity: 0.35, transform: 'translateY(6px)' },
        { opacity: 1, transform: 'none' },
      ],
      { duration: Number.isFinite(duration) ? duration : 150, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' },
    );
  }, [viewRootId]);

  const activeNode = useMemo(() => {
    if (!activeId) return null;
    return allFlatNodeById.get(String(activeId))?.node ?? null;
  }, [activeId, allFlatNodeById]);

  const activeIdRef = useRef<UniqueIdentifier | null>(null);
  activeIdRef.current = activeId;
  const overIdRef = useRef<UniqueIdentifier | null>(null);
  overIdRef.current = overId;
  const dropPositionRef = useRef<DropPosition>('inside');
  dropPositionRef.current = dropPosition;
  const offsetLeftRef = useRef(0);

  const calculateDropPosition = useCallback((event: DragOverEvent): DropPosition => {
    if (!event.over) return 'inside';

    const overRect = event.over.rect;
    const overTop = overRect?.top ?? 0;
    const overHeight = overRect?.height ?? 0;

    const activeRect = event.active.rect.current;
    const translated = activeRect?.translated;
    const pointerY = translated?.top ?? 0;
    const pointerMiddleY = pointerY + ((translated?.height ?? 0) / 2);

    const relativeY = pointerMiddleY - overTop;

    if (relativeY < overHeight * 0.5) return 'before';
    return 'after';
  }, []);

  const computeProjectedLevel = useCallback(
    (
      srcId: UniqueIdentifier | null,
      tgtId: UniqueIdentifier | null,
      pos: DropPosition,
      offsetX: number,
    ): number | null => {
      if (srcId == null || tgtId == null) return null;
      const activeEntry = flatNodeByIdRef.current.get(String(srcId));
      const overEntry = flatNodeByIdRef.current.get(String(tgtId));
      if (!activeEntry || !overEntry) return null;

      const dragDepth = Math.round(offsetX / LEVEL_INDENT);
      const projectedDepth = activeEntry.level + dragDepth;

      let anchorNode: FlatNode | null = null;
      if (pos === 'after') {
        anchorNode = overEntry;
      } else {
        const overIndex = flatNodeIndexByIdRef.current.get(overEntry.id) ?? -1;
        if (overIndex > 0) {
          anchorNode = flatNodesRef.current[overIndex - 1] ?? null;
        }
      }

      if (!anchorNode) return 0;

      const maxLevel = anchorNode.level + 1;
      const minLevel = 0;
      return Math.max(minLevel, Math.min(maxLevel, projectedDepth));
    },
    [],
  );

  const handleDragStart = useCallback((event: DragStartEvent) => {
    const id = String(event.active.id);
    activeIdRef.current = event.active.id;
    offsetLeftRef.current = 0;
    setActiveId(event.active.id);
    setProjectedLevel(null);
    const state = storeApi.getState();
    if (state.selection.includes(id) && state.selection.length > 1) {
      const top = collectTopLevelNodeIds(state.document.root, state.selection, {
        excludeRoot: true,
      });
      top.sort(
        (a, b) =>
          (allFlatNodeIndexByIdRef.current.get(a) ?? 0) -
          (allFlatNodeIndexByIdRef.current.get(b) ?? 0),
      );
      setDragGroupIds(top);
    } else {
      setDragGroupIds([id]);
    }
  }, [storeApi]);

  const handleDragMove = useCallback((event: DragMoveEvent) => {
    offsetLeftRef.current = event.delta.x;
    const nextProjected = computeProjectedLevel(
      activeIdRef.current,
      overIdRef.current,
      dropPositionRef.current,
      event.delta.x,
    );
    setProjectedLevel((prev) => (prev === nextProjected ? prev : nextProjected));
  }, [computeProjectedLevel]);

  const dragExpandRef = useRef<{ nodeId: string; timer: number } | null>(null);
  const clearDragExpandTimer = useCallback(() => {
    if (dragExpandRef.current) {
      window.clearTimeout(dragExpandRef.current.timer);
      dragExpandRef.current = null;
    }
  }, []);

  const handleDragOver = useCallback((event: DragOverEvent) => {
    const { over } = event;
    const nextOverId = over?.id ?? null;
    const nextPos = over ? calculateDropPosition(event) : dropPositionRef.current;

    overIdRef.current = nextOverId;
    dropPositionRef.current = nextPos;

    setOverId((prev) => (prev === nextOverId ? prev : nextOverId));
    if (over) {
      setDropPosition((prev) => (prev === nextPos ? prev : nextPos));
    }
    const nextProjected = computeProjectedLevel(
      event.active.id,
      nextOverId,
      nextPos,
      offsetLeftRef.current,
    );
    setProjectedLevel((prev) => (prev === nextProjected ? prev : nextProjected));

    const overNodeId = over ? String(over.id) : null;
    if (dragExpandRef.current?.nodeId === overNodeId) return;
    clearDragExpandTimer();
    if (!overNodeId || overNodeId === String(event.active.id)) return;
    const overNode = allFlatNodeByIdRef.current.get(overNodeId)?.node;
    if (!overNode?.collapsed || (overNode.children?.length ?? 0) === 0) return;
    dragExpandRef.current = {
      nodeId: overNodeId,
      timer: window.setTimeout(() => {
        dragExpandRef.current = null;
        const live = storeApi.getState();
        const liveNode = findNodeById(live.document.root, overNodeId);
        if (liveNode?.collapsed) {
          live.toggleCollapse(overNodeId, { skipHistory: true });
        }
      }, 600),
    };
  }, [calculateDropPosition, clearDragExpandTimer, computeProjectedLevel, storeApi]);

  const resolveDropTarget = useCallback((
    sourceId: string,
    targetId: string,
  ): { parentId: string; index: number } | null => {
    const state = storeApi.getState();
    const docRoot = state.document.root;
    if (isDescendantOf(docRoot, sourceId, targetId)) return null;

    const byId = flatNodeByIdRef.current;
    const indexById = flatNodeIndexByIdRef.current;
    const list = flatNodesRef.current;
    const pos = dropPositionRef.current;

    const targetFlatNode = byId.get(targetId);
    const sourceFlatNode = byId.get(sourceId);
    if (!targetFlatNode || !sourceFlatNode) return null;

    const targetProjectedLevel = computeProjectedLevel(
      sourceId,
      targetId,
      pos,
      offsetLeftRef.current,
    );
    if (targetProjectedLevel === null) return null;

    let anchorNode: FlatNode | null = null;
    if (pos === 'after') {
      anchorNode = targetFlatNode;
    } else {
      const targetIndex = indexById.get(targetId) ?? -1;
      if (targetIndex > 0) {
        anchorNode = list[targetIndex - 1] ?? null;
      }
    }

    const scopeRootId = displayRoot.id;

    if (!anchorNode) {
      return { parentId: scopeRootId, index: 0 };
    }

    if (targetProjectedLevel === anchorNode.level + 1) {
      return { parentId: anchorNode.id, index: 0 };
    }
    if (targetProjectedLevel === anchorNode.level) {
      if (anchorNode.parentId) {
        return { parentId: anchorNode.parentId, index: anchorNode.indexInParent + 1 };
      }
      if (anchorNode.id === scopeRootId || anchorNode.level === 0) {
        return { parentId: scopeRootId, index: 0 };
      }
      return null;
    }

    let current: FlatNode | undefined = anchorNode;
    while (current && current.level > targetProjectedLevel) {
      const parent = current?.parentId ? byId.get(current.parentId) : undefined;
      current = parent;
    }

    if (current && current.parentId) {
      return { parentId: current.parentId, index: current.indexInParent + 1 };
    }
    if (current && (current.level === 0 || current.id === scopeRootId)) {
      return {
        parentId: scopeRootId,
        index: current.id === scopeRootId ? 0 : current.indexInParent + 1,
      };
    }
    return null;
  }, [computeProjectedLevel, displayRoot.id, storeApi]);

  const handleDragEnd = useCallback((event: DragEndEvent) => {
    const { active, over } = event;
    const groupIds = dragGroupIds.length > 0 ? dragGroupIds : [String(active.id)];

    clearDragExpandTimer();
    activeIdRef.current = null;
    overIdRef.current = null;
    offsetLeftRef.current = 0;
    setActiveId(null);
    setOverId(null);
    setProjectedLevel(null);
    setDragGroupIds([]);

    if (!over || active.id === over.id) return;

    const sourceId = String(active.id);
    const targetId = String(over.id);
    const drop = resolveDropTarget(sourceId, targetId);
    if (!drop) return;

    const rootId = storeApi.getState().document.root.id;
    const movingIds = groupIds.filter((id) => id !== rootId && id !== displayRoot.id);
    if (movingIds.length === 0) return;

    if (movingIds.includes(targetId)) return;

    if (moveNodes(movingIds, drop.parentId, drop.index)) {
      setSelection(movingIds);
    }
  }, [dragGroupIds, resolveDropTarget, storeApi, displayRoot.id, moveNodes, setSelection, clearDragExpandTimer]);

  const handleDragCancel = useCallback(() => {
    clearDragExpandTimer();
    activeIdRef.current = null;
    overIdRef.current = null;
    offsetLeftRef.current = 0;
    setActiveId(null);
    setOverId(null);
    setProjectedLevel(null);
    setDragGroupIds([]);
  }, [clearDragExpandTimer]);

  useEffect(() => () => clearDragExpandTimer(), [clearDragExpandTimer]);

  const outlineAutoScroll = useMemo(
    () => ({
      ...SHELL_SAFE_AUTO_SCROLL,
      acceleration: 14,
      threshold: { x: 0.12, y: 0.22 },
    }),
    [],
  );

  const hasOnlyRoot = document.root.children.length === 0;

  // ============================================================================
  // 摘录投放（DS_EXCERPT_MIME）
  // ============================================================================
  const excerptDragDepthRef = useRef(createExcerptDragDepthTracker());
  const excerptHighlightRef = useRef<HTMLElement | null>(null);
  const excerptOutlineZoneRef = useRef<NodeExcerptDropZone | null>(null);

  const clearExcerptRowHighlight = useCallback(() => {
    const row = excerptHighlightRef.current;
    if (row) row.classList.remove('mm-mn5-outline-drop', 'mm-mn5-outline-drop-merge');
    excerptHighlightRef.current = null;
    excerptOutlineZoneRef.current = null;
  }, []);

  const resetExcerptDrag = useCallback(() => {
    excerptDragDepthRef.current.reset();
    clearExcerptRowHighlight();
  }, [clearExcerptRowHighlight]);

  useEffect(() => {
    const doc = typeof window !== 'undefined' ? window.document : null;
    const onVisibility = () => {
      if (doc && doc.visibilityState === 'hidden') {
        resetExcerptDrag();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') resetExcerptDrag();
    };
    window.addEventListener('dragend', resetExcerptDrag, true);
    window.addEventListener('drop', resetExcerptDrag);
    window.addEventListener('blur', resetExcerptDrag);
    window.addEventListener('keydown', onKeyDown, true);
    doc?.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('dragend', resetExcerptDrag, true);
      window.removeEventListener('drop', resetExcerptDrag);
      window.removeEventListener('blur', resetExcerptDrag);
      window.removeEventListener('keydown', onKeyDown, true);
      doc?.removeEventListener('visibilitychange', onVisibility);
      resetExcerptDrag();
    };
  }, [resetExcerptDrag]);

  const resolveExcerptOutlineTarget = useCallback((event: React.DragEvent) => {
    const row = (event.target as HTMLElement | null)?.closest?.<HTMLElement>('[data-outline-node-id]') ?? null;
    const state = storeApi.getState();
    const targetNodeId = row?.dataset.outlineNodeId ?? state.viewRootId ?? state.document.root.id;
    let merge = event.altKey;
    if (row && !merge) {
      const prevZone = excerptHighlightRef.current === row ? excerptOutlineZoneRef.current : null;
      const zone = computeNodeDropZone(
        row.getBoundingClientRect(),
        { clientX: event.clientX, clientY: event.clientY },
        { altKey: event.altKey, prevZone },
      );
      merge = zone === 'merge';
    }
    return { row, targetNodeId, merge };
  }, [storeApi]);

  const handleExcerptDragEnter = useCallback((event: React.DragEvent) => {
    if (reciteMode || !hasExcerptMime(event.nativeEvent)) return;
    event.preventDefault();
    excerptDragDepthRef.current.enter();
  }, [reciteMode]);

  const handleExcerptDragOver = useCallback((event: React.DragEvent) => {
    if (reciteMode || !hasExcerptMime(event.nativeEvent)) return;
    event.preventDefault();
    event.stopPropagation();
    try {
      event.dataTransfer.dropEffect = 'copy';
    } catch {
      // 部分合成事件的 dropEffect 只读
    }
    const { row, merge } = resolveExcerptOutlineTarget(event);
    if (excerptHighlightRef.current !== row) clearExcerptRowHighlight();
    if (!row) return;
    excerptHighlightRef.current = row;
    excerptOutlineZoneRef.current = merge ? 'merge' : 'child';
    row.classList.toggle('mm-mn5-outline-drop', !merge);
    row.classList.toggle('mm-mn5-outline-drop-merge', merge);
  }, [clearExcerptRowHighlight, reciteMode, resolveExcerptOutlineTarget]);

  const handleExcerptDragLeave = useCallback((event: React.DragEvent) => {
    if (!hasExcerptMime(event.nativeEvent)) return;
    const leftByDepth = excerptDragDepthRef.current.leave();
    const related = event.relatedTarget;
    if (
      typeof globalThis.Node !== 'undefined' &&
      related instanceof globalThis.Node &&
      event.currentTarget.contains(related)
    ) {
      return;
    }
    if (leftByDepth) clearExcerptRowHighlight();
  }, [clearExcerptRowHighlight]);

  const handleExcerptDrop = useCallback((event: React.DragEvent) => {
    if (reciteMode || !hasExcerptMime(event.nativeEvent)) return;
    event.preventDefault();
    event.stopPropagation();
    const { targetNodeId, merge } = resolveExcerptOutlineTarget(event);
    const stagingId = consumeActiveStagingExcerptDragId();
    const payload = readExcerptDrag(event.nativeEvent);
    clearActiveExcerptDrag();
    resetExcerptDrag();
    const state = storeApi.getState();
    const dropOptions = { mode: merge ? 'merge' : 'child', targetNodeId } as const;
    if (
      stagingId &&
      state.document.stagingExcerpts?.some((entry) => entry.id === stagingId)
    ) {
      state.commitStagingExcerpt(stagingId, dropOptions);
      return;
    }
    if (!payload) return;
    state.ingestExcerpt(payload, dropOptions);
  }, [reciteMode, resetExcerptDrag, resolveExcerptOutlineTarget, storeApi]);

  return (
    <div
      ref={containerRef}
      onDragEnter={handleExcerptDragEnter}
      onDragOver={handleExcerptDragOver}
      onDragLeave={handleExcerptDragLeave}
      onDrop={handleExcerptDrop}
      className="h-full w-full flex flex-col bg-[var(--mm-bg)] relative"
      onClick={(e) => {
        const target = e.target as HTMLElement;
        if (target.closest('[data-node-id]')) return;
        if (target.closest('.outline-multiselect-bar')) return;
        if (target.closest('.outline-breadcrumb')) return;
        setSelection([]);
      }}
    >
      <OutlineBreadcrumb
        path={breadcrumbPath}
        onNavigate={setViewRootId}
      />

      <CustomScrollArea
        className="flex-1"
        viewportClassName={cn(
          'p-4 md:px-12 md:py-8',
          isBatchSelectActive && 'outline-has-multiselect',
        )}
        viewportRef={setScrollViewport}
      >
        <DndContext
          sensors={sensors}
          autoScroll={outlineAutoScroll}
          collisionDetection={closestCenter}
          onDragStart={handleDragStart}
          onDragMove={handleDragMove}
          onDragOver={handleDragOver}
          onDragEnd={handleDragEnd}
          onDragCancel={handleDragCancel}
          measuring={{ droppable: { strategy: MeasuringStrategy.WhileDragging } }}
        >
          <OutlineDndWindowMeasurer
            isDragging={activeId !== null}
            windowKey={dndWindowKey}
          />
          <OutlineRowEnvContext.Provider value={rowEnv}>
            <div
              ref={contentRef}
              className={cn(
                "max-w-3xl mx-auto pb-32 outline-content-enter",
                !virtualEnabled && !activeId && "outline-cv"
              )}
              style={{ overflowAnchor: virtualEnabled ? 'none' : undefined }}
              onClick={(e) => {
                if (e.target === e.currentTarget) setSelection([]);
              }}
            >
              {(outlineWindow?.blocks ?? [
                { type: 'rows' as const, key: 'all', startIndex: 0, endIndex: flatNodes.length },
              ]).map((block) =>
                block.type === 'spacer' ? (
                  <div key={block.key} style={{ height: block.height }} aria-hidden="true" />
                ) : (
                  <React.Fragment key={block.key}>
                    {flatNodes.slice(block.startIndex, block.endIndex).map((flatNode, i) => {
                      const index = block.startIndex + i;
                      return (
                        <SortableOutlineNode
                          key={flatNode.id}
                          flatNode={flatNode}
                          isRoot={flatNode.level === 0}
                          isDropTarget={overId === flatNode.id}
                          dropPosition={dropPosition}
                          isBeingDragged={activeId === flatNode.id}
                          projectedLevel={overId === flatNode.id ? projectedLevel : null}
                          isEntering={enteringNodeIds.has(flatNode.id)}
                          isExiting={agentExitingIds.has(flatNode.id)}
                          isUpdated={agentUpdatedIds.has(flatNode.id)}
                          isSelected={selectionSet.has(flatNode.id)}
                          isMultiSelectActive={rowsBlockEdit}
                          isSelectMode={touchSelectMode}
                          isSearchMatch={searchResultSet.has(flatNode.id)}
                          isCurrentSearchMatch={currentSearchResultId === flatNode.id}
                          searchQuery={searchQuery}
                          nextVisibleNodeId={flatNodes[index + 1]?.id ?? null}
                          prevVisibleNodeId={index > 0 ? flatNodes[index - 1].id : null}
                          focusGuideIndex={
                            focusGuide && focusGuide.ids.has(flatNode.id)
                              ? focusGuide.guideIndex
                              : null
                          }
                          keymap={keymap}
                          descriptionPreview={descriptionPreview}
                          onRowSelect={handleRowSelect}
                          onNavigate={handleNavigate}
                          onZoomIn={handleZoomIn}
                          onZoomOut={handleZoomOut}
                          onOpenResourcePicker={handleOpenResourcePicker}
                          onBatchIndent={handleBatchIndent}
                          onBatchOutdent={handleBatchOutdent}
                          onBatchDelete={handleBatchDelete}
                          onEnterSelectMode={handleEnterSelectMode}
                        />
                      );
                    })}
                  </React.Fragment>
                ),
              )}

              {!hasOnlyRoot && !reciteMode && !activeId && (
                <div
                  className="outline-ghost-row"
                  role="button"
                  tabIndex={0}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleGhostRowClick();
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      handleGhostRowClick();
                    }
                  }}
                  aria-label={t('outline.ghostNewLine', { defaultValue: '新增一行' })}
                >
                  <span className="outline-ghost-bullet" aria-hidden="true" />
                  <span className="outline-ghost-label">
                    {t('outline.ghostNewLine', { defaultValue: '新增一行' })}
                  </span>
                </div>
              )}

              {hasOnlyRoot && (
                <div
                  className="outline-empty-action"
                  onClick={() => {
                    const newNodeId = addNode(document.root.id, 0);
                    if (newNodeId) {
                      setFocusedNodeId(newNodeId);
                    }
                  }}
                >
                  <span className="outline-empty-icon" aria-hidden="true">
                    <ListBullets size={28} weight="light" />
                  </span>
                  <p>
                    {t('outline.emptyHint', {
                      defaultValue: '按 Enter 开始输入第一个节点',
                    })}
                  </p>
                </div>
              )}
            </div>
          </OutlineRowEnvContext.Provider>

          {createPortal(
            <DragOverlay dropAnimation={dropAnimationConfig}>
              {activeNode && (
                <OutlineDragOverlayContent
                  node={activeNode}
                  dragCount={dragGroupIds.length > 1 ? dragGroupIds.length : 1}
                />
              )}
            </DragOverlay>,
            globalThis.document.body
          )}
        </DndContext>
      </CustomScrollArea>

      {isBatchSelectActive && (
        <OutlineMultiselectBar
          count={selection.length}
          onComplete={handleBatchComplete}
          onIndent={handleBatchIndent}
          onOutdent={handleBatchOutdent}
          onCopy={handleBatchCopy}
          onCollapse={handleBatchCollapse}
          onDelete={handleBatchDelete}
          onClear={handleClearSelection}
        />
      )}

      <MindMapResourcePicker
        isOpen={!!resourcePickerNodeId}
        nodeId={resourcePickerNodeId || ''}
        existingRefs={resourcePickerNodeId ? findNodeById(document.root, resourcePickerNodeId)?.refs : undefined}
        onSelect={(ref) => {
          if (resourcePickerNodeId) addNodeRef(resourcePickerNodeId, ref);
        }}
        onClose={() => setResourcePickerNodeId(null)}
      />
    </div>
  );
});

OutlineView.displayName = 'OutlineView';
