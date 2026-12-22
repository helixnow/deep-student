/**
 * 移动端笔记编辑器底部工具条（自包含，由宿主注入 commands）。
 * 固定于 visualViewport 底部，键盘弹出时贴键盘上沿。
 *
 * 插入、撤销、重做和加粗固定，选区/列表/表格只改变中间的快捷操作。
 * 格式与插入面板提供完整命令，表格删除仅在明确打开行列操作后提供。
 *
 * 键盘遮挡高度通过 :root CSS 变量共享给编辑器（正文 padding、浮层 max-height）：
 * - --mobile-toolbar-keyboard-offset：键盘占用高度（px）
 * - --mobile-toolbar-height：工具条自身高度（px，含展开的插入条）
 */

import type { touchBlockState, TouchBlockAction } from '@/components/crepe/plugins/blockSelection';
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import {
  BACK_PRIORITY,
  hasOpenRadixOverlayBesides,
  registerVisibilityGuardedBackHandler,
} from '@/app/navigation/androidBackCoordinator';
import { DsButton } from '@/components/ui/DsButton';
import { useIsKeyboardShown, useKeyboardInset } from '@/hooks/useKeyboardHeight';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { cn } from '@/utils/cn';
import {
  Plus,
  TextIndent,
  TextOutdent,
  TextB,
  TextItalic,
  TextStrikethrough,
  Code,
  Function as FunctionIcon,
  MathOperations,
  TextHOne,
  TextHTwo,
  TextHThree,
  List,
  ListNumbers,
  CheckSquare,
  Image,
  Camera,
  Quotes,
  LinkSimple,
  BracketsSquare,
  BracketsCurly,
  Highlighter,
  EyeSlash,
  ChatTeardropText,
  TreeStructure,
  FileCode,
  Table,
  RowsPlusBottom,
  ColumnsPlusRight,
  DotsThreeOutline,
  MagnifyingGlass,
  SquaresFour,
  Cards,
  ArrowCounterClockwise,
  ArrowClockwise,
  ArrowUp,
  ArrowDown,
  CaretUp,
  CaretDown,
  Keyboard,
  Columns,
  SidebarSimple,
  SplitHorizontal,
  Layout,
  Notebook,
  Rows,
} from '@phosphor-icons/react';

import './MobileEditorToolbar.css';

export type MobileEditorToolbarSelectionActions = {
  onHighlight?: () => void;
  onCloze?: () => void;
  onCreateQa?: () => void;
  onRecall?: () => void;
  onAskAi?: () => void;
  onQuoteToChat?: () => void;
  onExcerptToMindmap?: () => void;
};

export type TableUndo = { isCurrent: () => boolean; undo: () => void };

/** 全部命令由宿主回调注入，不直接依赖编辑器实例 */
export type MobileEditorToolbarCommands = {
  subscribeState?: (listener: () => void) => () => void;
  canExecute?: (action: string) => boolean;
  hasSelection?: () => boolean;
  isInTable?: () => boolean;
  isActionActive?: (action: string) => boolean;
  selectionActions?: MobileEditorToolbarSelectionActions;
  insertColumns?: () => void;
  insertCornell?: () => void;
  convertColumns?: () => void;
  convertCornell?: () => void;
  convertCornellTemplate?: () => void;
  unwrapColumns?: () => void;
  toggleBold: () => void;
  toggleItalic: () => void;
  /** 可选：宿主未接线时按钮仍展示，点击为 no-op */
  toggleStrikethrough?: () => void;
  /** 可选：行内代码切换 */
  toggleInlineCode?: () => void;
  /** 可选：荧光笔高亮兜底命令 */
  toggleHighlight?: () => void;
  /** 可选：挖空制卡兜底命令 */
  toggleCloze?: () => void;
  /** 可选：一键插入 `[[]]` 双链并触发补全 */
  insertWikilink?: () => void;
  insertHeading: (level: 1 | 2 | 3) => void;
  toggleBulletList: () => void;
  toggleTaskList: () => void;
  indent: () => void;
  outdent: () => void;
  /** 可选：上移当前块 */
  blockSelection?: () => ReturnType<typeof touchBlockState>;
  selectBlocks?: (action: TouchBlockAction) => void;
  moveBlockUp?: () => void;
  /** 可选：下移当前块 */
  moveBlockDown?: () => void;
  /** 一步完成的图片插入（Tauri 选图 → 上传 → 插入 URL） */
  insertImage: () => void;
  /** 可选：直调后置相机拍照插图 */
  insertCameraImage?: () => void;
  openSlash: () => void;
  undo: () => void;
  redo: () => void;
  /** 可选：收起软键盘 */
  dismissKeyboard?: () => void;
  /** 内联块插入条命令（可选，未注入时按钮不渲染） */
  toggleOrderedList?: () => void;
  toggleBlockquote?: () => void;
  insertLink?: () => void;
  insertCodeBlock?: () => void;
  insertInlineMath?: () => void;
  insertMath?: () => void;
  insertTable?: () => void;
  /** 可选：表格内上下文快捷操作 */
  addTableRow?: () => void;
  addTableColumn?: () => void;
  deleteTableRow?: () => TableUndo | void;
  deleteTableColumn?: () => TableUndo | void;
  /**
   * 可选：打开编辑器内查找替换面板。宿主（NotesCrepeEditor）用
   * setIsFindReplaceOpen(true) 等现有开面板机制接线；未注入时按钮不渲染。
   */
  openFind?: () => void;
  /**
   * 可选：打开当前选区所属块的块操作菜单（Turn into / 复制 / 删除等）。
   * 触屏无 hover 块句柄，此入口为块操作的移动端替代；未注入时按钮不渲染。
   */
  openBlockActions?: () => void;
  /**
   * 可选：把当前笔记正文送进共享制卡入口（generateCardsFromText）。
   * 未注入时按钮不渲染，保持旧宿主的工具条形态不变。
   */
  generateCards?: () => void;
};

/** 可选激活态；宿主可按选区 marks/节点透传，未传则不亮 */
export type MobileEditorToolbarActiveStates = {
  bold?: boolean;
  italic?: boolean;
  strikethrough?: boolean;
  code?: boolean;
  highlight?: boolean;
  cloze?: boolean;
  h1?: boolean;
  h2?: boolean;
  h3?: boolean;
  bullet?: boolean;
  task?: boolean;
  ordered?: boolean;
  quote?: boolean;
  codeBlock?: boolean;
  link?: boolean;
};

export type MobileEditorToolbarProps = {
  commands: MobileEditorToolbarCommands;
  /** 受控可见性；false 时不渲染 */
  visible: boolean;
  /**
   * 滚动收起态：下滑阅读时滑出屏幕（保留 DOM，避免反复挂载）。
   * 键盘弹出（visualViewport 遮挡 > 0）期间忽略，保证输入时工具条常驻。
   */
  collapsed?: boolean;
  /** 可选：行内/块格式激活态，透传为 data-active */
  activeStates?: MobileEditorToolbarActiveStates;
  /** 可选：当前是否存在非空文本选区（未传时回退 commands.hasSelection?.()） */
  hasSelection?: boolean;
  /** 可选：选区 5 大核心学习动作回调（高亮/挖空未传时自动回退 commands 兜底） */
  selectionActions?: MobileEditorToolbarSelectionActions;
  /** 可选：当前光标是否位于表格单元格内（未传时回退 commands.isInTable?.()） */
  inTable?: boolean;
  className?: string;
};

type ToolbarItem = {
  id: string;
  labelKey: string;
  defaultLabel: string;
  icon: React.ReactNode;
  onAction: () => void | TableUndo;
  isSelectionAction?: boolean;
};

type ToolbarGroup = {
  id: string;
  items: ToolbarItem[];
};

const ICON_SIZE = 20;
const ICON_WEIGHT = 'regular' as const;

/**
 * 独立于 useIsKeyboardShown 的最小视口高度收缩阈值（px）：
 * 过滤 iOS 橡皮筋回弹（vv.height 不变、仅 offsetTop 正负摆动）与浏览器地址栏微幅伸缩，
 * 同时兼容外接键盘候选栏或窄高度键盘（>= 80px）。
 */
const STANDALONE_VV_SHRINK_THRESHOLD = 80;

const TOGGLEABLE_ACTIONS = new Set<string>([
  'bold',
  'italic',
  'strikethrough',
  'code',
  'highlight',
  'cloze',
  'h1',
  'h2',
  'h3',
  'bullet',
  'task',
  'insert-task',
  'ordered',
  'quote',
  'codeblock',
]);

function readViewportShrink(): number {
  if (typeof window === 'undefined' || !window.visualViewport) return 0;
  const vv = window.visualViewport;
  const clientHeight = typeof document !== 'undefined' ? document.documentElement?.clientHeight ?? 0 : 0;
  const baseHeight = clientHeight > 0 ? Math.min(window.innerHeight, clientHeight) : window.innerHeight;
  return Math.max(0, Math.round(baseHeight - vv.height));
}

function computeViewportBottomOffset(): number {
  if (typeof window === 'undefined') return 0;
  const vv = window.visualViewport;
  if (!vv) return 0;
  const clientHeight = typeof document !== 'undefined' ? document.documentElement?.clientHeight ?? 0 : 0;
  const baseHeight = clientHeight > 0 ? Math.min(window.innerHeight, clientHeight) : window.innerHeight;
  // 钳制负向 offsetTop（iOS 顶部橡皮筋越界回弹），防止非键盘态下伪造正数抬升偏移
  const clampedOffsetTop = Math.max(0, vv.offsetTop);
  return Math.max(0, Math.round(baseHeight - (clampedOffsetTop + vv.height)));
}

/** 阻止按压把焦点从编辑器抢走：iOS/Android 走 touch/pointer，桌面走 mouse */
const preventFocusSteal = (event: { preventDefault: () => void }) => {
  event.preventDefault();
};

export const MobileEditorToolbar: React.FC<MobileEditorToolbarProps> = ({
  commands,
  visible,
  collapsed = false,
  activeStates,
  hasSelection: hasSelectionProp,
  selectionActions: selectionActionsProp,
  inTable: inTableProp,
  className,
}) => {
  const { t } = useTranslation(['notes']);
  const [bottomOffset, setBottomOffset] = useState(0);
  const keyboardInset = useKeyboardInset();
  const isKeyboardShown = useIsKeyboardShown();
  const effectiveBottomOffset = isKeyboardShown ? keyboardInset : bottomOffset;
  const [panel, setPanel] = useState<'insert' | 'format' | 'table' | null>(null);
  const blocks = visible && commands.selectBlocks ? commands.blockSelection?.() : null;
  const selecting = !!blocks?.count;
  const insertOpen = panel === 'insert';
  const expanded = panel !== null;
  const [deletion, setDeletion] = useState<{ action: TableUndo; row: boolean } | null>(null);
  const [, refreshCommands] = useState(0);
  const subscribeState = commands.subscribeState;
  useEffect(
    () => subscribeState?.(() => refreshCommands((value) => value + 1)),
    [subscribeState],
  );
  const rootRef = useRef<HTMLDivElement | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);

  const tr = useCallback(
    (key: string, defaultValue: string): string => {
      const result = t(key, { defaultValue });
      if (typeof result === 'string') return result;
      return key.split('.').at(-1) ?? defaultValue;
    },
    [t],
  );

  useEffect(() => {
    if (!visible) {
      setPanel(null);
      setDeletion(null);
    }
  }, [visible]);

  useEffect(() => {
    if (!deletion) return;
    const timeout = window.setTimeout(() => setDeletion(null), 4500);
    return () => window.clearTimeout(timeout);
  }, [deletion]);

  const closePanel = useCallback(() => {
    if (hasOpenRadixOverlayBesides(null)) return false;
    if (selecting) {
      commands.selectBlocks?.('finish');
      return true;
    }
    const root = rootRef.current;
    const layouts = root?.querySelector<HTMLDetailsElement>('.mobile-editor-toolbar__layouts[open]');
    if (layouts) {
      if (layouts.contains(document.activeElement)) {
        layouts.querySelector('summary')?.focus({ preventScroll: true });
      }
      layouts.open = false;
      return true;
    }
    if (root?.querySelector('.mobile-editor-toolbar__insert-row')?.contains(document.activeElement)) {
      root.querySelector<HTMLButtonElement>(panel === 'table' ? '[data-action="table-actions"]' : '[data-action="insert-toggle"]')?.focus({ preventScroll: true });
    } else if (root?.querySelector('.mobile-editor-toolbar__scroller')?.contains(document.activeElement)) {
      root.querySelector<HTMLButtonElement>('.mobile-editor-toolbar__expand')?.focus({ preventScroll: true });
    }
    setPanel(null);
    return true;
  }, [panel, selecting, commands]);

  useLayoutEffect(() => {
    if (visible && selecting && expanded) setPanel(null);
    if (visible && (expanded || selecting)) return registerVisibilityGuardedBackHandler(rootRef, closePanel, BACK_PRIORITY.overlay);
  }, [visible, expanded, selecting, closePanel]);

  useEventRegistry(
    visible && expanded
      ? [
          {
            target: 'document',
            type: 'keydown',
            listener: (rawEvent) => {
              const event = rawEvent as KeyboardEvent;
              if (event.key !== 'Escape' || event.defaultPrevented || isComposingKeyEvent(event)) return;
              if (closePanel()) event.preventDefault();
            },
          },
        ]
      : [],
    [visible, expanded, closePanel],
  );

  const readStabilizedBottomOffset = useCallback((): number => {
    const shrink = readViewportShrink();
    if (shrink < STANDALONE_VV_SHRINK_THRESHOLD) return 0;
    return computeViewportBottomOffset();
  }, []);

  useEffect(() => {
    if (!visible) return;
    setBottomOffset(readStabilizedBottomOffset());
  }, [visible, readStabilizedBottomOffset]);

  useEventRegistry(
    (() => {
      if (!visible || typeof window === 'undefined' || !window.visualViewport) return [];
      const vv = window.visualViewport;
      const handleResize = () => {
        const next = readStabilizedBottomOffset();
        setBottomOffset((prev) => (prev === next ? prev : next));
      };
      const handleScroll = () => {
        // 非键盘态（视口未显著收缩）彻底忽略 vv.scroll，消除 iOS 橡皮筋回弹抖动
        if (!isKeyboardShown && readViewportShrink() < STANDALONE_VV_SHRINK_THRESHOLD) {
          setBottomOffset((prev) => (prev === 0 ? 0 : 0));
          return;
        }
        const next = readStabilizedBottomOffset();
        setBottomOffset((prev) => (prev === next ? prev : next));
      };
      return [
        { target: vv, type: 'resize', listener: handleResize },
        { target: vv, type: 'scroll', listener: handleScroll },
        { target: 'window', type: 'resize', listener: handleResize },
      ];
    })(),
    [visible, isKeyboardShown, readStabilizedBottomOffset],
  );

  // 把键盘遮挡高度 / 工具条高度共享给编辑器（正文 padding、slash 浮层 max-height）
  useLayoutEffect(() => {
    if (!visible || typeof document === 'undefined') return;
    const rootStyle = document.documentElement.style;
    rootStyle.setProperty('--mobile-toolbar-keyboard-offset', `${effectiveBottomOffset}px`);
    const toolbar = rootRef.current;
    const updateHeight = () =>
      rootStyle.setProperty('--mobile-toolbar-height', `${toolbar?.offsetHeight ?? 52}px`);
    updateHeight();
    // Expanded rows reflow on rotation/window resize even if keyboard offset is unchanged.
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(updateHeight);
    if (toolbar) observer?.observe(toolbar);
    return () => {
      observer?.disconnect();
      rootStyle.removeProperty('--mobile-toolbar-keyboard-offset');
      rootStyle.removeProperty('--mobile-toolbar-height');
    };
  }, [visible, effectiveBottomOffset, panel, deletion]);

  const resolvedSelectionActions = selectionActionsProp ?? commands.selectionActions;
  const effectiveHasSelection = visible && (hasSelectionProp ?? commands.hasSelection?.() ?? false);
  const effectiveInTable = visible && (inTableProp ?? commands.isInTable?.() ?? false);
  const inList = activeStates?.bullet || activeStates?.task || activeStates?.ordered;
  const context = effectiveHasSelection ? 'selection' : effectiveInTable ? 'table' : inList ? 'list' : 'text';

  useLayoutEffect(() => {
    if (panel === 'table' && !effectiveInTable) setPanel(null);
  }, [panel, effectiveInTable]);

  // 横滚过的旧工具条不能遮住新上下文的首组操作；同一列表中连续编辑则保持原位置。
  useLayoutEffect(() => {
    if (!visible || !scrollerRef.current) return;
    scrollerRef.current.scrollLeft = 0;
    scrollerRef.current.scrollTop = 0;
  }, [visible, context, panel]);

  if (!visible) return null;

  const highlightHandler = resolvedSelectionActions?.onHighlight ?? commands.toggleHighlight;
  const clozeHandler = resolvedSelectionActions?.onCloze ?? commands.toggleCloze;
  const selectionItems: ToolbarItem[] = effectiveHasSelection
    ? [
        ...(highlightHandler
          ? [
              {
                id: 'highlight',
                labelKey: 'notes:selection.highlight',
                defaultLabel: '荧光笔高亮',
                icon: <Highlighter size={18} weight={ICON_WEIGHT} aria-hidden />,
                onAction: highlightHandler,
                isSelectionAction: true,
              },
            ]
          : []),
        ...(clozeHandler
          ? [
              {
                id: 'cloze',
                labelKey: 'notes:selection.cloze',
                defaultLabel: '挖空制卡',
                icon: <BracketsCurly size={18} weight={ICON_WEIGHT} aria-hidden />,
                onAction: clozeHandler,
                isSelectionAction: true,
              },
            ]
          : []),
        ...(resolvedSelectionActions?.onCreateQa
          ? [{
              id: 'create-qa',
              labelKey: 'notes:inlineCards.createQa',
              defaultLabel: '问答制卡',
              icon: <Cards size={18} weight={ICON_WEIGHT} aria-hidden />,
              onAction: resolvedSelectionActions.onCreateQa,
              isSelectionAction: true,
            }]
          : []),
        ...(resolvedSelectionActions?.onRecall && (commands.isActionActive?.('highlight') || commands.isActionActive?.('cloze'))
          ? [{
              id: 'recall',
              labelKey: 'notes:selection.recall',
              defaultLabel: '遮住自测',
              icon: <EyeSlash size={18} aria-hidden />,
              onAction: resolvedSelectionActions.onRecall,
              isSelectionAction: true,
            }]
          : []),
        ...(resolvedSelectionActions?.onAskAi
          ? [
              {
                id: 'ask-ai',
                labelKey: 'notes:selection.askAi',
                defaultLabel: '问 AI',
                icon: <ChatTeardropText size={18} weight={ICON_WEIGHT} aria-hidden />,
                onAction: resolvedSelectionActions.onAskAi,
                isSelectionAction: true,
              },
            ]
          : []),
        ...(resolvedSelectionActions?.onQuoteToChat
          ? [
              {
                id: 'quote-to-chat',
                labelKey: 'notes:selection.quoteToChat',
                defaultLabel: '引用到聊天',
                icon: <Quotes size={18} weight={ICON_WEIGHT} aria-hidden />,
                onAction: resolvedSelectionActions.onQuoteToChat,
                isSelectionAction: true,
              },
            ]
          : []),
        ...(resolvedSelectionActions?.onExcerptToMindmap
          ? [
              {
                id: 'excerpt-to-mindmap',
                labelKey: 'notes:selection.excerptToMindmap',
                defaultLabel: '摘录到导图',
                icon: <TreeStructure size={18} weight={ICON_WEIGHT} aria-hidden />,
                onAction: resolvedSelectionActions.onExcerptToMindmap,
                isSelectionAction: true,
              },
            ]
          : []),
      ]
    : [];

  const tableContextItems: ToolbarItem[] = effectiveInTable
    ? [
        ...(commands.addTableRow
          ? [
              {
                id: 'table-add-row',
                labelKey: 'notes:mobileToolbar.tableAddRow',
                defaultLabel: '添加行',
                icon: <RowsPlusBottom size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
                onAction: commands.addTableRow,
              },
            ]
          : []),
        ...(commands.addTableColumn
          ? [
              {
                id: 'table-add-col',
                labelKey: 'notes:mobileToolbar.tableAddColumn',
                defaultLabel: '添加列',
                icon: <ColumnsPlusRight size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
                onAction: commands.addTableColumn,
              },
            ]
          : []),
        ...(commands.deleteTableRow
          ? [
              {
                id: 'table-del-row',
                labelKey: 'notes:mobileToolbar.tableDeleteRow',
                defaultLabel: '删除行',
                icon: <Rows size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
                onAction: commands.deleteTableRow,
              },
            ]
          : []),
        ...(commands.deleteTableColumn
          ? [
              {
                id: 'table-del-col',
                labelKey: 'notes:mobileToolbar.tableDeleteColumn',
                defaultLabel: '删除列',
                icon: <Columns size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
                onAction: commands.deleteTableColumn,
              },
            ]
          : []),
      ]
    : [];

  const indentGroup: ToolbarGroup = {
    id: 'indent',
    items: [
      {
        id: 'outdent',
        labelKey: 'notes:mobileToolbar.outdent',
        defaultLabel: '减少缩进',
        icon: <TextOutdent size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
        onAction: commands.outdent,
      },
      {
        id: 'indent',
        labelKey: 'notes:mobileToolbar.indent',
        defaultLabel: '增加缩进',
        icon: <TextIndent size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
        onAction: commands.indent,
      },
      ...(commands.moveBlockUp ? [{
        id: 'move-block-up',
        labelKey: 'notes:mobileToolbar.moveBlockUp',
        defaultLabel: '上移块',
        icon: <ArrowUp size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
        onAction: commands.moveBlockUp,
      }] : []),
      ...(commands.moveBlockDown ? [{
        id: 'move-block-down',
        labelKey: 'notes:mobileToolbar.moveBlockDown',
        defaultLabel: '下移块',
        icon: <ArrowDown size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
        onAction: commands.moveBlockDown,
      }] : []),
    ],
  };
  const pinned: ToolbarItem[] = [
    { id: 'undo', labelKey: 'notes:mobileToolbar.undo', defaultLabel: '撤销',
      icon: <ArrowCounterClockwise size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />, onAction: commands.undo },
    { id: 'redo', labelKey: 'notes:mobileToolbar.redo', defaultLabel: '重做',
      icon: <ArrowClockwise size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />, onAction: commands.redo },
    { id: 'bold', labelKey: 'notes:mobileToolbar.bold', defaultLabel: '粗体',
      icon: <TextB size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />, onAction: commands.toggleBold },
  ];
  const tableLabel = tr('notes:mobileToolbar.tableActions', '行列操作');
  const groups: ToolbarGroup[] = [
    ...(blocks?.count === 0 && !effectiveInTable && commands.selectBlocks ? [{
      id: 'blocks', items: [{
        id: 'select-blocks', labelKey: 'notes:mobileToolbar.selectBlocks', defaultLabel: '选择块',
        icon: <SquaresFour size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
        onAction: () => { setPanel(null); commands.selectBlocks?.('start'); },
      }],
    }] : []),
    ...(selectionItems.length ? [{ id: 'selection', items: selectionItems }] : []),
    ...(tableContextItems.length ? [{ id: 'table-context', items: [{
      id: 'table-actions', labelKey: 'notes:mobileToolbar.tableActions', defaultLabel: '行列操作',
      icon: <Table size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
      onAction: () => setPanel(panel === 'table' ? null : 'table'),
    }] }] : []),
    ...(inList ? [indentGroup] : []),
    {
      id: 'inline',
      items: [
        {
          id: 'italic',
          labelKey: 'notes:mobileToolbar.italic',
          defaultLabel: '斜体',
          icon: <TextItalic size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
          onAction: commands.toggleItalic,
        },
        {
          id: 'strikethrough',
          labelKey: 'notes:mobileToolbar.strikethrough',
          defaultLabel: '删除线',
          icon: <TextStrikethrough size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
          onAction: () => commands.toggleStrikethrough?.(),
        },
        ...(commands.toggleInlineCode
          ? [
              {
                id: 'code',
                labelKey: 'notes:mobileToolbar.inlineCode',
                defaultLabel: '行内代码',
                icon: <Code size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
                onAction: commands.toggleInlineCode,
              },
            ]
          : []),
        ...(commands.insertWikilink
          ? [
              {
                id: 'wikilink',
                labelKey: 'notes:mobileToolbar.wikilink',
                defaultLabel: '双链',
                icon: <BracketsSquare size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
                onAction: commands.insertWikilink,
              },
            ]
          : []),
      ],
    },
    {
      id: 'blocks',
      items: [
        {
          id: 'h1',
          labelKey: 'notes:mobileToolbar.heading1',
          defaultLabel: '一级标题',
          icon: <TextHOne size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
          onAction: () => commands.insertHeading(1),
        },
        {
          id: 'h2',
          labelKey: 'notes:mobileToolbar.heading2',
          defaultLabel: '二级标题',
          icon: <TextHTwo size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
          onAction: () => commands.insertHeading(2),
        },
        {
          id: 'h3',
          labelKey: 'notes:mobileToolbar.heading3',
          defaultLabel: '三级标题',
          icon: <TextHThree size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
          onAction: () => commands.insertHeading(3),
        },
        {
          id: 'bullet',
          labelKey: 'notes:mobileToolbar.bulletList',
          defaultLabel: '无序列表',
          icon: <List size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
          onAction: commands.toggleBulletList,
        },
        {
          id: 'task',
          labelKey: 'notes:mobileToolbar.taskList',
          defaultLabel: '任务列表',
          icon: <CheckSquare size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
          onAction: commands.toggleTaskList,
        },
      ],
    },
    ...(!inList ? [indentGroup] : []),
    ...(commands.openFind || commands.openBlockActions || commands.generateCards
      ? [
          {
            id: 'tools',
            items: [
              ...(commands.openBlockActions
                ? [
                    {
                      id: 'blockActions',
                      labelKey: 'notes:mobileToolbar.blockActions',
                      defaultLabel: '块操作',
                      icon: <SquaresFour size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
                      onAction: () => commands.openBlockActions?.(),
                    },
                  ]
                : []),
              ...(commands.openFind
                ? [
                    {
                      id: 'find',
                      labelKey: 'notes:mobileToolbar.find',
                      defaultLabel: '查找',
                      icon: <MagnifyingGlass size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
                      onAction: () => commands.openFind?.(),
                    },
                  ]
                : []),
              ...(commands.generateCards
                ? [
                    {
                      id: 'generateCards',
                      labelKey: 'notes:mobileToolbar.generateCards',
                      defaultLabel: '生成卡片',
                      icon: <Cards size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
                      onAction: () => commands.generateCards?.(),
                    },
                  ]
                : []),
            ],
          },
        ]
      : []),
  ];

  // Only mount a short contextual rail during typing: command availability may
  // resolve ProseMirror block selections on every dispatch.
  const compactGroup = panel === 'table' ? 'table-context'
    : selectionItems.length ? 'selection'
      : tableContextItems.length ? 'table-context'
        : inList ? 'indent' : 'inline';
  const displayed = panel === 'format' ? groups : groups.filter(group => group.id === compactGroup);

  // 高频优先插入条：插图 → 拍照 → 待办 → 表格 → 行内公式 → 公式块 → 引用 → 代码块 → 有序列表 → 链接 → 块菜单 → 6 项分栏/康奈尔布局（末尾独立图标）
  const layoutInsertSpecs: Array<{
    id: string;
    command: keyof Pick<
      MobileEditorToolbarCommands,
      | 'insertColumns'
      | 'insertCornell'
      | 'convertColumns'
      | 'convertCornell'
      | 'convertCornellTemplate'
      | 'unwrapColumns'
    >;
    defaultLabel: string;
    icon: React.ReactNode;
  }> = [
    {
      id: 'columns',
      command: 'insertColumns',
      defaultLabel: '插入双列',
      icon: <Columns size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
    },
    {
      id: 'cornell',
      command: 'insertCornell',
      defaultLabel: '插入康奈尔布局',
      icon: <SidebarSimple size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
    },
    {
      id: 'convertColumns',
      command: 'convertColumns',
      defaultLabel: '转为双列',
      icon: <SplitHorizontal size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
    },
    {
      id: 'convertCornell',
      command: 'convertCornell',
      defaultLabel: '转为康奈尔布局',
      icon: <Layout size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
    },
    {
      id: 'convertCornellTemplate',
      command: 'convertCornellTemplate',
      defaultLabel: '转换康奈尔模板',
      icon: <Notebook size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
    },
    {
      id: 'unwrapColumns',
      command: 'unwrapColumns',
      defaultLabel: '展开为普通块',
      icon: <Rows size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
    },
  ];

  const insertItems: ToolbarItem[] = [
    {
      id: 'image',
      labelKey: 'notes:mobileToolbar.image',
      defaultLabel: '图片',
      icon: <Image size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
      onAction: commands.insertImage,
    },
    ...(commands.insertCameraImage
      ? [
          {
            id: 'camera',
            labelKey: 'notes:mobileToolbar.camera',
            defaultLabel: '拍照',
            icon: <Camera size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
            onAction: commands.insertCameraImage,
          },
        ]
      : []),
    {
      id: 'insert-task',
      labelKey: 'notes:mobileToolbar.taskList',
      defaultLabel: '待办',
      icon: <CheckSquare size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
      onAction: commands.toggleTaskList,
    },
    ...(commands.insertTable
      ? [
          {
            id: 'table',
            labelKey: 'notes:mobileToolbar.table',
            defaultLabel: '表格',
            icon: <Table size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
            onAction: commands.insertTable,
          },
        ]
      : []),
    ...(commands.insertInlineMath
      ? [
          {
            id: 'inline-math',
            labelKey: 'notes:mobileToolbar.inlineMath',
            defaultLabel: '行内公式',
            icon: <FunctionIcon size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
            onAction: commands.insertInlineMath,
          },
        ]
      : []),
    ...(commands.insertMath
      ? [
          {
            id: 'math',
            labelKey: 'notes:mobileToolbar.math',
            defaultLabel: '公式块',
            icon: <MathOperations size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
            onAction: commands.insertMath,
          },
        ]
      : []),
    ...(commands.toggleBlockquote
      ? [
          {
            id: 'quote',
            labelKey: 'notes:mobileToolbar.quote',
            defaultLabel: '引用',
            icon: <Quotes size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
            onAction: commands.toggleBlockquote,
          },
        ]
      : []),
    ...(commands.insertCodeBlock
      ? [
          {
            id: 'codeblock',
            labelKey: 'notes:mobileToolbar.codeBlock',
            defaultLabel: '代码块',
            icon: <FileCode size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
            onAction: commands.insertCodeBlock,
          },
        ]
      : []),
    ...(commands.toggleOrderedList
      ? [
          {
            id: 'ordered',
            labelKey: 'notes:mobileToolbar.orderedList',
            defaultLabel: '有序列表',
            icon: <ListNumbers size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
            onAction: commands.toggleOrderedList,
          },
        ]
      : []),
    ...(commands.insertLink
      ? [
          {
            id: 'link',
            labelKey: 'notes:mobileToolbar.link',
            defaultLabel: '链接',
            icon: <LinkSimple size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
            onAction: commands.insertLink,
          },
        ]
      : []),
    {
      id: 'slash',
      labelKey: 'notes:mobileToolbar.slash',
      defaultLabel: '块菜单',
      icon: <DotsThreeOutline size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
      onAction: commands.openSlash,
    },
  ];
  const layoutItems: ToolbarItem[] = layoutInsertSpecs.flatMap(({ id, command, defaultLabel, icon }) =>
      commands[command]
        ? [
            {
              id,
              labelKey: `notes:mobileToolbar.${id}`,
              defaultLabel,
              icon,
              onAction: commands[command]!,
            },
          ]
        : [],
    );

  const toolbarLabel = tr('notes:mobileToolbar.label', '移动端编辑工具条');
  const insertLabel = tr('notes:mobileToolbar.insert', '插入');

  const renderButton = (
    item: ToolbarItem,
    extraProps?: React.ButtonHTMLAttributes<HTMLButtonElement>,
  ) => {
    const label = tr(item.labelKey, item.defaultLabel);
    const isToggleable = TOGGLEABLE_ACTIONS.has(item.id);
    const stateKey = item.id === 'insert-task' ? 'task' : item.id === 'codeblock' ? 'codeBlock' : item.id;
    const activeFromProps = activeStates?.[stateKey as keyof MobileEditorToolbarActiveStates];
    const isActive = Boolean(
      isToggleable && (activeFromProps ?? commands.isActionActive?.(item.id)),
    );
    const destructive = item.id === 'table-del-row' || item.id === 'table-del-col';
    const isPinned = pinned.includes(item);
    const tableToggle = item.id === 'table-actions';
    const showLabel = !isPinned && (expanded || Boolean(item.isSelectionAction) || destructive || tableToggle);
    return (
      <DsButton
        key={item.id}
        variant="ghost"
        className="mobile-editor-toolbar__btn"
        aria-label={label}
        aria-pressed={isToggleable ? isActive : undefined}
        aria-expanded={tableToggle ? panel === 'table' : undefined}
        data-action={item.id}
        data-destructive={destructive || undefined}
        data-active={isActive ? 'true' : undefined}
        data-selection-action={item.isSelectionAction ? 'true' : undefined}
        disabled={(item.id === 'strikethrough' && !commands.toggleStrikethrough)
          || (!tableToggle && commands.canExecute && !commands.canExecute(item.id))}
        // 避免点按钮抢走编辑器焦点（触屏走 pointer/touch，不触发 mousedown）
        onMouseDown={preventFocusSteal}
        onPointerDown={preventFocusSteal}
        onClick={item.onAction}
        {...extraProps}
      >
        {item.icon}
        {showLabel && <span>{label}</span>}
      </DsButton>
    );
  };

  const renderInsertButton = (item: ToolbarItem) => renderButton(item, {
    onClick: () => {
      item.onAction();
      setPanel(null);
    },
  });

  if (typeof document === 'undefined') return null;

  const isKeyboardOpen = isKeyboardShown || effectiveBottomOffset > 0;
  const showDeletion = deletion?.action.isCurrent() && !expanded;
  const isCollapsed = !selecting && collapsed && !isKeyboardOpen && !expanded && !effectiveHasSelection && !showDeletion;
  const showDismissKeyboard = Boolean(commands.dismissKeyboard) || isKeyboardOpen;

  const handleDismissKeyboard = () => {
    setPanel(null);
    if (commands.dismissKeyboard) {
      commands.dismissKeyboard();
      return;
    }
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body) {
      active.blur();
    }
  };

  return createPortal(
    <div
      ref={rootRef}
      className={cn('mobile-editor-toolbar', className)}
      role="toolbar"
      aria-label={toolbarLabel}
      data-testid="mobile-editor-toolbar"
      data-context={selecting ? 'blocks' : context}
      data-collapsed={isCollapsed ? 'true' : undefined}
      data-keyboard-open={isKeyboardOpen ? 'true' : undefined}
      aria-hidden={isCollapsed || undefined}
      {...(isCollapsed ? ({ inert: '' } as unknown as React.HTMLAttributes<HTMLDivElement>) : {})}
      data-expanded={expanded ? 'true' : undefined}
      data-panel={panel ?? undefined}
      data-inserting={insertOpen ? 'true' : undefined}
      data-has-selection={effectiveHasSelection ? 'true' : undefined}
      style={
        {
          '--mobile-toolbar-keyboard-offset': `${effectiveBottomOffset}px`,
        } as React.CSSProperties
      }
    >
      {selecting && blocks ? (
        <div className="mobile-editor-toolbar__blocks">
          {([
            ['previous', tr('notes:mobileToolbar.selectPrevious', '向上选'), <CaretUp key="previous" size={18} />],
            ['next', tr('notes:mobileToolbar.selectNext', '向下选'), <CaretDown key="next" size={18} />],
            ['up', tr('notes:mobileToolbar.moveBlockUp', '上移块'), <ArrowUp key="up" size={18} />],
            ['down', tr('notes:mobileToolbar.moveBlockDown', '下移块'), <ArrowDown key="down" size={18} />],
          ] as const).map(([action, label, icon]) => (
            <DsButton key={action} variant="ghost" className="mobile-editor-toolbar__btn"
              data-action={'block-' + action} aria-label={label} disabled={!blocks[action]}
              onPointerDown={preventFocusSteal} onMouseDown={preventFocusSteal}
              onClick={() => commands.selectBlocks?.(action)}>
              {icon}<span>{label}</span>
            </DsButton>
          ))}
          <DsButton variant="ghost" className="mobile-editor-toolbar__btn" data-action="block-finish"
            onPointerDown={preventFocusSteal} onMouseDown={preventFocusSteal} onClick={closePanel}>
            <span aria-live="polite">{t('notes:mobileToolbar.selectedCount', { count: blocks.count, defaultValue: '{{count}} 块' })}</span>
            <span>{tr('notes:mobileToolbar.finishSelection', '完成')}</span>
          </DsButton>
        </div>
      ) : <>
      {showDeletion && deletion && (
        <div className="mobile-editor-toolbar__notice" role="status">
          {deletion.row ? tr('notes:mobileToolbar.tableRowDeleted', '已删除行') : tr('notes:mobileToolbar.tableColumnDeleted', '已删除列')}
          <DsButton variant="ghost" data-action="undo-table-delete" onPointerDown={preventFocusSteal}
            onMouseDown={preventFocusSteal} onClick={() => { deletion.action.undo(); setDeletion(null); }}>
            {tr('notes:mobileToolbar.undo', '撤销')}
          </DsButton>
        </div>
      )}
      {panel === 'table' && (
        <div className="mobile-editor-toolbar__insert-row scrollbar-none" role="group" aria-label={tableLabel}>
          {tableContextItems.map(item => renderButton(item, {
            onClick: () => {
              const action = item.onAction();
              if (action) setDeletion({ action, row: item.id === 'table-del-row' });
              setPanel(null);
            },
          }))}
        </div>
      )}
      {insertOpen && (
        <div
          className="mobile-editor-toolbar__insert-row scrollbar-none"
          role="group"
          aria-label={insertLabel}
          data-testid="mobile-editor-toolbar-insert-row"
        >
          {insertItems.map(renderInsertButton)}
          {layoutItems.length > 0 && (
            <details className="mobile-editor-toolbar__layouts">
              <summary onMouseDown={preventFocusSteal}>
                {tr('notes:mobileToolbar.layouts', '分栏与模板')}
              </summary>
              {layoutItems.map(renderInsertButton)}
            </details>
          )}
        </div>
      )}
      <div className="mobile-editor-toolbar__main-row">
        <DsButton
          variant="ghost"
          className="mobile-editor-toolbar__btn shrink-0"
          aria-label={insertLabel}
          aria-expanded={insertOpen}
          data-action="insert-toggle"
          data-active={insertOpen ? 'true' : undefined}
          onMouseDown={preventFocusSteal}
          onPointerDown={preventFocusSteal}
          onClick={() => setPanel(insertOpen ? null : 'insert')}
        >
          <Plus size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />
          <span>{insertLabel}</span>
        </DsButton>
        <div className="mobile-editor-toolbar__pinned">
          {pinned.map(item => renderButton(item))}
        </div>
        <div
          ref={scrollerRef}
          className="mobile-editor-toolbar__scroller scrollbar-none min-w-0 flex-1 overflow-x-auto"
          data-testid="mobile-editor-toolbar-scroller"
        >
          {displayed.map((group) => (
            <React.Fragment key={group.id}>
              {group.items.map((item) => renderButton(item))}
            </React.Fragment>
          ))}
        </div>
        <div className="mobile-editor-toolbar__right-controls">
          <DsButton
            variant="ghost"
            className="mobile-editor-toolbar__btn mobile-editor-toolbar__expand shrink-0"
            aria-label={
              expanded
                ? tr('notes:mobileToolbar.collapse', '收起工具栏')
                : tr('notes:mobileToolbar.expand', '展开全部工具')
            }
            aria-expanded={expanded}
            onMouseDown={preventFocusSteal}
            onPointerDown={preventFocusSteal}
            onClick={() => setPanel(expanded ? null : 'format')}
          >
            {expanded ? <CaretDown size={ICON_SIZE} aria-hidden /> : <CaretUp size={ICON_SIZE} aria-hidden />}
            <span>{expanded ? tr('notes:mobileToolbar.fold', '收起') : tr('notes:mobileToolbar.format', '格式')}</span>
          </DsButton>
          {showDismissKeyboard && (
            <DsButton
              variant="ghost"
              className="mobile-editor-toolbar__btn mobile-editor-toolbar__dismiss shrink-0"
              aria-label={tr('notes:mobileToolbar.dismissKeyboard', '收起键盘')}
              data-action="dismiss-keyboard"
              onMouseDown={preventFocusSteal}
              onPointerDown={preventFocusSteal}
              onClick={handleDismissKeyboard}
            >
              <Keyboard size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />
            </DsButton>
          )}
        </div>
      </div>
      </>}
    </div>,
    document.body,
  );
};

export default MobileEditorToolbar;

/** 供测试 / 接线代理复用的 bottom offset 计算 */
export { computeViewportBottomOffset };
