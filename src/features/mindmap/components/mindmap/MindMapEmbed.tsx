/**
 * 嵌入式思维导图组件
 *
 * 用于在聊天消息等场景中内联渲染思维导图预览：
 * - 独立只读 Store 与 ThemeContext 隔离，不串染全局 defaultMindMapStore，消除 2N 独立主题订阅
 * - 开启 onlyRenderVisibleElements + 预注入静态 handles，实现零屏外 DOM 挂载
 * - 大图（> 400 节点）预览副本默认自动折叠深层分支，兼顾可读性与渲染帧率
 */

import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  useNodesInitialized,
  type Node,
  type Edge,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import '../../styles/mindmap.css';

import { cn } from '@/lib/utils';
import { DsButton } from '@/components/ui/DsButton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/shad/Tooltip';
import {
  WarningCircle,
  ArrowsOut,
  ArrowClockwise,
  MagnifyingGlassPlus,
  MagnifyingGlassMinus,
  Crosshair,
  GitFork,
  PencilSimple,
  ListBullets,
} from '@phosphor-icons/react';
import { dstu } from '@/dstu';
import { normalizeResourceInstanceKey } from '@/shared/content/resourceIdentity';
import { MindmapEmbedHostContext } from '@/shared/mindmap/embedHost';

import {
  getMindMap,
  getMindMapContent,
  getMindMapVersion,
  getMindMapVersionContent,
} from '../../api';
import {
  DEFAULT_LAYOUT_CONFIG,
  REACTFLOW_CONFIG,
  ROOT_NODE_STYLE,
  calculateBaseNodeHeight,
} from '../../constants';
import { createMindMapStore, MindMapStoreContext, type MindMapStoreApi } from '../../store';
import { getCachedNodeIndex } from '../../store/mindmapStoreHelpers';
import { LayoutRegistry } from '../../registry';
import type { IStyleTheme } from '../../registry/types';
import { useCoarsePointer } from '../../hooks/useCoarsePointer';
import {
  MindMapThemeContext,
  useMindMapDarkMode,
  useMindMapTheme,
  useStableCanvasThemeContext,
} from '../../hooks/useMindMapTheme';
import { ensureInitialized } from '../../init';
import { buildCanvasThemeVars } from './CanvasBottomControls';
import { computeStaticNodeHandles } from './hooks/useCanvasNodeDrag';
import { nodeTypes } from './nodes';
import { edgeTypes } from './edges';
import type { MindMapDocument, MindMapNode, MindMapViewType, VfsMindMap } from '../../types';
import { expandAncestorsInTree, resolveMindmapNodeTarget } from '../../utils/nodeTarget';

// ============================================================================
// 类型与常量定义
// ============================================================================

export interface MindMapEmbedProps {
  /** 思维导图 ID（当前版本） */
  mindmapId?: string;
  /** 思维导图版本 ID（历史版本快照） */
  versionId?: string;
  /** 容器高度（默认 280px） */
  height?: number;
  /** 自定义类名 */
  className?: string;
  /** 点击打开回调 */
  onOpen?: (mindmapId: string, view?: MindMapViewType) => void;
  /** 宿主支持直接打开指定视图时，用画布下方的操作替代角落按钮。 */
  showViewActions?: boolean;
  openLabel?: string;
  /** 是否显示打开按钮 */
  showOpenButton?: boolean;
  /** 外部传入的显示标题（加载期间 fallback 显示） */
  displayTitle?: string;
  /**
   * 节点定位提示（引用 `[思维导图:mm_xxx#节点:标题]` 的 `#` 段：节点 ID 或文字）。
   * 命中时预览展开其祖先、选中高亮并居中该节点；未命中则按原样整图预览。
   */
  focusNodeHint?: string;
}

interface LoadState {
  loading: boolean;
  error: string | null;
  metadata: VfsMindMap | null;
  document: MindMapDocument | null;
  parentMindmapId: string | null;
}

const LARGE_MAP_NODE_THRESHOLD = 10;
/** 超大图预览自动折叠阈值：超过后默认折叠 depth >= 2 的分支，保护聊天流流畅度 */
export const EMBED_AUTO_COLLAPSE_NODE_THRESHOLD = 400;
const EMBED_AUTO_COLLAPSE_MAX_DEPTH = 2;
const EMBED_TARGET_MIN_ZOOM = 0.75;

// 预览的首帧、回中、容器变宽与切换结构都应容纳全图。定向引用另行放大到目标节点。
const EMBED_FIT_VIEW_OPTIONS = Object.freeze({
  padding: '6.52%',
  minZoom: REACTFLOW_CONFIG.minZoom,
  maxZoom: 1,
} as const);
const EMBED_PRO_OPTIONS = Object.freeze({ hideAttribution: true });
const EMBED_MEASURED_NODE_HEIGHTS: Record<string, number> = Object.freeze({});
const NOOP_NODE_HANDLER = () => {};

const EMBED_EDGE_TYPE_MAP: Record<string, string> = {
  bezier: 'curved',
  curved: 'curved',
  straight: 'straight',
  orthogonal: 'orthogonal',
  step: 'step',
  smoothstep: 'smoothstep',
};

/** 嵌入卡片角落控制按钮的统一外观（缩放/布局/打开等） */
const EMBED_CONTROL_BUTTON_CLASS = cn(
  'p-1.5 rounded-md [@media(pointer:coarse)]:!min-w-11 [@media(pointer:coarse)]:!min-h-11',
  'inline-flex items-center justify-center',
  'bg-background/80 hover:bg-background',
  'border border-border/50 hover:border-border',
  'text-muted-foreground hover:text-foreground',
  'transition-all duration-150',
  'cursor-pointer',
);

/**
 * 在只读预览副本上自动收起超过指定深度的非空分支，不触碰原文档对象引用。
 */
export function collapseDeepBranchesForEmbedPreview(
  root: MindMapNode,
  maxExpandedDepth = EMBED_AUTO_COLLAPSE_MAX_DEPTH,
): MindMapNode {
  const cloneUpTo = (node: MindMapNode, depth: number): MindMapNode => {
    if (!node.children || node.children.length === 0) {
      return node;
    }
    if (depth >= maxExpandedDepth) {
      return node.collapsed ? node : { ...node, collapsed: true };
    }
    let changed = false;
    const nextChildren = node.children.map((child) => {
      const nextChild = cloneUpTo(child, depth + 1);
      if (nextChild !== child) changed = true;
      return nextChild;
    });
    return changed ? { ...node, children: nextChildren } : node;
  };
  return cloneUpTo(root, 0);
}

// ============================================================================
// 内部组件：ReactFlow 渲染器
// ============================================================================

type EmbedStyleTheme = IStyleTheme & { useBranchPalette?: boolean };

/** 彩虹分支策略与主画布统一：优先读取主题 `useBranchPalette`，缺省仅 `colorful`/`colorful-dark` 开启 */
export function shouldApplyEmbedBranchPalette(
  theme?: EmbedStyleTheme | null,
): boolean {
  if (!theme?.palette || theme.palette.length === 0) return false;
  if (typeof theme.useBranchPalette === 'boolean') {
    return theme.useBranchPalette;
  }
  return theme.id === 'colorful' || theme.id === 'colorful-dark';
}

interface MindMapEmbedInnerProps {
  document: MindMapDocument;
  metadata: VfsMindMap | null;
  /** 引用定位到的节点（已在 document 中展开祖先） */
  targetNodeId?: string | null;
  /** 嵌入导图绑定的主题 ID（与独立 store 及 ThemeContext 保持同步） */
  embedStyleId: string;
  /** 实时响应暗色模式切换的主题对象（来自 useMindMapTheme） */
  theme?: EmbedStyleTheme;
}

const MindMapEmbedInner: React.FC<MindMapEmbedInnerProps> = ({
  document,
  targetNodeId,
  embedStyleId,
  theme,
}) => {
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
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 按语言标识稳定引用
    [resolvedLang],
  );
  const { fitView, zoomIn, zoomOut, setCenter, getZoom } = useReactFlow();
  const hasFitView = useRef(false);
  const isCoarsePointer = useCoarsePointer();
  // 粗指针也可能是遥控器等非触摸设备，这时需要保留缩放按钮。
  const touchZoom = isCoarsePointer && typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0;

  const measuredNodeHeights = EMBED_MEASURED_NODE_HEIGHTS;
  const [isBothLayout, setIsBothLayout] = useState(true);
  const layoutId = isBothLayout ? 'balanced' : 'tree';
  const layoutDirection = isBothLayout ? 'both' : 'right';
  const edgeType = 'bezier';

  const handleToggleLayout = useCallback(() => {
    setIsBothLayout((prev) => !prev);
    hasFitView.current = false;
  }, []);

  const layoutEngine = useMemo(
    () => LayoutRegistry.get(layoutId) ?? LayoutRegistry.get('tree'),
    [layoutId],
  );

  const defaultEdgeOptions = useMemo(
    () => ({ type: EMBED_EDGE_TYPE_MAP[edgeType] || 'curved' }),
    [edgeType],
  );

  const handleZoomIn = useCallback(() => zoomIn({ duration: 200 }), [zoomIn]);
  const handleZoomOut = useCallback(() => zoomOut({ duration: 200 }), [zoomOut]);
  const handleFitView = useCallback(
    () => fitView({ ...EMBED_FIT_VIEW_OPTIONS, duration: 200 }),
    [fitView],
  );

  // 计算布局并预注入 measured + handles（实现视口外节点零 DOM 首帧挂载）
  const { nodes, edges } = useMemo(() => {
    if (!document?.root || !layoutEngine) {
      return { nodes: [] as Node[], edges: [] as Edge[] };
    }

    const validDirection = layoutEngine.directions.includes(layoutDirection)
      ? layoutDirection
      : layoutEngine.defaultDirection;

    const layoutConfig = {
      ...DEFAULT_LAYOUT_CONFIG,
      direction: validDirection,
      nodeHeight: Math.max(
        DEFAULT_LAYOUT_CONFIG.nodeHeight,
        calculateBaseNodeHeight(theme?.node?.branch, 15, '6px 12px'),
        calculateBaseNodeHeight(theme?.node?.leaf, 14, '4px 8px'),
      ),
      rootNodeHeight: Math.max(
        DEFAULT_LAYOUT_CONFIG.rootNodeHeight,
        calculateBaseNodeHeight(ROOT_NODE_STYLE, 18, '12px 24px'),
      ),
      measuredNodeHeights,
      unnamedNodeLabel: t('node.unnamed'),
    };

    const layoutResult = layoutEngine.calculate(document.root, layoutConfig, validDirection);

    const colorMap = new Map<string, string>();
    if (shouldApplyEmbedBranchPalette(theme) && theme?.palette) {
      const palette = theme.palette;
      document.root.children?.forEach((child, index) => {
        const color = palette[index % palette.length];
        const stack: MindMapNode[] = [child];
        while (stack.length > 0) {
          const cur = stack.pop()!;
          colorMap.set(cur.id, color);
          for (let i = 0; i < cur.children.length; i += 1) {
            stack.push(cur.children[i]!);
          }
        }
      });
    }

    const preparedNodes = layoutResult.nodes.map((node) => {
      const color = colorMap.get(node.id);
      const width = typeof node.width === 'number' && node.width > 0 ? node.width : 100;
      const height = typeof node.height === 'number' && node.height > 0 ? node.height : 36;
      const nextData: Record<string, unknown> = {
        ...(node.data as Record<string, unknown>),
        isEmbed: true,
        ...(color ? { branchColor: color } : {}),
      };
      return {
        ...node,
        measured: { width, height },
        handles: computeStaticNodeHandles(node.type, nextData, width, height),
        data: nextData,
        selected: Boolean(targetNodeId && node.id === targetNodeId),
      };
    });

    const preparedEdges =
      colorMap.size > 0
        ? layoutResult.edges.map((edge) => {
            const color = colorMap.get(edge.target);
            return color
              ? { ...edge, style: { ...edge.style, stroke: color } }
              : edge;
          })
        : layoutResult.edges;

    // embedStyleId 已同步至外层独立 Store 与 MindMapThemeContext，节点直接走 Context O(1) 读取主题
    void embedStyleId;

    return { nodes: preparedNodes, edges: preparedEdges };
  }, [document, layoutEngine, layoutDirection, measuredNodeHeights, theme, targetNodeId, embedStyleId, t]);

  // 初始化时及布局切换后自适应视图
  useEffect(() => {
    if (nodes.length === 0) return;
    if (!hasFitView.current) {
      hasFitView.current = true;
      const timer = setTimeout(() => {
        fitView({ ...EMBED_FIT_VIEW_OPTIONS, duration: 0 });
        const target = targetNodeId ? nodes.find((n) => n.id === targetNodeId) : undefined;
        if (target) {
          const width = target.measured?.width || target.width || 100;
          const height = target.measured?.height || target.height || 36;
          setCenter(target.position.x + width / 2, target.position.y + height / 2, {
            zoom: Math.max(getZoom(), EMBED_TARGET_MIN_ZOOM),
            duration: 0,
          });
        }
      }, 100);
      return () => clearTimeout(timer);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅首次/布局切换时 fit；nodes 引用变化不重跑
  }, [nodes.length, fitView, isBothLayout, targetNodeId, setCenter, getZoom]);

  const nodesInitialized = useNodesInitialized();
  const centeredTargetRef = useRef<string | null>(null);
  useEffect(() => {
    if (!nodesInitialized || !targetNodeId || centeredTargetRef.current === targetNodeId) return;
    centeredTargetRef.current = targetNodeId;
    const frame = requestAnimationFrame(() => fitRef.current());
    return () => cancelAnimationFrame(frame);
  }, [nodesInitialized, targetNodeId]);

  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const fitRef = useRef<() => void>(() => {});
  fitRef.current = () => {
    const target = targetNodeId ? nodes.find((n) => n.id === targetNodeId) : undefined;
    if (!target) fitView({ ...EMBED_FIT_VIEW_OPTIONS, duration: 150 });
    if (target) {
      const width = target.measured?.width || target.width || 100;
      const height = target.measured?.height || target.height || 36;
      setCenter(target.position.x + width / 2, target.position.y + height / 2, {
        zoom: Math.max(getZoom(), EMBED_TARGET_MIN_ZOOM),
        duration: 0,
      });
    }
  };
  useEffect(() => {
    const el = wrapperRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let lastWidth = el.clientWidth;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const observer = new ResizeObserver(() => {
      const width = el.clientWidth;
      if (Math.abs(width - lastWidth) < 8) return;
      lastWidth = width;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => fitRef.current(), 150);
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      if (timer) clearTimeout(timer);
    };
  }, []);

  const layoutTooltipText = isBothLayout ? t('embed.layoutSingle') : t('embed.layoutBoth');

  return (
    <div
      ref={wrapperRef}
      className={cn('w-full h-full relative', isCoarsePointer && 'mm-touch-embed')}
      // 单指仍可纵向滚动笔记。仅双指 move 交给 RF，保留完整的 start/end 以跟踪两指。
      onTouchMoveCapture={isCoarsePointer ? event => {
        if (event.touches.length === 1) event.stopPropagation();
      } : undefined}
    >
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        defaultEdgeOptions={defaultEdgeOptions}
        fitView={!targetNodeId}
        fitViewOptions={EMBED_FIT_VIEW_OPTIONS}
        minZoom={EMBED_FIT_VIEW_OPTIONS.minZoom}
        maxZoom={1.5}
        onlyRenderVisibleElements
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable={false}
        panOnScroll={false}
        zoomOnScroll={false}
        preventScrolling={false}
        zoomOnDoubleClick={false}
        // RF 13 需要 panOnDrag 才会接收双指 touchstart。单指滚动由外层放行。
        panOnDrag={!isCoarsePointer || touchZoom}
        zoomOnPinch
        proOptions={EMBED_PRO_OPTIONS}
        ariaLabelConfig={ariaLabelConfig}
        onNodeClick={NOOP_NODE_HANDLER}
        onNodeDoubleClick={NOOP_NODE_HANDLER}
      />
      <div className="absolute bottom-2 left-2 flex gap-1">
        <Tooltip>
          <TooltipTrigger asChild>
            <DsButton
              variant="ghost"
              onClick={handleToggleLayout}
              className={EMBED_CONTROL_BUTTON_CLASS}
              aria-label={layoutTooltipText}
            >
              <GitFork className={cn('w-3.5 h-3.5', isBothLayout && 'text-primary')} />
            </DsButton>
          </TooltipTrigger>
          <TooltipContent side="top">{layoutTooltipText}</TooltipContent>
        </Tooltip>
        {!touchZoom && (
          <>
            <Tooltip>
              <TooltipTrigger asChild>
                <DsButton
                  variant="ghost"
                  onClick={handleZoomIn}
                  className={EMBED_CONTROL_BUTTON_CLASS}
                  aria-label={t('embed.zoomIn')}
                >
                  <MagnifyingGlassPlus size={14} />
                </DsButton>
              </TooltipTrigger>
              <TooltipContent side="top">{t('embed.zoomIn')}</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <DsButton
                  variant="ghost"
                  onClick={handleZoomOut}
                  className={EMBED_CONTROL_BUTTON_CLASS}
                  aria-label={t('embed.zoomOut')}
                >
                  <MagnifyingGlassMinus size={14} />
                </DsButton>
              </TooltipTrigger>
              <TooltipContent side="top">{t('embed.zoomOut')}</TooltipContent>
            </Tooltip>
          </>
        )}
        <Tooltip>
          <TooltipTrigger asChild>
            <DsButton
              variant="ghost"
              onClick={handleFitView}
              className={EMBED_CONTROL_BUTTON_CLASS}
              aria-label={t('embed.fitView')}
            >
              <Crosshair className="w-3.5 h-3.5" />
            </DsButton>
          </TooltipTrigger>
          <TooltipContent side="top">{t('embed.fitView')}</TooltipContent>
        </Tooltip>
      </div>
    </div>
  );
};

// 删除和恢复事件可能只有路径。快照正文不可变，仅编辑入口需要跟随父导图的存活状态。
function useEmbedSource(id: string | undefined, watchContent: boolean) {
  const [removed, setRemoved] = useState(false);
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => {
    setRemoved(false);
    setRevision(value => value + 1);
  }, []);
  useEffect(() => {
    if (!id) return;
    return dstu.watch('*', event => {
      if ((event.node?.id || normalizeResourceInstanceKey(event.path)) !== id) return;
      if (event.type === 'deleted' || event.type === 'purged') setRemoved(true);
      else if (event.type === 'restored' || (watchContent && event.type === 'updated')) reload();
    });
  }, [id, watchContent, reload]);
  return { removed, revision, reload };
}

function EmbedViewActions({ id, snapshot, onOpen }: {
  id: string;
  snapshot: boolean;
  onOpen: NonNullable<MindMapEmbedProps['onOpen']>;
}) {
  const { t } = useTranslation('mindmap');
  const [parentAvailable, setParentAvailable] = useState(false);
  const { removed, revision } = useEmbedSource(snapshot ? id : undefined, false);
  useEffect(() => {
    if (!snapshot) return;
    setParentAvailable(false);
    if (removed) return;
    // 聊天产物通常引用 mv_ 快照。只核对父导图是否仍存在，不替换预览内容。
    let cancelled = false;
    void getMindMap(id).then((parent) => {
      if (!cancelled) setParentAvailable(parent?.id === id && !parent.deletedAt);
    }).catch(() => {
      // 无法确认父导图可用时，仍可阅读快照。
    });
    return () => { cancelled = true; };
  }, [id, snapshot, removed, revision]);

  if (snapshot && (removed || !parentAvailable)) return null;
  return (
    <div className="mt-2 flex flex-wrap gap-2">
      <DsButton
        className="min-h-[var(--touch-target-size)] min-w-[var(--touch-target-size)] grow bg-primary/10 text-primary"
        onClick={() => onOpen(id, 'mindmap')}
      >
        <PencilSimple size={18} aria-hidden />
        {t('embed.openMap')}
      </DsButton>
      <DsButton
        className="min-h-[var(--touch-target-size)] min-w-[var(--touch-target-size)] grow border-border text-foreground"
        onClick={() => onOpen(id, 'outline')}
      >
        <ListBullets size={18} aria-hidden />
        {t('toolbar.outline')}
      </DsButton>
    </div>
  );
}

// ============================================================================
// 主组件
// ============================================================================

// 流式产物可在同一位置换成另一份引用，切换时同步丢弃旧预览及其打开目标。
export const MindMapEmbed: React.FC<MindMapEmbedProps> = (props) => (
  <ReactFlowProvider key={props.mindmapId || props.versionId}>
    <MindMapEmbedResource {...props} />
  </ReactFlowProvider>
);

const MindMapEmbedResource: React.FC<MindMapEmbedProps> = ({
  mindmapId,
  versionId,
  height = 280,
  className,
  onOpen,
  showViewActions,
  openLabel,
  showOpenButton = true,
  displayTitle,
  focusNodeHint,
}) => {
  ensureInitialized();
  const { t } = useTranslation('mindmap');
  const host = React.useContext(MindmapEmbedHostContext);
  const openInHost = useCallback((id: string, view?: MindMapViewType) => {
    host?.open({ id, title: displayTitle, nodeHint: focusNodeHint, view });
  }, [displayTitle, focusNodeHint, host]);
  const [state, setState] = useState<LoadState>({
    loading: true,
    error: null,
    metadata: null,
    document: null,
    parentMindmapId: null,
  });

  // 独立只读 Store 实例：隔离全局 defaultMindMapStore，使节点装饰/图片/完成框精准读取本预览文档
  const embedStoreRef = useRef<MindMapStoreApi | null>(null);
  if (!embedStoreRef.current) {
    embedStoreRef.current = createMindMapStore();
  }
  const embedStore = embedStoreRef.current;

  useEffect(() => {
    return () => {
      try {
        embedStore.getState().destroy();
      } catch {
        // 忽略销毁阶段异常
      }
    };
  }, [embedStore]);

  const targetId = mindmapId || versionId;

  const { removed, revision, reload } = useEmbedSource(targetId?.startsWith('mv_') ? undefined : targetId, true);

  // 单次 O(1) 缓存统计导图节点总数，供标题计数、容器高度与大图保护共同复用
  const nodeCount = useMemo(() => {
    if (!state.document?.root) return 0;
    return getCachedNodeIndex(state.document.root).totalCount;
  }, [state.document]);

  const actualHeight = nodeCount > LARGE_MAP_NODE_THRESHOLD ? height * 2 : height;

  useEffect(() => {
    if (removed) {
      setState({
        loading: false, error: t('embed.notFound'), metadata: null, document: null, parentMindmapId: null,
      });
      return;
    }
    let cancelled = false;

    const loadMindMap = async () => {
      try {
        setState((prev) => ({ ...prev, loading: !prev.document, error: null }));

        if (!targetId) {
          setState((prev) => ({ ...prev, loading: false, error: t('embed.notFound') }));
          return;
        }

        const isVersionRef = targetId.startsWith('mv_');
        let metadata: VfsMindMap | null = null;
        let contentStr: string | null = null;
        let parentMmId: string | null = null;

        if (isVersionRef) {
          const [versionMeta, versionContent] = await Promise.all([
            getMindMapVersion(targetId),
            getMindMapVersionContent(targetId),
          ]);
          contentStr = versionContent;
          if (versionMeta) {
            parentMmId = versionMeta.mindmapId;
            metadata = {
              id: versionMeta.mindmapId,
              resourceId: versionMeta.resourceId,
              title: versionMeta.title,
              description: versionMeta.source
                ? t('embed.versionSource', { source: versionMeta.source })
                : undefined,
              isFavorite: false,
              defaultView: 'mindmap',
              theme: null,
              settings: null,
              createdAt: versionMeta.createdAt,
              updatedAt: versionMeta.createdAt,
            } as VfsMindMap;
          }
        } else {
          [metadata, contentStr] = await Promise.all([
            getMindMap(targetId),
            getMindMapContent(targetId),
          ]);
        }

        if (cancelled) return;

        if (!metadata && !contentStr) {
          setState((prev) => ({ ...prev, loading: false, error: t('embed.notFound') }));
          return;
        }

        let document: MindMapDocument | null = null;
        if (contentStr) {
          try {
            document = JSON.parse(contentStr);
          } catch {
            document = null;
          }
        }

        if (!document?.root) {
          document = {
            root: {
              id: 'root',
              text: metadata?.title || displayTitle || t('embed.newMindMap'),
              children: [],
            },
          } as MindMapDocument;
        }

        setState({
          loading: false,
          error: null,
          metadata,
          document,
          parentMindmapId: parentMmId,
        });
      } catch (err: unknown) {
        if (cancelled) return;
        console.error('[MindMapEmbed] Load failed:', err);
        setState((prev) => ({ ...prev, loading: false, error: t('embed.loadFailed') }));
      }
    };

    void loadMindMap();

    return () => {
      cancelled = true;
    };
  }, [displayTitle, t, targetId, removed, revision]);

  // 大图自动折叠深层分支 + 引用目标祖先展开（均在只读预览副本上完成）
  const { targetNodeId, previewDocument } = useMemo(() => {
    const doc = state.document;
    if (!doc?.root) return { targetNodeId: null, previewDocument: doc };

    const target = focusNodeHint
      ? resolveMindmapNodeTarget(doc.root, { text: focusNodeHint })
      : null;

    let nextRoot = doc.root;
    if (nodeCount > EMBED_AUTO_COLLAPSE_NODE_THRESHOLD) {
      nextRoot = collapseDeepBranchesForEmbedPreview(nextRoot, EMBED_AUTO_COLLAPSE_MAX_DEPTH);
    }
    if (target) {
      nextRoot = expandAncestorsInTree(nextRoot, target.nodeId);
    }

    return {
      targetNodeId: target?.nodeId ?? null,
      previewDocument: nextRoot === doc.root ? doc : { ...doc, root: nextRoot },
    };
  }, [state.document, focusNodeHint, nodeCount]);

  const embedStyleId =
    previewDocument?.meta?.renderConfig?.styleId ||
    state.metadata?.theme ||
    'default';

  useEffect(() => {
    if (!previewDocument) return;
    embedStore.setState({
      document: previewDocument,
      styleId: embedStyleId,
      reciteMode: false,
      editingNodeId: null,
      editingNoteNodeId: null,
    });
  }, [embedStore, previewDocument, embedStyleId]);

  const activeTheme = useMindMapTheme(embedStyleId) as EmbedStyleTheme | undefined;
  const isDark = useMindMapDarkMode();
  const embedThemeVars = useMemo<React.CSSProperties | undefined>(
    () => (activeTheme ? buildCanvasThemeVars(activeTheme, isDark) : undefined),
    [activeTheme, isDark],
  );
  const embedThemeContextValue = useStableCanvasThemeContext(
    embedStyleId,
    (activeTheme ?? {}) as IStyleTheme,
    isDark,
    nodeCount > 120,
  );

  const handleOpen = useCallback(() => {
    const openId = state.parentMindmapId || (targetId?.startsWith('mv_') ? null : targetId);
    if (!openId) return;
    if (onOpen) {
      onOpen(openId);
      return;
    }
    const dstuPath = openId.startsWith('/') ? openId : `/${openId}`;

    const navEvent = new CustomEvent('NAVIGATE_TO_VIEW', {
      detail: {
        view: 'learning-hub',
        openResource: dstuPath,
      },
    });
    window.dispatchEvent(navEvent);
  }, [onOpen, targetId, state.parentMindmapId]);

  if (state.loading) {
    return (
      <div
        className={cn(
          'relative flex flex-col items-center justify-center rounded-lg overflow-hidden',
          'bg-muted/30 border border-border/50',
          className,
        )}
        style={{ height }}
        role="status"
        aria-label={t('embed.loading')}
      >
        <div
          className="flex items-center gap-4 motion-safe:animate-pulse"
          aria-hidden
        >
          <div className="flex flex-col items-end gap-2.5">
            <div className="h-3 w-16 rounded-full bg-muted-foreground/15" />
            <div className="h-3 w-24 rounded-full bg-muted-foreground/15" />
            <div className="h-3 w-14 rounded-full bg-muted-foreground/15" />
          </div>
          <div className="h-7 w-28 rounded-lg bg-muted-foreground/25" />
          <div className="flex flex-col items-start gap-2.5">
            <div className="h-3 w-20 rounded-full bg-muted-foreground/15" />
            <div className="h-3 w-14 rounded-full bg-muted-foreground/15" />
            <div className="h-3 w-24 rounded-full bg-muted-foreground/15" />
          </div>
        </div>
        <div className="absolute top-2.5 left-3 right-10 flex items-center gap-2 text-muted-foreground">
          {displayTitle && (
            <span className="text-sm font-medium text-foreground/70 truncate">
              {displayTitle}
            </span>
          )}
          <span className="text-xs whitespace-nowrap">{t('embed.loading')}</span>
        </div>
      </div>
    );
  }

  if (state.error) {
    return (
      <div
        className={cn(
          'flex flex-col items-center justify-center gap-2 rounded-lg',
          'bg-destructive/5 border border-destructive/20',
          className,
        )}
        style={{ height }}
        role="alert"
      >
        <div className="flex items-center gap-2 text-destructive">
          <WarningCircle size={20} />
          <span>{state.error}</span>
        </div>
        <DsButton
          variant="ghost"
          className="ds-btn text-xs text-muted-foreground hover:text-foreground [@media(pointer:coarse)]:!min-h-11"
          onClick={reload}
        >
          <ArrowClockwise size={13} />
          {t('shellV2.embed.retry')}
        </DsButton>
      </div>
    );
  }

  const resolvedOpenLabel = openLabel ?? t('embed.openInNewWindow');
  const actionOpen = onOpen ?? (host ? openInHost : undefined);
  const showActionRow = showOpenButton && (showViewActions ?? !onOpen) && !!actionOpen;
  const editableId = state.metadata && !state.metadata.deletedAt ? state.metadata.id : null;

  const preview = (
    <div
      className={cn(
        'mindmap-container relative rounded-lg overflow-hidden',
        'border border-border/50',
        'group',
        className,
      )}
      style={{ height: actualHeight, ...embedThemeVars }}
    >
      <MindMapStoreContext.Provider value={embedStore}>
        <MindMapThemeContext.Provider value={embedThemeContextValue}>
          <MindMapEmbedInner
            document={previewDocument!}
            metadata={state.metadata}
            targetNodeId={targetNodeId}
            embedStyleId={embedStyleId}
            theme={activeTheme}
          />
        </MindMapThemeContext.Provider>
      </MindMapStoreContext.Provider>

      {(state.metadata || displayTitle) && (
        <div className="absolute top-0 left-0 right-0 px-3 py-1.5 bg-gradient-to-b from-[var(--mm-bg)]/85 to-transparent pointer-events-none">
          <span className="text-sm font-medium text-[var(--mm-text)] truncate">
            {state.metadata?.title || displayTitle}
          </span>
          {nodeCount > 0 && (
            <span className="ml-1.5 text-xs text-[var(--mm-text-muted)]">
              {t('embed.nodeCount', { count: nodeCount })}
            </span>
          )}
        </div>
      )}

      {showOpenButton && !showActionRow && (
        <div className="absolute top-2 right-2">
          <Tooltip>
            <TooltipTrigger asChild>
              <DsButton
                variant="ghost"
                onClick={handleOpen}
                className={EMBED_CONTROL_BUTTON_CLASS}
                aria-label={resolvedOpenLabel}
              >
                <ArrowsOut size={16} />
              </DsButton>
            </TooltipTrigger>
            <TooltipContent side="left">{resolvedOpenLabel}</TooltipContent>
          </Tooltip>
        </div>
      )}

      <div className="absolute bottom-0 left-0 right-0 h-8 bg-gradient-to-t from-[var(--mm-bg)] to-transparent pointer-events-none" />
    </div>
  );

  return (
    <>
      {preview}
      {showActionRow && editableId?.startsWith('mm_') && (
        <EmbedViewActions
          key={editableId}
          id={editableId}
          snapshot={!!state.parentMindmapId}
          onOpen={actionOpen}
        />
      )}
    </>
  );
};

export default MindMapEmbed;
