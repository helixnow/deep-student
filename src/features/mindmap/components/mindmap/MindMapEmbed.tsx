/**
 * 嵌入式思维导图组件
 * 
 * 用于在聊天消息等场景中内联渲染思维导图预览
 * 特点：
 * - 独立加载数据（不依赖全局 store）
 * - 只读模式（禁用编辑、拖拽）
 * - 无工具栏、无 MiniMap
 * - 自适应容器尺寸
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
import { CommonTooltip } from '@/components/shared/CommonTooltip';
import { WarningCircle, ArrowsOut, ArrowClockwise, MagnifyingGlassPlus, MagnifyingGlassMinus, Crosshair, GitFork } from '@phosphor-icons/react';
import { dstu } from '@/dstu';

import {
  getMindMap,
  getMindMapContent,
  getMindMapVersion,
  getMindMapVersionContent,
} from '../../api';
import { DEFAULT_LAYOUT_CONFIG, REACTFLOW_CONFIG, ROOT_NODE_STYLE, calculateBaseNodeHeight } from '../../constants';
import { LayoutRegistry } from '../../registry';
import type { IStyleTheme } from '../../registry/types';
import { useCoarsePointer } from '../../hooks/useCoarsePointer';
import { useMindMapTheme } from '../../hooks/useMindMapTheme';
import { ensureInitialized } from '../../init';
import { nodeTypes } from './nodes';
import { edgeTypes } from './edges';
import type { MindMapDocument, VfsMindMap } from '../../types';
import { expandAncestorsInTree, resolveMindmapNodeTarget } from '../../utils/nodeTarget';

// ============================================================================
// 类型定义
// ============================================================================

export interface MindMapEmbedProps {
  /** 思维导图 ID（当前版本） */
  mindmapId?: string;
  /** 思维导图版本 ID（历史版本快照） */
  versionId?: string;
  /** 容器高度（默认 300px） */
  height?: number;
  /** 自定义类名 */
  className?: string;
  /** 点击打开回调 */
  onOpen?: (mindmapId: string) => void;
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
  /** ★ 2026-02-13: 版本引用时保存父导图 ID，用于"打开导图"导航 */
  parentMindmapId: string | null;
}

// 节点数阈值：超过此数量时使用 2 倍高度
const LARGE_MAP_NODE_THRESHOLD = 10;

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
 * 递归统计导图节点总数
 */
function countNodes(node: MindMapDocument['root']): number {
  if (!node) return 0;
  let count = 1;
  if (node.children?.length) {
    for (const child of node.children) {
      count += countNodes(child);
    }
  }
  return count;
}

// ============================================================================
// 内部组件：ReactFlow 渲染器
// ============================================================================

type EmbedStyleTheme = IStyleTheme & { useBranchPalette?: boolean };

/** 彩虹分支策略与主画布 100% 统一：优先读取主题 `useBranchPalette`，缺省仅 `colorful`/`colorful-dark` 开启 */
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
  /** 嵌入导图绑定的主题 ID（注入所有节点 data，确保与容器 100% 同步） */
  embedStyleId: string;
  /** 实时响应暗色模式切换的主题对象（来自 useMindMapTheme） */
  theme?: EmbedStyleTheme;
}

/** 预览居中目标节点时的最小缩放（整图 fit 很小时仍看得清目标） */
const EMBED_TARGET_MIN_ZOOM = 0.75;

// ★ 2026-07-08（审计 27-P1-2）：提为模块级常量。
// 原先是组件体内每次渲染新建的 {} 字面量，又被列入布局 useMemo 的依赖数组，
// 导致 memo 实质失效——每次父组件重渲染（聊天流式输出期间高频发生）都会全量重跑布局引擎。
const EMBED_MEASURED_NODE_HEIGHTS: Record<string, number> = Object.freeze({});

const MindMapEmbedInner: React.FC<MindMapEmbedInnerProps> = ({
  document,
  targetNodeId,
  embedStyleId,
  theme,
}) => {
  ensureInitialized();
  const { t } = useTranslation('mindmap');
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
    [t],
  );
  const { fitView, zoomIn, zoomOut, setCenter, getZoom } = useReactFlow();
  const hasFitView = useRef(false);
  // 触屏（粗指针）设备：嵌入卡片放行单指滑动给聊天滚动；响应运行时输入设备变化
  const isCoarsePointer = useCoarsePointer();

  // ★ 2026-02 修复：Embed 使用独立的默认配置，不订阅全局 store
  // 避免主编辑器切换布局/样式时导致所有 Embed 实例重新渲染
  const measuredNodeHeights = EMBED_MEASURED_NODE_HEIGHTS;
  const [isBothLayout, setIsBothLayout] = useState(true);
  const layoutId = isBothLayout ? 'balanced' : 'tree';
  const layoutDirection = isBothLayout ? 'both' : 'right';
  const edgeType = 'bezier';

  // 切换单侧/两翼布局
  const handleToggleLayout = useCallback(() => {
    setIsBothLayout(prev => !prev);
    hasFitView.current = false; // 切换布局后重新 fitView
  }, []);

  const layoutEngine = useMemo(() => {
    const engine = LayoutRegistry.get(layoutId);
    if (!engine) {
      return LayoutRegistry.get('tree');
    }
    return engine;
  }, [layoutId]);

  const defaultEdgeType = useMemo(() => {
    const edgeTypeMap: Record<string, string> = {
      bezier: 'curved',
      curved: 'curved',
      straight: 'straight',
      orthogonal: 'orthogonal',
      step: 'step',
      smoothstep: 'smoothstep',
    };
    return edgeTypeMap[edgeType] || 'curved';
  }, [edgeType]);

  // 缩放控制函数
  const handleZoomIn = useCallback(() => zoomIn({ duration: 200 }), [zoomIn]);
  const handleZoomOut = useCallback(() => zoomOut({ duration: 200 }), [zoomOut]);
  const handleFitView = useCallback(() => fitView({ padding: 0.15, duration: 200, minZoom: 0.55, maxZoom: 1 }), [fitView]);

  // 计算布局
  const { nodes, edges } = useMemo(() => {
    if (!document?.root) {
      return { nodes: [] as Node[], edges: [] as Edge[] };
    }

    if (!layoutEngine) {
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
        calculateBaseNodeHeight(theme?.node?.leaf, 14, '4px 8px')
      ),
      rootNodeHeight: Math.max(
        DEFAULT_LAYOUT_CONFIG.rootNodeHeight,
        calculateBaseNodeHeight(ROOT_NODE_STYLE, 18, '12px 24px')
      ),
      measuredNodeHeights,
      unnamedNodeLabel: t('node.unnamed'),
    };

    const layoutResult = layoutEngine.calculate(document.root, layoutConfig, validDirection);

    if (shouldApplyEmbedBranchPalette(theme) && theme?.palette) {
      const palette = theme.palette;
      const colorMap = new Map<string, string>();
      document.root.children?.forEach((child, index) => {
        const color = palette[index % palette.length];
        const assignColor = (node: typeof child, assignedColor: string) => {
          colorMap.set(node.id, assignedColor);
          node.children?.forEach(c => assignColor(c, assignedColor));
        };
        assignColor(child, color);
      });

      layoutResult.nodes.forEach(node => {
        const color = colorMap.get(node.id);
        if (color) {
          node.data = {
            ...node.data,
            branchColor: color,
          };
        }
      });

      layoutResult.edges.forEach(edge => {
        const color = colorMap.get(edge.target);
        if (color) {
          edge.style = {
            ...edge.style,
            stroke: color,
          };
        }
      });
    }

    // ★ 2026-02 修复：标记所有节点为 embed 模式，禁止节点组件写入全局 store 的 measuredNodeHeights；
    //   同时注入 embedStyleId，确保节点主题与容器 100% 同步
    layoutResult.nodes.forEach(node => {
      node.data = { ...node.data, isEmbed: true, embedStyleId };
      // 引用定位目标：沿用节点的选中态外观作为静态高亮
      if (targetNodeId && node.id === targetNodeId) node.selected = true;
    });

    return layoutResult;
  }, [document, layoutEngine, layoutDirection, measuredNodeHeights, theme, targetNodeId, embedStyleId, t]);

  // 初始化时及布局切换后自适应视图
  useEffect(() => {
    if (nodes.length === 0) return;
    if (!hasFitView.current) {
      hasFitView.current = true;
      // 延迟执行 fitView，确保 ReactFlow 已完成初始化
      const timer = setTimeout(() => {
        fitView({ padding: 0.15, duration: 0, minZoom: 0.55, maxZoom: 1 });
        // 有定位目标：整图 fit 后再居中到目标节点（右下「适应」按钮可回到全图）
        const target = targetNodeId ? nodes.find(n => n.id === targetNodeId) : undefined;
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

  // 有定位目标：等 ReactFlow 完成节点测量后再居中到目标（固定延时定时器常早于测量，
  // 居中被忽略，预览停在缩得很小的全图）
  const nodesInitialized = useNodesInitialized();
  const centeredTargetRef = useRef<string | null>(null);
  useEffect(() => {
    if (!nodesInitialized || !targetNodeId || centeredTargetRef.current === targetNodeId) return;
    centeredTargetRef.current = targetNodeId;
    const frame = requestAnimationFrame(() => fitRef.current());
    return () => cancelAnimationFrame(frame);
  }, [nodesInitialized, targetNodeId]);

  // 容器宽度明显变化（右侧面板打开、分栏拖动）时重新自适应：此前只在首次 fit，
  // 回答区变窄后预览被裁掉一半
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const fitRef = useRef<() => void>(() => {});
  fitRef.current = () => {
    const target = targetNodeId ? nodes.find(n => n.id === targetNodeId) : undefined;
    // 有定位目标：只居中到目标（不先缩回全图，否则窄宽度下节点小到看不出定位在哪）
    if (!target) fitView({ padding: 0.15, duration: 150, minZoom: 0.55, maxZoom: 1 });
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

  return (
    <div ref={wrapperRef} className="w-full h-full relative">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        defaultEdgeOptions={{ type: defaultEdgeType }}
        // 有定位目标时不让 ReactFlow 在节点测量后再自动全图 fit（会覆盖居中到目标）
        fitView={!targetNodeId}
        fitViewOptions={{ padding: REACTFLOW_CONFIG.fitViewPadding }}
        minZoom={0.1}
        maxZoom={1.5}
        // 只读模式配置
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable={false}
        // ★ 嵌入聊天流中：滚轮不缩放、不拦截，穿透给聊天容器滚动，
        // 避免"滚到导图上页面卡住开始缩放"。缩放走按钮/触控板捏合。
        // 触屏上单指滑动同样放行给聊天滚动（panOnDrag 关闭），
        // 画布平移用两指捏合附带的平移；桌面鼠标拖拽平移保留。
        panOnScroll={false}
        zoomOnScroll={false}
        preventScrolling={false}
        zoomOnDoubleClick={false}
        panOnDrag={!isCoarsePointer}
        // 隐藏交互元素
        proOptions={{ hideAttribution: true }}
        ariaLabelConfig={ariaLabelConfig}
        // 禁用节点点击
        onNodeClick={() => {}}
        onNodeDoubleClick={() => {}}
      />
      {/* 缩放控制按钮 + 布局切换（tooltip 统一 CommonTooltip，禁用原生 title） */}
      <div className="absolute bottom-2 left-2 flex gap-1">
        <CommonTooltip content={isBothLayout ? t('embed.layoutSingle') : t('embed.layoutBoth')} position="top">
          <DsButton variant="ghost"
            onClick={handleToggleLayout}
            className={EMBED_CONTROL_BUTTON_CLASS}
            aria-label={isBothLayout ? t('embed.layoutSingle') : t('embed.layoutBoth')}
          >
            <GitFork className={cn('w-3.5 h-3.5', isBothLayout && 'text-primary')} />
          </DsButton>
        </CommonTooltip>
        <CommonTooltip content={t('embed.zoomIn')} position="top">
          <DsButton variant="ghost"
            onClick={handleZoomIn}
            className={EMBED_CONTROL_BUTTON_CLASS}
            aria-label={t('embed.zoomIn')}
          >
            <MagnifyingGlassPlus size={14} />
          </DsButton>
        </CommonTooltip>
        <CommonTooltip content={t('embed.zoomOut')} position="top">
          <DsButton variant="ghost"
            onClick={handleZoomOut}
            className={EMBED_CONTROL_BUTTON_CLASS}
            aria-label={t('embed.zoomOut')}
          >
            <MagnifyingGlassMinus size={14} />
          </DsButton>
        </CommonTooltip>
        <CommonTooltip content={t('embed.fitView')} position="top">
          <DsButton variant="ghost"
            onClick={handleFitView}
            className={EMBED_CONTROL_BUTTON_CLASS}
            aria-label={t('embed.fitView')}
          >
            <Crosshair className="w-3.5 h-3.5" />
          </DsButton>
        </CommonTooltip>
      </div>
    </div>
  );
};

// ============================================================================
// 主组件
// ============================================================================

export const MindMapEmbed: React.FC<MindMapEmbedProps> = ({
  mindmapId,
  versionId,
  height = 280,
  className,
  onOpen,
  openLabel,
  showOpenButton = true,
  displayTitle,
  focusNodeHint,
}) => {
  ensureInitialized();
  const { t } = useTranslation('mindmap');
  const [state, setState] = useState<LoadState>({
    loading: true,
    error: null,
    metadata: null,
    document: null,
    parentMindmapId: null,
  });

  const targetId = mindmapId || versionId;

  // B-10（轻量失效）：当前导图（非版本快照）在别处被更新时，静默重新拉取预览，
  // 避免聊天卡片与打开的编辑器短暂不一致。版本引用（mv_）不可变，无需订阅。
  const [reloadNonce, setReloadNonce] = useState(0);
  useEffect(() => {
    if (!targetId || targetId.startsWith('mv_')) return;
    const unwatch = dstu.watch('*', (event) => {
      if (event.type !== 'updated' || !event.node) return;
      if (event.node.id !== targetId) return;
      setReloadNonce((nonce) => nonce + 1);
    });
    return unwatch;
  }, [targetId]);

  // 计算节点数量
  const nodeCount = useMemo(() => {
    if (!state.document?.root) return 0;
    return countNodes(state.document.root);
  }, [state.document]);

  // 根据节点数量计算实际高度
  const actualHeight = useMemo(() => {
    if (!state.document?.root) return height;
    const nodeCount = countNodes(state.document.root);
    // 节点数超过阈值时使用 2 倍高度
    return nodeCount > LARGE_MAP_NODE_THRESHOLD ? height * 2 : height;
  }, [state.document, height]);

  // 加载思维导图数据
  useEffect(() => {
    let cancelled = false;

    const loadMindMap = async () => {
      try {
        // 静默刷新：已有文档时不回退到 loading 卡片，避免 watch 失效重载闪烁
        setState(prev => ({ ...prev, loading: !prev.document, error: null }));

        if (!targetId) {
          setState(prev => ({ ...prev, loading: false, error: t('embed.notFound') }));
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
          setState(prev => ({ ...prev, loading: false, error: t('embed.notFound') }));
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

        // M-068 修复：空内容时渲染默认根节点而非报错，使新建导图可正常预览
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
          // ★ 2026-02-13: 版本引用时保存父导图 ID，用于打开按钮导航
          parentMindmapId: parentMmId,
        });
      } catch (err: unknown) {
        if (cancelled) return;
        console.error('[MindMapEmbed] Load failed:', err);
        setState(prev => ({ ...prev, loading: false, error: t('embed.loadFailed') }));
      }
    };

    loadMindMap();

    return () => {
      cancelled = true;
    };
  }, [displayTitle, t, targetId, reloadNonce]);

  // 引用定位：解析目标节点，并在只读副本中展开其祖先（不影响导图本身的折叠状态）
  const { targetNodeId, previewDocument } = useMemo(() => {
    const doc = state.document;
    if (!doc?.root || !focusNodeHint) return { targetNodeId: null, previewDocument: doc };
    const target = resolveMindmapNodeTarget(doc.root, { text: focusNodeHint });
    if (!target) return { targetNodeId: null, previewDocument: doc };
    const root = expandAncestorsInTree(doc.root, target.nodeId);
    return {
      targetNodeId: target.nodeId,
      previewDocument: root === doc.root ? doc : { ...doc, root },
    };
  }, [state.document, focusNodeHint]);

  const embedStyleId =
    previewDocument?.meta?.renderConfig?.styleId ||
    state.metadata?.theme ||
    'default';
  const activeTheme = useMindMapTheme(embedStyleId) as EmbedStyleTheme | undefined;
  const embedThemeVars = useMemo<React.CSSProperties | undefined>(() => {
    if (!activeTheme) return undefined;
    const vars: Record<string, string> = {};
    if (activeTheme.canvas?.background) vars['--mm-bg'] = activeTheme.canvas.background;
    if (activeTheme.edge?.stroke) vars['--mm-edge'] = activeTheme.edge.stroke;
    if (activeTheme.edge?.strokeActive) vars['--mm-edge-active'] = activeTheme.edge.strokeActive;
    const isExplicitDark =
      activeTheme.id === 'dark' || Boolean(activeTheme.id?.endsWith('-dark'));
    if (isExplicitDark) {
      const text = activeTheme.node?.branch?.foreground;
      const textSecondary = activeTheme.node?.leaf?.foreground;
      const bgElevated = activeTheme.node?.branch?.background;
      const border = activeTheme.edge?.stroke;
      if (text) vars['--mm-text'] = text;
      if (textSecondary) {
        vars['--mm-text-secondary'] = textSecondary;
        vars['--mm-text-muted'] = `color-mix(in srgb, ${textSecondary} 82%, transparent)`;
      }
      if (bgElevated) vars['--mm-bg-elevated'] = bgElevated;
      if (border) vars['--mm-border'] = border;
    }
    return vars as React.CSSProperties;
  }, [activeTheme]);

  // 打开思维导图
  const handleOpen = useCallback(() => {
    // ★ 2026-02-13 修复：版本引用时跳转到父导图，而不是跳过
    // 优先使用父导图 ID（版本引用），否则使用当前 targetId（mm_xxx 引用）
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

  // 渲染加载状态：模拟「根节点 + 两翼分支」的骨架屏（reduced-motion 下不闪烁）
  if (state.loading) {
    return (
      <div
        className={cn(
          'relative flex flex-col items-center justify-center rounded-lg overflow-hidden',
          'bg-muted/30 border border-border/50',
          className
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

  // 渲染错误状态（带重试：重新触发一次数据拉取）
  if (state.error) {
    return (
      <div
        className={cn(
          'flex flex-col items-center justify-center gap-2 rounded-lg',
          'bg-destructive/5 border border-destructive/20',
          className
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
          onClick={() => setReloadNonce((nonce) => nonce + 1)}
        >
          <ArrowClockwise size={13} />
          {t('shellV2.embed.retry')}
        </DsButton>
      </div>
    );
  }

  // 渲染思维导图
  return (
    <div
      className={cn(
        'mindmap-container relative rounded-lg overflow-hidden',
        'border border-border/50',
        'group',
        className
      )}
      style={{ height: actualHeight, ...embedThemeVars }}
    >
      {/* ReactFlow 容器 */}
      <ReactFlowProvider>
        <MindMapEmbedInner
          document={previewDocument!}
          metadata={state.metadata}
          targetNodeId={targetNodeId}
          embedStyleId={embedStyleId}
          theme={activeTheme}
        />
      </ReactFlowProvider>

      {/* 标题栏 */}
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

      {/* 打开按钮 */}
      {showOpenButton && (
        <div className="absolute top-2 right-2">
          <CommonTooltip content={openLabel ?? t('embed.openInNewWindow')} position="left">
            <DsButton variant="ghost"
              onClick={handleOpen}
              className={EMBED_CONTROL_BUTTON_CLASS}
              aria-label={openLabel ?? t('embed.openInNewWindow')}
            >
              <ArrowsOut size={16} />
            </DsButton>
          </CommonTooltip>
        </div>
      )}

      {/* 底部渐变遮罩 */}
      <div className="absolute bottom-0 left-0 right-0 h-8 bg-gradient-to-t from-[var(--mm-bg)] to-transparent pointer-events-none" />
    </div>
  );
};

export default MindMapEmbed;
