/**
 * TodoQuickAdd — 扁平输入条（自然语言解析 + 可移除 chip 预览）
 *
 * 快速添加交互：
 * - 输入时实时解析日期/时间/优先级/重复/提醒/标签，以 chip 内联预览
 * - 点击 × 移除识别的字段，取消番茄预估时把时长保留在标题里
 * - Enter 连续添加：提交后保持展开与焦点，可流水式录入
 * - 添加成功时加号图标弹跳转绿（todo-quickadd-pop）
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Bell, Brain, Calendar, CaretDown, Plus, Repeat, Tag, Tray, X } from '@phosphor-icons/react';
import { cn } from '@/lib/utils';
import { DsButton } from '@/components/ui/DsButton';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import { Input } from '@/components/ui/shad/Input';
import { parseLocalDateNoon } from '@/shared/utils/localDate';
import { useLocalDateKey } from '@/hooks/useLocalDateKey';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { useTodoSubmission } from './useTodoSubmission';
import { useTodoStore } from '../../stores/useTodoStore';
import type { TodoItem, TodoPriority } from '../../types';
import { PRIORITY_CONFIG, repeatRuleLabel, serializeRepeatRule } from '../../types';
import {
  normalizeQuickAddInput,
  parseQuickAddInput,
  stripQuickAddTokens,
  type QuickAddTokenType,
} from '../../quickAddParser';
import { reminderFromDue } from './detail/quickOptions';
import { formatDueDateLabel } from './dueDateLabel';
import '../../styles/todo-motion.css';

/** 解析 chip：淡主色 pill + 可点击 × 移除 */
const ParsedChip: React.FC<{
  icon?: React.ReactNode;
  label: React.ReactNode;
  tone?: 'primary' | 'muted';
  className?: string;
  removeLabel: string;
  /** 不传则不渲染 ×（如由重复规则派生、无独立 token 可剥离的日期 chip） */
  onRemove?: () => void;
}> = ({ icon, label, tone = 'primary', className, removeLabel, onRemove }) => (
  <span
    className={cn(
      'ui-rise-in inline-flex max-w-full flex-shrink-0 items-center gap-1 whitespace-nowrap rounded-full py-0.5 pl-2 text-xs',
      onRemove ? 'pr-1' : 'pr-2',
      tone === 'primary' ? 'bg-primary/10 text-primary' : 'bg-muted text-muted-foreground',
      className,
    )}
  >
    {icon}
    <span className="min-w-0 truncate">{label}</span>
    {onRemove && (
      <DsButton
        type="button"
        variant="ghost"
        size="sm"
        iconOnly
        aria-label={typeof label === 'string' ? `${removeLabel} ${label}` : removeLabel}
        title={removeLabel}
        onClick={onRemove}
        className="!h-4 !w-4 !min-h-0 !min-w-0 shrink-0 rounded-full !p-0 opacity-60 transition-opacity hover:bg-foreground/10 hover:opacity-100 [@media(pointer:coarse)]:!size-[var(--touch-target-size)] [@media(pointer:coarse)]:-my-1 [@media(pointer:coarse)]:-ml-2 [@media(pointer:coarse)]:-mr-1"
      >
        <X size={9} weight="bold" />
      </DsButton>
    )}
  </span>
);

type QuickAddReceipt = {
  item: TodoItem;
  count: number;
  status: 'saved' | 'undoing' | 'undone';
};

/** 仅展示宿主确认的结果。窄屏让位给标题和完整时间，点开可核对长标题及实际清单。 */
const SavedTaskReceipt: React.FC<{
  receipt: QuickAddReceipt;
  listName?: string;
  disabled: boolean;
  onUndo: () => void;
}> = ({ receipt: { item, count, status }, listName, disabled, onUndo }) => {
  const { t, i18n } = useTranslation(['todo']);
  const reminderDate = item.reminder?.slice(0, 10);
  const undone = status === 'undone';
  return (
    <div className="flex min-w-0 items-start gap-2 px-4 pb-2 sm:pl-[3.1rem] sm:pr-6">
      <div role="status" className="min-w-0 flex-1 text-sm">
        <details className="group" key={undone ? 'undone' : 'added'}>
          <summary
            onMouseDown={(e) => e.preventDefault()}
            className="flex min-h-[var(--button-height-sm)] cursor-pointer list-none flex-col justify-center rounded focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]"
          >
            <span className="flex min-w-0 items-center gap-x-1.5 group-open:flex-wrap">
              <span className="shrink-0 text-xs font-medium text-[color:hsl(var(--success))]">
                {undone ? t('todo:quickAdd.undone') : (
                  <>
                    <span aria-hidden className="sm:hidden">{t('todo:quickAdd.added')}</span>
                    <span data-testid="todo-quickadd-streak" className="sr-only sm:not-sr-only">
                      {t('todo:quickAdd.addedStreak', { count })}
                    </span>
                  </>
                )}
              </span>
              <span className="min-w-0 truncate group-open:order-last group-open:basis-full group-open:whitespace-normal group-open:[overflow-wrap:anywhere]">
                {item.title}
              </span>
              <CaretDown size={12} aria-hidden className="shrink-0 text-muted-foreground group-open:ml-auto group-open:rotate-180" />
            </span>
            {!undone && (item.dueDate || item.reminder) && (
              <span className="flex flex-wrap gap-x-2 text-xs tabular-nums text-muted-foreground">
                {item.dueDate && (
                  <span className="inline-flex items-center gap-1">
                    <Calendar size={13} aria-hidden />
                    <span className="sr-only">{t('todo:fields.dueDate')}</span>
                    {formatDueDateLabel(item.dueDate, t, i18n.language)} {item.dueTime}
                  </span>
                )}
                {item.reminder && (
                  <span className="inline-flex items-center gap-1">
                    <Bell size={13} aria-hidden />
                    <span className="sr-only">{t('todo:fields.reminder')}</span>
                    {reminderDate && reminderDate !== item.dueDate && formatDueDateLabel(reminderDate, t, i18n.language)} {item.reminder.slice(11, 16)}
                  </span>
                )}
              </span>
            )}
          </summary>
          <span className="flex items-center gap-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">
            <Tray size={13} className="shrink-0" aria-hidden />
            {listName}
          </span>
        </details>
      </div>
      {!undone && (
        <DsButton
          variant="ghost"
          size="sm"
          className="shrink-0 text-primary"
          disabled={disabled || status === 'undoing'}
          onMouseDown={(e) => e.preventDefault()}
          onClick={onUndo}
        >
          {t('todo:notifications.undo')}
        </DsButton>
      )}
    </div>
  );
};

export const TodoQuickAdd: React.FC<{
  /** 智能视图（如「今日」）内使用：无明确日期时的默认截止日 */
  defaultDueDate?: string;
}> = ({ defaultDueDate }) => {
  const { t, i18n } = useTranslation(['todo']);
  const inputRef = useRef<HTMLInputElement>(null);
  const activeListId = useTodoStore((s) => s.activeListId);
  const lists = useTodoStore((s) => s.lists);
  const quickAddPreset = useTodoStore((s) => s.quickAddPreset);
  const clearQuickAddPreset = useTodoStore((s) => s.clearQuickAddPreset);
  // 智能视图下 activeListId 为空，落到默认清单（收件箱）
  const targetListId =
    activeListId ?? (lists.find((l) => l.isDefault) || lists[0])?.id ?? null;
  const { draft, patch, submit, isSubmitting, failures } = useTodoSubmission(`list:${targetListId}`, {
    inputRef,
    onSaved: showReceipt,
  });
  const { title, priority, dueDate, suppressDefaultDue, literalDuration } = draft;
  const [isExpanded, setIsExpanded] = useState(() => Boolean(title || dueDate || priority !== 'none'));
  const [isComposing, setIsComposing] = useState(false);
  /** 添加成功微动效（加号弹跳转绿），animation key 触发重播 */
  const [addedFlash, setAddedFlash] = useState(0);
  const [receipt, setReceipt] = useState<QuickAddReceipt | null>(null);
  const flashTimerRef = useRef<number | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const blurCollapseTimerRef = useRef<number | null>(null);
  const draftRef = useRef({ title, priority, dueDate, suppressDefaultDue, targetListId, defaultDueDate });
  draftRef.current = { title, priority, dueDate, suppressDefaultDue, targetListId, defaultDueDate };

  useEffect(() => {
    setReceipt(null);
  }, [targetListId, defaultDueDate]);

  function showReceipt(item: TodoItem) {
    if (!containerRef.current?.contains(document.activeElement) ||
        draftRef.current.targetListId !== targetListId || draftRef.current.defaultDueDate !== defaultDueDate) return;
    setReceipt((previous) => ({
      item,
      count: (previous?.count ?? 0) + (previous?.status === 'undoing' ? 0 : 1),
      status: 'saved',
    }));
    setAddedFlash((n) => n + 1);
    if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    flashTimerRef.current = window.setTimeout(() => {
      flashTimerRef.current = null;
      setAddedFlash(0);
    }, 400);
  }

  async function undoAdd() {
    if (receipt?.status !== 'saved') return;
    inputRef.current?.focus({ preventScroll: true });
    const pending: QuickAddReceipt = { ...receipt, status: 'undoing' };
    setReceipt(pending);
    try {
      await useTodoStore.getState().deleteItem(receipt.item.id, { undoCreation: true });
      // 学生可能已经提交了下一项，早先撤销的结果不能覆盖新的回执。
      setReceipt((current) => current === pending ? { ...pending, count: pending.count - 1, status: 'undone' } : current);
    } catch {
      // Store 已回滚并显示错误，保留原回执以便重试。
      setReceipt((current) => current === pending ? receipt : current);
    }
  }

  const cancelPendingBlurCollapse = useCallback(() => {
    if (blurCollapseTimerRef.current !== null) {
      window.clearTimeout(blurCollapseTimerRef.current);
      blurCollapseTimerRef.current = null;
    }
  }, []);

  // 自然语言解析（如「明天交作业 !高」），结果以 chip 预览，提交时应用
  const today = useLocalDateKey();
  const parsed = useMemo(
    () => parseQuickAddInput(title, parseLocalDateNoon(today) ?? new Date(), literalDuration),
    [title, today, literalDuration],
  );
  // 输入、表单和提交共用一份结果。手动改期时，随任务生成的提醒也要跟随日期。
  const finalDueDate = dueDate || parsed.dueDate || (suppressDefaultDue ? undefined : defaultDueDate);
  const finalPriority = priority !== 'none' ? priority : (parsed.priority ?? 'none');
  const reminder = parsed.reminder && finalDueDate
    ? reminderFromDue(finalDueDate, parsed.dueTime, parsed.reminderOffsetMinutes ?? 0)
    : parsed.reminder;

  // ~清单 / @清单 token：按标题匹配现有清单（忽略首尾空白与大小写）。
  // 匹配不到时保持当前清单，chip 以淡态提示未命中（token 仍可点 × 还原判断）
  const resolvedList = useMemo(() => {
    if (!parsed.listName) return null;
    const name = parsed.listName.trim().toLowerCase();
    return lists.find((l) => l.title.trim().toLowerCase() === name) ?? null;
  }, [parsed.listName, lists]);

  useEffect(() => {
    if (!quickAddPreset) return;
    cancelPendingBlurCollapse();
    patch({ dueDate: quickAddPreset.dueDate ?? '' });
    setIsExpanded(true);
    inputRef.current?.focus();
    clearQuickAddPreset(quickAddPreset.requestId);
  }, [cancelPendingBlurCollapse, clearQuickAddPreset, quickAddPreset, patch]);

  useEffect(() => {
    return () => {
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
      if (blurCollapseTimerRef.current !== null) window.clearTimeout(blurCollapseTimerRef.current);
    };
  }, []);

  const removeChipLabel = t('todo:quickAdd.removeToken', { defaultValue: '移除' });

  // 按 token 在原文中的位置精确剥离（而非字符串 replace）：
  // 同词多次出现时不会误删前面的普通文本，全角 token（＃标签/！ｐ１）也能正确移除
  const removeTokenSpans = useCallback(
    (spans: Array<{ start: number; end: number }>, refocus = true) => {
      if (spans.length === 0) return;
      // A token may sit inside a dismissed duration ("10 #英语 分钟").
      // Remove it from the literal too so removing the tag cannot re-enable estimates.
      const offset = literalDuration ? title.indexOf(literalDuration) : -1;
      const inside = literalDuration && offset >= 0
        ? spans.filter(s => s.start >= offset && s.end <= offset + literalDuration.length)
          .map(s => ({ start: s.start - offset, end: s.end - offset }))
        : [];
      patch({
        title: stripQuickAddTokens(title, spans),
        literalDuration: literalDuration && inside.length ? stripQuickAddTokens(literalDuration, inside) : literalDuration,
      });
      // 手工选择优先级或日期时保留控件焦点，避免打断方向键操作和唤起软键盘。
      if (refocus) inputRef.current?.focus();
    },
    [title, patch, literalDuration],
  );

  const removeTokensOfTypes = useCallback(
    (...types: QuickAddTokenType[]) => {
      removeTokenSpans(parsed.tokens.filter((tk) => types.includes(tk.type)));
    },
    [parsed, removeTokenSpans],
  );

  const handleSubmit = useCallback(async () => {
    if (isSubmitting) return;
    if (!title.trim() || !targetListId) return;
    // 手动设置的字段优先于自然语言解析结果
    const finalTitle = (parsed.title || title).trim();
    if (!finalTitle) return;
    // Hand off this entry before awaiting storage. Late replies must never clear the next draft.
    patch({ title: '', priority: 'none', dueDate: '', suppressDefaultDue: false, literalDuration: undefined });
    inputRef.current?.focus();
    await submit({
      estimatedPomodoros: parsed.estimatedPomodoros,
      input: {
        todoListId: resolvedList?.id ?? targetListId,
        title: finalTitle,
        priority: finalPriority,
        dueDate: finalDueDate || undefined,
        dueTime: parsed.dueTime,
        reminder,
        tags: parsed.tags,
        repeatJson: parsed.repeat ? serializeRepeatRule(parsed.repeat) : undefined,
      },
    }, (current) => {
      if (!containerRef.current || current.title || current.dueDate || current.priority !== 'none' ||
          current.suppressDefaultDue || draftRef.current.targetListId !== targetListId ||
          draftRef.current.defaultDueDate !== defaultDueDate) return false;
      patch({ title, priority, dueDate, suppressDefaultDue, literalDuration });
      return true;
    });
  }, [title, parsed, finalPriority, finalDueDate, reminder, priority, dueDate, suppressDefaultDue, literalDuration, defaultDueDate, targetListId, resolvedList, submit, isSubmitting, patch]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      // IME 组词中的 Enter/Esc 属于输入法交互（兼容 Safari/WebKit keyCode 229），不触发提交/收起
      if (isComposing || isComposingKeyEvent(e)) return;
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        void handleSubmit();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        cancelPendingBlurCollapse();
        setIsExpanded(false);
        setReceipt(null);
        e.currentTarget.blur();
      }
    },
    [cancelPendingBlurCollapse, handleSubmit, isComposing],
  );

  if (!targetListId) return null;

  const hasChips =
    title.trim() &&
    (finalDueDate || finalPriority !== 'none' || parsed.repeat || reminder ||
      (parsed.tags?.length ?? 0) > 0 || parsed.listName || parsed.estimatedPomodoros);

  const clearDate = (refocus: boolean) => {
    patch({ dueDate: '', suppressDefaultDue: true });
    removeTokenSpans(parsed.tokens.filter((tk) => tk.type === 'date' || tk.type === 'time'), refocus);
  };

  return (
    <div
      ref={containerRef}
      onFocus={cancelPendingBlurCollapse}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          cancelPendingBlurCollapse();
          // Defer collapsing so clicking controls directly below (e.g. TodayStudySummaryCard's
          // sprint button) completes mouseup/click before this bar shrinks and shifts layout upward.
          blurCollapseTimerRef.current = window.setTimeout(() => {
            blurCollapseTimerRef.current = null;
            if (containerRef.current?.contains(document.activeElement)) {
              return;
            }
            setReceipt(null);
            if (
              !draftRef.current.title.trim() &&
              draftRef.current.priority === 'none' &&
              !draftRef.current.dueDate
            ) {
              setIsExpanded(false);
            }
          }, 150);
        }
      }}
    >
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2 px-4 py-2.5 sm:flex-nowrap sm:px-6">
        <Plus
          size={16}
          // key 变化重播弹跳动画；0 = 静息态
          key={addedFlash}
          className={cn(
            'order-1 flex-shrink-0 text-[color:var(--text-muted)] sm:order-none',
            addedFlash > 0 && 'todo-quickadd-pop',
          )}
        />
        <Input
          ref={inputRef}
          value={title}
          onCompositionStart={() => setIsComposing(true)}
          onCompositionEnd={() => setIsComposing(false)}
          onBlur={() => setIsComposing(false)}
          onChange={(e) => {
            setIsComposing(false);
            const value = e.target.value;
            patch({
              title: value,
              literalDuration: literalDuration && value.includes(literalDuration) ? literalDuration : undefined,
            });
          }}
          onKeyDown={handleKeyDown}
          onFocus={() => setIsExpanded(true)}
          aria-label={t('todo:actions.quickAddPlaceholder')}
          placeholder={t('todo:actions.quickAddPlaceholder')}
          data-todo-quick-add
          className="order-2 min-w-0 flex-1 border-0 bg-transparent pr-2 text-base text-ellipsis shadow-none placeholder:text-muted-foreground/50 focus-visible:ring-0 sm:order-none sm:text-sm [@media(pointer:coarse)]:text-base"
        />
        {!isExpanded && !title.trim() && (
          <kbd
            title={t('todo:quickAdd.focusShortcutHint')}
            aria-label={t('todo:quickAdd.focusShortcutHint')}
            className="hidden flex-shrink-0 items-center rounded border border-border/60 bg-muted/40 px-1.5 py-0.5 font-mono text-2xs text-muted-foreground/70 sm:inline-flex [@media(pointer:coarse)]:hidden"
          >
            N
          </kbd>
        )}
        {/* 手机端把解析结果换到下一行，避免 chips 与输入框/提交按钮互相挤压。 */}
        {hasChips && (
          <div className={cn(
            'scrollbar-none order-4 flex w-full min-w-0 items-center gap-1.5 sm:order-none sm:w-auto sm:max-w-[45%] sm:flex-shrink sm:flex-nowrap sm:overflow-x-auto sm:pl-0',
            // 连记时保持一行，别让下一项的标签把刚保存的时间和撤销挤到键盘下。
            receipt ? '-my-1 flex-nowrap overflow-x-auto py-1' : 'flex-wrap',
          )}>
            {finalDueDate && (
              <ParsedChip
                icon={<Calendar size={11} />}
                label={`${formatDueDateLabel(finalDueDate, t, i18n.language)}${parsed.dueTime ? ` ${parsed.dueTime}` : ''}`}
                removeLabel={removeChipLabel}
                onRemove={
                  parsed.repeat && !parsed.dateToken && !parsed.timeToken && !dueDate
                    ? undefined
                    : () => clearDate(true)
                }
              />
            )}
            {parsed.repeat && (
              <ParsedChip
                icon={<Repeat size={11} />}
                label={repeatRuleLabel(parsed.repeat, t)}
                removeLabel={removeChipLabel}
                onRemove={parsed.repeatToken ? () => removeTokensOfTypes('repeat') : undefined}
              />
            )}
            {reminder && (
              <ParsedChip
                icon={<Bell size={11} />}
                label={reminder.slice(0, 10) === finalDueDate ? reminder.slice(11, 16) : reminder.slice(5, 16).replace('T', ' ')}
                removeLabel={removeChipLabel}
                onRemove={
                  parsed.reminderToken ? () => removeTokensOfTypes('reminder') : undefined
                }
              />
            )}
            {parsed.tags?.map((tag) => (
              <ParsedChip
                key={tag}
                tone="muted"
                icon={<Tag size={10} />}
                label={tag}
                removeLabel={removeChipLabel}
                onRemove={() =>
                  // 同名标签可能多处出现（解析已去重）：一并移除该标签的全部 token。
                  // token 原文可能含全角 ＃/字符，用解析器同款归一（1:1 长度保持）对齐比较
                  removeTokenSpans(
                    parsed.tokens.filter(
                      (tk) =>
                        tk.type === 'tag' && normalizeQuickAddInput(tk.text).slice(1) === tag,
                    ),
                  )
                }
              />
            ))}
            {finalPriority !== 'none' && (
              <ParsedChip
                tone="muted"
                label={t(PRIORITY_CONFIG[finalPriority].labelKey)}
                className={PRIORITY_CONFIG[finalPriority].color}
                removeLabel={removeChipLabel}
                onRemove={() => {
                  patch({ priority: 'none' });
                  removeTokensOfTypes('priority');
                }}
              />
            )}
            {parsed.listName && (
              <ParsedChip
                tone={resolvedList ? 'primary' : 'muted'}
                icon={<Tray size={10} />}
                label={resolvedList ? resolvedList.title : parsed.listName}
                // 未命中现有清单时淡化提示（提交仍落当前清单）
                className={resolvedList ? undefined : 'opacity-60'}
                removeLabel={removeChipLabel}
                onRemove={() => removeTokensOfTypes('list')}
              />
            )}
            {parsed.estimatedPomodoros && (
              <ParsedChip
                tone="muted"
                icon={<Brain size={10} />}
                label={t('todo:stats.pomodoroLoad', { count: parsed.estimatedPomodoros })}
                removeLabel={t('todo:quickAdd.keepDuration')}
                onRemove={() => {
                  patch({ literalDuration: parsed.durationToken });
                  inputRef.current?.focus();
                }}
              />
            )}
          </div>
        )}
        {(title.trim() || isComposing || isSubmitting) && (
          <DsButton
            variant="primary"
            size="sm"
            disabled={isSubmitting}
            // Gboard 可能把最后一个英文单词保留为组字。此时让浏览器先结束组字，
            // Input 将完整文本交回表单，再由 click 提交。普通录入始终保留键盘焦点。
            onMouseDown={(e) => { if (!isComposing) e.preventDefault(); }}
            onClick={handleSubmit}
            className="order-3 h-7 flex-shrink-0 text-xs transition-[transform,background-color,border-color,color] duration-150 active:scale-95 motion-reduce:transition-none motion-reduce:active:scale-100 sm:order-none"
          >
            {t('todo:actions.add')}
          </DsButton>
        )}
      </div>

      {receipt && (
        <SavedTaskReceipt
          key={receipt.item.id}
          receipt={receipt}
          listName={lists.find((list) => list.id === receipt.item.todoListId)?.title}
          disabled={isSubmitting}
          onUndo={undoAdd}
        />
      )}
      {failures}
      {isExpanded && (
        <div className="flex flex-wrap items-center gap-2 px-4 pb-2 sm:pl-[3.1rem] sm:pr-6">
          <SegmentedControl<TodoPriority>
            ariaLabel={t('todo:fields.priority')}
            value={finalPriority}
            onValueChange={(next) => {
              patch({ priority: next });
              removeTokenSpans(parsed.tokens.filter((tk) => tk.type === 'priority'), false);
            }}
            size="compact"
            className="max-w-full overflow-x-auto"
            itemClassName="!h-auto !px-2 !py-0.5 text-xs font-medium [@media(pointer:coarse)]:!min-w-[var(--touch-target-size)]"
            options={(['none', 'low', 'medium', 'high', 'urgent'] as TodoPriority[]).map((p) => {
              const config = PRIORITY_CONFIG[p];
              const isActive = finalPriority === p;
              return {
                value: p,
                title: t(config.labelKey),
                label: (
                  <span className={isActive ? config.color : ''}>{t(config.labelKey)}</span>
                ),
              };
            })}
          />

          <div className="flex max-w-full items-center gap-1.5 rounded-md px-2 transition-colors hover:bg-foreground/[0.06]">
            <Calendar size={13} className="text-muted-foreground" />
            <Input
              type="date"
              aria-label={t('todo:fields.dueDate')}
              value={finalDueDate ?? ''}
              onChange={(e) => {
                if (!e.target.value) {
                  clearDate(false);
                  return;
                }
                patch({ dueDate: e.target.value });
                removeTokenSpans(parsed.tokens.filter((tk) => tk.type === 'date'), false);
              }}
              className="h-auto min-h-0 w-auto min-w-0 cursor-pointer border-0 !bg-transparent !p-0 text-xs shadow-none focus-visible:ring-0 [@media(pointer:coarse)]:text-base"
            />
          </div>

          <span className="ml-auto hidden font-mono text-2xs text-muted-foreground/55 sm:inline [@media(pointer:coarse)]:hidden">
            {t('todo:quickAdd.continuousHint')}
          </span>
        </div>
      )}
    </div>
  );
};
