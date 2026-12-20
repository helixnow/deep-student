/**
 * SubtaskSection — 详情面板子任务区
 *
 * - 分区标题带 SVG 完成度圆环（done/total）；勾选后圆环 + 计数联动弹跳（级联进度反馈）
 * - 子任务拖拽排序：把手触发（不与行点击冲突），拖拽中投影抬升；
 *   持久化走 store.reorderSubtasks（内部全量精确覆盖 + 乐观重排 +
 *   失败回滚 + 静默校准 + 错误通知），本地只维护拖拽期间的实时顺序
 * - 子任务增删经 framer-motion 高度展开/收合动效（AI 拆解结果同路径渐入）
 * - 勾选完成复用列表的 todo-check-pop 弹性动效
 * - Enter 连续添加保持输入框焦点；「转为独立任务」内联操作（parentId 置空）
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AnimatePresence,
  Reorder,
  motion,
  useDragControls,
  useReducedMotion,
} from 'framer-motion';
import {
  ArrowLineUp,
  ArrowDown,
  ArrowUp,
  CaretRight,
  DotsThree,
  Check,
  CircleNotch,
  DotsSixVertical,
  ListPlus,
  Plus,
  X,
} from '@phosphor-icons/react';
import { cn } from '@/utils/cn';
import { getErrorMessage } from '@/utils/errorUtils';
import { DsButton } from '@/components/ui/DsButton';
import { AppMenu, AppMenuContent, AppMenuItem, AppMenuTrigger } from '@/components/ui/app-menu/AppMenu';
import { useTodoSubmission } from '../useTodoSubmission';
import { useTodoRowMenu } from '../../useTodoRowMenu';
import { Input } from '@/components/ui/shad/Input';
import { springSoft, tweenFast } from '@/styles/motion-springs';
import { useTodoStore } from '../../../stores/useTodoStore';
import { aiBreakdownTodo } from '../../../api';
import type { TodoItem } from '../../../types';
import { InlineReveal } from './InlineReveal';
import { ProgressRing } from './ProgressRing';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { registerEventEntries } from '@/hooks/useEventRegistry';

/** 勾选弹性动效时长（todo-check-pop 为 260ms，留缓冲后复位状态） */
const CHECK_POP_MS = 300;

/** 内联错误提示自动收起时长 */
const ERROR_DISMISS_MS = 5000;

/* ------------------------------------------------------------------ */

const SubtaskRow: React.FC<{
  sub: TodoItem;
  popId: string | null;
  reducedMotion: boolean;
  onToggle: (sub: TodoItem) => void;
  onOpen: (id: string) => void;
  onPromote: (id: string) => void;
  onDelete: (id: string) => void;
  index: number;
  count: number;
  dropEdge?: 'top' | 'bottom';
  onMove: (index: number, target: number) => void;
  onDragStart: () => void;
  onDragEnd: (event?: MouseEvent | TouchEvent | PointerEvent) => void;
}> = ({ sub, popId, reducedMotion, onToggle, onOpen, onPromote, onDelete, index, count, onMove, dropEdge, onDragStart, onDragEnd }) => {
  const { t } = useTranslation(['todo']);
  const dragControls = useDragControls();
  const [dragging, setDragging] = useState(false);
  const { touch, trigger, bind } = useTodoRowMenu(dragging);
  useEffect(() => {
    if (!dragging) return;
    const cancel = (event: Event) => {
      if ((event as KeyboardEvent).key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      dragControls.cancel();
      setDragging(false);
      onDragEnd();
    };
    return registerEventEntries([
      { target: 'window', type: 'keydown', listener: cancel, options: true },
    ]);
  }, [dragControls, dragging, onDragEnd]);
  const isCompleted = sub.status === 'completed';

  return (
    <Reorder.Item
      as="div"
      value={sub.id}
      dragListener={false}
      dragControls={dragControls}
      onDragStart={() => { setDragging(true); onDragStart(); }}
      onDragEnd={(event) => { setDragging(false); onDragEnd(event); }}
      layout={reducedMotion ? undefined : 'position'}
      initial={reducedMotion ? false : { opacity: 0, y: -4 }}
      animate={{ opacity: 1, y: 0 }}
      exit={reducedMotion ? undefined : { opacity: 0 }}
      transition={reducedMotion ? { duration: 0 } : { ...springSoft, opacity: tweenFast }}
      whileDrag={{
        scale: reducedMotion ? 1 : 0.92,
        boxShadow: reducedMotion ? 'none' : '0 4px 16px rgba(0,0,0,0.14)',
        zIndex: 30,
      }}
      className="relative overflow-visible rounded-[var(--radius-shell-control)] bg-transparent"
    >
      {dropEdge && (
        <span aria-hidden className={cn('pointer-events-none absolute inset-x-1 h-px bg-foreground/30', dropEdge === 'top' ? 'top-0' : 'bottom-0')} />
      )}
      <div
        data-testid={`subtask-row-${sub.id}`}
        data-completed={isCompleted ? 'true' : 'false'}
        className="group/subtask flex items-center gap-2 [@media(pointer:coarse)]:gap-0 rounded-[var(--radius-shell-control)] px-1.5 py-1.5 [@media(pointer:coarse)]:min-h-11 transition-colors duration-150 hover:bg-[color:var(--interactive-hover)]"
      >
        {/* 拖拽把手：hover 常显、触屏淡显；不与勾选冲突 */}
        <span
          onPointerDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
            dragControls.start(e);
          }}
          onClick={(e) => e.stopPropagation()}
          aria-hidden="true"
          className="flex h-4 w-3.5 flex-shrink-0 cursor-grab touch-none items-center justify-center text-muted-foreground/0 transition-colors duration-150 active:cursor-grabbing group-hover/subtask:text-muted-foreground/60 [@media(pointer:coarse)]:text-muted-foreground/40 [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11"
        >
          <DotsSixVertical size={13} weight="bold" />
        </span>

        {/* 独立可交互复选框：清晰勾选态 / 未勾选边框对比度 / role=checkbox */}
        <button
          type="button"
          role="checkbox"
          aria-checked={isCompleted}
          data-state={isCompleted ? 'checked' : 'unchecked'}
          data-testid={`subtask-checkbox-${sub.id}`}
          onClick={(e) => {
            e.stopPropagation();
            onToggle(sub);
          }}
          className="flex shrink-0 items-center justify-center rounded focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:size-11"
          aria-label={
            isCompleted
              ? `${t('todo:actions.markPending')}: ${sub.title}`
              : `${t('todo:actions.markCompleted')}: ${sub.title}`
          }
        >
          <span className={cn(
            'flex h-4 w-4 items-center justify-center rounded-[4px] border-[1.5px] transition-colors duration-150',
            isCompleted
              ? 'border-[color:hsl(var(--success))] bg-[color:hsl(var(--success))] text-[color:hsl(var(--success-foreground,0_0%_100%))]'
              : 'border-muted-foreground/65 bg-background hover:border-[color:hsl(var(--primary))] hover:bg-[color:hsl(var(--primary))]/10',
            popId === sub.id && 'todo-check-pop',
          )}>
            {isCompleted && <Check size={11} weight="bold" aria-hidden="true" />}
          </span>
        </button>

        {/* 与主任务一致，点标题查看详情，只有勾选框改变完成状态。 */}
        <button
          type="button"
          {...bind}
          onClick={(e) => {
            e.stopPropagation();
            onOpen(sub.id);
          }}
          className={cn(
            'min-w-0 flex-1 bg-transparent p-0 text-left focus:outline-none focus-visible:underline max-md:min-h-11 [@media(pointer:coarse)]:min-h-11',
            touch && 'select-none [-webkit-touch-callout:none]',
          )}
          title={t('todo:subtasks.openDetail')}
        >
          <span
            data-testid={`subtask-title-${sub.id}`}
            className={cn(
              'block whitespace-normal [overflow-wrap:anywhere] text-ui transition-colors duration-150',
              isCompleted
                ? 'text-muted-foreground line-through'
                : 'text-foreground',
            )}
          >
            {sub.title}
          </span>
        </button>

        <AppMenu className={touch ? 'sr-only !absolute right-1.5 focus-within:not-sr-only focus-within:!relative' : undefined}>
          <AppMenuTrigger asChild ref={trigger}>
            <DsButton variant="ghost" size="sm" iconOnly
              className="shrink-0 [@media(pointer:coarse)]:!size-11"
              aria-label={t('todo:subtasks.actions', { title: sub.title })}>
              <DotsThree size={16} weight="bold" />
            </DsButton>
          </AppMenuTrigger>
          <AppMenuContent align="end">
            <AppMenuItem icon={<CaretRight />} onClick={() => onOpen(sub.id)}>
              {t('todo:subtasks.openDetail')}
            </AppMenuItem>
            <AppMenuItem icon={<ArrowUp />} onClick={() => onMove(index, index - 1)} disabled={index === 0}>
              {t('todo:subtasks.up')}
            </AppMenuItem>
            <AppMenuItem icon={<ArrowDown />} onClick={() => onMove(index, index + 1)} disabled={index === count - 1}>
              {t('todo:subtasks.down')}
            </AppMenuItem>
            <AppMenuItem icon={<ArrowLineUp />} onClick={() => onPromote(sub.id)}>
              {t('todo:subtasks.promote')}
            </AppMenuItem>
            <AppMenuItem destructive icon={<X />} onClick={() => onDelete(sub.id)}>
              {t('todo:actions.deleteItem')}
            </AppMenuItem>
          </AppMenuContent>
        </AppMenu>
      </div>
    </Reorder.Item>
  );
};

/* ------------------------------------------------------------------ */

export const SubtaskSection: React.FC<{
  item: TodoItem;
  subtasks: TodoItem[];
}> = ({ item, subtasks }) => {
  const { t } = useTranslation(['todo']);
  const prefersReducedMotion = useReducedMotion() ?? false;
  const toggleItem = useTodoStore((s) => s.toggleItem);
  const deleteItem = useTodoStore((s) => s.deleteItem);
  const selectItem = useTodoStore((s) => s.selectItem);
  const { draft: { title: draft }, patch, submit, isSubmitting, failures } = useTodoSubmission(`parent:${item.id}`);
  const updateItem = useTodoStore((s) => s.updateItem);
  const reorderSubtasks = useTodoStore((s) => s.reorderSubtasks);
  const reloadCurrentView = useTodoStore((s) => s.reloadCurrentView);

  const [aiBreaking, setAiBreaking] = useState(false);
  const [inlineError, setInlineError] = useState<string | null>(null);
  const [popId, setPopId] = useState<string | null>(null);
  const popTimerRef = useRef<number | null>(null);
  const errorTimerRef = useRef<number | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    return () => {
      if (popTimerRef.current !== null) window.clearTimeout(popTimerRef.current);
      if (errorTimerRef.current !== null) window.clearTimeout(errorTimerRef.current);
    };
  }, []);

  const showInlineError = useCallback((message: string) => {
    if (errorTimerRef.current !== null) window.clearTimeout(errorTimerRef.current);
    setInlineError(message);
    errorTimerRef.current = window.setTimeout(() => {
      errorTimerRef.current = null;
      setInlineError(null);
    }, ERROR_DISMISS_MS);
  }, []);

  // ===== 本地排序（仅拖拽期间的实时顺序；持久化/回滚/校准由 store 统一处理） =====
  const propIds = useMemo(() => subtasks.map((s) => s.id), [subtasks]);
  const [orderIds, setOrderIds] = useState<string[]>(propIds);
  // dragEnd 时读最新顺序（onReorder 的 setState 与 pointerup 同帧竞态防御）
  const orderIdsRef = useRef(orderIds);
  orderIdsRef.current = orderIds;
  // 拖拽进行中不采纳外部顺序（否则静默校准落地会让列表在指针下跳动）
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const draggingRef = useRef(false);

  // store 顺序是唯一权威（reorderSubtasks 乐观重排即时生效、失败回滚、
  // 静默校准带回服务端真序）：非拖拽期间本地顺序始终跟随 props
  useEffect(() => {
    if (draggingRef.current) return;
    setOrderIds((prev) =>
      prev.length === propIds.length && prev.every((id, i) => id === propIds[i])
        ? prev
        : propIds,
    );
  }, [propIds]);

  const byId = useMemo(() => new Map(subtasks.map((s) => [s.id, s])), [subtasks]);
  const orderedSubtasks = useMemo(
    () => orderIds.map((id) => byId.get(id)).filter((s): s is TodoItem => Boolean(s)),
    [orderIds, byId],
  );

  // 连续快速拖拽时串行提交，避免 store 内「拉全量 + 精确覆盖」两次在途交错
  const persistChainRef = useRef<Promise<void>>(Promise.resolve());

  const persistOrder = useCallback((next: string[]) => {
    persistChainRef.current = persistChainRef.current.then(async () => {
      // 先等已排队的排序写完，再判断本次是否原地放下。
      const current = useTodoStore.getState().items.filter((i) => i.parentId === item.id);
      if (next.length === current.length && next.every((id, i) => id === current[i].id)) return;
      // 失败回滚及提示由 store 处理，后续移动仍可继续。
      await reorderSubtasks(item.id, next).catch(() => undefined);
    });
  }, [item.id, reorderSubtasks]);

  const changeOrder = (ids: string[]) => {
    orderIdsRef.current = ids;
    setOrderIds(ids);
  };
  const handleMove = (index: number, target: number) => {
    if (target < 0 || target >= orderIds.length) return;
    const next = orderIds.slice();
    next.splice(target, 0, ...next.splice(index, 1));
    changeOrder(next);
    persistOrder(next);
  };
  const handleDragEnd = useCallback((event?: MouseEvent | TouchEvent | PointerEvent) => {
    draggingRef.current = false;
    setDraggedId(null);
    const bounds = listRef.current?.getBoundingClientRect();
    const point = event && ('changedTouches' in event ? event.changedTouches[0] : event);
    if (!point || event?.type === 'pointercancel' || !bounds || point.clientX < bounds.left ||
        point.clientX > bounds.right || point.clientY < bounds.top || point.clientY > bounds.bottom) {
      setOrderIds(propIds);
      return;
    }
    persistOrder(orderIdsRef.current);
  }, [persistOrder, propIds]);
  const origin = draggedId ? propIds.indexOf(draggedId) : -1;
  const destination = draggedId ? orderIds.indexOf(draggedId) : -1;
  const doneCount = orderedSubtasks.filter((s) => s.status === 'completed').length;
  const totalCount = orderedSubtasks.length;
  const progressPercent = totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0;

  // ===== 级联进度反馈：完成数上升时圆环 + 计数弹跳 =====
  const prevDoneRef = useRef(doneCount);
  const [progressPulse, setProgressPulse] = useState(0);
  useEffect(() => {
    if (doneCount > prevDoneRef.current) {
      setProgressPulse((n) => n + 1);
    }
    prevDoneRef.current = doneCount;
  }, [doneCount]);

  const handleToggle = useCallback(
    (sub: TodoItem) => {
      if (sub.status !== 'completed') {
        if (popTimerRef.current !== null) window.clearTimeout(popTimerRef.current);
        setPopId(sub.id);
        popTimerRef.current = window.setTimeout(() => {
          popTimerRef.current = null;
          setPopId(null);
        }, CHECK_POP_MS);
      }
      void toggleItem(sub.id);
    },
    [toggleItem],
  );

  const handleAdd = () => {
    const trimmed = draft.trim();
    if (!trimmed || isSubmitting) return;
    patch({ title: '' });
    inputRef.current?.focus();
    void submit({ input: { todoListId: item.todoListId, title: trimmed, parentId: item.id } });
  };

  /** 转为独立任务：parentId 置空（后端 Some("") 语义 = 清空为 NULL） */
  const handlePromote = useCallback(
    (subId: string) => {
      void updateItem({ id: subId, parentId: '' });
    },
    [updateItem],
  );

  const handleAiBreakdown = useCallback(async () => {
    if (aiBreaking) return;
    setAiBreaking(true);
    setInlineError(null);
    try {
      await aiBreakdownTodo(item.id);
      // 新子任务经 reload 进入 store，行高度展开动画渐入
      await reloadCurrentView();
    } catch (err) {
      showInlineError(getErrorMessage(err));
    } finally {
      setAiBreaking(false);
    }
  }, [aiBreaking, item.id, reloadCurrentView, showInlineError]);

  return (
    <div className="space-y-1.5" data-testid="todo-subtasks-section">
      <div className="flex items-center justify-between">
        <span className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          {totalCount > 0 && (
            <motion.span
              key={progressPulse}
              initial={false}
              animate={
                prefersReducedMotion || progressPulse === 0
                  ? { scale: 1 }
                  : { scale: [1, 1.35, 1] }
              }
              transition={{ duration: 0.35, ease: [0.34, 1.56, 0.64, 1] }}
              className="flex flex-shrink-0"
            >
              <ProgressRing done={doneCount} total={totalCount} />
            </motion.span>
          )}
          {t('todo:subtasks.title')}
          {totalCount > 0 && (
            <>
              <span
                data-testid="subtask-progress-count"
                className="font-mono font-normal normal-case tabular-nums text-muted-foreground/80"
                aria-label={t('todo:detail.subtaskProgress', { done: doneCount, total: totalCount })}
              >
                {doneCount}/{totalCount}
              </span>
              <span
                data-testid="subtask-progress-percent"
                className="font-mono text-2xs font-normal normal-case tabular-nums text-muted-foreground/65"
              >
                ({progressPercent}%)
              </span>
            </>
          )}
        </span>
        <DsButton
          variant="ghost"
          size="sm"
          onClick={() => void handleAiBreakdown()}
          disabled={aiBreaking}
          title={t('todo:subtasks.aiBreakdownHint')}
        >
          {aiBreaking ? <CircleNotch size={12} className="animate-spin motion-reduce:animate-none" /> : <ListPlus size={12} />}
          {aiBreaking ? t('todo:subtasks.aiBreaking') : t('todo:subtasks.aiBreakdown')}
        </DsButton>
      </div>

      <InlineReveal open={inlineError !== null}>
        <p className="px-1 pb-1 text-xs text-[color:hsl(var(--destructive))]" role="alert">
          {inlineError}
        </p>
      </InlineReveal>

      <Reorder.Group
        axis="y"
        values={orderIds}
        ref={listRef}
        onReorder={changeOrder}
        as="div"
        className="relative"
      >
        <AnimatePresence initial={false}>
          {orderedSubtasks.map((sub, index) => (
            <SubtaskRow
              key={sub.id}
              sub={sub}
              popId={popId}
              reducedMotion={prefersReducedMotion}
              onToggle={handleToggle}
              onOpen={selectItem}
              onPromote={handlePromote}
              onDelete={(id) => void deleteItem(id)}
              index={index}
              count={totalCount}
              onMove={handleMove}
              dropEdge={destination > origin && index === destination - 1 ? 'bottom'
                : destination < origin && index === destination + 1 ? 'top' : undefined}
              onDragStart={() => { draggingRef.current = true; setDraggedId(sub.id); }}
              onDragEnd={handleDragEnd}
            />
          ))}
        </AnimatePresence>
      </Reorder.Group>
      {failures}

      <div
        className="flex cursor-text items-center gap-2 px-1"
        onClick={(e) => {
          if (!(e.target as HTMLElement | null)?.closest('button')) {
            inputRef.current?.focus();
          }
        }}
      >
        <Plus size={14} className="flex-shrink-0 text-muted-foreground/60" />
        <Input
          ref={inputRef}
          value={draft}
          onChange={(e) => patch({ title: e.target.value })}
          onKeyDown={(e) => {
            if (isComposingKeyEvent(e)) return;
            if (e.key === 'Backspace' || e.key === 'Delete') {
              e.stopPropagation();
              return;
            }
            if (e.key === 'Enter') {
              e.preventDefault();
              e.stopPropagation();
              void handleAdd();
              return;
            }
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              if (draft) {
                patch({ title: '' });
              } else {
                inputRef.current?.blur();
              }
            }
          }}
          placeholder={t('todo:subtasks.addPlaceholder')}
          className="h-7 flex-1 border-0 bg-transparent px-0 text-ui focus-visible:ring-0 placeholder:text-muted-foreground/50 [@media(pointer:coarse)]:h-11"
        />
        <DsButton
          type="button"
          variant="utility"
          size="sm"
          onClick={() => void handleAdd()}
          disabled={!draft.trim() || isSubmitting}
          aria-label={t('todo:subtasks.addButton', { defaultValue: '添加子任务' })}
          title={t('todo:subtasks.addButton', { defaultValue: '添加子任务' })}
          className="h-7 flex-shrink-0 px-2.5 text-xs [@media(pointer:coarse)]:!min-h-11"
        >
          {t('todo:subtasks.addButton', { defaultValue: '添加子任务' })}
        </DsButton>
      </div>
    </div>
  );
};

export default SubtaskSection;
