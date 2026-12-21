/**
 * 触屏选中节点时的画布底部内联工具条。
 *
 * 替代触屏路径上依赖 CanvasContextMenu Portal 的节点操作：
 * - 主行：加同级 / 加子节点 / 编辑 / 样式 / 多选 / 更多（按钮 ≥44px）
 * - 「样式」「更多」在条上方展开内联面板（非 Portal，非模态）
 * - 注册 Android 返回键：先收起面板，再取消选中关闭工具条
 *
 * 动作逻辑与 CanvasContextMenu 一致（同一批 store action），
 * 颜色面板直接复用其导出的 ColorPalette。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowBendDownRight,
  ArrowDown,
  Pencil,
  Palette,
  Trash,
  ListChecks,
  DotsThree,
  Note,
  Link,
  LineSegment,
  MagnifyingGlassPlus,
  Check,
  CheckCircle,
  Circle,
  Copy,
  Scissors,
  ClipboardText,
  CaretRight,
  CaretDown,
  TextB,
  TextItalic,
  TextUnderline,
  TextStrikethrough,
  TextHOne,
  TextHTwo,
  TextHThree,
  TextT,
  Highlighter,
  Smiley,
  Cards,
  Quotes,
  Article,
} from '@phosphor-icons/react';
import { cn } from '@/lib/utils';
import { DsButton } from '@/components/ui/DsButton';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import { registerBackHandler, BACK_PRIORITY } from '@/app/navigation/androidBackCoordinator';
import { useMindMapStore, useMindMapStoreApi } from '../../store';
import { useMindMapIsActive } from '../../MindMapActiveContext';
import { useMindMapDarkMode } from '../../hooks/useMindMapTheme';
import { exportMindMapSelectionToHandoutNote } from '../../interop/handoutExport';
import { findNodeById, findParentNode } from '../../utils/node/find';
import { serializeNodesToOutlineText } from '../../utils/node/outlineText';
import { getQuickTextColors, getQuickBgColors } from '../../constants';
import {
  ColorPalette,
  copyNodesWithSystemClipboard,
  cutNodesWithSystemClipboard,
  pasteNodesWithSystemClipboard,
} from './CanvasContextMenu';
import { EmojiPicker } from '../shared/EmojiPicker';

export type MobileToolbarPanel = 'style' | 'more' | null;

export interface MobileNodeToolbarProps {
  nodeId: string;
  panel: MobileToolbarPanel;
  onPanelChange: (panel: MobileToolbarPanel) => void;
  /** 关闭工具条（清除节点选中） */
  onClose: () => void;
  onOpenResourcePicker?: (nodeId: string) => void;
  onStartAssociation?: (nodeId: string) => void;
  onFocusBranch?: (nodeId: string) => void;
}

const PanelRow: React.FC<{
  icon: React.ReactNode;
  label: string;
  destructive?: boolean;
  disabled?: boolean;
  active?: boolean;
  onClick: () => void;
}> = ({ icon, label, destructive, disabled, active, onClick }) => (
  <DsButton
    variant="ghost"
    className={cn(
      'mm-mobile-panel-row',
      destructive && 'destructive',
      active && 'is-active',
    )}
    disabled={disabled}
    onClick={onClick}
  >
    <span className="w-5 h-5 flex-shrink-0 flex items-center justify-center">{icon}</span>
    <span className="flex-1 text-left">{label}</span>
    {active && <Check size={12} aria-hidden="true" className="text-[var(--mm-primary)] shrink-0" />}
  </DsButton>
);

export const MobileNodeToolbar: React.FC<MobileNodeToolbarProps> = ({
  nodeId,
  panel,
  onPanelChange,
  onClose,
  onOpenResourcePicker,
  onStartAssociation,
  onFocusBranch,
}) => {
  const { t } = useTranslation('mindmap');
  const isMindMapActive = useMindMapIsActive();
  const isDark = useMindMapDarkMode();
  const quickTextColors = useMemo(() => getQuickTextColors(isDark) as unknown as string[], [isDark]);
  const quickBgColors = useMemo(() => getQuickBgColors(isDark) as unknown as string[], [isDark]);
  const storeApi = useMindMapStoreApi();
  const document = useMindMapStore(s => s.document);
  const addNode = useMindMapStore(s => s.addNode);
  const deleteNode = useMindMapStore(s => s.deleteNode);
  const updateNode = useMindMapStore(s => s.updateNode);
  const toggleCollapse = useMindMapStore(s => s.toggleCollapse);
  const setEditingNodeId = useMindMapStore(s => s.setEditingNodeId);
  const setEditingNoteNodeId = useMindMapStore(s => s.setEditingNoteNodeId);
  const setFocusedNodeId = useMindMapStore(s => s.setFocusedNodeId);
  const mindmapId = useMindMapStore(s => s.mindmapId);
  const reciteMode = useMindMapStore(s => s.reciteMode);
  const toggleNodeFlashcard = useMindMapStore(s => s.toggleNodeFlashcard);

  const node = findNodeById(document.root, nodeId);
  const viewRootId = useMindMapStore(s => s.viewRootId);
  const isRoot = nodeId === document.root.id || nodeId === viewRootId;
  const hasChildren = !!node && node.children.length > 0;
  const isCollapsed = node?.collapsed ?? false;
  const exportingHandoutRef = useRef(false);
  const [exportingHandout, setExportingHandout] = useState(false);

  const handleQuoteNodeToChat = useCallback(() => {
    if (!mindmapId || !node) return;
    const text = serializeNodesToOutlineText([node]);
    void import('@/features/chat/context/selectionRef').then(({ selectionToChat }) =>
      selectionToChat({
        text,
        source: {
          kind: 'mindmap',
          sourceId: mindmapId,
          locator: `node:${nodeId}`,
          title: document.root.text || undefined,
        },
      }),
    );
  }, [mindmapId, node, nodeId, document.root.text]);

  const handleExportHandout = useCallback(() => {
    if (!mindmapId || !node || exportingHandoutRef.current || exportingHandout) return;
    exportingHandoutRef.current = true;
    setExportingHandout(true);
    void exportMindMapSelectionToHandoutNote({
      nodes: [node],
      mindmapId,
      mindmapTitle: document.root.text,
      defaultNoteSuffix: t('mn5.exportHandoutSuffix', { defaultValue: '讲义' }),
    })
      .then((outcome) => {
        showGlobalNotification(
          'success',
          t('mn5.exportHandoutSuccess', { defaultValue: '已导出讲义笔记「{{title}}」', title: outcome.noteTitle }),
        );
      })
      .catch((err) => {
        showGlobalNotification(
          'error',
          t('mn5.exportHandoutFailed', { defaultValue: '导出讲义笔记失败：{{error}}', error: getErrorMessage(err) }),
        );
      })
      .finally(() => {
        exportingHandoutRef.current = false;
        setExportingHandout(false);
      });
  }, [mindmapId, node, exportingHandout, document.root.text, t]);

  // Android back：面板打开时先收面板，否则取消选中关闭工具条。
  // 标签页保活时仅允许当前可见导图注册，避免隐藏实例拦截返回/误触 onClose（对齐 CanvasContextMenu）。
  useEffect(() => {
    if (!isMindMapActive) return;
    return registerBackHandler(() => {
      if (panel) {
        onPanelChange(null);
      } else {
        onClose();
      }
      return true;
    }, BACK_PRIORITY.overlay);
  }, [isMindMapActive, panel, onPanelChange, onClose]);

  const focusAndEdit = useCallback(
    (id: string | null) => {
      if (!id) return;
      setFocusedNodeId(id);
      storeApi.getState().setSelection([id]);
      setEditingNodeId(id);
    },
    [setFocusedNodeId, setEditingNodeId, storeApi],
  );

  const handleAddChild = useCallback(() => {
    onPanelChange(null);
    focusAndEdit(addNode(nodeId));
  }, [addNode, nodeId, focusAndEdit, onPanelChange]);

  const handleAddSibling = useCallback(() => {
    onPanelChange(null);
    const parent = findParentNode(document.root, nodeId);
    if (!parent) return;
    const idx = parent.children.findIndex(c => c.id === nodeId);
    focusAndEdit(addNode(parent.id, idx + 1));
  }, [addNode, document.root, nodeId, focusAndEdit, onPanelChange]);

  const handleEdit = useCallback(() => {
    onPanelChange(null);
    setEditingNodeId(nodeId);
  }, [nodeId, setEditingNodeId, onPanelChange]);

  // 危险项内联确认（触屏无 hover / 无 Dialog）：带子树的删除需再点一次确认，
  // 4 秒无操作或切换节点自动复位；叶子节点仍一步删除。
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const confirmTimerRef = useRef<number | null>(null);

  const clearConfirmTimer = useCallback(() => {
    if (confirmTimerRef.current != null) {
      window.clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    setConfirmingDelete(false);
    clearConfirmTimer();
  }, [nodeId, panel, clearConfirmTimer]);

  useEffect(() => () => clearConfirmTimer(), [clearConfirmTimer]);

  // 切换到其他操作即放弃上次删除意图，避免回来后一次点击误删整棵子树。
  const togglePanel = (next: 'style' | 'more') => {
    clearConfirmTimer();
    setConfirmingDelete(false);
    onPanelChange(panel === next ? null : next);
  };

  const handleDelete = useCallback(() => {
    if (hasChildren && !confirmingDelete) {
      setConfirmingDelete(true);
      clearConfirmTimer();
      confirmTimerRef.current = window.setTimeout(() => {
        confirmTimerRef.current = null;
        setConfirmingDelete(false);
      }, 4000);
      return;
    }
    clearConfirmTimer();
    setConfirmingDelete(false);
    onPanelChange(null);
    deleteNode(nodeId);
  }, [deleteNode, nodeId, onPanelChange, hasChildren, confirmingDelete, clearConfirmTimer]);

  const closePanelThen = useCallback(
    (action: () => void) => () => {
      onPanelChange(null);
      action();
    },
    [onPanelChange],
  );

  // 触屏表情入口：「更多」面板内联展开 emoji 面板（对齐 CanvasContextMenu 的添加图标）
  const [showIconPanel, setShowIconPanel] = useState(false);
  useEffect(() => {
    setShowIconPanel(false);
  }, [nodeId, panel]);

  if (!node) return null;

  return (
    <div className="mm-mobile-node-toolbar" role="toolbar" aria-label={t('node.moreActions')}>
      {panel === 'more' && (
        <CustomScrollArea
          className="mm-mobile-toolbar-panel"
          viewportClassName="mm-mobile-toolbar-panel-viewport px-1.5 py-1"
          fullHeight={false}
        >
          <PanelRow
            icon={<Note size={18} />}
            label={node.note ? t('contextMenu.editNote') : t('contextMenu.addNote')}
            onClick={closePanelThen(() => setEditingNoteNodeId(nodeId))}
          />
          <PanelRow
            icon={node.style?.icon
              ? <span className="text-sm leading-none">{node.style.icon}</span>
              : <Smiley size={18} />}
            label={t('contextMenu.addIcon', { defaultValue: '添加图标' })}
            active={showIconPanel}
            onClick={() => setShowIconPanel(v => !v)}
          />
          {showIconPanel && (
            <EmojiPicker
              value={node.style?.icon}
              onChange={(emoji) => updateNode(nodeId, { style: { ...node.style, icon: emoji } })}
              onClose={() => setShowIconPanel(false)}
              className="!w-full !max-w-none !border-0 !bg-transparent !shadow-none !rounded-none px-1.5 pb-1"
            />
          )}
          <PanelRow
            icon={node.completed ? <Circle size={18} /> : <CheckCircle size={18} />}
            label={node.completed ? t('contextMenu.unmarkComplete') : t('contextMenu.markComplete')}
            active={node.completed}
            onClick={closePanelThen(() => updateNode(nodeId, { completed: !node.completed }))}
          />
          <div role="separator" />
          {!isRoot && (
            <PanelRow
              icon={<MagnifyingGlassPlus size={18} />}
              label={t('outline.enterFocusMode')}
              onClick={closePanelThen(() => onFocusBranch?.(nodeId))}
            />
          )}
          {hasChildren && (
            <PanelRow
              icon={isCollapsed ? <CaretRight size={18} /> : <CaretDown size={18} />}
              label={isCollapsed ? t('actions.expand') : t('actions.collapse')}
              onClick={closePanelThen(() => toggleCollapse(nodeId))}
            />
          )}
          <PanelRow
            icon={<Link size={18} />}
            label={t('contextMenu.linkResource')}
            onClick={closePanelThen(() => onOpenResourcePicker?.(nodeId))}
          />
          <PanelRow
            icon={<LineSegment size={18} />}
            label={t('association.add', { defaultValue: '添加关联线' })}
            onClick={closePanelThen(() => onStartAssociation?.(nodeId))}
          />
          <div role="separator" />
          {!reciteMode && (
            <PanelRow
              icon={<Cards size={18} />}
              label={t(
                node.isFlashcard ? 'mn5.unprojectFlashcard' : 'mn5.projectAsFlashcard',
                { defaultValue: node.isFlashcard ? '取消闪卡' : '转为闪卡' },
              )}
              active={Boolean(node.isFlashcard)}
              onClick={closePanelThen(() => toggleNodeFlashcard(nodeId))}
            />
          )}
          <PanelRow
            icon={<Quotes size={18} />}
            label={t('toolbar.quoteToChat', { defaultValue: '引用到 AI 对话' })}
            disabled={!mindmapId}
            onClick={closePanelThen(handleQuoteNodeToChat)}
          />
          <PanelRow
            icon={<Article size={18} />}
            label={t('mn5.exportHandout', { defaultValue: '导出讲义笔记' })}
            disabled={!mindmapId || exportingHandout}
            onClick={closePanelThen(handleExportHandout)}
          />
          <div role="separator" />
          <PanelRow
            icon={<Copy size={18} />}
            label={t('contextMenu.copy')}
            onClick={closePanelThen(() => copyNodesWithSystemClipboard(storeApi, [nodeId], t))}
          />
          <PanelRow
            icon={<Scissors size={18} />}
            label={t('contextMenu.cut')}
            disabled={isRoot}
            onClick={closePanelThen(() => cutNodesWithSystemClipboard(storeApi, [nodeId], t))}
          />
          <PanelRow
            icon={<ClipboardText size={18} />}
            label={t('contextMenu.pasteAsChild')}
            onClick={closePanelThen(() => {
              void pasteNodesWithSystemClipboard(storeApi, nodeId, t);
            })}
          />
          {!isRoot && (
            <PanelRow
              destructive
              icon={<Trash size={18} weight={confirmingDelete ? 'fill' : 'regular'} />}
              label={confirmingDelete
                ? t('canvasV2.tapAgainToDelete', { defaultValue: '再点确认' })
                : t('actions.delete')}
              onClick={handleDelete}
            />
          )}
        </CustomScrollArea>
      )}

      {panel === 'style' && (
        <CustomScrollArea
          className="mm-mobile-toolbar-panel"
          viewportClassName="mm-mobile-toolbar-panel-viewport px-1.5 py-1"
          fullHeight={false}
        >
          <div className="flex flex-wrap items-center gap-1 px-2 py-1.5">
            {[
              { key: 'bold', icon: TextB, prop: 'fontWeight' as const, val: 'bold', cur: node.style?.fontWeight },
              { key: 'italic', icon: TextItalic, prop: 'fontStyle' as const, val: 'italic', cur: node.style?.fontStyle },
              { key: 'underline', icon: TextUnderline, prop: 'textDecoration' as const, val: 'underline', cur: node.style?.textDecoration },
              { key: 'strikethrough', icon: TextStrikethrough, prop: 'textDecoration' as const, val: 'line-through', cur: node.style?.textDecoration },
            ].map(({ key, icon: Icon, prop, val, cur }) => (
              <DsButton
                variant="ghost"
                key={key}
                className={cn('mm-mobile-format-btn', cur === val && 'is-active')}
                onClick={() =>
                  updateNode(nodeId, { style: { ...node.style, [prop]: cur === val ? undefined : val } })
                }
                aria-label={t(`contextMenu.${key}`)}
                aria-pressed={cur === val}
              >
                <Icon size={18} />
              </DsButton>
            ))}
            <div className="w-px h-5 bg-[var(--mm-border)] mx-1" />
            {([['h1', TextHOne], ['h2', TextHTwo], ['h3', TextHThree]] as const).map(([level, Icon]) => (
              <DsButton
                variant="ghost"
                key={level}
                className={cn('mm-mobile-format-btn', node.style?.headingLevel === level && 'is-active')}
                onClick={() =>
                  updateNode(nodeId, {
                    style: {
                      ...node.style,
                      headingLevel: node.style?.headingLevel === level ? undefined : level,
                    },
                  })
                }
                aria-label={t(`contextMenu.${level === 'h1' ? 'heading1' : level === 'h2' ? 'heading2' : 'heading3'}`)}
                aria-pressed={node.style?.headingLevel === level}
              >
                <Icon size={18} />
              </DsButton>
            ))}
            <DsButton
              variant="ghost"
              className={cn('mm-mobile-format-btn', !node.style?.headingLevel && 'is-active')}
              onClick={() => updateNode(nodeId, { style: { ...node.style, headingLevel: undefined } })}
              aria-label={t('contextMenu.normalText')}
              aria-pressed={!node.style?.headingLevel}
            >
              <TextT size={18} />
            </DsButton>
          </div>
          <div className="flex items-center gap-2 px-2 pt-1.5 pb-0.5 text-ui text-[var(--mm-text-muted)] select-none">
            <Palette size={16} className="flex-shrink-0" />
            <span>{t('contextMenu.textColor')}</span>
          </div>
          <ColorPalette
            colors={quickTextColors}
            activeColor={node.style?.textColor}
            onSelect={(color) => updateNode(nodeId, { style: { ...node.style, textColor: color } })}
          />
          <div className="flex items-center gap-2 px-2 pt-1.5 pb-0.5 text-ui text-[var(--mm-text-muted)] select-none">
            <Highlighter size={16} className="flex-shrink-0" />
            <span>{t('contextMenu.highlight')}</span>
          </div>
          <ColorPalette
            colors={quickBgColors}
            activeColor={node.style?.bgColor}
            onSelect={(color) => updateNode(nodeId, { style: { ...node.style, bgColor: color } })}
          />
        </CustomScrollArea>
      )}

      <div className="mm-mobile-toolbar-row">
        <DsButton
          variant="ghost"
          className="mm-mobile-toolbar-btn"
          aria-label={t('contextMenu.addSibling')}
          disabled={isRoot}
          onClick={handleAddSibling}
        >
          <ArrowDown size={18} />
          <span>{t('touchEdit.sibling', { defaultValue: '同级' })}</span>
        </DsButton>
        <DsButton
          variant="ghost"
          className="mm-mobile-toolbar-btn"
          aria-label={t('actions.addChild')}
          onClick={handleAddChild}
        >
          <ArrowBendDownRight size={18} />
          <span>{t('touchEdit.child', { defaultValue: '子级' })}</span>
        </DsButton>
        <DsButton variant="ghost" className="mm-mobile-toolbar-btn" onClick={handleEdit}>
          <Pencil size={18} />
          <span>{t('contextMenu.edit')}</span>
        </DsButton>
        <DsButton
          variant="ghost"
          className={cn('mm-mobile-toolbar-btn', panel === 'style' && 'is-active')}
          onClick={() => togglePanel('style')}
          aria-expanded={panel === 'style'}
        >
          <Palette size={18} />
          <span>{t('toolbar.style')}</span>
        </DsButton>
        <DsButton
          variant="ghost"
          className="mm-mobile-toolbar-btn"
          data-testid="mm-mobile-selection-enter"
          aria-label={t('outline.selectMultiple')}
          onClick={() => storeApi.getState().setTouchMultiSelectMode(true)}
        >
          <ListChecks size={18} />
          <span>{t('touchEdit.select')}</span>
        </DsButton>
        <DsButton
          variant="ghost"
          className={cn('mm-mobile-toolbar-btn', panel === 'more' && 'is-active')}
          onClick={() => togglePanel('more')}
          aria-label={t('node.moreActions')}
          aria-expanded={panel === 'more'}
        >
          <DotsThree size={18} />
          <span>{t('touchEdit.more', { defaultValue: '更多' })}</span>
        </DsButton>
      </div>
    </div>
  );
};
