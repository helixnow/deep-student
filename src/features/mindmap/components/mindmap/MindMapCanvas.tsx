import React, { useCallback, useMemo, useEffect, useRef, useState } from 'react';
import {
  ReactFlow, MiniMap, Background, BackgroundVariant, useReactFlow, ReactFlowProvider,
  type Edge, type Node,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { useTranslation } from 'react-i18next';

import { useMindMapStore, useMindMapStoreApi } from '../../store';
import { getCachedNodeIndex } from '../../store/mindmapStoreHelpers';
import { LayoutRegistry } from '../../registry';
import { ensureInitialized } from '../../init';
import { REACTFLOW_CONFIG, calculateBaseNodeHeight } from '../../constants';
import { WHEEL_MODE_ZOOM_PROPS } from '../../constants/layout';
import { nodeTypes as defaultNodeTypes } from './nodes';
import { edgeTypes as defaultEdgeTypes } from './edges';
import './edges/associationEdge.css';
import { useMindMapKeyboard } from '../../hooks/useMindMapKeyboard';
import { MindMapThemeContext, useMindMapDarkMode, useMindMapTheme, useStableCanvasThemeContext } from '../../hooks/useMindMapTheme';
import { useAnimatedNodes } from '../../hooks/useAnimatedNodes';
import { computeLayoutNodesBounds, computePriorityViewportBounds, useProgressiveLargeGraph } from '../../hooks/useProgressiveLargeGraph';
import { useMarqueeSelection } from '../../hooks/useMarqueeSelection';
import { useCanvasDragMode } from '../../hooks/useCanvasDragMode';
import { useMomentumPan } from '../../hooks/useMomentumPan';
import { useViewportFollowContainerResize, type FollowViewport } from '../../hooks/useViewportFollowContainerResize';
import { useCoarsePointer } from '../../hooks/useCoarsePointer';
import { useMindMapIsActive } from '../../MindMapActiveContext';
import { CanvasContextMenu } from './CanvasContextMenu';
import { buildSummaryLayoutNodeById } from './SummaryBraceOverlay';
import {
  buildCanvasThemeVars, CanvasBottomControls, CanvasMobileToolbars, CanvasTopBanners, CanvasViewportPortals,
  useCanvasContextMenuState, useCanvasEditAutoZoom, useCanvasMarqueeBadge, useCanvasReadiness,
  useCanvasSpotlightCamera, useCanvasTouchToolbar, useCanvasZoomShortcuts,
} from './CanvasBottomControls';
import { MindMapResourcePicker } from './MindMapResourcePicker';
import { useCanvasNodeDrag, enrichCanvasNodes, applyDragPositionOverrides } from './hooks/useCanvasNodeDrag';
import { useCanvasPointerHandlers, useOffscreenEditViewportRescue } from './hooks/useCanvasPointerHandlers';
import { useCanvasAssociationMode } from './hooks/useCanvasAssociationMode';
import { useCanvasExcerptDrop, useCanvasCameraRequests, isNodeIntersectingViewport, isNodeFullyInViewport } from './hooks/useCanvasExcerptDrop';
import {
  useCanvasHoverPath, computeCanvasLayout, computeNodeSpawnOrigin, buildMinimapBranchColorMap,
  computeAncestorPathEdgeKeys, computeBranchIndexMap, computeSpotlightActiveIds, buildStyledCanvasEdges,
} from './hooks/useCanvasHoverPath';
import { prefersReducedMotion } from '@/styles/motion-springs';
import { cn } from '@/utils/cn';
import { getAncestors } from '../../utils/node/traverse';
import { resolveVisibleFocusId } from '../../utils/hideCompleted';
import { DEFAULT_MINDMAP_VIEWPORT, normalizeMindMapViewport } from '../../utils/viewport';
import type { LayoutDirection, MindMapNode, MindMapNodeRef } from '../../types';
import type { ILayoutEngine } from '../../registry/types';
import '../../styles/canvas-enhancements.css';
import '../../styles/canvas-interactions.css';
import '../../styles/mn5-excerpt.css';

const EDGE_TYPE_MAP: Record<string, string> = { bezier: 'curved', curved: 'curved', straight: 'straight', orthogonal: 'orthogonal', step: 'step', smoothstep: 'smoothstep' };
const RF_FIT_VIEW_OPTIONS = { padding: REACTFLOW_CONFIG.fitViewPadding };
const RF_PRO_OPTIONS = { hideAttribution: true };
const MINIMAP_STYLE = { width: 104, height: 68 };
const READABLE_FIT_MIN_ZOOM = 0.55;

export interface MindMapCanvasHandle {
  getViewport: () => { x: number; y: number; zoom: number };
  setViewport: (viewport: { x: number; y: number; zoom: number }) => void;
}

export interface MindMapCanvasProps {
  /** 从大纲切回时恢复的视口；有值则跳过初始 fitView，避免冲掉保真视口 */
  initialViewport?: { x: number; y: number; zoom: number } | null;
  /** Increment to start an association from the focused/selected node. */
  associationModeRequest?: number;
  /** 是否开启 FSRS 掌握度热力叠加层 */
  showMasteryOverlay?: boolean;
  /** 各节点的 FSRS 掌握度状态（nodeId -> status） */
  masteryStatusByNodeId?: Readonly<Record<string, 'due' | 'struggling' | 'learning' | 'mastered'>>;
  /** 原生画布 AI 节点操作回调（透传给 CanvasContextMenu） */
  onAiNodeAction?: (action: 'expand' | 'summarize' | 'cloze' | 'ask', nodeId: string) => void;
  /** 演示模式：是否处于 Spotlight 分支演示模式 */
  presentationMode?: boolean;
  /** 演示模式当前聚焦的一级分支节点 ID（高亮该分支并淡化其他分支、居中镜头） */
  presentationBranchId?: string | null;
}

const MindMapCanvasInner = React.forwardRef<MindMapCanvasHandle, MindMapCanvasProps>(
  function MindMapCanvasInner(
    {
      initialViewport = null,
      associationModeRequest = 0,
      showMasteryOverlay = false,
      masteryStatusByNodeId,
      onAiNodeAction,
      presentationMode = false,
      presentationBranchId = null,
    },
    ref,
  ) {
    ensureInitialized();
    const { t, i18n } = useTranslation('mindmap');
    const resolvedLang = i18n?.resolvedLanguage || i18n?.language || '';
    const ariaLabelConfig = useMemo(
      () => ({
        'controls.ariaLabel': t('canvas.controlsAriaLabel', { defaultValue: '画布控制' }),
        'controls.zoomIn.ariaLabel': t('canvas.zoomInAriaLabel', { defaultValue: '放大' }),
        'controls.zoomOut.ariaLabel': t('canvas.zoomOutAriaLabel', { defaultValue: '缩小' }),
        'controls.fitView.ariaLabel': t('canvas.fitViewAriaLabel', { defaultValue: '适应画布' }),
        'controls.interactive.ariaLabel': t('canvas.toggleInteractivityAriaLabel', {
          defaultValue: '切换交互锁定',
        }),
        'minimap.ariaLabel': t('canvas.minimapAriaLabel', { defaultValue: '缩略导航图' }),
        'handle.ariaLabel': t('canvas.handleAriaLabel', { defaultValue: '连接锚点' }),
      }),
      // eslint-disable-next-line react-hooks/exhaustive-deps -- 按语言标识稳定引用，避免每次 t 变化重写 RF store
      [resolvedLang],
    );

    const document = useMindMapStore((s) => s.document);
    const hideCompleted = useMindMapStore((s) => s.hideCompleted);
    const viewRootId = useMindMapStore((s) => s.viewRootId);
    const focusedNodeId = useMindMapStore((s) => s.focusedNodeId);
    const selection = useMindMapStore((s) => s.selection);
    const agentEnteringIds = useMindMapStore((s) => s.agentEnteringIds);
    const agentExitingIds = useMindMapStore((s) => s.agentExitingIds);
    const agentUpdatedIds = useMindMapStore((s) => s.agentUpdatedIds);
    const layoutId = useMindMapStore((s) => s.layoutId);
    const layoutDirection = useMindMapStore((s) => s.layoutDirection);
    const edgeType = useMindMapStore((s) => s.edgeType);
    const styleId = useMindMapStore((s) => s.styleId);
    const measuredNodeHeights = useMindMapStore((s) => s.measuredNodeHeights);
    const reciteMode = useMindMapStore((s) => s.reciteMode);
    const isExporting = useMindMapStore((s) => s.isExporting);
    const editingNodeId = useMindMapStore((s) => s.editingNodeId);
    const editingNoteNodeId = useMindMapStore((s) => s.editingNoteNodeId);
    const locateTargetNodeId = useMindMapStore((s) => s.nodeLocateRequest?.nodeId ?? null);
    const storeApi = useMindMapStoreApi();

    const activeTheme = useMindMapTheme(styleId);
    const isDark = useMindMapDarkMode();
    const isExplicitDarkTheme =
      activeTheme?.id === 'dark' || Boolean(activeTheme?.id?.endsWith('-dark'));
    const isDarkTheme = isDark || isExplicitDarkTheme;

    const isCoarsePointer = useCoarsePointer();
    const [dragMode, setDragMode] = useCanvasDragMode();
    const marqueeProps = useMarqueeSelection(storeApi, {
      variant: isCoarsePointer || dragMode === 'pan' ? 'conservative' : 'aggressive',
    });

    const reactFlowInstance = useReactFlow();
    const { fitView, setCenter, getNodes, getZoom } = reactFlowInstance;
    const safeInitialViewport = useMemo(
      () => normalizeMindMapViewport(initialViewport),
      [initialViewport],
    );
    const momentumPan = useMomentumPan(reactFlowInstance, { enabled: !isExporting });
    const canvasContainerRef = useRef<HTMLDivElement>(null);
    const { isCanvasReady, isNarrowContainer, lastCompositionEndAtRef } = useCanvasReadiness(canvasContainerRef);
    const autoFitViewportRef = useRef<FollowViewport | null>(null);
    const hasFitView = useRef(!!safeInitialViewport);
    const skipMountLayoutFitRef = useRef(!!safeInitialViewport);
    const prevFocusedNodeId = useRef<string | null>(
      safeInitialViewport ? focusedNodeId : null,
    );
    const isCanvasActive = useMindMapIsActive();

    const fitVisibleNodes = useCallback(
      (duration: number, padding = 0.2): boolean => {
        const rect = canvasContainerRef.current?.getBoundingClientRect();
        if (
          !isCanvasReady ||
          window.document.visibilityState === 'hidden' ||
          !rect ||
          rect.width <= 1 ||
          rect.height <= 1
        ) {
          return false;
        }
        autoFitViewportRef.current = null;
        void Promise.resolve(fitView({ padding, duration, minZoom: READABLE_FIT_MIN_ZOOM, maxZoom: 1 })).then((fitted) => {
          if (fitted) {
            autoFitViewportRef.current = normalizeMindMapViewport(reactFlowInstance.getViewport());
          }
        });
        return true;
      },
      [fitView, isCanvasReady, reactFlowInstance],
    );

    React.useImperativeHandle(
      ref,
      () => ({
        getViewport: () =>
          normalizeMindMapViewport(reactFlowInstance.getViewport()) ?? {
            ...DEFAULT_MINDMAP_VIEWPORT,
          },
        setViewport: (viewport) => {
          const safeViewport = normalizeMindMapViewport(viewport);
          if (safeViewport) reactFlowInstance.setViewport(safeViewport, { duration: 0 });
        },
      }),
      [reactFlowInstance],
    );

    useMindMapKeyboard({ containerRef: canvasContainerRef });
    useCanvasZoomShortcuts({
      isCanvasActive,
      fitVisibleNodes,
      reactFlowInstance,
      lastCompositionEndAtRef,
    });

    useEffect(() => {
      if (!hideCompleted || !focusedNodeId) return;
      const next = resolveVisibleFocusId(document.root, focusedNodeId, true);
      if (next && next !== focusedNodeId) storeApi.getState().setFocusedNodeId(next);
    }, [hideCompleted, focusedNodeId, document.root, storeApi]);

    useEffect(() => {
      const getter = () => reactFlowInstance;
      storeApi.getState().setReactFlowGetter(getter);
      return () => storeApi.getState().setReactFlowGetter(null);
    }, [reactFlowInstance, storeApi]);

    const {
      contextMenu,
      setContextMenu,
      closeContextMenu,
      handleContainerMouseDownCapture,
      onPaneContextMenu,
    } = useCanvasContextMenuState({
      canvasContainerRef,
      isCanvasActive,
      reciteMode,
      isCoarsePointer,
    });

    const [resourcePickerNodeId, setResourcePickerNodeId] = useState<string | null>(null);
    const handleResourcePickerSelect = useCallback(
      (nodeRef: MindMapNodeRef) => {
        if (resourcePickerNodeId) storeApi.getState().addNodeRef(resourcePickerNodeId, nodeRef);
      },
      [resourcePickerNodeId, storeApi],
    );
    const handleResourcePickerClose = useCallback(() => setResourcePickerNodeId(null), []);

    const layoutEngine = useMemo<ILayoutEngine | undefined>(
      () => LayoutRegistry.get(layoutId) ?? LayoutRegistry.get('tree'),
      [layoutId],
    );

    const effectiveLayoutDirection = useMemo<LayoutDirection>(() => {
      const direction = layoutDirection as LayoutDirection;
      if (!layoutEngine) return direction;
      return layoutEngine.directions.includes(direction)
        ? direction
        : layoutEngine.defaultDirection;
    }, [layoutEngine, layoutDirection]);

    const branchBaseHeight = calculateBaseNodeHeight(activeTheme?.node?.branch, 14.5, '7px 14px');
    const leafBaseHeight = calculateBaseNodeHeight(activeTheme?.node?.leaf, 13, '4px 6px 5px');
    const unnamedNodeLabel = t('node.unnamed');

    // 大图渐进挂载期间暂冻结实测高度输入，避免分批阶段触发多轮重排；挂载完成后统一冲刷一次
    const progressiveStagingRef = useRef(false);
    const stableMeasuredHeightsRef = useRef(measuredNodeHeights);
    const [, setMeasuredFlushNonce] = useState(0);
    if (!progressiveStagingRef.current) {
      stableMeasuredHeightsRef.current = measuredNodeHeights;
    }
    const effectiveMeasuredHeights = stableMeasuredHeightsRef.current;

    const { nodes: layoutNodes, edges } = useMemo(
      () =>
        computeCanvasLayout({
          root: document?.root,
          viewRootId,
          hideCompleted,
          layoutId,
          layoutDirection,
          layoutEngine,
          branchBaseHeight,
          leafBaseHeight,
          measuredNodeHeights: effectiveMeasuredHeights,
          unnamedNodeLabel,
        }),
      [
        document?.root, hideCompleted, viewRootId, layoutId, layoutDirection,
        layoutEngine, branchBaseHeight, leafBaseHeight, effectiveMeasuredHeights, unnamedNodeLabel,
      ],
    );

    const layoutNodeById = useMemo(
      () => new Map(layoutNodes.map((n) => [n.id, n])),
      [layoutNodes],
    );

    const parentIdByNodeId = useMemo(() => {
      const map = new Map<string, string>();
      for (const edge of edges) map.set(edge.target, edge.source);
      return map;
    }, [edges]);

    const breadcrumbPath = useMemo(() => {
      if (!viewRootId) return [] as MindMapNode[];
      const ancestors = getAncestors(document.root, viewRootId);
      const target = getCachedNodeIndex(document.root).nodeById.get(viewRootId);
      return target ? [...ancestors, target] : ancestors;
    }, [document.root, viewRootId]);

    const branchIndexById = useMemo(
      () => computeBranchIndexMap(document.root, viewRootId),
      [document.root, viewRootId],
    );

    const spotlightActiveIds = useMemo(
      () =>
        computeSpotlightActiveIds(document.root, viewRootId, presentationMode, presentationBranchId),
      [document.root, viewRootId, presentationMode, presentationBranchId],
    );

    const effectiveRootId = useMemo(
      () =>
        viewRootId && getCachedNodeIndex(document.root).nodeById.has(viewRootId)
          ? viewRootId
          : document.root.id,
      [document.root, viewRootId],
    );

    const openAssociationContextMenu = useCallback(
      (associationId: string, position: { x: number; y: number }) => {
        setContextMenu({ isOpen: true, position, nodeId: null, associationId, pane: false });
        const state = storeApi.getState();
        state.setFocusedNodeId(null);
        state.setSelection([]);
      },
      [setContextMenu, storeApi],
    );

    // 模块化 Hook 2：关联线模式与选中/编辑态（传入 layoutNodeById 实现 O(1) 节点查找）
    const assoc = useCanvasAssociationMode({
      canvasContainerRef,
      reactFlowInstance,
      storeApi,
      layoutNodes,
      layoutNodeById,
      associations: document.associations,
      focusedNodeId,
      selection,
      associationModeRequest,
      isCanvasActive,
      reciteMode,
      openAssociationContextMenu,
      lastCompositionEndAtRef,
    });

    const hasSummaries = Boolean(document.summaries && document.summaries.length > 0);

    // 模块化 Hook 1：节点拖拽重排 / 重挂
    const drag = useCanvasNodeDrag({
      root: document.root,
      effectiveRootId,
      disabled: reciteMode || presentationMode || Boolean(assoc.associatingFromId),
      selection,
      effectiveLayoutDirection,
      getNodes,
      setSelection: storeApi.getState().setSelection,
      setFocusedNodeId: storeApi.getState().setFocusedNodeId,
      moveNodes: storeApi.getState().moveNodes,
      prevFocusedNodeIdRef: prevFocusedNodeId,
      trackSingleNodePosition: hasSummaries,
    });

    // 模块化 Hook 3：PDF/笔记摘录拖拽投放
    const excerpt = useCanvasExcerptDrop({
      canvasContainerRef,
      reactFlowInstance,
      storeApi,
      layoutDirection: effectiveLayoutDirection,
      layoutNodeById,
      reciteMode,
      isExporting,
      isCanvasReady,
      prevFocusedNodeIdRef: prevFocusedNodeId,
    });

    // 模块化 Hook 4：触屏交互与底部工具条
    const touch = useCanvasTouchToolbar({
      canvasContainerRef,
      reactFlowInstance,
      storeApi,
      isCanvasActive,
      isCoarsePointer,
      reciteMode,
      presentationMode,
      associatingFromId: assoc.associatingFromId,
      isDragging: drag.isDragging,
      focusedNodeId,
      selectionLength: selection.length,
      editingNodeId,
      editingNoteNodeId,
      prevFocusedNodeIdRef: prevFocusedNodeId,
    });

    const { setSelectedAssociationId } = assoc;
    const clearSelectedAssociation = useCallback(
      () => setSelectedAssociationId(null),
      [setSelectedAssociationId],
    );

    const { onSelectionStart, onSelectionEnd, onMarqueeSelectionChange } = useCanvasMarqueeBadge({
      canvasContainerRef,
      selectionLength: selection.length,
      associatingFromId: assoc.associatingFromId,
      onClearSelectedAssociation: clearSelectedAssociation,
      onMarqueeSelectionChangeRaw: marqueeProps.onSelectionChange,
    });

    const nodeTypes = useMemo(
      () =>
        layoutEngine?.customNodeTypes
          ? { ...defaultNodeTypes, ...layoutEngine.customNodeTypes }
          : defaultNodeTypes,
      [layoutEngine],
    );
    const edgeTypes = useMemo(
      () =>
        layoutEngine?.customEdgeTypes
          ? { ...defaultEdgeTypes, ...layoutEngine.customEdgeTypes }
          : defaultEdgeTypes,
      [layoutEngine],
    );

    // 右键菜单：若节点已在当前多选集（>1）内，保留多选以支持批量操作；否则切为单选
    const openNodeContextMenu = useCallback(
      (nodeId: string, position: { x: number; y: number }) => {
        setContextMenu({ isOpen: true, position, nodeId, associationId: null, pane: false });
        prevFocusedNodeId.current = nodeId;
        const state = storeApi.getState();
        state.setFocusedNodeId(nodeId);
        if (!(state.selection.length > 1 && state.selection.includes(nodeId))) {
          state.setSelection([nodeId]);
        }
        setSelectedAssociationId(null);
      },
      [setContextMenu, storeApi, setSelectedAssociationId],
    );

    const enrichedDataCacheRef = useRef(new WeakMap<object, Record<string, unknown>>());
    const rfMeasuredRef = useRef(new Map<string, { width: number; height: number }>());
    const prevEnrichedNodesRef = useRef<Map<string, Node>>(new Map());
    // 仅在切换不同文档时重置节点实测尺寸缓存；切换 layoutDirection 保持盒尺寸缓存，避免全图节点瞬时重挂载测量
    const prevMeasureDocRootIdRef = useRef(document.root.id);
    if (prevMeasureDocRootIdRef.current !== document.root.id) {
      prevMeasureDocRootIdRef.current = document.root.id;
      rfMeasuredRef.current.clear();
    }
    const excerptNodeTargetId =
      excerpt.excerptDropTarget?.kind === 'node' ? excerpt.excerptDropTarget.nodeId : null;
    const excerptNodeTargetMerge =
      excerpt.excerptDropTarget?.kind === 'node' && excerpt.excerptDropTarget.merge;

    const enrichedNodes = useMemo(() => {
      const next = enrichCanvasNodes({
        layoutNodes,
        rootId: effectiveRootId,
        focusedNodeId,
        selection,
        agentEnteringIds,
        agentExitingIds,
        agentUpdatedIds,
        isDragging: drag.isDragging,
        dragNodeId: drag.dragNodeIdRef.current,
        dragSubtreeOffsets: drag.dragSubtreeOffsetsRef.current,
        dropTargetId: drag.dropTargetId,
        dropMode: drag.dropMode,
        dropOrientation: drag.dropOrientation,
        excerptNodeTargetId,
        excerptNodeTargetMerge,
        spotlightActiveIds,
        branchIndexById,
        showMasteryOverlay,
        masteryStatusByNodeId,
        openNodeContextMenu,
        dataCache: enrichedDataCacheRef.current,
        measuredById: rfMeasuredRef.current,
        prevNodesById: prevEnrichedNodesRef.current,
      });
      const nextById = new Map<string, Node>();
      for (const n of next) nextById.set(n.id, n);
      prevEnrichedNodesRef.current = nextById;
      return next;
    }, [
      layoutNodes, effectiveRootId, focusedNodeId, selection,
      agentEnteringIds, agentExitingIds, agentUpdatedIds,
      drag.isDragging, drag.dragNodeIdRef, drag.dragSubtreeOffsetsRef,
      drag.dropTargetId, drag.dropMode, drag.dropOrientation,
      excerptNodeTargetId, excerptNodeTargetMerge, spotlightActiveIds,
      branchIndexById, showMasteryOverlay, masteryStatusByNodeId, openNodeContextMenu,
    ]);

    const nodes = useMemo(
      () => applyDragPositionOverrides(enrichedNodes, drag.dragPositionOverride),
      [enrichedNodes, drag.dragPositionOverride],
    );

    const summaryLayoutNodeById = useMemo(
      () =>
        buildSummaryLayoutNodeById(
          hasSummaries,
          layoutNodeById,
          rfMeasuredRef.current,
          drag.dragPositionOverride,
        ),
      [hasSummaries, layoutNodeById, drag.dragPositionOverride],
    );

    const getSpawnOrigin = useCallback(
      (node: Node) => computeNodeSpawnOrigin(node, parentIdByNodeId, layoutNodeById),
      [parentIdByNodeId, layoutNodeById],
    );

    const animatedNodes = useAnimatedNodes(nodes, {
      duration: 200,
      enabled: !drag.isDragging && nodes.length <= 120,
      getSpawnOrigin,
    });

    const defaultEdgeType = EDGE_TYPE_MAP[edgeType] || 'curved';
    const defaultEdgeOptions = useMemo(() => ({ type: defaultEdgeType }), [defaultEdgeType]);

    const allEdges = useMemo(
      () =>
        assoc.associationEdges.length === 0
          ? edges
          : [...edges, ...assoc.associationEdges],
      [edges, assoc.associationEdges],
    );

    const ancestorPathEdgeKeys = useMemo(
      () => computeAncestorPathEdgeKeys(document.root, focusedNodeId, parentIdByNodeId),
      [document.root, focusedNodeId, parentIdByNodeId],
    );

    // 模块化 Hook 5：零 React 重渲染的悬停祖先路径高亮（O(depth) 父指针回溯 + DOM 类名操作）
    const { onNodeMouseEnter, onNodeMouseLeave } = useCanvasHoverPath({
      canvasContainerRef,
      root: document.root,
      edges,
      parentIdByNodeId,
      focusedNodeId,
      ancestorPathEdgeKeys,
      isCoarsePointer,
      isDragging: drag.isDragging,
    });

    const prevStyledEdgesRef = useRef<Map<string, Edge>>(new Map());
    const useBranchPalette = Boolean(activeTheme?.useBranchPalette);
    const effectiveEdgeDark = useBranchPalette && isDarkTheme;
    const styledEdges = useMemo(() => {
      const next = buildStyledCanvasEdges({
        allEdges,
        layoutNodeById,
        ancestorPathEdgeKeys,
        focusedNodeId,
        useBranchPalette,
        branchIndexById,
        isDarkTheme: effectiveEdgeDark,
        spotlightActiveIds,
        prevEdgesById: prevStyledEdgesRef.current,
      });
      const nextById = new Map<string, Edge>();
      for (const e of next) nextById.set(e.id, e);
      prevStyledEdgesRef.current = nextById;
      return next;
    }, [
      allEdges, layoutNodeById, ancestorPathEdgeKeys, focusedNodeId,
      useBranchPalette, branchIndexById, effectiveEdgeDark, spotlightActiveIds,
    ]);

    // MiniMap 分支着色：同步使用 activeTheme.palette（随暗色/主题即时切换）
    const minimapBranchColorById = useMemo(
      () => buildMinimapBranchColorMap(branchIndexById, activeTheme?.palette),
      [branchIndexById, activeTheme],
    );

    const minimapNodeColor = useCallback(
      (node: Node) =>
        node.selected ? 'var(--mm-primary)' : (minimapBranchColorById.get(node.id) ?? 'var(--mm-text-muted)'),
      [minimapBranchColorById],
    );

    // 切回导图：恢复上次视口；并 seed prevFocused，避免挂载 focus effect 冲掉视口
    useEffect(() => {
      if (!safeInitialViewport) return;
      reactFlowInstance.setViewport(safeInitialViewport, { duration: 0 });
      if (focusedNodeId) prevFocusedNodeId.current = focusedNodeId;
      // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅挂载时恢复一次
    }, []);

    const isLargeGraph = layoutNodes.length > 120;
    const priorityViewportBounds = useMemo(
      () =>
        computePriorityViewportBounds({
          isLargeGraph,
          containerEl: canvasContainerRef.current,
          initialViewport: safeInitialViewport,
          rootNode: layoutNodeById.get(effectiveRootId) ?? layoutNodes[0],
          minReadableZoom: READABLE_FIT_MIN_ZOOM,
        }),
      [isLargeGraph, safeInitialViewport, layoutNodeById, effectiveRootId, layoutNodes],
    );

    const pinnedNodeIds = useMemo(
      () => [effectiveRootId, focusedNodeId, editingNodeId, editingNoteNodeId, locateTargetNodeId],
      [effectiveRootId, focusedNodeId, editingNodeId, editingNoteNodeId, locateTargetNodeId],
    );

    const progressiveGraph = useProgressiveLargeGraph(animatedNodes, styledEdges, {
      enabled: !isExporting,
      resetKey: effectiveRootId,
      priorityBounds: priorityViewportBounds,
      pinnedNodeIds,
    });
    progressiveStagingRef.current = isLargeGraph && !progressiveGraph.isComplete;

    useEffect(() => {
      if (progressiveGraph.isComplete && stableMeasuredHeightsRef.current !== measuredNodeHeights) {
        stableMeasuredHeightsRef.current = measuredNodeHeights;
        setMeasuredFlushNonce((n) => n + 1);
      }
    }, [progressiveGraph.isComplete, measuredNodeHeights]);

    // 初始 fitView
    useEffect(() => {
      if (nodes.length === 0 || !isCanvasReady || hasFitView.current) return;
      if (isLargeGraph && !progressiveGraph.isComplete) {
        const bounds = computeLayoutNodesBounds(layoutNodes);
        if (bounds) {
          void Promise.resolve(reactFlowInstance.fitBounds(bounds, { padding: 0.2, duration: 0 })).then(() => {
            const fittedViewport = normalizeMindMapViewport(reactFlowInstance.getViewport());
            if (fittedViewport && fittedViewport.zoom < READABLE_FIT_MIN_ZOOM) {
              const rootLayoutNode =
                layoutNodeById.get(effectiveRootId) ?? layoutNodes[0];
              if (rootLayoutNode) {
                const nodeWidth = rootLayoutNode.measured?.width ?? rootLayoutNode.width ?? 140;
                const nodeHeight = rootLayoutNode.measured?.height ?? rootLayoutNode.height ?? 44;
                void Promise.resolve(
                  reactFlowInstance.setCenter(
                    rootLayoutNode.position.x + nodeWidth / 2,
                    rootLayoutNode.position.y + nodeHeight / 2,
                    { zoom: READABLE_FIT_MIN_ZOOM, duration: 0 },
                  ),
                ).then(() => {
                  autoFitViewportRef.current = normalizeMindMapViewport(reactFlowInstance.getViewport());
                });
                return;
              }
            }
            autoFitViewportRef.current = fittedViewport;
          });
          hasFitView.current = true;
        }
        return;
      }
      if (!progressiveGraph.isComplete) return;
      const timer = setTimeout(() => {
        if (!hasFitView.current && fitVisibleNodes(0)) hasFitView.current = true;
      }, 50);
      return () => clearTimeout(timer);
    }, [nodes.length, isCanvasReady, isLargeGraph, progressiveGraph.isComplete, layoutNodes, layoutNodeById, effectiveRootId, reactFlowInstance, fitVisibleNodes]);

    useViewportFollowContainerResize({
      containerRef: canvasContainerRef,
      autoFitViewportRef,
      enabled: isCanvasReady && nodes.length > 0 && !isExporting,
      adapter: {
        getViewport: () =>
          normalizeMindMapViewport(reactFlowInstance.getViewport()) ?? {
            ...DEFAULT_MINDMAP_VIEWPORT,
          },
        setViewport: (viewport) => {
          const safeViewport = normalizeMindMapViewport(viewport);
          if (safeViewport) void reactFlowInstance.setViewport(safeViewport, { duration: 0 });
        },
        refit: () => fitVisibleNodes(0),
      },
    });

    useEffect(() => {
      if (!isCanvasReady) return;
      if (!normalizeMindMapViewport(reactFlowInstance.getViewport())) {
        reactFlowInstance.setViewport(
          safeInitialViewport ?? { ...DEFAULT_MINDMAP_VIEWPORT },
          { duration: 0 },
        );
      }
    }, [isCanvasReady, reactFlowInstance, safeInitialViewport]);

    const ensureNodeVisible = useCallback(
      (nodeId: string, mode: 'intersecting' | 'fully' = 'intersecting') => {
        if (!isCanvasReady) return;
        const targetNode = layoutNodeById.get(nodeId) ?? getNodes().find((n) => n.id === nodeId);
        const viewportRect = canvasContainerRef.current?.getBoundingClientRect();
        if (!targetNode || !viewportRect || viewportRect.width <= 1 || viewportRect.height <= 1) {
          return;
        }
        const measuredDim = rfMeasuredRef.current.get(nodeId);
        const nodeWidth = measuredDim?.width || targetNode.measured?.width || targetNode.width || 100;
        const nodeHeight = measuredDim?.height || targetNode.measured?.height || targetNode.height || 36;
        const checker = mode === 'fully' ? isNodeFullyInViewport : isNodeIntersectingViewport;
        if (
          checker(
            reactFlowInstance.flowToScreenPosition,
            targetNode.position,
            nodeWidth,
            nodeHeight,
            viewportRect,
          )
        ) {
          return;
        }
        setCenter(targetNode.position.x + nodeWidth / 2, targetNode.position.y + nodeHeight / 2, {
          zoom: normalizeMindMapViewport({ x: 0, y: 0, zoom: getZoom() })?.zoom ?? 1,
          duration: prefersReducedMotion() ? 0 : 250,
        });
      },
      [getNodes, getZoom, isCanvasReady, layoutNodeById, setCenter, reactFlowInstance],
    );

    useOffscreenEditViewportRescue({
      editingNodeId,
      editingNoteNodeId,
      isCanvasReady,
      canvasContainerRef,
      layoutNodeById,
      rfMeasuredRef,
      reactFlowInstance,
    });

    // 当布局变化时重新适应视图
    useEffect(() => {
      if (!isCanvasReady) return;
      if (skipMountLayoutFitRef.current) {
        skipMountLayoutFitRef.current = false;
        return;
      }
      if (nodes.length > 0 && hasFitView.current) {
        if (focusedNodeId) {
          const focusTimer = setTimeout(() => ensureNodeVisible(focusedNodeId, 'intersecting'), 260);
          return () => clearTimeout(focusTimer);
        }
        const timer = setTimeout(() => fitVisibleNodes(300), 50);
        return () => clearTimeout(timer);
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅布局/方向/就绪时重跑
    }, [layoutId, layoutDirection, isCanvasReady, fitVisibleNodes, ensureNodeVisible]);

    // 聚焦居中：仅当画布已就绪且节点完全在视口外时才 setCenter
    useEffect(() => {
      if (!isCanvasReady) return;
      if (focusedNodeId && focusedNodeId !== prevFocusedNodeId.current) {
        const timer = setTimeout(() => {
          ensureNodeVisible(focusedNodeId, 'intersecting');
          prevFocusedNodeId.current = focusedNodeId;
        }, 50);
        return () => clearTimeout(timer);
      }
      if (!focusedNodeId) prevFocusedNodeId.current = null;
    }, [focusedNodeId, isCanvasReady, ensureNodeVisible]);

    // 进入背诵模式后自动 fitVisibleNodes，防止状态条挂载裁切节点
    const prevReciteModeRef = useRef(reciteMode);
    useEffect(() => {
      const enteredRecite = reciteMode && !prevReciteModeRef.current;
      prevReciteModeRef.current = reciteMode;
      if (!enteredRecite || !isCanvasReady || nodes.length === 0) return;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const raf = requestAnimationFrame(() => {
        timer = setTimeout(() => {
          fitVisibleNodes(prefersReducedMotion() ? 0 : 250, 0.16);
        }, 80);
      });
      return () => {
        cancelAnimationFrame(raf);
        if (timer) clearTimeout(timer);
      };
    }, [reciteMode, isCanvasReady, nodes.length, fitVisibleNodes]);

    // 引用回链定位与 Agent 批量演出结束镜头跟随
    const nodesRef = useRef(nodes);
    nodesRef.current = nodes;
    useCanvasCameraRequests({
      nodesRef,
      nodesLength: nodes.length,
      isCanvasReady,
      hasFitViewRef: hasFitView,
      prevFocusedNodeIdRef: prevFocusedNodeId,
      reactFlowInstance,
      fitVisibleNodes,
    });

    useCanvasSpotlightCamera({
      presentationMode,
      presentationBranchId,
      isCanvasReady,
      spotlightActiveIds,
      nodesRef,
      hasFitViewRef: hasFitView,
      fitView,
      fitVisibleNodes,
    });

    // 进入编辑：低缩放（< 0.55）自动平滑拉近至 0.85 并居中；否则确保完全可见
    useCanvasEditAutoZoom({
      editingNodeId,
      isCanvasReady,
      layoutNodeById,
      reactFlowInstance,
      ensureNodeVisible,
    });

    const {
      onConnect,
      onNodesChange,
      onNodeClick,
      onNodeDoubleClick,
      onPaneClick,
      onNodeContextMenu,
    } = useCanvasPointerHandlers({
      root: document.root,
      storeApi,
      assoc,
      touch,
      isCoarsePointer,
      reciteMode,
      rfMeasuredRef,
      prevFocusedNodeIdRef: prevFocusedNodeId,
      openNodeContextMenu,
      closeContextMenu,
    });

    const handleAddTopic = useCallback(() => {
      const state = storeApi.getState();
      const newId = state.addNode(effectiveRootId);
      if (newId) {
        state.setFocusedNodeId(newId);
        requestAnimationFrame(() => storeApi.getState().setEditingNodeId(newId));
      }
    }, [effectiveRootId, storeApi]);

    const handleFocusBranch = useCallback(
      (nid: string) => {
        storeApi.getState().setViewRootId(nid);
        requestAnimationFrame(() => fitVisibleNodes(200, REACTFLOW_CONFIG.fitViewPadding));
      },
      [storeApi, fitVisibleNodes],
    );

    const handleFitViewAnimated = useCallback(
      () => fitVisibleNodes(prefersReducedMotion() ? 0 : 300),
      [fitVisibleNodes],
    );

    const canvasThemeStyle = useMemo<React.CSSProperties>(
      () => buildCanvasThemeVars(activeTheme, isDark),
      [activeTheme, isDark],
    );

    const handleSetViewRootId = useCallback((id: string | null) => storeApi.getState().setViewRootId(id), [storeApi]);
    const handleExitFocusMode = useMemo(() => (viewRootId ? () => storeApi.getState().setViewRootId(null) : null), [storeApi, viewRootId]);
    const handleUpdateSummaryLabel = useCallback(
      (id: string, label: string) => storeApi.getState().updateSummaryBrace(id, label),
      [storeApi],
    );
    const handleRemoveSummary = useCallback(
      (id: string) => storeApi.getState().removeSummaryBrace(id),
      [storeApi],
    );
    const themeContextValue = useStableCanvasThemeContext(styleId, activeTheme, isDark, isLargeGraph);
    const hideHeavyMiniMap = layoutNodes.length > 300 || (layoutNodes.length > 150 && isNarrowContainer);

    return (
      <div
        ref={canvasContainerRef}
        data-large-graph={isLargeGraph ? 'true' : undefined}
        style={canvasThemeStyle}
        className={cn(
          'w-full h-full overflow-hidden bg-[var(--mm-bg)] relative',
          isExporting && 'mm-exporting',
          presentationMode && 'mm-presentation-mode',
          !isCoarsePointer && (presentationMode ? 'mm-canvas-mode-pan' : `mm-canvas-mode-${dragMode}`),
          touch.showMobileToolbar && 'mm-has-mobile-toolbar',
          touch.showMobileToolbar && touch.mobileToolbarPanel && 'mm-has-mobile-toolbar-panel',
        )}
        onMouseDownCapture={handleContainerMouseDownCapture}
        onPointerDownCapture={momentumPan.cancelMomentum}
        onWheelCapture={momentumPan.cancelMomentum}
        onTouchStartCapture={touch.handleContainerTouchStart}
        onTouchMoveCapture={touch.handleContainerTouchMove}
        onTouchEndCapture={touch.handleContainerTouchEnd}
        onTouchCancelCapture={touch.handleContainerTouchEnd}
        onDragEnter={excerpt.handleExcerptDragEnter}
        onDragOver={excerpt.handleExcerptDragOver}
        onDragLeave={excerpt.handleExcerptDragLeave}
        onDrop={excerpt.handleExcerptDrop}
      >
        <CanvasTopBanners
          breadcrumbPath={breadcrumbPath}
          onSetViewRootId={handleSetViewRootId}
          associatingFromId={assoc.associatingFromId}
          isCoarsePointer={isCoarsePointer}
          onClearAssociationMode={assoc.clearAssociationMode}
        />

        <MindMapThemeContext.Provider value={themeContextValue}>
        <ReactFlow
          nodes={progressiveGraph.nodes}
          edges={progressiveGraph.edges}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          onNodesChange={onNodesChange}
          onNodeClick={onNodeClick}
          onNodeDoubleClick={onNodeDoubleClick}
          onNodeMouseEnter={onNodeMouseEnter}
          onNodeMouseLeave={onNodeMouseLeave}
          onPaneClick={onPaneClick}
          onNodeContextMenu={onNodeContextMenu}
          onPaneContextMenu={onPaneContextMenu}
          onEdgeClick={assoc.onEdgeClick}
          onEdgeContextMenu={assoc.onEdgeContextMenu}
          onNodeDragStart={drag.onNodeDragStart}
          onNodeDrag={drag.onNodeDrag}
          onNodeDragStop={drag.onNodeDragStop}
          onConnect={onConnect}
          defaultEdgeOptions={defaultEdgeOptions}
          fitView={false}
          fitViewOptions={RF_FIT_VIEW_OPTIONS}
          defaultViewport={safeInitialViewport ?? DEFAULT_MINDMAP_VIEWPORT}
          minZoom={REACTFLOW_CONFIG.minZoom}
          maxZoom={REACTFLOW_CONFIG.maxZoom}
          nodeDragThreshold={REACTFLOW_CONFIG.nodeDragThreshold}
          nodesDraggable={!reciteMode && !presentationMode && !assoc.associatingFromId}
          nodesConnectable={REACTFLOW_CONFIG.nodesConnectable}
          elementsSelectable={REACTFLOW_CONFIG.elementsSelectable}
          edgesFocusable={!reciteMode}
          panOnScroll={WHEEL_MODE_ZOOM_PROPS.panOnScroll}
          zoomOnScroll={WHEEL_MODE_ZOOM_PROPS.zoomOnScroll}
          zoomOnPinch={REACTFLOW_CONFIG.zoomOnPinch}
          zoomActivationKeyCode={WHEEL_MODE_ZOOM_PROPS.zoomActivationKeyCode}
          zoomOnDoubleClick={false}
          onMoveStart={momentumPan.onMoveStart}
          onMove={momentumPan.onMove}
          onMoveEnd={momentumPan.onMoveEnd}
          onSelectionStart={onSelectionStart}
          onSelectionEnd={onSelectionEnd}
          proOptions={RF_PRO_OPTIONS}
          ariaLabelConfig={ariaLabelConfig}
          onlyRenderVisibleElements={!isExporting}
          selectionOnDrag={!presentationMode && !assoc.associatingFromId && marqueeProps.selectionOnDrag}
          selectionMode={marqueeProps.selectionMode}
          panOnDrag={presentationMode ? true : marqueeProps.panOnDrag}
          selectionKeyCode={presentationMode || assoc.associatingFromId ? null : marqueeProps.selectionKeyCode}
          disableKeyboardA11y
          deleteKeyCode={null}
          multiSelectionKeyCode={null}
          panActivationKeyCode={presentationMode ? null : marqueeProps.panActivationKeyCode}
          onSelectionChange={onMarqueeSelectionChange}
        >
          <CanvasBottomControls
            isCoarsePointer={isCoarsePointer}
            reciteMode={reciteMode}
            presentationMode={presentationMode}
            showMobileToolbar={touch.showMobileToolbar}
            dragMode={dragMode}
            setDragMode={setDragMode}
            onFitView={handleFitViewAnimated}
            onAddTopic={handleAddTopic}
          />
          {!presentationMode && layoutNodes.length > 10 && !hideHeavyMiniMap && progressiveGraph.isComplete && (
            <MiniMap
              nodeColor={minimapNodeColor}
              nodeStrokeWidth={3}
              maskColor="hsl(var(--foreground) / 0.08)"
              style={MINIMAP_STYLE}
              className="mm-canvas-minimap"
              pannable
              zoomable
            />
          )}
          <Background
            variant={BackgroundVariant.Dots}
            gap={20}
            size={1}
            color="color-mix(in srgb, var(--mm-border) 55%, transparent)"
          />
          <CanvasViewportPortals
            dropPreview={drag.dropPreview}
            isDragging={drag.isDragging}
            dragCount={drag.dragCount}
            dragNodeId={drag.dragNodeIdRef.current}
            dragPositionOverride={drag.dragPositionOverride}
            dragNodeSize={drag.dragNodeSizeRef.current}
            summaries={document.summaries}
            root={document.root}
            layoutNodeById={summaryLayoutNodeById}
            layoutDirection={effectiveLayoutDirection}
            readonlySummary={reciteMode || isExporting}
            onUpdateSummaryLabel={handleUpdateSummaryLabel}
            onRemoveSummary={handleRemoveSummary}
            excerptDropTarget={excerpt.excerptDropTarget}
            associatingFromId={assoc.associatingFromId}
            associationSourceCenter={assoc.associationSourceCenter}
            associationPointer={assoc.associationPointer}
          />
        </ReactFlow>
        </MindMapThemeContext.Provider>

        <CanvasContextMenu
          isOpen={contextMenu.isOpen}
          position={contextMenu.position}
          nodeId={contextMenu.nodeId}
          associationId={contextMenu.associationId}
          paneMenu={contextMenu.pane}
          onFitView={handleFitViewAnimated}
          onExitFocusMode={handleExitFocusMode}
          onClose={closeContextMenu}
          onOpenResourcePicker={setResourcePickerNodeId}
          onFocusBranch={handleFocusBranch}
          onStartAssociation={assoc.handleStartAssociation}
          onEditAssociationLabel={assoc.handleEditAssociationLabel}
          onDeleteAssociation={assoc.handleDeleteAssociation}
          onAiNodeAction={onAiNodeAction}
        />
        <MindMapResourcePicker
          isOpen={!!resourcePickerNodeId}
          nodeId={resourcePickerNodeId || ''}
          existingRefs={
            resourcePickerNodeId
              ? getCachedNodeIndex(document.root).nodeById.get(resourcePickerNodeId)?.refs
              : undefined
          }
          onSelect={handleResourcePickerSelect}
          onClose={handleResourcePickerClose}
        />
        <CanvasMobileToolbars
          isCoarsePointer={isCoarsePointer}
          reciteMode={reciteMode}
          selectedAssociationId={assoc.selectedAssociationId}
          editingAssociationId={assoc.editingAssociationId}
          lastAssociationIdRef={assoc.lastAssociationIdRef}
          onEditAssociationLabel={assoc.setEditingAssociationId}
          onDeleteAssociation={assoc.handleDeleteAssociation}
          onClearSelectedAssociation={clearSelectedAssociation}
          showMobileToolbar={touch.showMobileToolbar}
          focusedNodeId={focusedNodeId}
          lastMobileToolbarNodeIdRef={touch.lastMobileToolbarNodeIdRef}
          mobileToolbarPanel={touch.mobileToolbarPanel}
          onMobileToolbarPanelChange={touch.setMobileToolbarPanel}
          onCloseMobileToolbar={touch.closeMobileToolbar}
          onOpenResourcePicker={setResourcePickerNodeId}
          onStartAssociation={assoc.handleStartAssociation}
          onFocusBranch={handleFocusBranch}
          excerptDropTarget={excerpt.excerptDropTarget}
        />
      </div>
    );
  },
);

export const MindMapCanvas = React.memo(
  React.forwardRef<MindMapCanvasHandle, MindMapCanvasProps>(function MindMapCanvas(props, ref) {
    return (
      <ReactFlowProvider>
        <MindMapCanvasInner ref={ref} {...props} />
      </ReactFlowProvider>
    );
  }),
);
