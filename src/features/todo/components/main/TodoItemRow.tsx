/**
 * TodoItemRow — 待办列表行（React.memo 优化）
 *
 * - 双击标题区行内编辑（Enter 确认 / Esc 取消 / blur 确认 / IME 安全）
 * - 勾选完成：勾选圈填充 + 行淡出动画（约 220ms，尊重 prefers-reduced-motion）
 * - 逾期高亮在展示层考虑 dueTime（今天到期且时间已过也标红）
 * - 键盘导航焦点态（data-focused）
 * - 触屏（coarse 指针）滑动手势：左滑（内容左移）露出绿色完成块，松手过阈值
 *   直接完成；右滑露出「改期 / 删除」动作块（删除需第二次点击色块确认）。
 *   与页级三屏手势隔离：行根节点带 data-no-screen-swipe（MobileSlidingLayout
 *   的豁免选择器），且水平位移 >10px 并大于垂直位移才接管（轴锁定），
 *   屏幕边缘起手保留给页级手势。
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useReminderBlock } from '../../reminderAvailability';
import { useTranslation } from 'react-i18next';
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Bell,
  BellSlash,
  Brain,
  Calendar,
  CalendarPlus,
  CaretRight,
  Check,
  CheckCircle,
  DotsSixVertical,
  DotsThree,
  Flag,
  Minus,
  Paperclip,
  PencilSimple,
  Play,
  Repeat,
  Trash,
  Warning,
} from '@phosphor-icons/react';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { cn } from '@/lib/utils';
import { DsButton } from '@/components/ui/DsButton';
import { Input } from '@/components/ui/shad/Input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/shad/Popover';
import { useTodoRowMenu } from '../useTodoRowMenu';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { haptics } from '@/hooks/mobile';
import { useTodoFocus } from './useTodoFocus';
import { registerBackHandler, BACK_PRIORITY } from '@/app/navigation/androidBackCoordinator';
import { useTodoStore } from '../../stores/useTodoStore';
import type { TodoItem, TodoPriority } from '../../types';
import {
  PRIORITY_CONFIG,
  addDays,
  formatLocalDate,
  localToday,
  mondayWeekStart,
  parseAttachments,
  parseRepeatRule,
  parseTags,
  repeatRuleLabel,
} from '../../types';
import { formatDueDateLabel, isDisplayOverdue } from './dueDateLabel';
import { openLinkedResource } from './detail/linkedResources';
import { RescheduleMenu } from './RescheduleMenu';
import { RowPriorityMenu } from './RowPriorityMenu';
import { useRowActionMenu } from './useRowActionMenu';
import '../../styles/todo-motion.css';

// Share the panel's midnight/wake subscription across memoized and virtualized rows.
export const TodoDayContext = React.createContext<string | null>(null);

export const PriorityIcon: React.FC<{ priority: TodoPriority; className?: string }> = ({
  priority,
  className,
}) => {
  const config = PRIORITY_CONFIG[priority];
  const icons: Record<string, React.ElementType> = {
    Minus,
    ArrowDown,
    ArrowRight,
    ArrowUp,
    AlertTriangle: Warning,
  };
  const Icon = icons[config.icon] || Minus;
  return <Icon size={16} className={cn(config.color, className)} />;
};

// 勾选圈按优先级着色（一眼识别轻重；none 保持中性并在 hover 时转主色）
const PRIORITY_CHECKBOX_CLASS: Record<TodoPriority, string> = {
  none: 'border-[color:var(--border-default)]',
  low: 'border-[color:hsl(var(--info))]/75',
  medium: 'border-[color:hsl(var(--warning))]/80',
  high: 'border-[color:hsl(var(--brand-warm,var(--warning)))]',
  urgent: 'border-[color:hsl(var(--destructive))]',
};

const PRIORITY_CHECK_ICON_CLASS: Record<TodoPriority, string> = {
  none: 'text-[color:hsl(var(--primary))]',
  low: 'text-[color:hsl(var(--info))]',
  medium: 'text-[color:hsl(var(--warning))]',
  high: 'text-[color:hsl(var(--brand-warm,var(--warning)))]',
  urgent: 'text-[color:hsl(var(--destructive))]',
};

/** 完成动画时长（勾选圈填充 + 行淡出），与设计规范 150-250ms 区间一致 */
const COMPLETE_ANIMATION_MS = 220;

// ===== 触屏滑动手势参数 =====
/** 右滑动作块总宽（改期 + 删除 各 72px） */
const SWIPE_ACTION_WIDTH = 144;
/** 左滑完成触发阈值（露出量超过该值松手即完成） */
const SWIPE_COMPLETE_THRESHOLD = 88;
/** 左滑最大露出量（超出后阻尼缓行） */
const SWIPE_MAX_REVEAL = 132;
/** 轴锁定阈值：位移超过该值且大于另一轴位移才接管 */
const SWIPE_AXIS_LOCK_PX = 10;
/** 屏幕边缘保留宽度：边缘起手让给页级布局手势（侧栏滑出/返回） */
const SCREEN_EDGE_RESERVED_PX = 24;

// ===== 滑动手势首次使用提示（残留#4：触屏行操作全靠滑动但无视觉暗示）=====
// 首个可滑动的任务行在首次进入时播放一次「滑动预览」：内容左移露出绿色
// 完成色块再回弹（.todo-swipe-hint-content，token 见 --m-swipe-hint-*）。
// localStorage 记一次性标记；模块级 claim 保证同屏多行只有第一行播放。
const SWIPE_HINT_STORAGE_KEY = 'todo.swipeHintShown';
/** 进入页面到开始播放提示的延迟（先让列表入场动画走完） */
const SWIPE_HINT_DELAY_MS = 900;
let swipeHintClaimed = false;

function claimSwipeHint(): boolean {
  if (swipeHintClaimed) return false;
  swipeHintClaimed = true;
  try {
    if (localStorage.getItem(SWIPE_HINT_STORAGE_KEY) === '1') return false;
    localStorage.setItem(SWIPE_HINT_STORAGE_KEY, '1');
  } catch {
    // 存储不可用时仍播放（最坏情况：下次会话再播一次）
  }
  return true;
}

// ============================================================================
// InlineRescheduleBar — 行下方内联改期展开条（触屏滑动「改期」动作使用）
// 今天/明天/下周一/移除日期 + 日期输入；outside pointerdown / Esc /
// Android 返回键关闭。非弹层、非屏幕坐标菜单。
// ============================================================================

const InlineRescheduleBar: React.FC<{
  item: TodoItem;
  today: string;
  onClose: (restoreFocus?: boolean) => void;
}> = ({ item, today, onClose }) => {
  const { t } = useTranslation(['todo', 'common']);
  const [dateDraft, setDateDraft] = useState(item.dueDate || '');
  const canApply = Boolean(dateDraft && dateDraft !== item.dueDate);
  const updateItem = useTodoStore((s) => s.updateItem);
  const barRef = useRef<HTMLDivElement>(null);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEventRegistry(
    [
      {
        target: 'document',
        type: 'pointerdown',
        listener: (e) => {
          if (barRef.current && !barRef.current.contains(e.target as Node)) {
            onCloseRef.current();
          }
        },
      },
    ],
    [],
  );

  useEffect(() => {
    barRef.current?.querySelector('button')?.focus();
  }, []);

  // Android 返回键：展开条打开时先收起，不触发页面级返回
  useEffect(() => {
    return registerBackHandler(() => {
      // 保活守卫：todo 视图在被隐藏的保活层里仍保持挂载（visibility:hidden），
      // 展开条也随之滞留——此时不消费返回键（对照 TagsEditor / TodoItemDetail 的同款守卫）
      const el = barRef.current;
      if (!el || !el.isConnected || el.getClientRects().length === 0) return false;
      if (window.getComputedStyle(el).visibility === 'hidden') return false;
      onCloseRef.current(true);
      return true;
    }, BACK_PRIORITY.overlay);
  }, []);

  const options = useMemo(() => {
    const now = new Date(`${today}T12:00:00`);
    const tomorrow = formatLocalDate(addDays(now, 1));
    const nextMonday = formatLocalDate(addDays(mondayWeekStart(now), 7));
    const opts: Array<{ key: string; label: string; date: string; hint?: string }> = [];
    if (item.dueDate !== today) {
      opts.push({ key: 'today', label: t('todo:reschedule.today'), date: today });
    }
    if (item.dueDate !== tomorrow) {
      opts.push({ key: 'tomorrow', label: t('todo:reschedule.tomorrow'), date: tomorrow });
    }
    if (item.dueDate !== nextMonday && nextMonday !== tomorrow) {
      opts.push({
        key: 'nextMonday',
        label: t('todo:reschedule.nextMonday'),
        date: nextMonday,
        hint: nextMonday.slice(5),
      });
    }
    if (item.dueDate && !parseRepeatRule(item.repeatJson)) {
      opts.push({ key: 'clear', label: t('todo:reschedule.clear'), date: '' });
    }
    return opts;
  }, [item.dueDate, item.repeatJson, today, t]);

  const handlePick = useCallback(
    (date: string) => {
      onCloseRef.current(true);
      void updateItem({ id: item.id, dueDate: date });
    },
    [item.id, updateItem],
  );

  return (
    <div
      ref={barRef}
      role="group"
      aria-label={t('todo:reschedule.title')}
      className="ui-rise-in flex flex-wrap items-center gap-1.5 px-4 pb-2.5 pt-0.5 sm:px-6"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || isComposingKeyEvent(event)) return;
        event.preventDefault();
        event.stopPropagation();
        onClose(true);
      }}
      onBlur={(event) => {
        if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) onClose();
      }}
    >
      {options.map((opt) => (
        <DsButton
          key={opt.key}
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => handlePick(opt.date)}
          className={cn(
            '!h-auto inline-flex items-center gap-1 rounded-[var(--radius-shell-control)] border !px-2.5 !py-1 text-xs font-normal transition-colors duration-150',
            '[@media(pointer:coarse)]:!min-h-[var(--touch-target-size)] [@media(pointer:coarse)]:!px-3',
            'border-[color:var(--border-default)]/60 hover:bg-[color:var(--interactive-hover)]',
            opt.key === 'clear' ? 'text-muted-foreground' : 'text-foreground',
          )}
        >
          <span>{opt.label}</span>
          {opt.hint && (
            <span className="text-2xs tabular-nums text-muted-foreground">{opt.hint}</span>
          )}
        </DsButton>
      ))}
      <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-shell-control)] border border-[color:var(--border-default)]/60 px-2 py-1 [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]">
        <Calendar size={13} className="text-muted-foreground" />
        <Input
          type="date"
          value={dateDraft}
          onChange={(event) => setDateDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || isComposingKeyEvent(event)) return;
            event.preventDefault();
            event.stopPropagation();
            if (canApply) handlePick(dateDraft);
          }}
          aria-label={t('todo:fields.dueDate')}
          className="h-auto min-h-0 w-auto cursor-pointer border-0 bg-transparent p-0 text-lg md:text-xs focus-visible:ring-0 [@media(pointer:coarse)]:!min-h-[var(--touch-target-size)] [@media(pointer:coarse)]:text-lg"
        />
      </label>
      <DsButton
        type="button"
        variant="ghost"
        size="sm"
        disabled={!canApply}
        onClick={() => handlePick(dateDraft)}
        className="[@media(pointer:coarse)]:!min-h-[var(--touch-target-size)]"
      >
        {t('common:actions.confirm')}
      </DsButton>
    </div>
  );
};

// ============================================================================
// RowTitleEditor — 行内标题编辑（InlineEditText 的 Enter/Esc/blur/IME 模式）
// ============================================================================

const RowTitleEditor: React.FC<{
  value: string;
  onConfirm: (next: string) => void;
  onCancel: () => void;
}> = ({ value, onConfirm, onCancel }) => {
  const inputRef = useRef<HTMLInputElement>(null);
  const [editValue, setEditValue] = useState(value);
  const isComposingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);
  const hasHandledRef = useRef(false);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const handleConfirm = useCallback(() => {
    if (hasHandledRef.current) return;
    hasHandledRef.current = true;
    const trimmed = editValue.trim();
    if (trimmed && trimmed !== value) {
      onConfirm(trimmed);
    } else {
      onCancel();
    }
  }, [editValue, value, onConfirm, onCancel]);

  const handleCancel = useCallback(() => {
    if (hasHandledRef.current) return;
    hasHandledRef.current = true;
    onCancel();
  }, [onCancel]);

  return (
    <Input
      ref={inputRef}
      value={editValue}
      maxLength={255}
      onChange={(e) => setEditValue(e.target.value)}
      onCompositionStart={() => {
        isComposingRef.current = true;
      }}
      onCompositionEnd={() => {
        isComposingRef.current = false;
        lastCompositionEndAtRef.current = Date.now();
      }}
      onKeyDown={(e) => {
        if (isComposingRef.current || isComposingKeyEvent(e)) return;
        if (
          (e.key === 'Enter' || e.key === 'Escape')
          && Date.now() - lastCompositionEndAtRef.current < 80
        ) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          handleConfirm();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          handleCancel();
        }
      }}
      onBlur={() => {
        requestAnimationFrame(() => handleConfirm());
      }}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      className="h-6 min-h-0 w-full rounded border border-[color:hsl(var(--primary))]/50 bg-background px-1 py-0 text-lg md:text-sm font-medium focus-visible:ring-1 focus-visible:ring-[color:hsl(var(--primary))]/50 selection:bg-[color:hsl(var(--primary))]/30 [@media(pointer:coarse)]:h-[var(--touch-target-size)] [@media(pointer:coarse)]:min-h-[var(--touch-target-size)] [@media(pointer:coarse)]:text-lg"
    />
  );
};

// ============================================================================
// TodoItemRow
// ============================================================================

export interface TodoItemRowProps {
  item: TodoItem;
  onToggle: (id: string) => void;
  onSelect: (id: string) => void;
  onDelete: (id: string) => void;
  /** 行内改名（双击标题触发） */
  onRename?: (id: string, title: string) => void;
  isSelected: boolean;
  /** 键盘导航焦点（j/k / ↑↓） */
  isFocused?: boolean;
  /** 批量多选：本行是否被勾入选择集 */
  isChecked?: boolean;
  /** 批量多选：Cmd/Ctrl/Shift + 点击时回调（shift = 范围选择） */
  onCheckToggle?: (id: string, opts: { shift: boolean }) => void;
  /** 批量多选模式（触屏工具栏「选择」开关）：行首显复选框、点行即勾选、滑动手势暂停 */
  checkMode?: boolean;
  /** 子任务缩进层级（0 = 顶层） */
  depth?: number;
  /** 子任务完成进度（仅父任务显示） */
  subtaskProgress?: { done: number; total: number };
  /** 拖拽手柄（仅手动排序/四象限视图传入） */
  dragHandle?: React.ReactNode;
  /** 行尾附加操作（如四象限移动端「移动到象限」快捷菜单） */
  trailingSlot?: React.ReactNode;
}

const TOUCH_PRIORITY_ORDER: TodoPriority[] = ['urgent', 'high', 'medium', 'low', 'none'];

const TouchRowMoreMenu: React.FC<{
  item: TodoItem;
  isCompleted: boolean;
  triggerRef: React.RefObject<HTMLElement>;
  compact?: boolean;
  className?: string;
  linksCount?: number;
  onOpenLinks?: () => void;
  onOpenDetail?: () => void;
  onStartRename?: () => void;
  onReschedule: () => void;
  onDelete: (id: string) => void;
  /** 宽行已有附件入口，桌面宽行另有详情入口，按需去重。 */
  getContainerWidth?: () => number;
}> = ({
  item,
  isCompleted,
  triggerRef,
  compact = false,
  className,
  linksCount = 0,
  onOpenLinks,
  onOpenDetail,
  onStartRename,
  onReschedule,
  onDelete,
  getContainerWidth,
}) => {
  const { t } = useTranslation(['todo', 'common']);
  const updateItem = useTodoStore((s) => s.updateItem);
  const { open, setOpen, setMenu, close, onKeyDown, onBlur } = useRowActionMenu(triggerRef);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [isUnder440, setIsUnder440] = useState(true);

  const handleOpenChange = useCallback((next: boolean) => {
    if (next) {
      const width = getContainerWidth?.() ?? 0;
      setIsUnder440(width === 0 || width < 440);
    }
    setOpen(next);
    setConfirmDelete(false);
  }, [getContainerWidth, setOpen]);

  const handlePickPriority = useCallback(
    (priority: TodoPriority) => {
      close();
      setConfirmDelete(false);
      if (priority !== item.priority) {
        void updateItem({ id: item.id, priority });
      }
    },
    [close, item.id, item.priority, updateItem],
  );

  return (
    <span
      className={cn('flex-shrink-0', className)}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      <Popover open={open} onOpenChange={handleOpenChange}>
        <PopoverTrigger asChild ref={triggerRef} aria-haspopup="menu">
          <DsButton
            variant="utility"
            size="icon"
            iconOnly
            data-testid={`todo-row-more-${item.id}`}
            title={t('todo:actions.more')}
            aria-label={t('todo:actions.more')}
            className={cn(
              'flex-shrink-0 opacity-70 transition-opacity duration-100 aria-expanded:opacity-100',
              compact
                ? '!h-7 !w-7 !p-0 group-hover:opacity-100 group-focus-within:opacity-100'
                : '!p-0 !h-11 !w-11 !min-h-11 !min-w-11',
            )}
          >
            <DotsThree size={compact ? 16 : 18} weight="bold" />
          </DsButton>
        </PopoverTrigger>
        <PopoverContent
          ref={setMenu}
          onKeyDown={onKeyDown}
          onBlur={onBlur}
          align="end"
          className="max-h-[calc(100dvh-2rem)] w-52 overflow-y-auto overscroll-contain rounded-[var(--radius-shell-control)] p-1.5"
          role="menu"
          aria-label={t('todo:actions.more')}
        >
          {isUnder440 && onOpenLinks && linksCount > 0 && (
            <DsButton
              type="button"
              variant="ghost"
              size="sm"
              role="menuitem"
              data-testid={`todo-row-more-links-${item.id}`}
              onClick={() => {
                setOpen(false);
                setConfirmDelete(false);
                onOpenLinks();
              }}
              className="min-h-9 w-full justify-start gap-2 rounded-[8px] px-2.5 py-2 text-left text-xs font-normal text-foreground"
            >
              <Paperclip size={15} className="text-muted-foreground" aria-hidden="true" />
              <span>{t('todo:links.openFromRow', { count: linksCount })}</span>
            </DsButton>
          )}
          {(!compact || isUnder440) && onOpenDetail && (
            <DsButton
              type="button"
              variant="ghost"
              size="sm"
              role="menuitem"
              data-testid={`todo-row-more-detail-${item.id}`}
              onClick={() => {
                setOpen(false);
                setConfirmDelete(false);
                onOpenDetail();
              }}
              className="min-h-9 w-full justify-start gap-2 rounded-[8px] px-2.5 py-2 text-left text-xs font-normal text-foreground"
            >
              <CaretRight size={15} className="text-muted-foreground" aria-hidden="true" />
              <span>{t('todo:actions.openDetail')}</span>
            </DsButton>
          )}
          {!isCompleted && (
            <>
              <div className="px-2 py-1 text-2xs font-medium text-muted-foreground">
                <span className="inline-flex items-center gap-1">
                  <Flag size={11} aria-hidden="true" />
                  {t('todo:actions.setPriority', { defaultValue: '设置优先级' })}
                </span>
              </div>
              <div className="grid grid-cols-5 gap-1 px-1 pb-1.5">
                {TOUCH_PRIORITY_ORDER.map((p) => (
                  <DsButton
                    key={p}
                    type="button"
                    variant="ghost"
                    size="icon"
                    iconOnly
                    role="menuitemradio"
                    aria-checked={item.priority === p}
                    aria-label={t(PRIORITY_CONFIG[p].labelKey)}
                    title={t(PRIORITY_CONFIG[p].labelKey)}
                    onClick={() => handlePickPriority(p)}
                    className={cn(
                      'h-10 rounded-[8px] border',
                      item.priority === p
                        ? 'border-[color:hsl(var(--primary))]/50 bg-[color:hsl(var(--primary))]/10'
                        : 'border-transparent',
                    )}
                  >
                    <PriorityIcon priority={p} className="h-4 w-4" />
                  </DsButton>
                ))}
              </div>
              {onStartRename && (
                <DsButton
                  type="button"
                  variant="ghost"
                  size="sm"
                  role="menuitem"
                  data-testid={`todo-row-more-rename-${item.id}`}
                  onClick={() => {
                    setOpen(false);
                    setConfirmDelete(false);
                    onStartRename();
                  }}
                  className="min-h-11 w-full justify-start gap-2 rounded-[8px] px-2.5 py-2 text-left text-xs font-normal text-foreground"
                >
                  <PencilSimple size={15} className="text-muted-foreground" />
                  <span>{t('todo:actions.renameTitle')}</span>
                </DsButton>
              )}
              <DsButton
                type="button"
                variant="ghost"
                size="sm"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  setConfirmDelete(false);
                  onReschedule();
                }}
                className="min-h-11 w-full justify-start gap-2 rounded-[8px] px-2.5 py-2 text-left text-xs font-normal text-foreground"
              >
                <CalendarPlus size={15} className="text-muted-foreground" />
                <span>{t('todo:reschedule.title', { defaultValue: '改期' })}</span>
              </DsButton>
              <div className="my-1 h-px bg-border/40" role="separator" />
            </>
          )}
          <DsButton
            type="button"
            variant="ghost"
            size="sm"
            role="menuitem"
            data-testid={`todo-row-more-delete-${item.id}`}
            onClick={() => {
              if (!confirmDelete) {
                setConfirmDelete(true);
                return;
              }
              setOpen(false);
              setConfirmDelete(false);
              onDelete(item.id);
            }}
            className={cn(
              'min-h-11 w-full justify-start gap-2 rounded-[8px] px-2.5 py-2 text-left text-xs font-medium',
              confirmDelete
                ? 'bg-[color:hsl(var(--destructive))] text-[color:hsl(var(--destructive-foreground))] hover:bg-[color:hsl(var(--destructive))] hover:text-[color:hsl(var(--destructive-foreground))]'
                : 'text-[color:hsl(var(--destructive))] hover:bg-[color:var(--button-danger-surface)] hover:text-[color:hsl(var(--destructive))]',
            )}
          >
            <Trash size={15} weight={confirmDelete ? 'fill' : 'regular'} />
            <span>
              {confirmDelete
                ? t('todo:swipe.confirmDelete', { defaultValue: '确认删除' })
                : t('todo:actions.deleteItem', { defaultValue: '删除任务' })}
            </span>
          </DsButton>
        </PopoverContent>
      </Popover>
    </span>
  );
};

const TodoItemRowInner: React.FC<TodoItemRowProps> = ({
  item,
  onToggle,
  onSelect,
  onDelete,
  onRename,
  isSelected,
  isFocused = false,
  isChecked = false,
  onCheckToggle,
  checkMode = false,
  depth = 0,
  subtaskProgress,
  dragHandle,
  trailingSlot,
}) => {
  const reminderBlocked = useReminderBlock() && item.status === 'pending';
  const { t, i18n } = useTranslation(['todo', 'common']);
  const overdue = isDisplayOverdue(item);
  const today = React.useContext(TodoDayContext) ?? localToday();
  const dueToday = item.status === 'pending' && item.dueDate === today;
  const tags = parseTags(item.tagsJson);
  const links = useMemo(() => parseAttachments(item.attachmentsJson), [item.attachmentsJson]);
  const isCompleted = item.status === 'completed';
  const repeatRule = parseRepeatRule(item.repeatJson);
  // 番茄钟正在专注这一项：行尾按钮常显并换成强调色，否则看不出哪条待办在计时
  const { focusStatus, taskDialog, nextFocusDuration, focusButtonEvents } = useTodoFocus(item, 'row');
  const isFocusing = focusStatus !== null;
  const focusAction = focusStatus === 'paused'
    ? t('todo:pomodoro.controls.resume')
    : isFocusing ? t('todo:actions.focusing') : t('todo:actions.startFocusSession');

  const [isEditing, setIsEditing] = useState(false);
  const [completing, setCompleting] = useState(false);
  const completeTimerRef = useRef<number | null>(null);
  // 最新状态/回调镜像：完成动画的延迟提交与卸载兜底读取，避免闭包读到过期值
  const isCompletedRef = useRef(isCompleted);
  isCompletedRef.current = isCompleted;
  const onToggleRef = useRef(onToggle);
  onToggleRef.current = onToggle;

  // ===== 滑动手势状态 =====
  const [dragX, setDragX] = useState(0);
  const dragXRef = useRef(0);
  const [dragging, setDragging] = useState(false);
  /** 右滑动作块是否处于展开吸附态 */
  const [actionsOpen, setActionsOpen] = useState(false);
  /** 滑出的删除块二次确认态 */
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  /** 行下方内联改期展开条 */
  const [rescheduleOpen, setRescheduleOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const suppressClickRef = useRef(false);
  const gestureRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    baseX: number;
    locked: boolean | 'rejected';
  }>({ pointerId: -1, startX: 0, startY: 0, baseX: 0, locked: false });

  const { touch: isTouchPrimary, trigger, bind } = useTodoRowMenu(
    isEditing || checkMode || completing || actionsOpen || dragging,
    () => {
      // 已长按打开菜单，松手前的水平位移不能再触发滑动完成。
      gestureRef.current.pointerId = -1;
    },
  );

  const setDrag = useCallback((x: number) => {
    dragXRef.current = x;
    setDragX(x);
  }, []);

  const itemIdRef = useRef(item.id);
  itemIdRef.current = item.id;

  useEffect(() => {
    return () => {
      if (completeTimerRef.current !== null) {
        window.clearTimeout(completeTimerRef.current);
        completeTimerRef.current = null;
        // 动画期间行被卸载（虚拟化滚动/切视图）：立即提交，用户的完成操作不能静默丢失
        if (!isCompletedRef.current) onToggleRef.current(itemIdRef.current);
      }
    };
  }, []);

  /** 完成提交（勾选圈填充 + 行淡出后 toggle；行移除的高度收合由 AnimatedListRow 承担） */
  const beginComplete = useCallback(() => {
    // 动画进行中再触发一次 = 反悔：取消提交，不翻转状态
    if (completing) {
      if (completeTimerRef.current !== null) {
        window.clearTimeout(completeTimerRef.current);
        completeTimerRef.current = null;
      }
      setCompleting(false);
      return;
    }
    if (isCompleted) {
      onToggleRef.current(item.id);
      return;
    }
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduced) {
      onToggleRef.current(item.id);
      return;
    }
    // 满足感动画：先填充勾选圈 + 行淡出，再提交状态变更
    setCompleting(true);
    completeTimerRef.current = window.setTimeout(() => {
      completeTimerRef.current = null;
      setCompleting(false);
      // 动画间隙内条目可能已被其他路径完成（批量完成/详情面板/静默校准），
      // 此时再 toggle 会把它误翻回 pending——按最新状态跳过提交
      if (!isCompletedRef.current) onToggleRef.current(item.id);
    }, COMPLETE_ANIMATION_MS);
  }, [isCompleted, completing, item.id]);

  const handleToggleClick = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      beginComplete();
    },
    [beginComplete],
  );

  const showCheckFilled = isCompleted || completing;

  // ===== 滑动手势（pointer events + 轴锁定；仅 coarse 指针、未完成、非编辑态、非多选模式） =====
  const swipeEnabled = isTouchPrimary && !isCompleted && !completing && !isEditing && !checkMode;

  // ===== 首次使用滑动提示（一次性；claim 逻辑见文件头）=====
  const [swipeHintPlaying, setSwipeHintPlaying] = useState(false);
  useEffect(() => {
    if (!swipeEnabled || swipeHintClaimed) return;
    if (!claimSwipeHint()) return;
    // 提示本身是纯动效引导，reduced-motion 下直接跳过（详情面板是全功能兜底）
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const timer = window.setTimeout(() => setSwipeHintPlaying(true), SWIPE_HINT_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
      setSwipeHintPlaying(false);
    };
  }, [swipeEnabled]);

  const closeActions = useCallback(() => {
    setActionsOpen(false);
    setConfirmingDelete(false);
    setDrag(0);
  }, [setDrag]);

  // 动作块展开时：点击行外任意处收起
  useEventRegistry(
    actionsOpen
      ? [
          {
            target: 'document',
            type: 'pointerdown',
            listener: (e) => {
              if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
                closeActions();
              }
            },
          },
        ]
      : [],
    [actionsOpen, closeActions],
  );

  const handlePointerDown = useCallback(
    (e: React.PointerEvent) => {
      // 用户开始交互即取消滑动提示动画（同值 setState 会被 React 跳过）
      setSwipeHintPlaying(false);
      suppressClickRef.current = false;
      if (!swipeEnabled || e.pointerType === 'mouse') return;
      // 屏幕边缘起手保留给页级布局手势（MobileSlidingLayout 边缘优先）
      if (
        e.clientX < SCREEN_EDGE_RESERVED_PX ||
        e.clientX > window.innerWidth - SCREEN_EDGE_RESERVED_PX
      ) {
        return;
      }
      gestureRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        baseX: actionsOpen ? SWIPE_ACTION_WIDTH : 0,
        locked: false,
      };
    },
    [swipeEnabled, actionsOpen],
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent) => {
      const g = gestureRef.current;
      if (g.pointerId !== e.pointerId || g.locked === 'rejected') return;
      const dx = e.clientX - g.startX;
      const dy = e.clientY - g.startY;
      if (g.locked !== true) {
        // 轴锁定：竖向意图让给列表滚动，只在水平意图明确时接管
        if (Math.abs(dy) > SWIPE_AXIS_LOCK_PX && Math.abs(dy) > Math.abs(dx)) {
          g.locked = 'rejected';
          return;
        }
        if (Math.abs(dx) > SWIPE_AXIS_LOCK_PX && Math.abs(dx) > Math.abs(dy)) {
          g.locked = true;
          setDragging(true);
          suppressClickRef.current = true;
          (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        } else {
          return;
        }
      }
      let next = g.baseX + dx;
      // 越过吸附/触发位后按 0.3 阻尼缓行，制造「拉到底」的手感
      if (next > SWIPE_ACTION_WIDTH) {
        next = SWIPE_ACTION_WIDTH + (next - SWIPE_ACTION_WIDTH) * 0.3;
      } else if (next < -SWIPE_MAX_REVEAL) {
        next = -SWIPE_MAX_REVEAL + (next + SWIPE_MAX_REVEAL) * 0.3;
      }
      setDrag(next);
    },
    [setDrag],
  );

  const handlePointerEnd = useCallback(
    (e: React.PointerEvent) => {
      const g = gestureRef.current;
      if (g.pointerId !== e.pointerId) return;
      const wasLocked = g.locked === true;
      gestureRef.current.pointerId = -1;
      if (!wasLocked) return;
      setDragging(false);
      const x = dragXRef.current;
      if (e.type === 'pointercancel') {
        setDrag(actionsOpen ? SWIPE_ACTION_WIDTH : 0);
        return;
      }
      if (x < -SWIPE_COMPLETE_THRESHOLD) {
        // 左滑过阈值：直接完成（回弹后走完成动画）
        haptics.impact('light');
        setDrag(0);
        setActionsOpen(false);
        setConfirmingDelete(false);
        beginComplete();
      } else if (x > SWIPE_ACTION_WIDTH / 2) {
        setActionsOpen(true);
        setDrag(SWIPE_ACTION_WIDTH);
      } else {
        closeActions();
      }
    },
    [actionsOpen, beginComplete, closeActions, setDrag],
  );

  // 水平拖拽发生后吞掉松手时的 click（捕获阶段，防止误触发行选中/按钮点击）
  const handleClickCapture = useCallback((e: React.MouseEvent) => {
    if (!suppressClickRef.current) return;
    suppressClickRef.current = false;
    e.preventDefault();
    e.stopPropagation();
  }, []);

  const handleRowClick = useCallback(
    (e: React.MouseEvent) => {
      if (actionsOpen) {
        closeActions();
        return;
      }
      // 多选模式（触屏）：点行即勾选，不打开详情
      if (checkMode && onCheckToggle) {
        onCheckToggle(item.id, { shift: e.shiftKey });
        return;
      }
      // Cmd/Ctrl 点选 或 Shift 范围选：进入批量多选，不打开详情
      if (onCheckToggle && (e.metaKey || e.ctrlKey || e.shiftKey)) {
        onCheckToggle(item.id, { shift: e.shiftKey });
        return;
      }
      onSelect(item.id);
    },
    [actionsOpen, closeActions, checkMode, onCheckToggle, onSelect, item.id],
  );

  const handleSwipeReschedule = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      closeActions();
      setRescheduleOpen(true);
    },
    [closeActions],
  );

  const handleSwipeDelete = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      if (!confirmingDelete) {
        // 第一次点击：进入二次确认态（色块加深 + 文案变「确认删除」）
        setConfirmingDelete(true);
        return;
      }
      closeActions();
      onDelete(item.id);
    },
    [confirmingDelete, closeActions, onDelete, item.id],
  );

  const handleOpenLinks = useCallback(() => {
    // 只挂了一份就直接打开；多份进详情挑
    if (links.length === 1) openLinkedResource(links[0]);
    else onSelect(item.id);
  }, [links, onSelect, item.id]);

  const getRowContainerWidth = useCallback(() => wrapRef.current?.clientWidth ?? 0, []);

  const swipeRevealLeft = dragX > 0;
  const swipeRevealRight = dragX < 0;
  const completeArmed = dragX < -SWIPE_COMPLETE_THRESHOLD;

  return (
    // 外层：滑动舞台 + 容器查询宿主（保证详情抽屉/四象限/390px 窄屏下右侧次要按钮收进「更多」，主标题永不挤压消失）。
    // data-no-screen-swipe：豁免 MobileSlidingLayout 页级三屏手势（非边缘起手）。
    <div ref={wrapRef} data-no-screen-swipe className="@container/todo-row relative overflow-x-clip" onClickCapture={handleClickCapture}>
      {/* 左滑完成背景（绿色勾）：过阈值时整块转实色示意「松手即完成」；
          首次使用提示播放期间同样露出，暗示行可左滑 */}
      {(swipeRevealRight || swipeHintPlaying) && (
        <div
          aria-hidden
          className={cn(
            'absolute inset-0 flex items-center justify-end pr-5 transition-colors duration-150',
            completeArmed
              ? 'bg-[color:hsl(var(--success))]'
              : 'bg-[color:hsl(var(--success))]/20',
          )}
        >
          <Check
            size={20}
            weight="bold"
            className={cn(
              'transition-transform duration-150',
              // success-foreground：暗色模式下 success 转浅，配对前景色保证对比度
              completeArmed
                ? 'scale-110 text-[color:hsl(var(--success-foreground))]'
                : 'text-[color:hsl(var(--success))]',
            )}
          />
        </div>
      )}

      {/* 右滑动作块：改期 / 删除（删除需第二次点击确认） */}
      {(swipeRevealLeft || actionsOpen) && (
        <div
          className="absolute inset-y-0 left-0 flex overflow-hidden"
          style={{ width: SWIPE_ACTION_WIDTH }}
        >
          <button
            type="button"
            tabIndex={actionsOpen ? 0 : -1}
            onClick={handleSwipeReschedule}
            aria-label={t('todo:reschedule.title')}
            className="flex h-full w-1/2 flex-col items-center justify-center gap-0.5 bg-[color:hsl(var(--info))] text-xs font-medium text-[color:hsl(var(--info-foreground))]"
          >
            <CalendarPlus size={18} />
            {t('todo:reschedule.title')}
          </button>
          <button
            type="button"
            tabIndex={actionsOpen ? 0 : -1}
            onClick={handleSwipeDelete}
            aria-label={
              confirmingDelete
                ? t('todo:swipe.confirmDelete', '确认删除')
                : t('todo:actions.deleteItem')
            }
            className={cn(
              'flex h-full w-1/2 flex-col items-center justify-center gap-0.5 text-xs font-medium text-[color:hsl(var(--destructive-foreground))] transition-colors duration-150',
              confirmingDelete
                ? 'bg-[color:hsl(var(--destructive))]'
                : 'bg-[color:hsl(var(--destructive))]/75',
            )}
          >
            <Trash size={18} weight={confirmingDelete ? 'fill' : 'regular'} />
            {confirmingDelete
              ? t('todo:swipe.confirmDelete', '确认删除')
              : t('common:actions.delete', '删除')}
          </button>
        </div>
      )}

      <div
        data-selected={isSelected}
        data-focused={isFocused || undefined}
        data-checked={isChecked || undefined}
        data-agent-entity={`todo:${item.id}`}
        className={cn(
          'group relative flex min-w-0 cursor-pointer items-center gap-2 px-3 py-2.5 @[460px]/todo-row:gap-3 @[460px]/todo-row:px-4 @[600px]/todo-row:px-6 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:py-2',
          dragging
            ? 'transition-none'
            : 'transition-[background-color,opacity,transform] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none',
          'hover:bg-[color:var(--interactive-hover)]',
          'data-[selected=true]:bg-[color:var(--interactive-selected)]',
          'data-[focused=true]:bg-[color:var(--interactive-hover)]',
          // 批量多选态：主色淡底 + 左侧 2px 主色指示条
          'data-[checked=true]:bg-[color:hsl(var(--primary))]/[0.08]',
          'data-[checked=true]:shadow-[inset_2px_0_0_hsl(var(--primary))]',
          // 平移期间行内容需要不透明底色，遮住下层动作块
          (dragX !== 0 || swipeHintPlaying) &&
            'bg-[color:var(--surface-root,hsl(var(--background)))]',
          isCompleted && 'opacity-55 hover:opacity-80',
          // 完成提交动画：轻微右移淡出（reduced-motion 下 completing 恒为 false）
          completing && 'todo-row-completing',
          // 首次使用滑动提示：左移露出完成色块再回弹（一次性）
          swipeHintPlaying && 'todo-swipe-hint-content',
        )}
        style={{
          ...(depth > 0 ? { paddingLeft: `${16 + depth * 28}px` } : null),
          ...(dragX !== 0 ? { transform: `translateX(${dragX}px)` } : null),
          ...(swipeEnabled ? { touchAction: 'pan-y' } : null),
        }}
        onClick={handleRowClick}
        onAnimationEnd={(e) => {
          // 滑动提示播放完毕即移除类名（露出的色块一并卸载）
          if (e.animationName === 'todo-swipe-hint') setSwipeHintPlaying(false);
        }}
        onMouseDown={(e) => {
          // Shift 点选时阻止原生文本选区（多选手势的常见副作用）
          if (onCheckToggle && e.shiftKey) e.preventDefault();
        }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
      >
      {dragHandle}

      {checkMode ? (
        // 多选模式：行首换成选择复选框（视觉方形区分完成圆圈），点行任意处即切换
        <span
          aria-hidden
          className={cn(
            'flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-[5px] border-[1.5px] transition-colors duration-150',
            isChecked
              ? 'border-[color:hsl(var(--primary))] bg-[color:hsl(var(--primary))] text-[color:hsl(var(--primary-foreground))]'
              : 'border-[color:var(--shell-workspace-border,hsl(var(--border)))]',
          )}
        >
          {isChecked && <Check size={12} weight="bold" />}
        </span>
      ) : (
      <button
        type="button"
        data-testid={`todo-row-toggle-${item.id}`}
        onClick={handleToggleClick}
        // 触屏与窄屏：扩大命中区但不向右侵入标题热区；按压微缩放提供弹性触感
        className="relative z-[1] flex-shrink-0 rounded-full transition-transform duration-150 ease-out active:scale-90 focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:hsl(var(--primary))] focus-visible:ring-offset-1 motion-reduce:transition-none motion-reduce:active:scale-100 max-md:p-2 max-md:-ml-1.5 max-md:-my-2 max-md:mr-0 [@media(pointer:coarse)]:p-3 [@media(pointer:coarse)]:ml-0 [@media(pointer:coarse)]:-my-2 [@media(pointer:coarse)]:-mr-2"
        aria-label={isCompleted ? t('todo:actions.markPending') : t('todo:actions.markCompleted')}
      >
        {showCheckFilled ? (
          // 外圈扩散光环 + 图标弹性放大回落（reduced-motion 下由 CSS 侧禁用）
          <span className={cn('flex', completing && 'todo-check-burst')}>
            <CheckCircle
              size={20}
              weight="fill"
              className={cn(
                'text-[color:hsl(var(--success))]',
                completing && 'todo-check-pop',
              )}
            />
          </span>
        ) : (
          <div
            className={cn(
              'flex h-5 w-5 items-center justify-center rounded-full border-[1.5px] transition-colors duration-150 motion-reduce:transition-none',
              PRIORITY_CHECKBOX_CLASS[item.priority as TodoPriority] ?? PRIORITY_CHECKBOX_CLASS.none,
              !isTouchPrimary && item.priority === 'none' && 'group-hover:border-[color:hsl(var(--primary))] group-focus-within:border-[color:hsl(var(--primary))]',
            )}
          >
            {/* A touch hold focuses the row without completing it. */}
            {!isTouchPrimary && (
              <Check
                size={12}
                className={cn(
                  'opacity-0 transition-opacity duration-150 group-hover:opacity-40 group-focus-within:opacity-40 motion-reduce:transition-none',
                  PRIORITY_CHECK_ICON_CLASS[item.priority as TodoPriority] ?? PRIORITY_CHECK_ICON_CLASS.none,
                )}
              />
            )}
          </div>
        )}
      </button>
      )}

      <div
        {...bind}
        className={cn(
          'flex min-w-0 flex-1 flex-col justify-center',
          isTouchPrimary && !isEditing && 'min-h-11 select-none [-webkit-touch-callout:none]',
        )}
      >
        {isEditing && onRename ? (
          <RowTitleEditor
            value={item.title}
            onConfirm={(next) => {
              setIsEditing(false);
              onRename(item.id, next);
            }}
            onCancel={() => setIsEditing(false)}
          />
        ) : (
          <div className="flex min-w-0 flex-col items-start gap-1 @[500px]/todo-row:flex-row @[500px]/todo-row:items-baseline @[500px]/todo-row:justify-between @[500px]/todo-row:gap-2">
            <button
              type="button"
              data-testid={`todo-row-title-${item.id}`}
              data-long-press-target=""
              className={cn(
                'min-w-0 max-w-full cursor-pointer bg-transparent p-0 text-left text-sm [@media(pointer:coarse)]:text-base focus:outline-none focus-visible:underline [@media(pointer:coarse)]:-my-3 [@media(pointer:coarse)]:py-3',
                isTouchPrimary && 'w-full',
              )}
              title={onRename && !isCompleted ? t('todo:actions.editTitleHint') : item.title}
              onClick={(e) => {
                e.stopPropagation();
                if (e.detail >= 2) return;
                handleRowClick(e);
              }}
              onDoubleClick={(e) => {
                if (!onRename || isCompleted) return;
                e.stopPropagation();
                setIsEditing(true);
              }}
            >
              <span
                className={cn(
                  'relative line-clamp-2 max-w-full break-words text-left align-bottom transition-[color,opacity] @[500px]/todo-row:line-clamp-1 duration-200 ease-out motion-reduce:transition-none',
                  "after:pointer-events-none after:absolute after:left-0 after:right-0 after:top-1/2 after:h-[1.5px] after:-translate-y-1/2 after:origin-left after:rounded-full after:bg-muted-foreground/55 after:transition-transform after:duration-200 after:ease-out motion-reduce:after:transition-none",
                  isCompleted || completing
                    ? 'text-muted-foreground/70 line-through @[500px]/todo-row:decoration-transparent @[500px]/todo-row:after:scale-x-100 after:scale-x-0'
                    : 'font-medium text-foreground after:scale-x-0',
                )}
              >
                {item.title}
              </span>
            </button>
            {item.dueDate && (
              <span
                className={cn(
                  'inline-flex shrink-0 items-center gap-1 font-mono text-2xs tabular-nums',
                  isCompleted
                    ? 'text-muted-foreground/60'
                    : overdue
                    ? 'font-medium text-[color:hsl(var(--destructive))]'
                    : dueToday
                    ? 'font-medium text-[color:hsl(var(--primary))]'
                    : 'text-muted-foreground',
                )}
                title={`${item.dueDate}${item.dueTime ? ` ${item.dueTime}` : ''}`}
              >
                {formatDueDateLabel(item.dueDate, t, i18n.language)}
                {item.dueTime && ` ${item.dueTime}`}
              </span>
            )}
          </div>
        )}

        {(tags.length > 0 ||
          item.estimatedPomodoros ||
          item.completedPomodoros ||
          repeatRule ||
          item.reminder ||
          links.length > 0 ||
          subtaskProgress) && (
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
            {links.length > 0 && (
              <>
                <span
                  className="inline-flex items-center gap-1 font-mono text-xs tabular-nums text-muted-foreground @[440px]/todo-row:hidden"
                  title={t('todo:links.count', { count: links.length })}
                >
                  <Paperclip size={12} aria-hidden="true" />
                  {links.length}
                </span>
                {/* 复用附件数量作为入口，避免可选的行尾按钮挤动截止时间。 */}
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleOpenLinks();
                  }}
                  onDoubleClick={(e) => e.stopPropagation()}
                  title={t('todo:links.openFromRow', { count: links.length })}
                  aria-label={t('todo:links.openFromRow', { count: links.length })}
                  className="hidden items-center gap-1 rounded font-mono text-xs tabular-nums text-muted-foreground hover:text-primary focus-visible:outline-primary @[440px]/todo-row:inline-flex [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11"
                >
                  <Paperclip size={12} aria-hidden="true" />
                  {links.length}
                </button>
              </>
            )}
            {subtaskProgress && (
              <span
                data-testid={`todo-row-subtasks-${item.id}`}
                className={cn(
                  'inline-flex items-center gap-1 font-mono text-xs tabular-nums',
                  subtaskProgress.done >= subtaskProgress.total
                    ? 'text-[color:hsl(var(--success))]'
                    : 'text-muted-foreground',
                )}
                title={t('todo:subtasks.progress', {
                  done: subtaskProgress.done,
                  total: subtaskProgress.total,
                })}
              >
                {/* 迷你进度环：一眼读出子任务完成比例（式） */}
                <svg width={12} height={12} viewBox="0 0 12 12" aria-hidden className="flex-shrink-0">
                  <circle cx="6" cy="6" r="4.75" fill="none" stroke="currentColor" strokeWidth="1.5" opacity="0.25" />
                  <circle
                    cx="6"
                    cy="6"
                    r="4.75"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeDasharray={2 * Math.PI * 4.75}
                    strokeDashoffset={
                      2 * Math.PI * 4.75 *
                      (1 - (subtaskProgress.total > 0 ? subtaskProgress.done / subtaskProgress.total : 0))
                    }
                    transform="rotate(-90 6 6)"
                    className="transition-[stroke-dashoffset] duration-300 motion-reduce:transition-none"
                  />
                </svg>
                {subtaskProgress.done}/{subtaskProgress.total}
              </span>
            )}

            {(item.estimatedPomodoros || item.completedPomodoros) ? (
              <span
                data-testid={`todo-row-pomodoros-${item.id}`}
                className="inline-flex items-center gap-1 font-mono text-xs tabular-nums text-muted-foreground"
                title={
                  item.estimatedPomodoros
                    ? t('todo:pomodoro.progressTitle', {
                        done: item.completedPomodoros || 0,
                        total: item.estimatedPomodoros,
                      })
                    : t('todo:pomodoro.completedCount', {
                        count: item.completedPomodoros || 0,
                      })
                }
              >
                <Brain size={12} />
                {item.estimatedPomodoros
                  ? `${item.completedPomodoros || 0}/${item.estimatedPomodoros}`
                  : item.completedPomodoros}
              </span>
            ) : null}



            {repeatRule && (
              <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                <Repeat size={12} />
                {repeatRuleLabel(repeatRule, t)}
              </span>
            )}

            {item.reminder && (
              <span
                className="inline-flex max-w-full flex-wrap items-center gap-1 font-mono text-xs tabular-nums text-muted-foreground"
                title={item.reminder.replace('T', ' ')}
              >
                {reminderBlocked ? <BellSlash size={12} /> : <Bell size={12} />}
                {item.reminder.slice(0, 10) !== item.dueDate && item.reminder.slice(0, 10) + ' '}
                {item.reminder.slice(11, 16) || item.reminder}
                {reminderBlocked && <span className="font-sans">{t('todo:reminder.off')}</span>}
              </span>
            )}

            {tags.length > 0 && (
              <div className="flex min-w-0 max-w-full flex-wrap gap-1.5 text-xs text-muted-foreground/80">
                {tags.slice(0, 3).map((tag) => (
                  <span key={tag} title={tag} className="max-w-full truncate rounded bg-foreground/[0.04] px-1.5 py-px text-2xs">
                    {tag}
                  </span>
                ))}
                {tags.length > 3 && (
                  <span className="rounded bg-foreground/[0.04] px-1.5 py-px font-mono text-2xs tabular-nums">
                    +{tags.length - 3}
                  </span>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 触屏长按标题，窄桌面保留「更多」，专注快捷键仍可直接点按。 */}
      <div
        className="flex flex-shrink-0 items-center gap-1 [@media(pointer:coarse)]:gap-1"
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        {!isTouchPrimary && !isCompleted && (
          <span className="hidden @[500px]/todo-row:contents">
            <RowPriorityMenu item={item} />
          </span>
        )}

        {!isTouchPrimary && !isCompleted && (
          <span className="hidden flex-shrink-0 @[500px]/todo-row:inline-flex [@media(pointer:coarse)]:hidden">
            <RescheduleMenu item={item} today={today} />
          </span>
        )}

        {trailingSlot}

        {!isCompleted && onRename && !isTouchPrimary && (
          <DsButton
            variant="utility"
            size="icon"
            iconOnly
            data-testid={`todo-row-rename-${item.id}`}
            onClick={(e) => {
              e.stopPropagation();
              setIsEditing(true);
            }}
            title={t('todo:actions.renameTitle')}
            aria-label={t('todo:actions.renameTitle')}
            className="hidden @[500px]/todo-row:inline-flex flex-shrink-0 opacity-0 transition-opacity duration-100 group-hover:opacity-100 group-focus-within:opacity-100 !p-1.5"
          >
            <PencilSimple size={15} />
          </DsButton>
        )}

        {!isTouchPrimary && (
          <DsButton
            variant="utility"
            size="icon"
            iconOnly
            data-testid={`todo-row-detail-${item.id}`}
            onClick={(e) => {
              e.stopPropagation();
              onSelect(item.id);
            }}
            title={t('todo:actions.openDetail')}
            aria-label={t('todo:actions.openDetail')}
            aria-pressed={isSelected}
            className={cn(
              'hidden @[440px]/todo-row:inline-flex flex-shrink-0 transition-opacity duration-100 !p-1.5',
              isSelected
                ? 'text-primary opacity-100'
                : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100',
            )}
          >
            <CaretRight size={15} weight="bold" />
          </DsButton>
        )}

        {!isCompleted && (
          <DsButton
            variant="utility"
            size="icon"
            iconOnly
            data-testid={`todo-row-focus-${item.id}`}
            {...focusButtonEvents}
            title={focusAction}
            aria-label={focusAction}
            aria-disabled={focusStatus === 'running'}
            aria-description={nextFocusDuration ? `${t('todo:pomodoro.settings.workDuration')} ${nextFocusDuration}` : undefined}
            aria-pressed={isFocusing}
            // 触屏：独立 44px 命中区，严禁负 margin（杜绝热区重叠）
            className={cn(
              'flex-shrink-0 transition-opacity duration-100 !p-1.5 [@media(pointer:coarse)]:!p-0 [@media(pointer:coarse)]:!h-11 [@media(pointer:coarse)]:!w-11 [@media(pointer:coarse)]:!min-h-11 [@media(pointer:coarse)]:!min-w-11',
              'max-md:!opacity-100 max-md:!min-h-11 max-md:!min-w-11 max-md:!p-0 !flex-col !gap-0.5',
              nextFocusDuration && 'max-md:!w-auto [@media(pointer:coarse)]:!w-auto',
              isFocusing
                ? 'text-primary opacity-100'
                : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(pointer:coarse)]:opacity-75',
            )}
          >
            {isFocusing ? <Brain size={16} weight="duotone" /> : <Play size={16} />}
            {nextFocusDuration && (
              <span aria-hidden="true" className="text-2xs leading-tight tabular-nums md:hidden [@media(pointer:coarse)]:!block">
                {nextFocusDuration}
              </span>
            )}
          </DsButton>
        )}

        {isTouchPrimary ? (
          <TouchRowMoreMenu
            item={item}
            isCompleted={isCompleted}
            triggerRef={trigger}
            className="sr-only right-3 focus-within:not-sr-only"
            linksCount={links.length}
            onOpenLinks={links.length > 0 ? handleOpenLinks : undefined}
            onOpenDetail={() => onSelect(item.id)}
            onStartRename={onRename && !isCompleted ? () => setIsEditing(true) : undefined}
            onReschedule={() => setRescheduleOpen(true)}
            onDelete={onDelete}
            getContainerWidth={getRowContainerWidth}
          />
        ) : (
          <>
            <TouchRowMoreMenu
              item={item}
              isCompleted={isCompleted}
              compact
              triggerRef={trigger}
              className="inline-flex @[500px]/todo-row:hidden"
              linksCount={links.length}
              onOpenLinks={links.length > 0 ? handleOpenLinks : undefined}
              onOpenDetail={() => onSelect(item.id)}
              onStartRename={onRename && !isCompleted ? () => setIsEditing(true) : undefined}
              onReschedule={() => setRescheduleOpen(true)}
              onDelete={onDelete}
              getContainerWidth={getRowContainerWidth}
            />
            <DsButton
              variant="utility"
              size="icon"
              iconOnly
              onClick={(e) => {
                e.stopPropagation();
                onDelete(item.id);
              }}
              title={t('todo:actions.deleteItem')}
              aria-label={t('todo:actions.deleteItem')}
              className="hidden @[500px]/todo-row:inline-flex flex-shrink-0 opacity-0 transition-opacity duration-100 group-hover:opacity-100 group-focus-within:opacity-100 !p-1.5 hover:!bg-[color:var(--button-danger-surface)] hover:!text-[color:hsl(var(--destructive))]"
            >
              <Trash size={16} />
            </DsButton>
          </>
        )}
      </div>
      </div>

      {taskDialog}
      {/* 行下方内联改期展开条（滑动「改期」动作 / 触屏路径） */}
      {rescheduleOpen && (
        <InlineRescheduleBar
          item={item}
          today={today}
          onClose={(restoreFocus) => {
            setRescheduleOpen(false);
            if (restoreFocus) trigger.current?.focus({ preventScroll: true });
          }}
        />
      )}
    </div>
  );
};

export const TodoItemRow = React.memo(TodoItemRowInner);
TodoItemRow.displayName = 'TodoItemRow';

// ============================================================================
// SortableTodoItemRow — 拖拽排序包装（仅 'all' 视图顶层任务）
// ============================================================================

export const SortableTodoItemRow: React.FC<Omit<TodoItemRowProps, 'dragHandle'>> = (props) => {
  const { t } = useTranslation(['todo']);
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: props.item.id });

  return (
    <div
      ref={setNodeRef}
      style={{
        transform: CSS.Transform.toString(transform),
        transition,
      }}
      className={cn(isDragging && 'relative z-10 opacity-70 shadow-lg')}
    >
      <TodoItemRow
        {...props}
        dragHandle={
          <button
            type="button"
            {...attributes}
            {...listeners}
            onClick={(e) => e.stopPropagation()}
            aria-label={t('todo:actions.dragToReorder')}
            title={t('todo:actions.dragToReorder')}
            className={cn(
              '-ml-2 flex h-6 w-5 flex-shrink-0 cursor-grab items-center justify-center rounded',
              'text-muted-foreground/0 transition-colors active:cursor-grabbing',
              'group-hover:text-muted-foreground/60 hover:!text-muted-foreground',
              'focus-visible:text-muted-foreground focus:outline-none',
              // 触屏无 hover：手柄常显淡色，长按可拖拽排序（否则功能不可发现）；
              // touch-none 防止长按判定期间被原生滚动打断；盒宽撑到 44，
              // -ml-4/-mr-2 抵消增量：图标中心与行内布局均与原 w-7 版本一致
              '[@media(pointer:coarse)]:text-muted-foreground/50',
              '[@media(pointer:coarse)]:touch-none [@media(pointer:coarse)]:h-11',
              '[@media(pointer:coarse)]:w-11 [@media(pointer:coarse)]:-ml-3 [@media(pointer:coarse)]:-mr-2',
            )}
          >
            <DotsSixVertical size={14} weight="bold" />
          </button>
        }
      />
    </div>
  );
};
