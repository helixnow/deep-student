/**
 * 移动端笔记编辑器底部工具条（自包含，由宿主注入 commands）。
 * 固定于 visualViewport 底部，键盘弹出时贴键盘上沿。
 *
 * 信息架构（对齐常见笔记编辑器 / Bear 移动端）：
 * - 一级：「+」块插入 | 撤销重做 | B/I/S | 标题 | 列表 | 缩进
 * - 「+」展开内联块插入条：图片/有序列表/引用/链接/代码块/表格/块菜单
 *
 * 键盘遮挡高度通过 :root CSS 变量共享给编辑器（正文 padding、浮层 max-height）：
 * - --mobile-toolbar-keyboard-offset：键盘占用高度（px）
 * - --mobile-toolbar-height：工具条自身高度（px，含展开的插入条）
 */

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useIsKeyboardShown, useKeyboardInset } from '@/hooks/useKeyboardHeight';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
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
  Quotes,
  LinkSimple,
  FileCode,
  Table,
  DotsThreeOutline,
  MagnifyingGlass,
  SquaresFour,
  Cards,
  ArrowCounterClockwise,
  ArrowClockwise,
  CaretUp,
  CaretDown,
} from '@phosphor-icons/react';

import './MobileEditorToolbar.css';

/** 全部命令由宿主回调注入，不直接依赖编辑器实例 */
export type MobileEditorToolbarCommands = {
  subscribeState?: (listener: () => void) => () => void;
  canExecute?: (action: string) => boolean;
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
  insertHeading: (level: 1 | 2 | 3) => void;
  toggleBulletList: () => void;
  toggleTaskList: () => void;
  indent: () => void;
  outdent: () => void;
  /** 一步完成的图片插入（Tauri 选图 → 上传 → 插入 URL） */
  insertImage: () => void;
  openSlash: () => void;
  undo: () => void;
  redo: () => void;
  /** 内联块插入条命令（可选，未注入时按钮不渲染） */
  toggleOrderedList?: () => void;
  toggleBlockquote?: () => void;
  insertLink?: () => void;
  insertCodeBlock?: () => void;
  insertInlineMath?: () => void;
  insertMath?: () => void;
  insertTable?: () => void;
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
  h1?: boolean;
  h2?: boolean;
  h3?: boolean;
  bullet?: boolean;
  task?: boolean;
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
  className?: string;
};

type ToolbarItem = {
  id: string;
  labelKey: string;
  defaultLabel: string;
  icon: React.ReactNode;
  onAction: () => void;
};

type ToolbarGroup = {
  id: string;
  items: ToolbarItem[];
};

const ICON_SIZE = 20;
const ICON_WEIGHT = 'regular' as const;

const TOGGLEABLE_ACTIONS = new Set<string>([
  'bold',
  'italic',
  'strikethrough',
  'code',
  'h1',
  'h2',
  'h3',
  'bullet',
  'task',
]);

function computeViewportBottomOffset(): number {
  if (typeof window === 'undefined') return 0;
  const vv = window.visualViewport;
  if (!vv) return 0;
  const clientHeight = typeof document !== 'undefined' ? document.documentElement?.clientHeight ?? 0 : 0;
  const baseHeight = clientHeight > 0 ? Math.min(window.innerHeight, clientHeight) : window.innerHeight;
  // 布局视口底边到 visualViewport 底边的距离（键盘占用高度）
  return Math.max(0, Math.round(baseHeight - (vv.offsetTop + vv.height)));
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
  className,
}) => {
  const { t } = useTranslation(['notes']);
  const [bottomOffset, setBottomOffset] = useState(0);
  const keyboardInset = useKeyboardInset();
  const isKeyboardShown = useIsKeyboardShown();
  const effectiveBottomOffset = isKeyboardShown ? keyboardInset : bottomOffset;
  const [insertOpen, setInsertOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [, refreshCommands] = useState(0);
  useEffect(() => commands.subscribeState?.(() => refreshCommands(value => value + 1)), [commands.subscribeState]);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const tr = useCallback(
    (key: string, defaultValue: string): string => {
      const result = t(key, { defaultValue });
      if (typeof result === 'string') return result;
      return key.split('.').at(-1) ?? defaultValue;
    },
    [t],
  );

  useEffect(() => {
    if (!visible) setInsertOpen(false);
  }, [visible]);

  useEventRegistry(
    insertOpen
      ? [
          {
            target: 'document',
            type: 'keydown',
            listener: (rawEvent) => {
              const event = rawEvent as KeyboardEvent;
              if (event.key !== 'Escape' || event.defaultPrevented || isComposingKeyEvent(event)) return;
              event.preventDefault();
              setInsertOpen(false);
              setExpanded(false);
              const root = rootRef.current;
              if (root?.querySelector('.mobile-editor-toolbar__insert-row')?.contains(document.activeElement)) {
                root.querySelector<HTMLButtonElement>('[data-action="insert-toggle"]')?.focus();
              }
            },
          },
        ]
      : [],
    [insertOpen],
  );

  useEffect(() => {
    if (!visible) return;
    setBottomOffset(computeViewportBottomOffset());
  }, [visible]);

  useEventRegistry(
    (() => {
      if (!visible || typeof window === 'undefined' || !window.visualViewport) return [];
      const vv = window.visualViewport;
      const update = () => setBottomOffset(computeViewportBottomOffset());
      return [
        { target: vv, type: 'resize', listener: update },
        { target: vv, type: 'scroll', listener: update },
        { target: 'window', type: 'resize', listener: update },
      ];
    })(),
    [visible],
  );

  // 把键盘遮挡高度 / 工具条高度共享给编辑器（正文 padding、slash 浮层 max-height）
  useLayoutEffect(() => {
    if (!visible || typeof document === 'undefined') return;
    const rootStyle = document.documentElement.style;
    rootStyle.setProperty('--mobile-toolbar-keyboard-offset', `${effectiveBottomOffset}px`);
    const toolbar = rootRef.current;
    const updateHeight = () => rootStyle.setProperty('--mobile-toolbar-height', `${toolbar?.offsetHeight ?? 52}px`);
    updateHeight();
    // Expanded rows reflow on rotation/window resize even if keyboard offset is unchanged.
    const observer = new ResizeObserver(updateHeight);
    if (toolbar) observer.observe(toolbar);
    return () => {
      observer.disconnect();
      rootStyle.removeProperty('--mobile-toolbar-keyboard-offset');
      rootStyle.removeProperty('--mobile-toolbar-height');
    };
  }, [visible, effectiveBottomOffset, insertOpen, expanded]);

  if (!visible) return null;

  // 一级分组：插入 | 撤销重做 | B/I/S | 标题 | 列表 | 缩进
  const groups: ToolbarGroup[] = [
    {
      id: 'history',
      items: [
        {
          id: 'undo',
          labelKey: 'notes:mobileToolbar.undo',
          defaultLabel: '撤销',
          icon: <ArrowCounterClockwise size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
          onAction: commands.undo,
        },
        {
          id: 'redo',
          labelKey: 'notes:mobileToolbar.redo',
          defaultLabel: '重做',
          icon: <ArrowClockwise size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
          onAction: commands.redo,
        },
      ],
    },
    {
      id: 'inline',
      items: [
        {
          id: 'bold',
          labelKey: 'notes:mobileToolbar.bold',
          defaultLabel: '粗体',
          icon: <TextB size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
          onAction: commands.toggleBold,
        },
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
          ? [{
              id: 'code',
              labelKey: 'notes:mobileToolbar.inlineCode',
              defaultLabel: 'Inline code',
              icon: <Code size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
              onAction: commands.toggleInlineCode,
            }]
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
    {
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
      ],
    },
    // 工具入口：块操作（触屏替代 hover 块句柄）/ 查找 / 生成卡片，均按宿主是否接线渲染
    ...(commands.openFind || commands.openBlockActions || commands.generateCards
      ? [{
          id: 'tools',
          items: [
            ...(commands.openBlockActions
              ? [{
                  id: 'blockActions',
                  labelKey: 'notes:mobileToolbar.blockActions',
                  defaultLabel: '块操作',
                  icon: <SquaresFour size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
                  onAction: () => commands.openBlockActions?.(),
                }]
              : []),
            ...(commands.openFind
              ? [{
                  id: 'find',
                  labelKey: 'notes:mobileToolbar.find',
                  defaultLabel: '查找',
                  icon: <MagnifyingGlass size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
                  onAction: () => commands.openFind?.(),
                }]
              : []),
            ...(commands.generateCards
              ? [{
                  id: 'generateCards',
                  labelKey: 'notes:mobileToolbar.generateCards',
                  defaultLabel: '生成卡片',
                  icon: <Cards size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
                  onAction: () => commands.generateCards?.(),
                }]
              : []),
          ],
        }]
      : []),
  ];

  // 内联块插入条；更多菜单只展示 UI，不向正文插入触发字符。
  const insertItems: ToolbarItem[] = [
    ...([
      ['columns', 'insertColumns', '插入双列'], ['cornell', 'insertCornell', '插入康奈尔布局'],
      ['convertColumns', 'convertColumns', '转为双列'], ['convertCornell', 'convertCornell', '转为康奈尔布局'],
      ['convertCornellTemplate', 'convertCornellTemplate', '转换康奈尔模板'],
      ['unwrapColumns', 'unwrapColumns', '展开为普通块'],
    ] as const).flatMap(([id, command, defaultLabel]) => commands[command] ? [{
      id, labelKey: `notes:mobileToolbar.${id}`, defaultLabel,
      icon: <SquaresFour size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
      onAction: commands[command]!,
    }] : []),
    {
      id: 'image',
      labelKey: 'notes:mobileToolbar.image',
      defaultLabel: '图片',
      icon: <Image size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
      onAction: commands.insertImage,
    },
    ...(commands.toggleOrderedList
      ? [{
          id: 'ordered',
          labelKey: 'notes:mobileToolbar.orderedList',
          defaultLabel: '有序列表',
          icon: <ListNumbers size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
          onAction: commands.toggleOrderedList,
        }]
      : []),
    ...(commands.toggleBlockquote
      ? [{
          id: 'quote',
          labelKey: 'notes:mobileToolbar.quote',
          defaultLabel: '引用',
          icon: <Quotes size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
          onAction: commands.toggleBlockquote,
        }]
      : []),
    ...(commands.insertLink
      ? [{
          id: 'link',
          labelKey: 'notes:mobileToolbar.link',
          defaultLabel: '链接',
          icon: <LinkSimple size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
          onAction: commands.insertLink,
        }]
      : []),
    ...(commands.insertCodeBlock
      ? [{
          id: 'codeblock',
          labelKey: 'notes:mobileToolbar.codeBlock',
          defaultLabel: '代码块',
          icon: <FileCode size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
          onAction: commands.insertCodeBlock,
        }]
      : []),
    ...(commands.insertInlineMath
      ? [{
          id: 'inline-math',
          labelKey: 'notes:mobileToolbar.inlineMath',
          defaultLabel: '行内公式',
          icon: <FunctionIcon size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
          onAction: commands.insertInlineMath,
        }]
      : []),
    ...(commands.insertMath
      ? [{
          id: 'math',
          labelKey: 'notes:mobileToolbar.math',
          defaultLabel: '公式块',
          icon: <MathOperations size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
          onAction: commands.insertMath,
        }]
      : []),
    ...(commands.insertTable
      ? [{
          id: 'table',
          labelKey: 'notes:mobileToolbar.table',
          defaultLabel: '表格',
          icon: <Table size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
          onAction: commands.insertTable,
        }]
      : []),
    {
      id: 'slash',
      labelKey: 'notes:mobileToolbar.slash',
      defaultLabel: '块菜单',
      icon: <DotsThreeOutline size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />,
      onAction: commands.openSlash,
    },
  ];

  const toolbarLabel = tr('notes:mobileToolbar.label', '移动端编辑工具条');
  const insertLabel = tr('notes:mobileToolbar.insert', '插入');

  const renderButton = (item: ToolbarItem, extraProps?: React.ButtonHTMLAttributes<HTMLButtonElement>) => {
    const label = tr(item.labelKey, item.defaultLabel);
    const isToggleable = TOGGLEABLE_ACTIONS.has(item.id);
    const isActive = Boolean(
      isToggleable &&
        activeStates?.[item.id as keyof MobileEditorToolbarActiveStates],
    );
    return (
      <button
        key={item.id}
        type="button"
        className="mobile-editor-toolbar__btn"
        aria-label={label}
        aria-pressed={isToggleable ? isActive : undefined}
        data-action={item.id}
        data-active={isActive ? 'true' : undefined}
        disabled={commands.canExecute ? !commands.canExecute(item.id) : undefined}
        // 避免点按钮抢走编辑器焦点（P0-1：触屏走 pointer/touch，不触发 mousedown）
        onMouseDown={preventFocusSteal}
        onPointerDown={preventFocusSteal}
        onClick={item.onAction}
        {...extraProps}
      >
        {item.icon}
        {expanded && <span>{label}</span>}
      </button>
    );
  };

  // Portal 到 body：宿主位于 MobileSlidingLayout 带 transform 的滑动轨道内，
  // transform 会让 position:fixed 相对轨道而非视口定位，导致工具条随手势滑动错位。
  // 与 suggestOverlay.ts 的 body 挂载范式一致；不改 MobileSlidingLayout 的 transform 机制。
  if (typeof document === 'undefined') return null;

  // 键盘弹出期间忽略滚动收起（输入中需要常驻的格式化入口；Android adjustResize 下 effectiveBottomOffset=0 仍不收起）
  const isKeyboardOpen = isKeyboardShown || effectiveBottomOffset > 0;
  const isCollapsed = collapsed && effectiveBottomOffset === 0 && !isKeyboardShown;

  return createPortal(
    <div
      ref={rootRef}
      className={['mobile-editor-toolbar', className].filter(Boolean).join(' ')}
      role="toolbar"
      aria-label={toolbarLabel}
      data-testid="mobile-editor-toolbar"
      data-collapsed={isCollapsed ? 'true' : undefined}
      data-keyboard-open={isKeyboardOpen ? 'true' : undefined}
      aria-hidden={isCollapsed || undefined}
      {...(isCollapsed ? ({ inert: '' } as unknown as React.HTMLAttributes<HTMLDivElement>) : {})}
      data-expanded={expanded ? 'true' : undefined}
      data-inserting={insertOpen ? 'true' : undefined}
      style={
        {
          '--mobile-toolbar-keyboard-offset': `${effectiveBottomOffset}px`,
        } as React.CSSProperties
      }
    >
      {insertOpen && (
        <div
          className="mobile-editor-toolbar__insert-row scrollbar-none"
          role="group"
          aria-label={insertLabel}
          data-testid="mobile-editor-toolbar-insert-row"
        >
          {insertItems.map((item) => renderButton(item, {
            onClick: () => {
              item.onAction();
              setInsertOpen(false);
              setExpanded(false);
            },
          }))}
        </div>
      )}
      {/* 「+」固定左端、中间工具条独立横滚、「展开全部工具」固定右端并排不重叠 */}
      <div className="mobile-editor-toolbar__main-row">
        <button
          type="button"
          className="mobile-editor-toolbar__btn shrink-0"
          aria-label={insertLabel}
          aria-expanded={insertOpen}
          data-action="insert-toggle"
          data-active={insertOpen ? 'true' : undefined}
          onMouseDown={preventFocusSteal}
          onPointerDown={preventFocusSteal}
          onClick={() => {
            const next = !insertOpen;
            setInsertOpen(next);
            setExpanded(next);
          }}
        >
          <Plus size={ICON_SIZE} weight={ICON_WEIGHT} aria-hidden />
        </button>
        <div className="mobile-editor-toolbar__scroller scrollbar-none min-w-0 flex-1 overflow-x-auto" data-testid="mobile-editor-toolbar-scroller">
          {groups.map((group) => (
            <React.Fragment key={group.id}>
              <span
                className="mobile-editor-toolbar__sep"
                role="separator"
                aria-hidden="true"
                data-testid="mobile-editor-toolbar-sep"
              />
              {group.items.map((item) => renderButton(item))}
            </React.Fragment>
          ))}
        </div>
        <button type="button" className="mobile-editor-toolbar__btn mobile-editor-toolbar__expand shrink-0"
          aria-label={expanded ? tr('notes:mobileToolbar.collapse', '收起工具栏') : tr('notes:mobileToolbar.expand', '展开全部工具')}
          aria-expanded={expanded}
          onMouseDown={preventFocusSteal}
          onPointerDown={preventFocusSteal}
          onClick={() => { setExpanded((value) => !value); setInsertOpen(false); }}>
          {expanded ? <CaretDown size={ICON_SIZE} aria-hidden /> : <CaretUp size={ICON_SIZE} aria-hidden />}
        </button>
      </div>
    </div>,
    document.body,
  );
};

export default MobileEditorToolbar;

/** 供测试 / 接线代理复用的 bottom offset 计算 */
export { computeViewportBottomOffset };
