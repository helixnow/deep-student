/**
 * 大纲行「⋯」菜单：结构操作 / 文本格式 / 颜色 / 学习与 AI / 剪贴板 / 折叠 / 删除。
 *
 * 性能架构（双层懒挂载）：
 * - 外层触发壳 OutlineNodeMenu：菜单未打开时仅渲染单个触发按钮，0 个 Zustand 订阅、
 *   0 个媒体/暗色监听器、0 次 i18n 翻译调用、0 个菜单项 JSX 预构建；
 * - 内层面板 OutlineNodeMenuPanel：仅在用户点击/键盘激活打开（及关闭退场过渡期）挂载，
 *   消除大纲百/千行常驻菜单带来的订阅与虚拟 DOM 分配开销。
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  CaretRight,
  CaretDown,
  MagnifyingGlassPlus,
  Plus,
  DotsThree,
  Trash,
  TextB,
  TextItalic,
  TextUnderline,
  TextStrikethrough,
  TextHOne,
  TextHTwo,
  TextHThree,
  TextT,
  Link as LinkIcon,
  CheckCircle,
  Circle,
  Palette,
  MagicWand,
  Highlighter,
  Note,
  Copy,
  Scissors,
  ClipboardText,
  X,
  TextIndent,
  TextOutdent,
  ArrowUp,
  ArrowDown,
  ListChecks,
  Cards,
  EyeSlash,
  Article,
  Quotes,
  TreeStructure,
  ListBullets,
} from '@phosphor-icons/react';
import {
  AppMenu,
  AppMenuSubLevelProvider,
  AppMenuTrigger,
  AppMenuContent,
  AppMenuItem,
  AppMenuSeparator,
} from '@/components/ui/app-menu';
import { MindMapSubmenu } from '../../components/shared/MindMapSubmenu';
import { DsButton } from '@/components/ui/DsButton';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import { cn } from '@/lib/utils';
import { useMindMapStore, useMindMapStoreApi } from '../../store';
import type { MindMapNode } from '../../types';
import type { MindMapKeymap } from '../../utils/mindmapPreferences';
import { getQuickTextColors, getQuickBgColors } from '../../constants';
import {
  copyNodesWithSystemClipboard,
  cutNodesWithSystemClipboard,
  pasteNodesWithSystemClipboard,
} from '../../hooks/mindMapClipboardActions';
import { useMindMapDarkMode } from '../../hooks/useMindMapTheme';
import { exportMindMapSelectionToHandoutNote } from '../../interop/handoutExport';
import { serializeNodesToOutlineText } from '../../utils/node/outlineText';
import {
  getOutlineShortcutLabels,
  OutlineRowEnvContext,
  useOutlineStoreActions,
  useSharedOutlineCoarsePointer,
} from './outlineShared';
import {
  OUTLINE_STRUCTURE_FLAG,
  getOutlineStructureFlags,
  runOutlineStructureAction,
  type OutlineStructureAction,
} from './outlineStructureActions';

const MENU_CLOSE_UNMOUNT_MS = 180;

export interface OutlineNodeMenuProps {
  node: MindMapNode;
  isRoot: boolean;
  parentId: string | null;
  indexInParent: number;
  keymap: MindMapKeymap;
  onEditNote: () => void;
  onZoomIn?: (nodeId: string) => void;
  onOpenResourcePicker: (nodeId: string) => void;
  /** 进入触屏多选模式；仅粗指针设备显示入口 */
  onEnterSelectMode?: () => void;
  /** 稳定节点级回调（避免父级每行创建内联闭包） */
  onEnterSelectModeForNode?: (nodeId: string) => void;
}

interface OutlineNodeMenuPanelProps extends OutlineNodeMenuProps {
  open: boolean;
  onOpenChange: (next: boolean) => void;
}

const OutlineNodeMenuPanel: React.FC<OutlineNodeMenuPanelProps> = ({
  node,
  isRoot,
  parentId,
  indexInParent,
  keymap,
  onEditNote,
  onZoomIn,
  onOpenResourcePicker,
  onEnterSelectMode,
  onEnterSelectModeForNode,
  open,
  onOpenChange,
}) => {
  const { t } = useTranslation('mindmap');
  const isDark = useMindMapDarkMode();
  const quickTextColors = useMemo(() => getQuickTextColors(isDark), [isDark]);
  const quickBgColors = useMemo(() => getQuickBgColors(isDark), [isDark]);

  const {
    updateNode,
    addNode: insertNode,
    deleteNode,
    toggleCollapse,
    toggleNodeFlashcard,
    blankBranchNodes,
  } = useOutlineStoreActions();
  const addNode = React.useContext(OutlineRowEnvContext)?.addNode ?? insertNode;
  const mindmapId = useMindMapStore((state) => state.mindmapId);
  const mapTitle = useMindMapStore((state) => state.metadata?.title);
  const rootTitle = useMindMapStore((state) => state.document.root.text);

  const isTaskNode = node.completed !== undefined;
  const hasChildren = !!node.children && node.children.length > 0;
  const isCollapsed = !!node.collapsed;
  const isFlashcard = node.isFlashcard === true;
  const shortcuts = getOutlineShortcutLabels(keymap);

  const collapseItem = hasChildren && (
    <AppMenuItem
      icon={isCollapsed ? <CaretRight size={16} /> : <CaretDown size={16} />}
      shortcut={isCollapsed ? shortcuts.expand : shortcuts.collapse}
      onClick={() => toggleCollapse(node.id)}
    >
      {isCollapsed ? t('actions.expand') : t('actions.collapse')}
    </AppMenuItem>
  );

  const isCoarsePointer = useSharedOutlineCoarsePointer();
  const storeApi = useMindMapStoreApi();

  // 结构操作可用性：结合 viewRootId 防止专注根直接子节点反缩进逃逸
  const structureFlags = useMindMapStore((state) =>
    open ? getOutlineStructureFlags(state.document.root, node.id, state.viewRootId) : 0,
  );
  const runStructure = (action: OutlineStructureAction) => {
    const state = storeApi.getState();
    runOutlineStructureAction(state, action, {
      nodeId: node.id,
      parentId,
      indexInParent,
      viewRootId: state.viewRootId,
    });
  };
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const suppressNextCloseRef = useRef(false);
  const cancelDeleteRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!confirmingDelete) return;
    cancelDeleteRef.current?.focus();
    const timer = window.setTimeout(() => setConfirmingDelete(false), 6000);
    return () => window.clearTimeout(timer);
  }, [confirmingDelete]);

  const handleBlankBranch = useCallback(() => {
    const count = blankBranchNodes(node.id);
    if (count > 0) {
      showGlobalNotification('success', t('recite.blankBranchDone', { count }));
    }
  }, [blankBranchNodes, node.id, t]);

  const exportingHandoutRef = useRef(false);
  const [exportingHandout, setExportingHandout] = useState(false);

  const handleExportHandout = useCallback(() => {
    if (exportingHandoutRef.current) return;
    exportingHandoutRef.current = true;
    setExportingHandout(true);
    void exportMindMapSelectionToHandoutNote({
      nodes: [node],
      mindmapId,
      mindmapTitle: rootTitle,
      defaultNoteSuffix: t('mn5.exportHandoutSuffix'),
    })
      .then((outcome) => {
        showGlobalNotification(
          'success',
          t('mn5.exportHandoutSuccess', { title: outcome.noteTitle }),
        );
      })
      .catch((err) => {
        showGlobalNotification(
          'error',
          t('mn5.exportHandoutFailed', { error: getErrorMessage(err) }),
        );
      })
      .finally(() => {
        exportingHandoutRef.current = false;
        setExportingHandout(false);
      });
  }, [mindmapId, node, rootTitle, t]);

  const sendNodeToChat = useCallback(
    (promptPrefix?: string) => {
      if (!mindmapId) return;
      const outlineText = serializeNodesToOutlineText([node]);
      const text = promptPrefix ? `${promptPrefix}\n${outlineText}` : outlineText;
      void import('@/features/chat/context/selectionRef').then(({ selectionToChat }) =>
        selectionToChat({
          text,
          source: {
            kind: 'mindmap',
            sourceId: mindmapId,
            locator: `node:${node.id}`,
            title: mapTitle || undefined,
          },
        }),
      );
    },
    [mapTitle, mindmapId, node],
  );

  const handleAiNodeAction = useCallback(
    (action: 'expand' | 'summarize', fallbackPrompt: string) => {
      if (typeof window !== 'undefined') {
        const aiEvent = new CustomEvent('mindmap:ai-action', {
          cancelable: true,
          detail: { action, nodeId: node.id, mindmapId },
        });
        window.dispatchEvent(aiEvent);
        if (aiEvent.defaultPrevented) return;
      }
      sendNodeToChat(fallbackPrompt);
    },
    [mindmapId, node.id, sendNodeToChat],
  );

  const canEnterSelectMode = Boolean(onEnterSelectMode || onEnterSelectModeForNode);
  const triggerSelectMode = () => {
    if (onEnterSelectMode) {
      onEnterSelectMode();
    } else {
      onEnterSelectModeForNode?.(node.id);
    }
  };

  return (
    <AppMenu
      open={open}
      onOpenChange={(next) => {
        if (!next && suppressNextCloseRef.current) {
          suppressNextCloseRef.current = false;
          return;
        }
        onOpenChange(next);
        if (!next) setConfirmingDelete(false);
      }}
    >
      <AppMenuTrigger asChild>
        <DsButton
          variant="ghost"
          className="action-btn"
          aria-label={t('toolbar.moreActions')}
          onClick={(e) => e.stopPropagation()}
        >
          <DotsThree size={16} />
        </DsButton>
      </AppMenuTrigger>
      <AppMenuContent align="end" width="min(248px, calc(100vw - 24px))" className="mm-node-menu">
        <AppMenuItem
          icon={<Plus className="w-4 h-4" />}
          shortcut={shortcuts.addChild}
          onClick={(event) => {
            event.stopPropagation();
            addNode(node.id, 0);
          }}
        >
          {t('actions.addChild')}
        </AppMenuItem>
        {!isRoot && parentId && (
          <AppMenuItem
            icon={<Plus className="w-4 h-4" />}
            shortcut={shortcuts.addSibling}
            onClick={(event) => {
              event.stopPropagation();
              addNode(parentId, indexInParent + 1);
            }}
          >
            {t('contextMenu.addSibling')}
          </AppMenuItem>
        )}
        {isCoarsePointer && onZoomIn && (
          <AppMenuItem
            icon={<MagnifyingGlassPlus size={16} />}
            onClick={() => onZoomIn(node.id)}
          >
            {t('outline.enterFocusMode')}
          </AppMenuItem>
        )}
        <AppMenuItem
          icon={<Note size={16} />}
          shortcut={shortcuts.note}
          onClick={onEditNote}
        >
          {node.note ? t('contextMenu.editNote') : t('contextMenu.addNote')}
        </AppMenuItem>
        <AppMenuItem
          icon={<LinkIcon size={16} />}
          onClick={() => onOpenResourcePicker(node.id)}
        >
          {t('contextMenu.linkResource')}
        </AppMenuItem>
        <AppMenuSeparator />
        <AppMenuSubLevelProvider hoverDelay={220}>
          {!isRoot && (
            <MindMapSubmenu icon={<TextIndent size={16} />} label={t('contextMenu.moveGroup')}>
              {collapseItem}
              <AppMenuItem
                icon={<TextIndent size={16} />}
                shortcut={shortcuts.indent}
                disabled={!(structureFlags & OUTLINE_STRUCTURE_FLAG.indent)}
                onClick={() => runStructure('indent')}
              >
                {t('outline.indent')}
              </AppMenuItem>
              <AppMenuItem
                icon={<TextOutdent size={16} />}
                shortcut={shortcuts.outdent}
                disabled={!(structureFlags & OUTLINE_STRUCTURE_FLAG.outdent)}
                onClick={() => runStructure('outdent')}
              >
                {t('outline.outdent')}
              </AppMenuItem>
              <AppMenuItem
                icon={<ArrowUp size={16} />}
                shortcut={shortcuts.moveUp}
                disabled={!(structureFlags & OUTLINE_STRUCTURE_FLAG.moveUp)}
                onClick={() => runStructure('moveUp')}
              >
                {t('outline.moveUp')}
              </AppMenuItem>
              <AppMenuItem
                icon={<ArrowDown size={16} />}
                shortcut={shortcuts.moveDown}
                disabled={!(structureFlags & OUTLINE_STRUCTURE_FLAG.moveDown)}
                onClick={() => runStructure('moveDown')}
              >
                {t('outline.moveDown')}
              </AppMenuItem>
            </MindMapSubmenu>
          )}
          {!isRoot && isCoarsePointer && canEnterSelectMode && (
            <AppMenuItem
              icon={<ListChecks size={16} />}
              onClick={(event) => {
                // 菜单通过 Portal 渲染，冒泡到大纲背景会立即清空刚建立的选区。
                event.stopPropagation();
                triggerSelectMode();
              }}
            >
              {t('outline.selectMultiple')}
            </AppMenuItem>
          )}
          <MindMapSubmenu icon={<Palette size={16} />} label={t('contextMenu.textStyleGroup')}>
            {/* 文本格式 B / I / U / S；DsButton 内建 coarse >=44px 触控命中 */}
            <div className="mm-menu-format px-2 py-1">
              <DsButton
                variant="ghost"
                size="icon"
                className={cn(
                  'w-7 h-7 flex items-center justify-center rounded transition-colors motion-reduce:transition-none',
                  node.style?.fontWeight === 'bold' && 'bg-accent',
                )}
                onClick={(e) => {
                  e.stopPropagation();
                  updateNode(node.id, {
                    style: { ...node.style, fontWeight: node.style?.fontWeight === 'bold' ? undefined : 'bold' },
                  });
                }}
                title={t('contextMenu.bold')}
              >
                <TextB size={16} />
              </DsButton>
              <DsButton
                variant="ghost"
                size="icon"
                className={cn(
                  'w-7 h-7 flex items-center justify-center rounded transition-colors motion-reduce:transition-none',
                  node.style?.fontStyle === 'italic' && 'bg-accent',
                )}
                onClick={(e) => {
                  e.stopPropagation();
                  updateNode(node.id, {
                    style: { ...node.style, fontStyle: node.style?.fontStyle === 'italic' ? undefined : 'italic' },
                  });
                }}
                title={t('contextMenu.italic')}
              >
                <TextItalic size={16} />
              </DsButton>
              <DsButton
                variant="ghost"
                size="icon"
                className={cn(
                  'w-7 h-7 flex items-center justify-center rounded transition-colors motion-reduce:transition-none',
                  node.style?.textDecoration === 'underline' && 'bg-accent',
                )}
                onClick={(e) => {
                  e.stopPropagation();
                  updateNode(node.id, {
                    style: {
                      ...node.style,
                      textDecoration: node.style?.textDecoration === 'underline' ? undefined : 'underline',
                    },
                  });
                }}
                title={t('contextMenu.underline')}
              >
                <TextUnderline size={16} />
              </DsButton>
              <DsButton
                variant="ghost"
                size="icon"
                className={cn(
                  'w-7 h-7 flex items-center justify-center rounded transition-colors motion-reduce:transition-none',
                  node.style?.textDecoration === 'line-through' && 'bg-accent',
                )}
                onClick={(e) => {
                  e.stopPropagation();
                  updateNode(node.id, {
                    style: {
                      ...node.style,
                      textDecoration: node.style?.textDecoration === 'line-through' ? undefined : 'line-through',
                    },
                  });
                }}
                title={t('contextMenu.strikethrough')}
              >
                <TextStrikethrough size={16} />
              </DsButton>
              {([['h1', TextHOne], ['h2', TextHTwo], ['h3', TextHThree]] as const).map(([level, Icon]) => (
                <DsButton
                  variant="ghost"
                  size="icon"
                  key={level}
                  className={cn(
                    'w-7 h-7 flex items-center justify-center rounded transition-colors motion-reduce:transition-none',
                    node.style?.headingLevel === level && 'bg-accent',
                  )}
                  onClick={(e) => {
                    e.stopPropagation();
                    updateNode(node.id, {
                      style: {
                        ...node.style,
                        headingLevel: node.style?.headingLevel === level ? undefined : level,
                      },
                    });
                  }}
                  title={t(`contextMenu.${level === 'h1' ? 'heading1' : level === 'h2' ? 'heading2' : 'heading3'}`)}
                >
                  <Icon size={16} />
                </DsButton>
              ))}
              <DsButton
                variant="ghost"
                size="icon"
                className={cn(
                  'w-7 h-7 flex items-center justify-center rounded transition-colors motion-reduce:transition-none',
                  !node.style?.headingLevel && 'bg-accent',
                )}
                onClick={(e) => {
                  e.stopPropagation();
                  updateNode(node.id, { style: { ...node.style, headingLevel: undefined } });
                }}
                title={t('contextMenu.normalText')}
              >
                <TextT size={16} />
              </DsButton>
            </div>

            <AppMenuSeparator />
            {/* 暗色自适应文字色板 */}
            <div className="flex items-center gap-2 px-2 pt-1.5 pb-0.5 text-[13px] text-muted-foreground select-none">
              <Palette size={16} className="flex-shrink-0" />
              <span>{t('contextMenu.textColor')}</span>
            </div>
            <div className="mm-menu-swatches px-2 py-1.5">
              {quickTextColors.map((color) => (
                <DsButton
                  variant="ghost"
                  key={color}
                  className={cn(
                    'relative w-[18px] h-[18px] rounded-full border-2 transition-colors motion-reduce:transition-none flex-shrink-0',
                    "[@media(pointer:coarse)]:!w-6 [@media(pointer:coarse)]:!h-6 [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:-inset-2.5 [@media(pointer:coarse)]:after:content-['']",
                    node.style?.textColor === color
                      ? 'border-primary ring-2 ring-primary/60 ring-offset-1 ring-offset-[var(--menu-shell-surface)]'
                      : 'border-transparent hover:border-[var(--mm-text-secondary)] hover:ring-2 hover:ring-[var(--mm-border-strong)]',
                  )}
                  style={{ backgroundColor: color }}
                  aria-label={t('contextMenu.selectColor', { color, defaultValue: `选择颜色 ${color}` })}
                  onClick={(e) => {
                    e.stopPropagation();
                    updateNode(node.id, { style: { ...node.style, textColor: color } });
                  }}
                />
              ))}
              <DsButton
                variant="ghost"
                className="relative w-[18px] h-[18px] rounded-full border border-border flex items-center justify-center text-muted-foreground hover:bg-[var(--interactive-hover)] transition-colors motion-reduce:transition-none flex-shrink-0 [@media(pointer:coarse)]:!w-6 [@media(pointer:coarse)]:!h-6 [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:-inset-2.5 [@media(pointer:coarse)]:after:content-['']"
                aria-label={t('contextMenu.clearColor', { defaultValue: '清除颜色' })}
                onClick={(e) => {
                  e.stopPropagation();
                  updateNode(node.id, { style: { ...node.style, textColor: undefined } });
                }}
              >
                <X className="w-2.5 h-2.5" />
              </DsButton>
            </div>

            {/* 暗色自适应高亮背景色板 */}
            <div className="flex items-center gap-2 px-2 pt-1.5 pb-0.5 text-[13px] text-muted-foreground select-none">
              <Highlighter size={16} className="flex-shrink-0" />
              <span>{t('contextMenu.highlight')}</span>
            </div>
            <div className="mm-menu-swatches px-2 py-1.5">
              {quickBgColors.map((color) => (
                <DsButton
                  variant="ghost"
                  key={color}
                  className={cn(
                    'relative w-[18px] h-[18px] rounded-full border-2 transition-colors motion-reduce:transition-none flex-shrink-0',
                    "[@media(pointer:coarse)]:!w-6 [@media(pointer:coarse)]:!h-6 [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:-inset-2.5 [@media(pointer:coarse)]:after:content-['']",
                    node.style?.bgColor === color
                      ? 'border-primary ring-2 ring-primary/60 ring-offset-1 ring-offset-[var(--menu-shell-surface)]'
                      : 'border-transparent hover:border-[var(--mm-text-secondary)] hover:ring-2 hover:ring-[var(--mm-border-strong)]',
                  )}
                  style={{ backgroundColor: color }}
                  aria-label={t('contextMenu.selectColor', { color, defaultValue: `选择颜色 ${color}` })}
                  onClick={(e) => {
                    e.stopPropagation();
                    updateNode(node.id, { style: { ...node.style, bgColor: color } });
                  }}
                />
              ))}
              <DsButton
                variant="ghost"
                className="relative w-[18px] h-[18px] rounded-full border border-border flex items-center justify-center text-muted-foreground hover:bg-[var(--interactive-hover)] transition-colors motion-reduce:transition-none flex-shrink-0 [@media(pointer:coarse)]:!w-6 [@media(pointer:coarse)]:!h-6 [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:-inset-2.5 [@media(pointer:coarse)]:after:content-['']"
                aria-label={t('contextMenu.clearColor', { defaultValue: '清除颜色' })}
                onClick={(e) => {
                  e.stopPropagation();
                  updateNode(node.id, { style: { ...node.style, bgColor: undefined } });
                }}
              >
                <X className="w-2.5 h-2.5" />
              </DsButton>
            </div>
          </MindMapSubmenu>
          <MindMapSubmenu icon={<Cards size={16} />} label={t('contextMenu.studyGroup')}>
            <AppMenuItem
              icon={<Cards size={16} />}
              onClick={() => toggleNodeFlashcard(node.id, !isFlashcard)}
              data-testid="outline-menu-flashcard"
            >
              {t(isFlashcard ? 'mn5.unprojectFlashcard' : 'mn5.projectAsFlashcard', {
                defaultValue: isFlashcard ? '取消投影闪卡' : '投影为闪卡',
              })}
            </AppMenuItem>
            <AppMenuItem
              icon={<EyeSlash size={16} />}
              onClick={handleBlankBranch}
              data-testid="outline-menu-blank-branch"
            >
              {t('recite.blankBranch', { defaultValue: '挖空整个分支' })}
            </AppMenuItem>
            <AppMenuItem
              icon={<Article size={16} />}
              disabled={exportingHandout}
              onClick={handleExportHandout}
              data-testid="outline-menu-export-handout"
            >
              {t('mn5.exportHandout', { defaultValue: '导出讲义笔记' })}
            </AppMenuItem>
          </MindMapSubmenu>
          {mindmapId && (
            <MindMapSubmenu icon={<MagicWand size={16} />} label={t('contextMenu.aiAssistant')}>
              <AppMenuItem
                icon={<Quotes size={16} />}
                onClick={() => sendNodeToChat(undefined)}
                data-testid="outline-menu-quote-chat"
              >
                {t('toolbar.quoteToChat', { defaultValue: '引用到 AI 对话' })}
              </AppMenuItem>
              <AppMenuItem
                icon={<TreeStructure size={16} />}
                onClick={() =>
                  handleAiNodeAction(
                    'expand',
                    t('ai.expandPrompt', { defaultValue: '请围绕以下思维导图节点进行结构化扩写，补充关键子节点：' }),
                  )
                }
                data-testid="outline-menu-ai-expand"
              >
                {t('ai.expand', { defaultValue: 'AI 扩写' })}
              </AppMenuItem>
              <AppMenuItem
                icon={<ListBullets size={16} />}
                onClick={() =>
                  handleAiNodeAction(
                    'summarize',
                    t('ai.summarizePrompt', { defaultValue: '请提炼总结以下思维导图分支的核心要点：' }),
                  )
                }
                data-testid="outline-menu-ai-summarize"
              >
                {t('ai.summarize', { defaultValue: 'AI 总结' })}
              </AppMenuItem>
            </MindMapSubmenu>
          )}
          {isTaskNode ? (
            <MindMapSubmenu icon={<CheckCircle size={16} />} label={t('contextMenu.taskActions')}>
              <AppMenuItem
                icon={node.completed ? <Circle size={16} /> : <CheckCircle size={16} />}
                shortcut={shortcuts.toggleComplete}
                onClick={() => updateNode(node.id, { completed: !node.completed })}
              >
                {node.completed ? t('contextMenu.unmarkComplete') : t('contextMenu.markComplete')}
              </AppMenuItem>
              <AppMenuItem
                icon={<Circle size={16} />}
                onClick={() => updateNode(node.id, { completed: undefined })}
              >
                {t('mindmap:outline.removeTask', { defaultValue: '移除任务' })}
              </AppMenuItem>
            </MindMapSubmenu>
          ) : (
            <AppMenuItem
              icon={<CheckCircle size={16} />}
              onClick={() => updateNode(node.id, { completed: false })}
            >
              {t('mindmap:outline.convertToTask', { defaultValue: '转为任务' })}
            </AppMenuItem>
          )}
          <MindMapSubmenu icon={<ClipboardText size={16} />} label={t('contextMenu.clipboardGroup')}>
            <AppMenuItem
              icon={<Copy className="w-4 h-4" />}
              shortcut={shortcuts.copy}
              onClick={() => copyNodesWithSystemClipboard(storeApi, [node.id], t)}
            >
              {t('contextMenu.copy')}
            </AppMenuItem>
            <AppMenuItem
              icon={<Scissors className="w-4 h-4" />}
              shortcut={shortcuts.cut}
              disabled={isRoot}
              onClick={() => cutNodesWithSystemClipboard(storeApi, [node.id], t)}
            >
              {t('contextMenu.cut')}
            </AppMenuItem>
            <AppMenuItem
              icon={<ClipboardText size={16} />}
              shortcut={shortcuts.paste}
              onClick={() => void pasteNodesWithSystemClipboard(storeApi, node.id, t)}
            >
              {t('contextMenu.pasteAsChild')}
            </AppMenuItem>
          </MindMapSubmenu>
          {isRoot && collapseItem}
        </AppMenuSubLevelProvider>
        {!isRoot && (
          <>
            <AppMenuSeparator />
            {confirmingDelete ? (
              <div
                className="mm-node-delete-confirm flex items-center gap-1.5 px-2 py-1.5"
                onFocus={(event) => event.currentTarget.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    setConfirmingDelete(false);
                  }
                }}
              >
                <span
                  className="flex-1 text-xs text-[color:hsl(var(--destructive))]"
                  role="alert"
                >
                  {t('outlineV2.deleteConfirm', { defaultValue: '确认删除？' })}
                </span>
                <DsButton
                  variant="danger"
                  size="sm"
                  className="gap-1 [@media(pointer:coarse)]:!min-h-11"
                  onClick={() => {
                    setConfirmingDelete(false);
                    onOpenChange(false);
                    deleteNode(node.id);
                  }}
                >
                  <Trash size={13} />
                  {t('outlineV2.confirmDelete', { defaultValue: '删除' })}
                </DsButton>
                <DsButton
                  ref={cancelDeleteRef}
                  variant="utility"
                  size="sm"
                  className="[@media(pointer:coarse)]:!min-h-11"
                  onClick={() => setConfirmingDelete(false)}
                >
                  {t('outlineV2.cancel', { defaultValue: '取消' })}
                </DsButton>
              </div>
            ) : (
              <AppMenuItem
                icon={<Trash size={16} />}
                shortcut="Del"
                destructive
                onClick={() => {
                  suppressNextCloseRef.current = true;
                  setConfirmingDelete(true);
                }}
              >
                {t('actions.delete')}
              </AppMenuItem>
            )}
          </>
        )}
      </AppMenuContent>
    </AppMenu>
  );
};

const OutlineNodeMenuShell: React.FC<OutlineNodeMenuProps> = (props) => {
  const { t } = useTranslation('mindmap');
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const closeTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
      }
    },
    [],
  );

  const openMenu = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    setMounted(true);
    setOpen(true);
  }, []);

  const handleTriggerClick = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      openMenu();
    },
    [openMenu],
  );

  const handleTriggerKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        e.stopPropagation();
        openMenu();
      }
    },
    [openMenu],
  );

  const handleOpenChange = useCallback((next: boolean) => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    setOpen(next);
    if (next) {
      setMounted(true);
    } else {
      closeTimerRef.current = window.setTimeout(() => {
        closeTimerRef.current = null;
        setMounted(false);
      }, MENU_CLOSE_UNMOUNT_MS);
    }
  }, []);

  if (!mounted) {
    return (
      <DsButton
        variant="ghost"
        className="action-btn app-menu-trigger"
        aria-label={t('toolbar.moreActions')}
        aria-haspopup="menu"
        aria-expanded={false}
        onClick={handleTriggerClick}
        onKeyDown={handleTriggerKeyDown}
      >
        <DotsThree size={16} />
      </DsButton>
    );
  }

  return (
    <OutlineNodeMenuPanel
      {...props}
      open={open}
      onOpenChange={handleOpenChange}
    />
  );
};

export const OutlineNodeMenu = React.memo(OutlineNodeMenuShell);
OutlineNodeMenu.displayName = 'OutlineNodeMenu';
