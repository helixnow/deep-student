/**
 * React Flow 框选多选与 O(log_k N + K) 子树层次包围盒（BVH）空间加速引擎：
 * - 无容器绑定时（如轻量单测环境）返回标准 ReactFlow 框选预设 props 并同步 store.selection；
 * - 绑定画布容器、视口读取器与布局子树后，接管空白区指针框选流：
 *   在布局更新或框选启动时复用 `buildSubtreeSpatialIndex`（双重 WeakMap O(1) 缓存），
 *   每帧通过 `queryMarqueeIntersectingNodeIds` 做三态子树剪枝查询（O(log_k N + K)），
 *   彻底消除 5,000+ 节点下每帧 O(N) 全节点包围盒扫描与 ReactFlow 内部节点表克隆。
 */

import type React from 'react';
import { useCallback, useMemo, useRef } from 'react';
import {
  SelectionMode,
  type KeyCode,
  type OnSelectionChangeFunc,
  type OnSelectionChangeParams,
} from '@xyflow/react';
import type { MindMapStoreApi } from '../store';
import { selectionIdsEqual } from '../store/mindmapStoreHelpers';
import type { MindMapNode } from '../types';
import {
  buildSubtreeSpatialIndex,
  queryMarqueeIntersectingNodeIds,
  type AABB,
  type CullableLayoutNode,
  type RectInput,
  type SubtreeCullStats,
  type SubtreeSpatialIndex,
} from '../utils/layout/subtreeCulling';

export type MarqueeSelectionVariant = 'aggressive' | 'conservative';

export type UseMarqueeSelectionOptions = {
  /** 默认 aggressive */
  variant?: MarqueeSelectionVariant;
  /** 展开树根节点（提供时构建/复用 SubtreeSpatialIndex 层次包围盒） */
  layoutRoot?: MindMapNode | null;
  /** 定位后的布局节点列表（配合 layoutRoot 命中 WeakMap 缓存） */
  layoutNodes?: readonly CullableLayoutNode[];
  /** 可选由外层共享传入的已构建 SubtreeSpatialIndex（避免画布多处重复构建） */
  spatialIndex?: SubtreeSpatialIndex | null;
  /** 画布容器引用（与 getViewport 同时提供时启用 O(log N + K) BVH 框选交互层） */
  containerRef?: React.RefObject<HTMLElement | null>;
  /** 读取当前视口变换 { x, y, zoom } */
  getViewport?: () => { x: number; y: number; zoom: number };
  /** 是否禁用框选（演示模式 / 背诵模式 / 关联线创建态等） */
  disabled?: boolean;
  /** 框选启动时回调 */
  onMarqueeStart?: () => void;
  /** 框选结束时回调 */
  onMarqueeEnd?: () => void;
  /** 框选命中至少一个节点时的附加回调（如清除关联线选中态） */
  onNodesSelected?: () => void;
};

/**
 * 传给 `<ReactFlow>` 的框选相关 props 与 BVH 指针控制器。
 */
export type MarqueeReactFlowProps = {
  selectionOnDrag: boolean;
  selectionMode: SelectionMode;
  /** RF12：`number[]` 为允许平移的鼠标按键；`true` 表示默认左键等 */
  panOnDrag: boolean | number[];
  selectionKeyCode: KeyCode | null;
  /** 按住可临时平移；aggressive 保留 Space，与 RF 默认一致 */
  panActivationKeyCode: KeyCode | null;
  onSelectionChange: OnSelectionChangeFunc;
  /** 当前缓存的子树层次包围盒空间索引 */
  spatialIndex: SubtreeSpatialIndex | null;
  /** O(log N + K) 选框浮层 DOM 引用（挂 .react-flow__selection 类名与实时数量徽标） */
  selectionBoxRef: React.RefObject<HTMLDivElement | null>;
  /** 空白区指针事件（挂载于画布外层容器） */
  onPanePointerDownCapture: React.PointerEventHandler<HTMLDivElement>;
  onPanePointerMoveCapture: React.PointerEventHandler<HTMLDivElement>;
  onPanePointerUpCapture: React.PointerEventHandler<HTMLDivElement>;
  onPanePointerCancelCapture: React.PointerEventHandler<HTMLDivElement>;
  onPaneClickCapture: React.MouseEventHandler<HTMLDivElement>;
  /** 纯函数/编程式世界坐标框选查询并同步 store.selection */
  selectByWorldRect: (
    worldRect: RectInput,
    options?: { mode?: 'intersect' | 'contain'; stats?: SubtreeCullStats },
  ) => string[];
};

export type MarqueeSelectionPreset = Pick<
  MarqueeReactFlowProps,
  'selectionOnDrag' | 'selectionMode' | 'panOnDrag' | 'selectionKeyCode' | 'panActivationKeyCode'
>;

const MARQUEE_DRAG_THRESHOLD_PX = 3;
const POST_MARQUEE_CLICK_SUPPRESS_MS = 320;

/** 激进：左键拖空白框选；平移用中键(1)/右键(2)；空格临时平移 */
export const MARQUEE_SELECTION_AGGRESSIVE: MarqueeSelectionPreset = {
  selectionOnDrag: true,
  selectionMode: SelectionMode.Partial,
  panOnDrag: [1, 2],
  selectionKeyCode: null,
  panActivationKeyCode: 'Space',
};

/** 保守：左键仍平移；Shift+拖框选；部分命中即选中 */
export const MARQUEE_SELECTION_CONSERVATIVE: MarqueeSelectionPreset = {
  selectionOnDrag: false,
  selectionMode: SelectionMode.Partial,
  panOnDrag: true,
  selectionKeyCode: 'Shift',
  panActivationKeyCode: 'Space',
};

export function getMarqueeSelectionPreset(
  variant: MarqueeSelectionVariant = 'aggressive',
): MarqueeSelectionPreset {
  return variant === 'conservative'
    ? MARQUEE_SELECTION_CONSERVATIVE
    : MARQUEE_SELECTION_AGGRESSIVE;
}

/** 从 RF onSelectionChange params 提取 node ids（纯函数，便于单测） */
export function mapSelectionNodeIds(
  params: Pick<OnSelectionChangeParams, 'nodes'>,
): string[] {
  return params.nodes.map((n) => n.id);
}

/** 将容器内局部屏幕坐标选框转换为世界坐标 AABB */
export function screenMarqueeToWorldAABB(
  startLocal: { readonly x: number; readonly y: number },
  currentLocal: { readonly x: number; readonly y: number },
  viewport: { readonly x: number; readonly y: number; readonly zoom: number },
): AABB {
  const safeZoom = Number.isFinite(viewport.zoom) && viewport.zoom > 1e-6 ? viewport.zoom : 1;
  const vx = Number.isFinite(viewport.x) ? viewport.x : 0;
  const vy = Number.isFinite(viewport.y) ? viewport.y : 0;
  const loScreenX = Math.min(startLocal.x, currentLocal.x);
  const hiScreenX = Math.max(startLocal.x, currentLocal.x);
  const loScreenY = Math.min(startLocal.y, currentLocal.y);
  const hiScreenY = Math.max(startLocal.y, currentLocal.y);
  return {
    minX: (loScreenX - vx) / safeZoom,
    minY: (loScreenY - vy) / safeZoom,
    maxX: (hiScreenX - vx) / safeZoom,
    maxY: (hiScreenY - vy) / safeZoom,
  };
}

interface MarqueePointerSession {
  pointerId: number;
  startClientX: number;
  startClientY: number;
  startLocalX: number;
  startLocalY: number;
  containerLeft: number;
  containerTop: number;
  active: boolean;
  index: SubtreeSpatialIndex;
}

/**
 * @param storeApi `useMindMapStoreApi()` 返回值（或 createMindMapStore()）
 */
export function useMarqueeSelection(
  storeApi: MindMapStoreApi,
  options: UseMarqueeSelectionOptions = {},
): MarqueeReactFlowProps {
  const {
    variant = 'aggressive',
    layoutRoot,
    layoutNodes,
    spatialIndex: externalSpatialIndex,
    containerRef,
    getViewport,
    disabled = false,
    onMarqueeStart,
    onMarqueeEnd,
    onNodesSelected,
  } = options;

  const preset = useMemo(() => getMarqueeSelectionPreset(variant), [variant]);
  const bvhPointerEnabled = Boolean(
    containerRef && getViewport && (externalSpatialIndex || (layoutRoot && layoutNodes)),
  );

  const spatialIndex = useMemo<SubtreeSpatialIndex | null>(() => {
    if (externalSpatialIndex !== undefined) return externalSpatialIndex;
    if (!layoutRoot || !layoutNodes || layoutNodes.length === 0) return null;
    return buildSubtreeSpatialIndex(layoutRoot, layoutNodes);
  }, [externalSpatialIndex, layoutRoot, layoutNodes]);

  const selectionBoxRef = useRef<HTMLDivElement | null>(null);
  const sessionRef = useRef<MarqueePointerSession | null>(null);
  const suppressClickUntilRef = useRef(0);

  const liveRef = useRef({
    variant,
    layoutRoot,
    layoutNodes,
    spatialIndex,
    containerRef,
    getViewport,
    disabled,
    bvhPointerEnabled,
    onMarqueeStart,
    onMarqueeEnd,
    onNodesSelected,
  });
  liveRef.current = {
    variant,
    layoutRoot,
    layoutNodes,
    spatialIndex,
    containerRef,
    getViewport,
    disabled,
    bvhPointerEnabled,
    onMarqueeStart,
    onMarqueeEnd,
    onNodesSelected,
  };

  const syncSelectionIds = useCallback(
    (nextIds: string[]) => {
      if (nextIds.length > 0) {
        liveRef.current.onNodesSelected?.();
      }
      const current = storeApi.getState().selection;
      if (selectionIdsEqual(current, nextIds)) return;
      storeApi.getState().setSelection(nextIds);
    },
    [storeApi],
  );

  const onSelectionChange = useCallback<OnSelectionChangeFunc>(
    (params) => {
      const nextIds = mapSelectionNodeIds(params);
      syncSelectionIds(nextIds);
    },
    [syncSelectionIds],
  );

  const selectByWorldRect = useCallback(
    (
      worldRect: RectInput,
      queryOptions?: { mode?: 'intersect' | 'contain'; stats?: SubtreeCullStats },
    ): string[] => {
      const { spatialIndex: curIndex, layoutRoot: curRoot, layoutNodes: curNodes } = liveRef.current;
      const activeIndex =
        curIndex ??
        (curRoot && curNodes && curNodes.length > 0
          ? buildSubtreeSpatialIndex(curRoot, curNodes)
          : null);
      if (!activeIndex) {
        syncSelectionIds([]);
        return [];
      }
      const matched = queryMarqueeIntersectingNodeIds(activeIndex, worldRect, {
        mode: queryOptions?.mode ?? 'intersect',
        stats: queryOptions?.stats,
      });
      syncSelectionIds(matched);
      return matched;
    },
    [syncSelectionIds],
  );

  const hideSelectionBox = useCallback(() => {
    const boxEl = selectionBoxRef.current;
    if (!boxEl) return;
    boxEl.classList.add('hidden');
    boxEl.removeAttribute('data-mm-selection-count');
  }, []);

  const onPanePointerDownCapture = useCallback<React.PointerEventHandler<HTMLDivElement>>(
    (event) => {
      // 下一次独立点击不应被上次框选后的 click 抑制吞掉。
      suppressClickUntilRef.current = 0;
      const {
        bvhPointerEnabled: enabled,
        disabled: isDisabled,
        variant: curVariant,
        containerRef: curContainerRef,
        layoutRoot: curRoot,
        layoutNodes: curNodes,
        spatialIndex: curIndex,
      } = liveRef.current;
      if (!enabled || isDisabled || !curRoot || !curNodes) return;
      if (typeof event.button === 'number' && event.button !== 0) return;
      if (!Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return;

      const target = event.target as HTMLElement | null;
      if (!target || !target.classList.contains('react-flow__pane')) return;

      if (curVariant === 'conservative') {
        if (!event.shiftKey) return;
        // RF 的平移监听 mousedown。仅停止 pointerdown 冒泡仍会产生兼容鼠标事件。
        event.preventDefault();
        event.stopPropagation();
        target.closest<HTMLElement>('.mindmap-container')?.focus({ preventScroll: true });
      } else {
        // 激进模式下若按住 Space 临时平移，RF 会给 pane 注入 draggable 类，此时让位给平移
        if (target.classList.contains('draggable')) return;
      }

      const containerEl = curContainerRef?.current ?? event.currentTarget;
      const rect = containerEl.getBoundingClientRect();
      const index = curIndex ?? buildSubtreeSpatialIndex(curRoot, curNodes);

      sessionRef.current = {
        pointerId: event.pointerId ?? 0,
        startClientX: event.clientX,
        startClientY: event.clientY,
        startLocalX: event.clientX - rect.left,
        startLocalY: event.clientY - rect.top,
        containerLeft: rect.left,
        containerTop: rect.top,
        active: false,
        index,
      };
    },
    [],
  );

  const onPanePointerMoveCapture = useCallback<React.PointerEventHandler<HTMLDivElement>>(
    (event) => {
      const session = sessionRef.current;
      if (!session || session.pointerId !== (event.pointerId ?? 0)) return;
      if (!Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return;
      if (liveRef.current.disabled) {
        sessionRef.current = null;
        hideSelectionBox();
        return;
      }

      const dx = event.clientX - session.startClientX;
      const dy = event.clientY - session.startClientY;
      if (!session.active) {
        if (!(Math.hypot(dx, dy) >= MARQUEE_DRAG_THRESHOLD_PX)) return;
        session.active = true;
        try {
          event.currentTarget.setPointerCapture?.(event.pointerId);
        } catch {
          // ignore synthetic test events without DOM pointer capture
        }
        liveRef.current.onMarqueeStart?.();
      }

      event.preventDefault();
      event.stopPropagation();

      const currentLocalX = event.clientX - session.containerLeft;
      const currentLocalY = event.clientY - session.containerTop;
      const boxX = Math.min(session.startLocalX, currentLocalX);
      const boxY = Math.min(session.startLocalY, currentLocalY);
      const boxW = Math.abs(currentLocalX - session.startLocalX);
      const boxH = Math.abs(currentLocalY - session.startLocalY);

      const viewport = liveRef.current.getViewport?.() ?? { x: 0, y: 0, zoom: 1 };
      const worldAABB = screenMarqueeToWorldAABB(
        { x: session.startLocalX, y: session.startLocalY },
        { x: currentLocalX, y: currentLocalY },
        viewport,
      );
      const matched = queryMarqueeIntersectingNodeIds(session.index, worldAABB, {
        mode: 'intersect',
      });

      const boxEl = selectionBoxRef.current;
      if (boxEl) {
        boxEl.classList.remove('hidden');
        boxEl.style.transform = `translate3d(${boxX}px, ${boxY}px, 0)`;
        boxEl.style.width = `${boxW}px`;
        boxEl.style.height = `${boxH}px`;
        if (matched.length > 0) {
          boxEl.setAttribute('data-mm-selection-count', String(matched.length));
        } else {
          boxEl.removeAttribute('data-mm-selection-count');
        }
      }

      syncSelectionIds(matched);
    },
    [hideSelectionBox, syncSelectionIds],
  );

  const finishPointerSession = useCallback(
    (event: React.PointerEvent<HTMLDivElement>, cancelled: boolean) => {
      const session = sessionRef.current;
      if (!session || session.pointerId !== (event.pointerId ?? 0)) return;
      sessionRef.current = null;

      try {
        if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
          event.currentTarget.releasePointerCapture?.(event.pointerId);
        }
      } catch {
        // ignore synthetic events
      }

      hideSelectionBox();
      if (!session.active) return;

      event.stopPropagation();
      if (!cancelled) {
        suppressClickUntilRef.current = Date.now() + POST_MARQUEE_CLICK_SUPPRESS_MS;
        const { focusedNodeId, selection } = storeApi.getState();
        if (!focusedNodeId || !selection.includes(focusedNodeId)) {
          const first = selection[0] ?? null;
          storeApi.setState({ focusedNodeId: first, selectionAnchorId: first });
        }
      }
      liveRef.current.onMarqueeEnd?.();
    },
    [hideSelectionBox, storeApi],
  );

  const onPanePointerUpCapture = useCallback<React.PointerEventHandler<HTMLDivElement>>(
    (event) => {
      finishPointerSession(event, false);
    },
    [finishPointerSession],
  );

  const onPanePointerCancelCapture = useCallback<React.PointerEventHandler<HTMLDivElement>>(
    (event) => {
      finishPointerSession(event, true);
    },
    [finishPointerSession],
  );

  const onPaneClickCapture = useCallback<React.MouseEventHandler<HTMLDivElement>>((event) => {
    if (suppressClickUntilRef.current > Date.now()) {
      suppressClickUntilRef.current = 0;
      event.stopPropagation();
      event.preventDefault();
    }
  }, []);

  return useMemo(
    () => ({
      ...preset,
      // 启用 BVH 指针框选引擎时关闭 RF 内置 O(N) 框选扫描，保留 panOnDrag 与 Space 临时平移
      selectionOnDrag: bvhPointerEnabled ? false : preset.selectionOnDrag,
      selectionKeyCode: bvhPointerEnabled ? null : preset.selectionKeyCode,
      onSelectionChange,
      spatialIndex,
      selectionBoxRef,
      onPanePointerDownCapture,
      onPanePointerMoveCapture,
      onPanePointerUpCapture,
      onPanePointerCancelCapture,
      onPaneClickCapture,
      selectByWorldRect,
    }),
    [
      preset,
      bvhPointerEnabled,
      onSelectionChange,
      spatialIndex,
      onPanePointerDownCapture,
      onPanePointerMoveCapture,
      onPanePointerUpCapture,
      onPanePointerCancelCapture,
      onPaneClickCapture,
      selectByWorldRect,
    ],
  );
}
