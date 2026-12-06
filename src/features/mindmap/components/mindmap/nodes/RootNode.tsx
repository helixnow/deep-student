import React, { useCallback, useRef } from 'react';
import { Handle, Position, NodeProps, Node } from '@xyflow/react';
import { cn } from '@/lib/utils';
import { DsButton } from '@/components/ui/DsButton';
import { Plus } from '@phosphor-icons/react';
import { NodeContent } from './NodeContent';
import { useNodeHeightObserver } from './useNodeHeightObserver';
import { pickDefined } from './styleUtils';
import { useMindMapStoreApi } from '../../../store';
import {
  useMindMapTranslate,
  useResolvedNodeThemeEnv,
} from '../../../hooks/useMindMapTheme';
import { getThemeFontMetrics, MM_NODE_LINE_HEIGHT_RATIO } from '../../../styles/themes';
import type { NodeDecorations } from '../../../utils/nodeDecorations';
import type { NodeExcerptMeta } from '../../../utils/nodeAnchors';
import type { NodeStyle, BlankRange, MindMapImage, MindMapNodeRef } from '../../../types';
import {
  getMasteryBorderColor,
  UI_FLAG_CURRENT_SEARCH_MATCH,
  UI_FLAG_EDITING,
  UI_FLAG_EDITING_NOTE,
  UI_FLAG_RECITE,
  UI_FLAG_SEARCH_MATCH,
  useNodeRuntimeStoreSlice,
  type NodeMasteryStatus,
} from './BranchNode';
import './nodes.css';

export interface RootNodeData extends Record<string, unknown> {
  label: string;
  note?: string;
  refs?: MindMapNodeRef[];
  nodeId: string;
  completed: boolean;
  hasChildren: boolean;
  childCount: number;
  style?: NodeStyle;
  blankedRanges?: BlankRange[];
  // Handle 位置
  sourcePosition?: 'left' | 'right' | 'top' | 'bottom' | 'both';
  /** FSRS 掌握度状态（供热力图微点/边色渲染） */
  masteryStatus?: NodeMasteryStatus;
  /** 是否开启 FSRS 掌握度热力图覆盖层 */
  showMasteryOverlay?: boolean;
  /** 嵌入预览指定主题 ID（优先于全局 store styleId） */
  embedStyleId?: string;
  /** 聚光灯专注模式：非激活节点淡化 */
  dimmedBySpotlight?: boolean;
}

const EMPTY_CUSTOM_STYLE: React.CSSProperties = Object.freeze({});

const ROOT_ACTIONS_STYLE_BY_POS: Record<string, React.CSSProperties> = {
  both: Object.freeze({
    bottom: '100%',
    top: 'auto',
    right: 0,
    marginBottom: '6px',
    zIndex: 20,
  }),
  left: Object.freeze({
    right: '100%',
    marginRight: '6px',
    top: '50%',
    transform: 'translateY(-50%)',
    zIndex: 20,
  }),
  top: Object.freeze({
    bottom: '100%',
    marginBottom: '6px',
    left: '50%',
    transform: 'translateX(-50%)',
    zIndex: 20,
  }),
  bottom: Object.freeze({
    top: '100%',
    marginTop: '6px',
    left: '50%',
    transform: 'translateX(-50%)',
    zIndex: 20,
  }),
  right: Object.freeze({
    left: '100%',
    marginLeft: '6px',
    top: '50%',
    transform: 'translateY(-50%)',
    zIndex: 20,
  }),
};

const ROOT_HANDLE_POS_MAP: Record<string, Position> = {
  left: Position.Left,
  right: Position.Right,
  top: Position.Top,
  bottom: Position.Bottom,
};

const stopMouseOrPointer = (e: React.SyntheticEvent) => {
  e.stopPropagation();
};

const RootNodeComponent: React.FC<NodeProps<Node<RootNodeData>>> = ({
  data,
  selected,
}) => {
  const t = useMindMapTranslate();
  const storeApi = useMindMapStoreApi();
  const nodeId = data.nodeId;
  const isEmbed = Boolean((data as Record<string, unknown>).isEmbed);
  const hasEmbedStyle = Boolean(data.embedStyleId);

  const slice = useNodeRuntimeStoreSlice(storeApi, nodeId, isEmbed, data.embedStyleId);
  const { uiFlags, styleId: effectiveStyleId, revealedIndices, docMeta } = slice;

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

  const nodeRef = useRef<HTMLDivElement>(null);

  const {
    theme,
    usesCanvasCssVars,
    isLargeGraph,
    isFarZoom,
  } = useResolvedNodeThemeEnv(effectiveStyleId, hasEmbedStyle);

  const effectiveFarLod = isFarZoom && !isEditing && !isEditingNote;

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
      if (newId) {
        state.setFocusedNodeId(newId);
        state.setEditingNodeId(newId);
      }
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

  useNodeHeightObserver(
    nodeRef,
    nodeId,
    setMeasuredNodeHeight,
    !isEmbed && !effectiveFarLod,
    isEditing,
  );
  const lockedFarHeight = effectiveFarLod
    ? storeApi.getState().measuredNodeHeights[nodeId]
    : undefined;

  const rootTheme = theme?.node?.root;
  const rootMetrics = getThemeFontMetrics(theme, true);

  const hasCustomBg = Boolean(data.style?.bgColor && data.style.bgColor !== 'transparent');
  const activeMasteryStatus = data.showMasteryOverlay ? data.masteryStatus : undefined;
  const masteryBorderColor = getMasteryBorderColor(activeMasteryStatus);

  const customStyle: React.CSSProperties = data.style
    ? pickDefined({
        background: hasCustomBg ? data.style.bgColor : undefined,
        color: data.style.textColor || (hasCustomBg ? 'var(--mm-text)' : undefined),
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

  const themeBg = usesCanvasCssVars
    ? (rootTheme?.background ? `var(--mm-root-bg, ${rootTheme.background})` : 'var(--mm-root-bg, var(--mm-bg-elevated))')
    : (rootTheme?.background || 'var(--mm-bg-elevated)');
  const themeFg = usesCanvasCssVars
    ? (rootTheme?.foreground ? `var(--mm-root-fg, ${rootTheme.foreground})` : 'var(--mm-root-fg, var(--mm-text))')
    : (rootTheme?.foreground || 'var(--mm-text)');
  const themeBorder = usesCanvasCssVars
    ? (rootTheme?.border ? `var(--mm-root-border, ${rootTheme.border})` : 'var(--mm-root-border, 1px solid var(--mm-border))')
    : (rootTheme?.border || '1px solid var(--mm-border)');
  const themeShadow =
    !isLargeGraph && !effectiveFarLod && rootTheme?.shadow
      ? (usesCanvasCssVars ? `var(--mm-root-shadow, ${rootTheme.shadow})` : rootTheme.shadow)
      : undefined;

  const resolvedBorder = masteryBorderColor
    ? `1px solid ${masteryBorderColor}`
    : hasCustomBg
      ? `1px solid color-mix(in srgb, ${data.style?.bgColor} 70%, var(--mm-text) 22%)`
      : themeBorder;

  const themeStyle: React.CSSProperties = {
    background: themeBg,
    color: themeFg,
    border: resolvedBorder,
    borderRadius: rootTheme?.borderRadius ? `${rootTheme.borderRadius}px` : '10px',
    fontSize: rootTheme?.fontSize ? `${rootTheme.fontSize}px` : `${rootMetrics.fontSize}px`,
    lineHeight: MM_NODE_LINE_HEIGHT_RATIO,
    fontWeight: rootTheme?.fontWeight || 600,
    padding: rootTheme?.padding || '10px 20px',
    ...(lockedFarHeight ? { minHeight: `${lockedFarHeight}px` } : {}),
    ...(themeShadow ? { boxShadow: themeShadow } : {}),
    ...customStyle,
  };

  const sourcePos = data.sourcePosition || 'right';

  return (
    <div
      ref={nodeRef}
      className={cn(
        'mm-root-node group relative flex items-center justify-center',
        selected && 'selected',
        isEditing && 'editing',
        isSearchMatch && 'search-match',
        isCurrentSearchMatch && 'search-match-current',
        data.completed && 'mm-completed',
        data.dimmedBySpotlight === true && 'mm-spotlight-dimmed',
      )}
      data-node-editing={isEditing ? 'true' : undefined}
      data-mastery-status={activeMasteryStatus}
      role={isEmbed ? undefined : 'treeitem'}
      tabIndex={isEmbed ? undefined : 0}
      aria-selected={isEmbed ? undefined : Boolean(selected)}
      aria-label={
        isEmbed
          ? undefined
          : (data.label || t('outline.unnamedNode', { defaultValue: '中心主题' }))
      }
      style={themeStyle}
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

      <NodeContent
        nodeId={nodeId}
        text={data.label}
        note={data.note}
        refs={data.refs}
        images={images}
        icon={data.style?.icon}
        isRoot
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
        showCheckbox={data.style?.showCheckbox}
      />

      {!reciteMode && !isEmbed && !effectiveFarLod && (
        <div
          className={cn(
            'mm-node-actions nodrag nopan',
            isEditing
              ? 'invisible pointer-events-none'
              : selected
                ? 'visible pointer-events-auto'
                : 'invisible pointer-events-none group-hover:visible group-hover:pointer-events-auto',
          )}
          style={ROOT_ACTIONS_STYLE_BY_POS[sourcePos] ?? ROOT_ACTIONS_STYLE_BY_POS.right}
          onPointerDown={stopMouseOrPointer}
          onMouseDown={stopMouseOrPointer}
        >
          <DsButton
            variant="ghost"
            size="icon"
            iconOnly
            onClick={handleAddChild}
            className="mm-action-btn mm-action-btn--add !w-[22px] !h-[22px] !min-w-0 !min-h-0 !p-0"
            aria-label={t('actions.addChild')}
          >
            <Plus className="w-3.5 h-3.5" />
          </DsButton>
        </div>
      )}

      {sourcePos === 'both' ? (
        <>
          <Handle
            type="source"
            position={Position.Left}
            id="left"
            className="mm-node-handle"
            isConnectable={false}
          />
          <Handle
            type="source"
            position={Position.Right}
            id="right"
            className="mm-node-handle"
            isConnectable={false}
          />
        </>
      ) : (
        <Handle
          type="source"
          position={ROOT_HANDLE_POS_MAP[sourcePos] || Position.Right}
          className="mm-node-handle"
          isConnectable={false}
        />
      )}
    </div>
  );
};

export const RootNode = React.memo(RootNodeComponent);
RootNode.displayName = 'RootNode';
