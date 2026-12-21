import React, { useCallback, useContext, useRef, useState, useSyncExternalStore } from 'react';
import { Handle, Position, NodeProps, Node } from '@xyflow/react';
import { cn } from '@/lib/utils';
import { DsButton } from '@/components/ui/DsButton';
import { ColumnsPlusRight, Minus, Plus, RowsPlusBottom, TreeStructure } from '@phosphor-icons/react';
import { NodeContent } from './NodeContent';
import { useNodeHeightObserver } from './useNodeHeightObserver';
import { pickDefined } from './styleUtils';
import {
  useMindMapStore,
  useMindMapStoreApi,
  type MindMapStoreApi,
  type MindMapStoreState,
} from '../../../store';
import { getCachedNodeIndex } from '../../../store/mindmapStoreHelpers';
import {
  MindMapThemeContext,
  useMindMapDarkMode,
  useMindMapTheme,
  useMindMapTranslate,
} from '../../../hooks/useMindMapTheme';
import { getThemeFontMetrics, MM_NODE_LINE_HEIGHT_RATIO } from '../../../styles/themes';
import { getBranchColor } from '../../../constants/colors';
import { getSearchResultIdSet } from '../../../utils/searchFilter';
import {
  parseNodeDecorations,
  resolveNodeShowCheckbox,
  type NodeDecorations,
} from '../../../utils/nodeDecorations';
import {
  selectNodeExcerptMeta,
  type NodeExcerptMeta,
} from '../../../utils/nodeAnchors';
import type {
  NodeStyle,
  BlankRange,
  MindMapImage,
  MindMapNode,
  MindMapNodeRef,
  SubtreeStructureClass,
} from '../../../types';
import './nodes.css';

export type NodeMasteryStatus = 'due' | 'learning' | 'mastered' | 'struggling';

export interface BranchNodeData extends Record<string, unknown> {
  label: string;
  note?: string;
  refs?: MindMapNodeRef[];
  nodeId: string;
  level: number;
  collapsed: boolean;
  completed: boolean;
  hasChildren: boolean;
  childCount: number;
  style?: NodeStyle;
  blankedRanges?: BlankRange[];
  // Handle 位置
  sourcePosition?: 'left' | 'right' | 'top' | 'bottom';
  targetPosition?: 'left' | 'right' | 'top' | 'bottom';
  side?: 'left' | 'right' | 'center';
  branchColor?: string;
  /** 一级分支索引（可选，未传时按文档树 O(1) 缓存解析） */
  branchIndex?: number;
  /** FSRS 掌握度状态（供热力图微点/边色渲染） */
  masteryStatus?: NodeMasteryStatus;
  /** 是否开启 FSRS 掌握度热力图覆盖层 */
  showMasteryOverlay?: boolean;
  /** 嵌入预览指定主题 ID（优先于全局 store styleId） */
  embedStyleId?: string;
  /**
   * 明确开启 Handle 拖拽连接（onConnect -> reparent）。
   * 默认关闭：普通拖动锚点极易误触 reparent，改父级请用节点整体拖拽（drop target）。
   */
  handlesConnectable?: boolean;
  /** 聚光灯专注模式：非聚焦分支节点淡化 */
  dimmedBySpotlight?: boolean;
  /** 节点显式指定的异构子树结构 */
  structureClass?: SubtreeStructureClass | null;
  /** 可选原始导图节点引用（供跨模块直接透传 node.structureClass 等字段） */
  node?: MindMapNode;
  /** 可选语义缩放层级标识（compact / overview 等极简态下隐藏微徽章） */
  lod?: string;
  lodTier?: string;
  /** 强制使用盒式外框与盒边缘中心锚点（如异构子树根、鱼骨斜肋卡片等 level >= 2 场景） */
  forceBoxChrome?: boolean;
  onOpenMenu?: (nodeId: string, position: { x: number; y: number }) => void;
}

// ============================================================================
// 单次树扫描派生索引 + 单掩码 Store 订阅（RootNode / BranchNode 共用）
// ============================================================================

export const UI_FLAG_EDITING = 1 << 0;
export const UI_FLAG_EDITING_NOTE = 1 << 1;
export const UI_FLAG_RECITE = 1 << 2;
export const UI_FLAG_SEARCH_MATCH = 1 << 3;
export const UI_FLAG_CURRENT_SEARCH_MATCH = 1 << 4;

export const EMPTY_NODE_IMAGES: MindMapImage[] = [];
const EMPTY_CUSTOM_STYLE: React.CSSProperties = Object.freeze({});
const FAST_DECO_SEP = '\u0000';
const noopSubscribe = () => () => {};

export interface UnifiedNodeDocMeta {
  readonly decorations: NodeDecorations | null;
  readonly images: MindMapImage[];
  readonly excerpt: NodeExcerptMeta | null;
  readonly showCheckbox: boolean;
  readonly branchIndex: number;
  readonly structureClass?: SubtreeStructureClass;
}

export const EMPTY_NODE_DOC_META: UnifiedNodeDocMeta = Object.freeze({
  decorations: null,
  images: EMPTY_NODE_IMAGES,
  excerpt: null,
  showCheckbox: false,
  branchIndex: -1,
  structureClass: undefined,
});

const plainBranchMetaSingletons = new Map<number, UnifiedNodeDocMeta>([
  [-1, EMPTY_NODE_DOC_META],
]);

function getPlainBranchMeta(branchIndex: number): UnifiedNodeDocMeta {
  let meta = plainBranchMetaSingletons.get(branchIndex);
  if (!meta) {
    meta = Object.freeze({
      decorations: null,
      images: EMPTY_NODE_IMAGES,
      excerpt: null,
      showCheckbox: false,
      branchIndex,
    });
    plainBranchMetaSingletons.set(branchIndex, meta);
  }
  return meta;
}

const unifiedTreeIndexCache = new WeakMap<
  MindMapNode,
  ReadonlyMap<string, UnifiedNodeDocMeta>
>();
const perNodeDocMetaCache = new WeakMap<MindMapNode, UnifiedNodeDocMeta>();

function hasNonEmptyStr(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function nodeMayHaveExcerpt(node: MindMapNode): boolean {
  return (
    (Array.isArray(node.anchors) && node.anchors.length > 0) ||
    (Array.isArray(node.excerpts) && node.excerpts.length > 0) ||
    hasNonEmptyStr(node.excerptQuote) ||
    hasNonEmptyStr(node.imageAssetId) ||
    hasNonEmptyStr(node.cardNote) ||
    typeof node.isExpandedCard === 'boolean' ||
    node.isFlashcard === true
  );
}

function resolveNodeDecorations(node: MindMapNode): NodeDecorations | null {
  if (node.priority == null && node.progress == null && node.href == null) {
    return null;
  }
  const canUseFastKey = !node.href || !node.href.includes(FAST_DECO_SEP);
  const key = canUseFastKey
    ? `${node.priority ?? ''}${FAST_DECO_SEP}${node.progress ?? ''}${FAST_DECO_SEP}${node.href ?? ''}`
    : JSON.stringify({
        ...(node.priority != null ? { priority: node.priority } : {}),
        ...(node.progress != null ? { progress: node.progress } : {}),
        ...(node.href != null ? { href: node.href } : {}),
      });
  return parseNodeDecorations(key);
}

function resolveUnifiedMetaForNode(
  root: MindMapNode,
  node: MindMapNode,
  branchIndex: number,
): UnifiedNodeDocMeta {
  const cached = perNodeDocMetaCache.get(node);
  if (cached && cached.branchIndex === branchIndex) {
    return cached;
  }

  const decorations = resolveNodeDecorations(node);
  const images = node.images && node.images.length > 0 ? node.images : EMPTY_NODE_IMAGES;
  const excerpt = nodeMayHaveExcerpt(node) ? selectNodeExcerptMeta(root, node.id) : null;
  const showCheckbox = resolveNodeShowCheckbox(node);
  const structureClass = node.structureClass ?? undefined;

  if (
    decorations === null &&
    images === EMPTY_NODE_IMAGES &&
    excerpt === null &&
    !showCheckbox &&
    structureClass === undefined
  ) {
    const singleton = getPlainBranchMeta(branchIndex);
    perNodeDocMetaCache.set(node, singleton);
    return singleton;
  }

  const built: UnifiedNodeDocMeta = Object.freeze({
    decorations,
    images,
    excerpt,
    showCheckbox,
    branchIndex,
    structureClass,
  });
  perNodeDocMetaCache.set(node, built);
  return built;
}

/**
 * 单次迭代 DFS 构建整棵文档树的节点派生元数据索引：
 * 将原先分散在 5 个选择器中的 5 次独立全树遍历收敛为 1 次，且利用 Immer 节点级结构共享保持未变节点引用恒定。
 */
export function getUnifiedTreeDocMetaMap(
  root: MindMapNode,
): ReadonlyMap<string, UnifiedNodeDocMeta> {
  const cached = unifiedTreeIndexCache.get(root);
  if (cached) return cached;

  const built = new Map<string, UnifiedNodeDocMeta>();
  built.set(root.id, resolveUnifiedMetaForNode(root, root, -1));

  const topBranches = root.children ?? [];
  for (let branchIdx = 0; branchIdx < topBranches.length; branchIdx += 1) {
    const stack: MindMapNode[] = [topBranches[branchIdx]];
    while (stack.length > 0) {
      const current = stack.pop()!;
      built.set(current.id, resolveUnifiedMetaForNode(root, current, branchIdx));
      const children = current.children;
      if (children && children.length > 0) {
        for (let i = children.length - 1; i >= 0; i -= 1) {
          stack.push(children[i]);
        }
      }
    }
  }

  unifiedTreeIndexCache.set(root, built);
  return built;
}

export interface NodeRuntimeStoreSlice {
  readonly uiFlags: number;
  readonly styleId: string;
  readonly revealedIndices: Record<number, boolean> | undefined;
  readonly docMeta: UnifiedNodeDocMeta;
}

const EMBED_DEFAULT_SLICE: NodeRuntimeStoreSlice = Object.freeze({
  uiFlags: 0,
  styleId: 'default',
  revealedIndices: undefined,
  docMeta: EMPTY_NODE_DOC_META,
});

function computeNodeUiFlags(state: MindMapStoreState, nodeId: string): number {
  let flags = 0;
  if (state.editingNodeId === nodeId) flags |= UI_FLAG_EDITING;
  if (state.editingNoteNodeId === nodeId) flags |= UI_FLAG_EDITING_NOTE;
  if (state.reciteMode) flags |= UI_FLAG_RECITE;
  if (state.searchResults.length > 0) {
    if (getSearchResultIdSet(state.searchResults).has(nodeId)) {
      flags |= UI_FLAG_SEARCH_MATCH;
    }
    if (state.searchResults[state.currentSearchIndex] === nodeId) {
      flags |= UI_FLAG_CURRENT_SEARCH_MATCH;
    }
  }
  return flags;
}

/**
 * 节点单一合并 Store 订阅：
 * - 将原先每节点 10~12 个 useMindMapStore 订阅收敛为 1 个 useSyncExternalStore；
 * - isEmbed 只读卡片短路跳过全局 Store 订阅与文档读取，杜绝聊天预览卡片串染全局 Store。
 */
export function useNodeRuntimeStoreSlice(
  storeApi: MindMapStoreApi,
  nodeId: string,
  isEmbed: boolean,
  explicitStyleId?: string,
): NodeRuntimeStoreSlice {
  const themeCtx = useContext(MindMapThemeContext);
  const pinnedStyleId = explicitStyleId || themeCtx?.styleId;
  const sliceRef = useRef<NodeRuntimeStoreSlice | null>(null);

  const subscribeStore = useCallback(
    (listener: () => void) => storeApi.subscribe(listener),
    [storeApi],
  );

  const getSnapshot = useCallback((): NodeRuntimeStoreSlice => {
    if (isEmbed) {
      if (!explicitStyleId || explicitStyleId === 'default') {
        return EMBED_DEFAULT_SLICE;
      }
      const prevEmbed = sliceRef.current;
      if (
        prevEmbed &&
        prevEmbed.uiFlags === 0 &&
        prevEmbed.styleId === explicitStyleId &&
        prevEmbed.docMeta === EMPTY_NODE_DOC_META
      ) {
        return prevEmbed;
      }
      const nextEmbed: NodeRuntimeStoreSlice = {
        uiFlags: 0,
        styleId: explicitStyleId,
        revealedIndices: undefined,
        docMeta: EMPTY_NODE_DOC_META,
      };
      sliceRef.current = nextEmbed;
      return nextEmbed;
    }

    const state = storeApi.getState();
    const uiFlags = computeNodeUiFlags(state, nodeId);
    const styleId = pinnedStyleId || state.styleId;
    const revealedIndices =
      uiFlags & UI_FLAG_RECITE ? state.revealedBlanks[nodeId] : undefined;
    const docMeta =
      getUnifiedTreeDocMetaMap(state.document.root).get(nodeId) ?? EMPTY_NODE_DOC_META;

    const prev = sliceRef.current;
    if (
      prev &&
      prev.uiFlags === uiFlags &&
      prev.styleId === styleId &&
      prev.revealedIndices === revealedIndices &&
      prev.docMeta === docMeta
    ) {
      return prev;
    }

    const next: NodeRuntimeStoreSlice = {
      uiFlags,
      styleId,
      revealedIndices,
      docMeta,
    };
    sliceRef.current = next;
    return next;
  }, [explicitStyleId, isEmbed, nodeId, pinnedStyleId, storeApi]);

  return useSyncExternalStore(
    isEmbed ? noopSubscribe : subscribeStore,
    getSnapshot,
    getSnapshot,
  );
}

// ============================================================================
// 静态位置与样式常量复用
// ============================================================================

function getPosition(pos: string): Position {
  switch (pos) {
    case 'left': return Position.Left;
    case 'right': return Position.Right;
    case 'top': return Position.Top;
    case 'bottom': return Position.Bottom;
    default: return Position.Left;
  }
}

export function getMasteryBorderColor(status: NodeMasteryStatus | undefined): string | undefined {
  switch (status) {
    case 'mastered':
      return 'hsl(var(--success, 142 71% 45%) / 0.78)';
    case 'learning':
      return 'hsl(var(--primary) / 0.78)';
    case 'due':
      return 'hsl(var(--warning, 38 92% 50%) / 0.85)';
    case 'struggling':
      return 'hsl(var(--destructive) / 0.85)';
    default:
      return undefined;
  }
}

const COLLAPSE_BTN_STYLE_BY_POS: Record<string, React.CSSProperties> = {
  left: Object.freeze({
    position: 'absolute',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    right: '100%',
    marginRight: '4px',
    top: '50%',
    marginTop: '-10px',
  }),
  right: Object.freeze({
    position: 'absolute',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    left: '100%',
    marginLeft: '4px',
    top: '50%',
    marginTop: '-10px',
  }),
  top: Object.freeze({
    position: 'absolute',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    bottom: '100%',
    marginBottom: '4px',
    left: '50%',
    transform: 'translateX(-50%)',
  }),
  bottom: Object.freeze({
    position: 'absolute',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    top: '100%',
    marginTop: '4px',
    left: '50%',
    transform: 'translateX(-50%)',
  }),
};

const UNDERLINE_HANDLE_STYLE_BY_POS: Record<string, React.CSSProperties> = {
  top: Object.freeze({
    top: '-3px',
    bottom: 'auto',
    left: '50%',
    right: 'auto',
    transform: 'translateX(-50%)',
  }),
  bottom: Object.freeze({
    top: 'auto',
    bottom: '-4px',
    left: '50%',
    right: 'auto',
    transform: 'translateX(-50%)',
  }),
  left: Object.freeze({
    top: 'auto',
    bottom: '-4px',
    transform: 'none',
    left: 0,
    right: 'auto',
    marginLeft: '-3px',
    marginRight: 0,
  }),
  right: Object.freeze({
    top: 'auto',
    bottom: '-4px',
    transform: 'none',
    left: 'auto',
    right: 0,
    marginLeft: 0,
    marginRight: '-3px',
  }),
};

const SPAWN_ORIGIN_CLASS_BY_POS: Record<string, string> = {
  left: 'mm-node-origin-left',
  right: 'mm-node-origin-right',
  top: 'mm-node-origin-top',
  bottom: 'mm-node-origin-bottom',
};

const STRUCTURE_CLASS_I18N_KEY: Record<SubtreeStructureClass, string> = {
  tree: 'layouts.tree',
  'logic-tree': 'layouts.logicTree',
  'orgchart-vertical': 'layouts.orgchartVertical',
  'orgchart-horizontal': 'layouts.orgchartHorizontal',
  timeline: 'layouts.timeline',
  fishbone: 'layouts.fishbone',
};

// 仅已选分支需要订阅焦点。放在节点主订阅里会在 React Flow 同步选中态前额外渲染新旧节点。
function AddSiblingButton({ nodeId, horizontal }: {
  nodeId: string;
  horizontal: boolean;
}) {
  const t = useMindMapTranslate();
  const storeApi = useMindMapStoreApi();
  const visible = useMindMapStore(state =>
    state.focusedNodeId === nodeId && state.selection.length <= 1 &&
    state.viewRootId !== nodeId && state.document.root.id !== nodeId
  );
  if (!visible) return null;
  const handleAddSibling = (event: React.MouseEvent) => {
    event.stopPropagation();
    const state = storeApi.getState();
    const tree = getCachedNodeIndex(state.document.root);
    const parent = tree.parentById.get(nodeId);
    const index = tree.indexById.get(nodeId);
    if (!parent || index === undefined || state.viewRootId === nodeId) return;
    const newId = state.addNode(parent.id, index + 1);
    if (newId) state.setEditingNodeId(newId);
  };
  return (
    <DsButton
      variant="ghost"
      size="icon"
      iconOnly
      onClick={handleAddSibling}
      className="mm-action-btn mm-action-btn--sibling !w-[22px] !h-[22px] !min-w-0 !min-h-0 !p-0"
      aria-label={t('contextMenu.addSibling')}
      title={t('node.addSiblingShortcut')}
    >
      {horizontal ? <ColumnsPlusRight size={16} weight="bold" /> : <RowsPlusBottom size={16} weight="bold" />}
    </DsButton>
  );
}

const BranchNodeComponent: React.FC<NodeProps<Node<BranchNodeData>>> = ({
  data,
  selected,
  height,
}) => {
  const t = useMindMapTranslate();
  const storeApi = useMindMapStoreApi();
  const nodeId = data.nodeId;
  const isEmbed = Boolean((data as Record<string, unknown>).isEmbed);
  const hasEmbedStyle = Boolean(data.embedStyleId);

  const slice = useNodeRuntimeStoreSlice(storeApi, nodeId, isEmbed, data.embedStyleId);
  const { uiFlags, styleId, revealedIndices, docMeta } = slice;

  const isEditing = Boolean(uiFlags & UI_FLAG_EDITING);
  const isEditingNote = Boolean(uiFlags & UI_FLAG_EDITING_NOTE);
  const reciteMode = Boolean(uiFlags & UI_FLAG_RECITE);
  const isSearchMatch = Boolean(uiFlags & UI_FLAG_SEARCH_MATCH);
  const isCurrentSearchMatch = Boolean(uiFlags & UI_FLAG_CURRENT_SEARCH_MATCH);

  const decorations =
    ((data as { decorations?: NodeDecorations | null }).decorations ?? docMeta.decorations);
  const images =
    ((data as { images?: MindMapImage[] }).images ?? docMeta.images);
  const excerpt =
    ((data as { excerpt?: NodeExcerptMeta | null }).excerpt ?? docMeta.excerpt);
  const effectiveShowCheckbox =
    data.style?.showCheckbox === false
      ? false
      : Boolean(data.style?.showCheckbox) || docMeta.showCheckbox;

  const themeCtx = useContext(MindMapThemeContext);
  const theme = useMindMapTheme(styleId, hasEmbedStyle);
  const isDark = useMindMapDarkMode(hasEmbedStyle);
  const usesCanvasCssVars = Boolean(themeCtx?.usesCanvasCssVars && !hasEmbedStyle);
  const isLargeGraph = Boolean(themeCtx?.isLargeGraph && !hasEmbedStyle);
  const isFarZoom = Boolean(themeCtx?.isFarZoom && !hasEmbedStyle);

  const [hoveredForActions, setHoveredForActions] = useState(false);

  const isDarkTheme =
    isDark || theme?.id === 'dark' || Boolean(theme?.id?.endsWith('-dark'));
  const useBranchPalette = Boolean(theme?.useBranchPalette);

  const nodeRef = useRef<HTMLDivElement>(null);

  const hasChildren = data.hasChildren;
  const isCollapsed = data.collapsed;

  const targetPos = data.targetPosition || 'left';
  const sourcePos = data.sourcePosition || 'right';
  const sourcePositionEnum = getPosition(sourcePos);
  const targetPositionEnum = getPosition(targetPos);

  const effectiveFarLod = isFarZoom && !isEditing && !isEditingNote;
  const dimmedBySpotlight = data.dimmedBySpotlight === true;
  const explicitStructureClass: SubtreeStructureClass | undefined =
    (data.structureClass ?? data.node?.structureClass ?? docMeta.structureClass) || undefined;
  const rawLod =
    data.lod ??
    data.lodTier ??
    (data as { lodLevel?: string }).lodLevel;
  const isLowDetailLod =
    effectiveFarLod ||
    Boolean((data as { isFarZoom?: boolean }).isFarZoom) ||
    rawLod === 'compact' ||
    rawLod === 'overview' ||
    rawLod === 'minimal' ||
    rawLod === 'far';
  const showStructureBadge = Boolean(explicitStructureClass) && !isLowDetailLod && !isEditing;
  const structureBadgeLabel = explicitStructureClass
    ? `${t('style.branchStructure', { defaultValue: '子分支结构' })}: ${t(
        STRUCTURE_CLASS_I18N_KEY[explicitStructureClass] ?? 'layouts.tree',
        { defaultValue: explicitStructureClass },
      )}`
    : undefined;
  const showCollapseButton =
    hasChildren && (isCollapsed || (!isEmbed && (!effectiveFarLod || Boolean(selected))));

  const outerActionOffset = !showCollapseButton
    ? '6px'
    : isCollapsed && data.childCount >= 100
      ? '36px'
      : isCollapsed && data.childCount >= 10
        ? '30px'
        : '26px';

  const actionsStyle: React.CSSProperties | undefined = effectiveFarLod
    ? undefined
    : sourcePos === 'left'
      ? {
          right: '100%',
          marginRight: outerActionOffset,
          top: '50%',
          transform: 'translateY(-50%)',
          zIndex: 20,
        }
      : sourcePos === 'top'
        ? {
            bottom: '100%',
            marginBottom: outerActionOffset,
            left: '50%',
            transform: 'translateX(-50%)',
            zIndex: 20,
          }
        : sourcePos === 'bottom'
          ? {
              top: '100%',
              marginTop: outerActionOffset,
              left: '50%',
              transform: 'translateX(-50%)',
              zIndex: 20,
            }
          : {
              left: '100%',
              marginLeft: outerActionOffset,
              top: '50%',
              transform: 'translateY(-50%)',
              zIndex: 20,
            };

  const setMeasuredNodeHeight = useCallback(
    (id: string, height: number) => {
      storeApi.getState().setMeasuredNodeHeight(id, height);
    },
    [storeApi],
  );

  const handleStartEdit = useCallback(() => {
    const state = storeApi.getState();
    if (state.editingNodeId === nodeId) return;
    state.setSelection([nodeId]);
    state.setFocusedNodeId(nodeId);
    state.setEditingNodeId(nodeId);
  }, [nodeId, storeApi]);

  const handleAddChild = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      const state = storeApi.getState();
      const newId = state.addNode(nodeId);
      if (newId) state.setEditingNodeId(newId);
    },
    [nodeId, storeApi],
  );

  // Chromium 会把靠近按钮的触摸吸附到按钮，合成 click 时甚至已改写坐标。
  // 只在按下按钮时核对一次原始落点，节点正文的点击继续冒泡给画布。
  const touchedBody = useRef(false);
  const handleCollapsePointerDown = useCallback((e: React.PointerEvent<HTMLButtonElement>) => {
    const button = e.currentTarget;
    const hit = e.pointerType === 'touch'
      ? button.ownerDocument.elementFromPoint(e.clientX, e.clientY)
      : null;
    touchedBody.current = Boolean(hit && !button.contains(hit) && nodeRef.current?.contains(hit));
  }, []);

  const handleToggleCollapse = useCallback(
    (e: React.MouseEvent) => {
      if (touchedBody.current && e.detail !== 0) {
        touchedBody.current = false;
        return;
      }
      e.stopPropagation();
      storeApi.getState().toggleCollapse(nodeId);
    },
    [nodeId, storeApi],
  );

  const handleNodeClick = useCallback(() => {
    if (!isEmbed) storeApi.getState().setFocusedNodeId(nodeId);
  }, [isEmbed, nodeId, storeApi]);

  const handleNodeDoubleClick = useCallback(
    (e: React.MouseEvent) => {
      if (isEditing || reciteMode || isEmbed) return;
      e.stopPropagation();
      handleStartEdit();
    },
    [handleStartEdit, isEditing, isEmbed, reciteMode],
  );

  const handleMouseEnter = useCallback(() => setHoveredForActions(true), []);
  const handleMouseLeave = useCallback(() => setHoveredForActions(false), []);

  // 远景鸟瞰（isFarZoom）下冻结高度观察并锁住已知布局高度，避免富子组件卸载引发全图重排风暴
  useNodeHeightObserver(
    nodeRef,
    nodeId,
    setMeasuredNodeHeight,
    !isEmbed && !effectiveFarLod,
    isEditing,
  );
  const lockedFarHeight = effectiveFarLod
    ? (storeApi.getState().measuredNodeHeights[nodeId] ??
      (typeof height === 'number' && Number.isFinite(height) && height > 0 ? height : undefined))
    : undefined;

  const nodeTheme = data.level === 1 ? theme?.node?.branch : theme?.node?.leaf;
  const branchMetrics = getThemeFontMetrics(theme, false);

  const isUnderlineNode = data.level >= 2 && data.forceBoxChrome !== true;
  const effectiveBranchIndex =
    typeof data.branchIndex === 'number' ? data.branchIndex : docMeta.branchIndex;
  const branchColor =
    data.branchColor ??
    (useBranchPalette && effectiveBranchIndex >= 0
      ? getBranchColor(effectiveBranchIndex, Math.max(0, data.level - 1), isDarkTheme)
      : undefined);
  const hasCustomBg = Boolean(data.style?.bgColor && data.style.bgColor !== 'transparent');
  const activeMasteryStatus = data.showMasteryOverlay ? data.masteryStatus : undefined;
  const masteryBorderColor = getMasteryBorderColor(activeMasteryStatus);

  const customStyle: React.CSSProperties = data.style
    ? pickDefined({
        color: data.style.textColor,
        fontWeight: data.style.fontWeight,
        fontStyle: data.style.fontStyle === 'italic' ? 'italic' : undefined,
        textDecoration:
          data.style.textDecoration && data.style.textDecoration !== 'none'
            ? data.style.textDecoration
            : undefined,
        fontSize:
          data.style.headingLevel === 'h1'
            ? '22px'
            : data.style.headingLevel === 'h2'
              ? '18px'
              : data.style.headingLevel === 'h3'
                ? '16px'
                : data.style.fontSize
                  ? `${data.style.fontSize}px`
                  : undefined,
      })
    : EMPTY_CUSTOM_STYLE;

  const underlineColor = masteryBorderColor
    ? masteryBorderColor
    : hasCustomBg
      ? `color-mix(in srgb, ${data.style!.bgColor} 65%, var(--mm-text) 22%)`
      : branchColor;

  const themeBg = usesCanvasCssVars
    ? (nodeTheme?.background ? `var(--mm-branch-bg, ${nodeTheme.background})` : 'var(--mm-branch-bg, var(--mm-bg-elevated))')
    : (nodeTheme?.background || 'var(--mm-bg-elevated)');
  const themeFg = usesCanvasCssVars
    ? isUnderlineNode
      ? (nodeTheme?.foreground ? `var(--mm-leaf-fg, ${nodeTheme.foreground})` : 'var(--mm-leaf-fg, var(--mm-text))')
      : (nodeTheme?.foreground ? `var(--mm-branch-fg, ${nodeTheme.foreground})` : 'var(--mm-branch-fg, var(--mm-text))')
    : (nodeTheme?.foreground || 'var(--mm-text)');
  const themeBorder = usesCanvasCssVars
    ? (nodeTheme?.border ? `var(--mm-branch-border, ${nodeTheme.border})` : 'var(--mm-branch-border, 1px solid var(--mm-border))')
    : (nodeTheme?.border || '1px solid var(--mm-border)');
  const themeShadow =
    !isLargeGraph && !effectiveFarLod && nodeTheme?.shadow
      ? (usesCanvasCssVars ? `var(--mm-branch-shadow, ${nodeTheme.shadow})` : nodeTheme.shadow)
      : undefined;

  const resolvedBoxBorder = masteryBorderColor
    ? `1px solid ${masteryBorderColor}`
    : hasCustomBg
      ? `1px solid color-mix(in srgb, ${data.style!.bgColor} 70%, var(--mm-text) 18%)`
      : branchColor && data.level === 1
        ? `1px solid ${branchColor}`
        : themeBorder;

  const resolvedLeafFontSize = nodeTheme?.fontSize ?? branchMetrics.fontSize;

  const rootInlineStyle: React.CSSProperties = isUnderlineNode
    ? {
        background: hasCustomBg ? data.style!.bgColor : 'var(--mm-leaf-surface, transparent)',
        color: themeFg,
        fontSize: `${resolvedLeafFontSize}px`,
        lineHeight: MM_NODE_LINE_HEIGHT_RATIO,
        ...(lockedFarHeight ? { minHeight: `${lockedFarHeight}px` } : {}),
        ...customStyle,
        border: 'none',
        borderRadius: hasCustomBg ? '6px' : 'var(--mm-leaf-radius, 0px)',
        padding: hasCustomBg ? '4px 8px 5px 8px' : (nodeTheme?.padding || '4px 6px 5px'),
        borderBottom: '1.5px solid var(--mm-underline-color, var(--mm-border))',
        ...(underlineColor
          ? ({ '--mm-underline-color': underlineColor } as React.CSSProperties)
          : {}),
      }
    : {
        background: hasCustomBg ? data.style!.bgColor : themeBg,
        color: themeFg,
        border: resolvedBoxBorder,
        borderRadius: nodeTheme?.borderRadius ? `${nodeTheme.borderRadius}px` : '8px',
        fontSize: nodeTheme?.fontSize ? `${nodeTheme.fontSize}px` : `${branchMetrics.fontSize}px`,
        fontWeight: nodeTheme?.fontWeight || 500,
        lineHeight: MM_NODE_LINE_HEIGHT_RATIO,
        padding: nodeTheme?.padding || '7px 14px',
        ...(lockedFarHeight ? { minHeight: `${lockedFarHeight}px` } : {}),
        ...(themeShadow ? { boxShadow: themeShadow } : {}),
        ...customStyle,
      };

  const targetHandleStyle = isUnderlineNode
    ? (UNDERLINE_HANDLE_STYLE_BY_POS[targetPos] ?? UNDERLINE_HANDLE_STYLE_BY_POS.left)
    : undefined;
  const sourceHandleStyle = isUnderlineNode
    ? (UNDERLINE_HANDLE_STYLE_BY_POS[sourcePos] ?? UNDERLINE_HANDLE_STYLE_BY_POS.right)
    : undefined;

  const handlesConnectable = data.handlesConnectable === true;
  const handleClassName = handlesConnectable
    ? 'mm-node-handle mm-node-handle--connectable'
    : 'mm-node-handle';

  const spawnOriginClass = SPAWN_ORIGIN_CLASS_BY_POS[targetPos] ?? 'mm-node-origin-left';
  const trackHoverActions = isLargeGraph && !effectiveFarLod;

  return (
    <div
      ref={nodeRef}
      className={cn(
        isUnderlineNode ? 'mindmap-node-underline mm-node--underline' : 'mm-branch-node',
        'group relative flex items-center justify-center gap-1',
        spawnOriginClass,
        selected && 'selected',
        isEditing && 'editing',
        isSearchMatch && 'search-match',
        isCurrentSearchMatch && 'search-match-current',
        data.completed && 'mm-completed',
        dimmedBySpotlight && 'mm-spotlight-dimmed',
      )}
      data-node-chrome={isUnderlineNode ? 'underline' : 'box'}
      data-deep-branch={data.level > 2 || undefined}
      data-has-bg={hasCustomBg ? 'true' : undefined}
      data-node-editing={isEditing ? 'true' : undefined}
      data-mastery-status={activeMasteryStatus}
      role={isEmbed ? undefined : 'treeitem'}
      tabIndex={isEmbed ? undefined : 0}
      aria-selected={isEmbed ? undefined : Boolean(selected)}
      aria-label={
        isEmbed
          ? undefined
          : (data.label || t('outline.unnamedNode', { defaultValue: '未命名节点' }))
      }
      style={rootInlineStyle}
      onMouseEnter={trackHoverActions ? handleMouseEnter : undefined}
      onMouseLeave={trackHoverActions ? handleMouseLeave : undefined}
      onClick={handleNodeClick}
      onDoubleClick={handleNodeDoubleClick}
    >
      {activeMasteryStatus && (
        <span
          className="mm-mastery-dot"
          data-mastery-status={activeMasteryStatus}
          data-testid="mm-mastery-dot"
          aria-hidden="true"
        />
      )}

      {showCollapseButton && (
        <div
          className={cn(
            'mm-collapse-wrap min-w-5 h-5 z-20',
            isEmbed && 'pointer-events-none',
            !selected && !isCollapsed ? 'invisible group-hover:visible' : 'visible',
          )}
          style={COLLAPSE_BTN_STYLE_BY_POS[sourcePos] ?? COLLAPSE_BTN_STYLE_BY_POS.right}
          data-side={sourcePos}
        >
          <button
            type="button"
            onPointerDown={handleCollapsePointerDown}
            onClick={handleToggleCollapse}
            disabled={isEmbed}
            aria-label={
              isCollapsed
                ? t('actions.expand')
                : t('actions.collapse')
            }
            className={cn(
              'mm-collapse-btn nodrag border',
              isCollapsed
                ? 'is-collapsed min-w-5 h-5 px-1 rounded-full border-[var(--mm-border)] bg-[var(--mm-bg-elevated)] hover:bg-[var(--mm-bg-hover)]'
                : 'w-5 h-5 bg-transparent hover:bg-[var(--mm-bg-hover)] border-transparent hover:border-[var(--mm-border)]',
            )}
          >
            {isCollapsed ? (
              <span className="flex items-center justify-center text-[10px] font-bold leading-none tabular-nums whitespace-nowrap text-[var(--mm-text-muted)]">
                {data.childCount}
              </span>
            ) : (
              <Minus size={12} weight="bold" aria-hidden="true" />
            )}
          </button>
        </div>
      )}

      <Handle
        type="target"
        position={targetPositionEnum}
        className={handleClassName}
        isConnectable={handlesConnectable}
        style={targetHandleStyle}
      />

      <div className="flex w-full min-w-0 items-center gap-1">
        <NodeContent
          nodeId={nodeId}
          text={data.label}
          note={data.note}
          refs={data.refs}
          images={images}
          icon={data.style?.icon}
          isCompleted={data.completed}
          isEditing={isEditing}
          isEditingNote={isEditingNote}
          blankedRanges={data.blankedRanges}
          revealedIndices={revealedIndices}
          reciteMode={reciteMode}
          isBold={data.style?.fontWeight === 'bold'}
          readonly={isEmbed}
          isFarZoom={isFarZoom}
          decorations={decorations}
          excerpt={excerpt}
          isSelected={selected}
          showCheckbox={effectiveShowCheckbox}
        />
        {showStructureBadge && explicitStructureClass && (
          <span
            className="mm-structure-badge"
            data-testid="mm-structure-badge"
            data-structure-class={explicitStructureClass}
            title={structureBadgeLabel}
            aria-label={structureBadgeLabel}
          >
            <TreeStructure size={11} weight="regular" aria-hidden="true" />
          </span>
        )}
      </div>

      {!reciteMode &&
        !isEmbed &&
        !effectiveFarLod &&
        (!isLargeGraph || selected || hoveredForActions) && (
          <div
            className={cn(
              "mm-node-actions nodrag nopan",
              (sourcePos === 'left' || sourcePos === 'right') && 'flex-col',
              isEditing || isEditingNote
                ? 'invisible pointer-events-none'
                : selected
                  ? 'visible pointer-events-auto'
                  : 'invisible pointer-events-none group-hover:visible group-hover:pointer-events-auto',
            )}
            style={actionsStyle}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <DsButton
              variant="ghost"
              size="icon"
              iconOnly
              onClick={handleAddChild}
              className="mm-action-btn mm-action-btn--add !w-[22px] !h-[22px] !min-w-0 !min-h-0 !p-0"
              aria-label={t('actions.addChild')}
              title={t('node.addChildShortcut')}
            >
              <Plus className="w-3.5 h-3.5" />
            </DsButton>
            {selected && !isEditing && !isEditingNote && (
              <AddSiblingButton
                nodeId={nodeId}
                horizontal={sourcePos === 'top' || sourcePos === 'bottom'}
              />
            )}
          </div>
        )}

      <Handle
        type="source"
        position={sourcePositionEnum}
        className={handleClassName}
        isConnectable={handlesConnectable}
        style={sourceHandleStyle}
      />
    </div>
  );
};

export const BranchNode = React.memo(BranchNodeComponent);
BranchNode.displayName = 'BranchNode';
