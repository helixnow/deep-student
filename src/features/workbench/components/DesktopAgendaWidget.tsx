import React, {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowRight,
  CaretDown,
  CaretLeft,
  CaretRight,
  CaretUp,
  Check,
  Plus,
} from '@phosphor-icons/react';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { DsButton } from '@/components/ui/DsButton';
import { ExamReadinessHud, useSprintLauncherSnapshot } from '@/components/exam-sprint';
import type { TodoItem } from '@/features/todo/types';
import { useLocalDateKey } from '@/hooks/useLocalDateKey';
import { formatLocalDateKey as formatDay } from '@/shared/utils/localDate';
import { AgendaLoadFeedback } from './AgendaLoadFeedback';
import { workbenchBus } from '../core/workbenchBus';
import { useWindowStore } from '../core/windowStore';
import { WallpaperReplica } from '../core/liquidGlassLens';
import { useAdaptiveGlassTone } from '../core/useAdaptiveGlassTone';
import { useWorkbenchGestures } from '../hooks/useWorkbenchGestures';
import {
  captureTodoAgendaTarget,
  completeTodoAgendaItem,
  getTodoAgendaSnapshot,
  subscribeTodoAgenda,
} from '../apps/system/todoAgendaSource';
import { useDesktopWidgetCollapsed } from './desktopWidgetCollapse';
import './DesktopAgendaWidget.css';

const CALENDAR_DAY_COUNT = 42;
const MAX_AGENDA_ITEMS = 4;

export function formatLocalDateKey(date: Date): string {
  return formatDay(date);
}

function addLocalDays(date: Date, amount: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + amount);
}

function addLocalMonths(date: Date, amount: number): Date {
  const lastDay = new Date(date.getFullYear(), date.getMonth() + amount + 1, 0).getDate();
  return new Date(
    date.getFullYear(),
    date.getMonth() + amount,
    Math.min(date.getDate(), lastDay),
  );
}

export function buildCalendarDays(month: Date): Date[] {
  const first = new Date(month.getFullYear(), month.getMonth(), 1);
  const mondayOffset = (first.getDay() + 6) % 7;
  const start = addLocalDays(first, -mondayOffset);
  return Array.from({ length: CALENDAR_DAY_COUNT }, (_, index) => addLocalDays(start, index));
}

function priorityRank(item: TodoItem): number {
  return { urgent: 0, high: 1, medium: 2, low: 3, none: 4 }[item.priority];
}

function agendaSort(a: TodoItem, b: TodoItem): number {
  if (a.dueTime !== b.dueTime) {
    if (!a.dueTime) return 1;
    if (!b.dueTime) return -1;
    return a.dueTime.localeCompare(b.dueTime);
  }
  return priorityRank(a) - priorityRank(b);
}

export const DesktopAgendaWidget: React.FC = React.memo(() => {
  const { t, i18n } = useTranslation('workbench');
  const [collapsed, toggleCollapsed] = useDesktopWidgetCollapsed('agenda');
  const { readiness: sprintReadiness } = useSprintLauncherSnapshot();
  const snapshot = useSyncExternalStore(
    subscribeTodoAgenda,
    getTodoAgendaSnapshot,
    getTodoAgendaSnapshot,
  );
  // The selected date owns the visible month. Only a selection on today rolls over at midnight.
  const todayKey = useLocalDateKey();
  const [selectedKey, setSelectedKey] = useState(todayKey);
  const selectedMonth = selectedKey.slice(0, 7);
  // Keep calendar keys across renders, not instants created in a previous time zone.
  const visibleMonth = new Date(`${selectedMonth}-01T12:00:00`);
  const [itemLimit, setItemLimit] = useState(MAX_AGENDA_ITEMS);
  const itemPrefix = React.useId();
  const pendingListFocus = useRef<{ index: number; selector: string } | null>(null);
  const [completingId, setCompletingId] = useState<string | null>(null);
  const previousTodayKey = useRef(todayKey);
  const widgetRef = useRef<HTMLElement | null>(null);
  const openingItem = useRef<{ id: string } | null>(null);
  useAdaptiveGlassTone(widgetRef);
  const pendingDayFocusRef = useRef<string | null>(null);
  const swipeCommittedRef = useRef(false);

  useLayoutEffect(() => {
    const previous = previousTodayKey.current;
    previousTodayKey.current = todayKey;
    if (previous === todayKey || selectedKey !== previous) return;
    if (widgetRef.current?.querySelector('.wb-agenda-day:focus')) pendingDayFocusRef.current = todayKey;
    setSelectedKey(todayKey);
    setItemLimit(MAX_AGENDA_ITEMS);
  }, [todayKey, selectedKey]);

  // macOS Tahoe widget 语义：前景有可见窗口时桌面小组件半透明淡出，
  // 空桌面（或全部最小化）时恢复实体；hover 时临时恢复可读（CSS 处理）。
  const hasVisibleWindows = useWindowStore((s) => {
    for (const win of Object.values(s.windows)) {
      if (!win.minimized) return true;
    }
    return false;
  });

  const locale = i18n.language?.startsWith('zh') ? 'zh-CN' : 'en-US';
  const calendarDays = buildCalendarDays(visibleMonth);
  const dayFormatter = new Intl.DateTimeFormat(locale, { dateStyle: 'full' });
  const listsById = useMemo(
    () => new Map(snapshot.lists.map((list) => [list.id, list])),
    [snapshot.lists],
  );
  const itemsByDate = useMemo(() => {
    const result = new Map<string, TodoItem[]>();
    for (const item of snapshot.items) {
      if (!item.dueDate) continue;
      const bucket = result.get(item.dueDate) ?? [];
      bucket.push(item);
      result.set(item.dueDate, bucket);
    }
    for (const bucket of result.values()) bucket.sort(agendaSort);
    return result;
  }, [snapshot.items]);

  const selectedItems = itemsByDate.get(selectedKey) ?? [];
  const overdueItems = selectedKey === todayKey
    ? snapshot.items.filter((item) => Boolean(item.dueDate && item.dueDate < todayKey))
    : [];
  const allItems = [...overdueItems, ...selectedItems];
  const agendaItems = allItems.slice(0, itemLimit);
  const hiddenCount = allItems.length - agendaItems.length;

  const monthLabel = new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: 'long',
  }).format(visibleMonth);
  const selectedDate = new Date(`${selectedKey}T00:00:00`);
  const selectedLabel = new Intl.DateTimeFormat(locale, {
    month: 'long',
    day: 'numeric',
    weekday: 'short',
  }).format(selectedDate);
  const weekdayLabels = useMemo(() => {
    const monday = new Date(2024, 0, 1);
    return Array.from({ length: 7 }, (_, index) =>
      new Intl.DateTimeFormat(locale, { weekday: 'narrow' }).format(addLocalDays(monday, index)),
    );
  }, [locale]);

  const selectDate = useCallback((key: string, moveFocus = false) => {
    if (key === selectedKey) return;
    openingItem.current = null;
    if (moveFocus) pendingDayFocusRef.current = key;
    setItemLimit(MAX_AGENDA_ITEMS);
    setSelectedKey(key);
  }, [selectedKey]);

  useLayoutEffect(() => {
    if (pendingDayFocusRef.current !== selectedKey) return;
    pendingDayFocusRef.current = null;
    widgetRef.current?.querySelector<HTMLButtonElement>('.wb-agenda-day[aria-selected="true"]')?.focus();
  }, [selectedKey]);

  useLayoutEffect(() => {
    const target = pendingListFocus.current;
    if (!target) return;
    pendingListFocus.current = null;
    const buttons = widgetRef.current?.querySelectorAll<HTMLButtonElement>(target.selector);
    const next = buttons?.[Math.min(target.index, buttons.length - 1)];
    (next ?? widgetRef.current?.querySelector<HTMLButtonElement>('.wb-agenda-day[aria-selected="true"]'))?.focus();
  }, [snapshot.items, itemLimit]);

  const changeMonth = (amount: number) => {
    const next = formatLocalDateKey(addLocalMonths(visibleMonth, amount));
    selectDate(next.slice(0, 7) === todayKey.slice(0, 7) ? todayKey : next);
  };

  const handleDayKeyDown = useCallback((
    event: React.KeyboardEvent<HTMLButtonElement>,
    day: Date,
  ) => {
    let next: Date | null = null;
    switch (event.key) {
      case 'ArrowLeft': next = addLocalDays(day, -1); break;
      case 'ArrowRight': next = addLocalDays(day, 1); break;
      case 'ArrowUp': next = addLocalDays(day, -7); break;
      case 'ArrowDown': next = addLocalDays(day, 7); break;
      case 'PageUp': next = addLocalMonths(day, -1); break;
      case 'PageDown': next = addLocalMonths(day, 1); break;
      case 'Home': next = new Date(`${todayKey}T12:00:00`); break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
    selectDate(formatLocalDateKey(next), true);
  }, [selectDate, todayKey]);

  const openTodoView = useCallback(async () => {
    openingItem.current = null;
    const view = selectedKey < todayKey ? 'overdue' : selectedKey === todayKey ? 'today' : 'upcoming';
    await workbenchBus.activateDetailed({
      typeId: 'todo',
      instanceKey: null,
      action: 'showView',
      payload: { view },
      fallbackLaunch: { typeId: 'todo', reason: 'api' },
    });
  }, [selectedKey, todayKey]);

  const openTodoItem = useCallback(async (item: TodoItem) => {
    if (openingItem.current?.id === item.id) return;
    const request = { id: item.id };
    const isCurrentTarget = captureTodoAgendaTarget(item.todoListId);
    openingItem.current = request;
    try {
      const { delivered, result } = await workbenchBus.activateDetailed({
        typeId: 'todo',
        instanceKey: null,
        action: 'showList',
        payload: { listId: item.todoListId },
        fallbackLaunch: {
          typeId: 'todo',
          reason: 'api',
          payload: { todoListId: item.todoListId },
        },
      });
      // The list can load after another navigation or after this task was removed.
      if (!widgetRef.current || openingItem.current !== request) return;
      if (!delivered || !result.handled) {
        showGlobalNotification('error', t('agenda.loadFailed'));
        return;
      }
      if (!isCurrentTarget() || !getTodoAgendaSnapshot().items.some(row =>
        row.id === item.id && row.todoListId === item.todoListId && row.dueDate === item.dueDate,
      )) return;
      await workbenchBus.activate({
        typeId: 'todo',
        instanceKey: null,
        action: 'focusItem',
        payload: { itemId: item.id },
      });
    } catch {
      if (widgetRef.current && openingItem.current === request) {
        showGlobalNotification('error', t('agenda.loadFailed'));
      }
    } finally {
      if (openingItem.current === request) openingItem.current = null;
    }
  }, [t]);

  const openQuickAdd = useCallback(async () => {
    openingItem.current = null;
    await workbenchBus.activateDetailed({
      typeId: 'todo',
      instanceKey: null,
      action: 'quickAdd',
      payload: { dueDate: selectedKey },
      fallbackLaunch: { typeId: 'todo', reason: 'api' },
    });
  }, [selectedKey]);

  const completeItem = useCallback(async (item: TodoItem) => {
    setCompletingId(item.id);
    try {
      await completeTodoAgendaItem(item.id);
    } catch (error) {
      showGlobalNotification(
        'error',
        t('agenda.completeFailed'),
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      setCompletingId(null);
    }
  }, [t]);

  useWorkbenchGestures({
    target: widgetRef,
    swipeThreshold: 36,
    // The same surface scrolls vertically through the day’s tasks.
    preventDefaultSwipe: false,
    onSwipe: (gesture) => {
      if (gesture.phase === 'start') {
        swipeCommittedRef.current = false;
        return;
      }
      if (
        gesture.phase !== 'end' ||
        swipeCommittedRef.current ||
        gesture.axis !== 'x' ||
        Math.abs(gesture.deltaX) < 52
      ) return;
      swipeCommittedRef.current = true;
      // 语义化方向（手势层已按自然滚动折算）：左滑下月、右滑上月
      changeMonth(gesture.direction === 'left' ? 1 : -1);
    },
  });

  return (
    <section
      ref={widgetRef}
      className="wb-agenda-widget wb-glass wb-glass-widget wb-glass-highlight"
      aria-label={t('agenda.label')}
      data-testid="wb-agenda-widget"
      data-wb-widget-dim={hasVisibleWindows || undefined}
      data-collapsed={collapsed || undefined}
      onClick={(event) => {
        if (event.target === event.currentTarget) void openTodoView();
      }}
    >
      <WallpaperReplica hostRef={widgetRef} variant="widget" />
      <header className="wb-agenda-header">
        <button
          type="button"
          className="wb-agenda-month"
          onClick={() => selectDate(todayKey)}
          title={t('agenda.backToToday')}
        >
          <span className="wb-agenda-month-copy">
            <strong>{monthLabel}</strong>
            {snapshot.updatedAt > 0 && <small>{t('agenda.pendingCount', { count: snapshot.items.length })}</small>}
          </span>
        </button>
        <div className="wb-agenda-header-actions">
          <button
            type="button"
            className="wb-agenda-icon-button"
            onClick={() => changeMonth(-1)}
            aria-label={t('agenda.previousMonth')}
            title={t('agenda.previousMonth')}
          >
            <CaretLeft size={15} weight="bold" />
          </button>
          <button
            type="button"
            className="wb-agenda-icon-button"
            onClick={() => changeMonth(1)}
            aria-label={t('agenda.nextMonth')}
            title={t('agenda.nextMonth')}
          >
            <CaretRight size={15} weight="bold" />
          </button>
          <button
            type="button"
            className="wb-agenda-icon-button wb-agenda-add-button"
            onClick={() => void openQuickAdd()}
            aria-label={t('agenda.quickAdd')}
            title={t('agenda.quickAdd')}
          >
            <Plus size={16} weight="bold" />
          </button>
          <button
            type="button"
            className="wb-agenda-icon-button wb-agenda-collapse-button"
            data-testid="wb-agenda-collapse"
            onClick={toggleCollapsed}
            aria-expanded={!collapsed}
            aria-label={collapsed ? t('desktopWidgets.expand') : t('desktopWidgets.collapse')}
            title={collapsed ? t('desktopWidgets.expand') : t('desktopWidgets.collapse')}
          >
            {collapsed ? <CaretDown size={15} weight="bold" /> : <CaretUp size={15} weight="bold" />}
          </button>
        </div>
      </header>

      <div className="wb-agenda-calendar" role="grid" aria-label={monthLabel}>
        <div className="wb-agenda-weekdays" role="row">
          {weekdayLabels.map((label, index) => (
            <span key={`${label}-${index}`} role="columnheader">{label}</span>
          ))}
        </div>
        <div className="wb-agenda-days" key={selectedMonth}>
          {Array.from({ length: CALENDAR_DAY_COUNT / 7 }, (_, week) => (
            <div className="wb-agenda-week" role="row" key={week}>
              {calendarDays.slice(week * 7, week * 7 + 7).map((day) => {
                const key = formatLocalDateKey(day);
                const dayItems = itemsByDate.get(key) ?? [];
                const isCurrentMonth = day.getMonth() === visibleMonth.getMonth();
                const isToday = key === todayKey;
                const isSelected = key === selectedKey;
                const isExamDate = Boolean(sprintReadiness?.examDate && key === sprintReadiness.examDate);
                return (
                  <DsButton
                    type="button"
                    variant="ghost"
                    size="sm"
                    role="gridcell"
                    key={key}
                    className="wb-agenda-day !h-auto !p-0"
                    data-outside={!isCurrentMonth || undefined}
                    data-today={isToday || undefined}
                    data-selected={isSelected || undefined}
                    data-exam-date={isExamDate || undefined}
                    data-date={key}
                    tabIndex={isSelected ? 0 : -1}
                    aria-selected={isSelected}
                    aria-current={isToday ? 'date' : undefined}
                    aria-label={dayItems.length > 0
                      ? t('agenda.datePendingCount', { date: dayFormatter.format(day), count: dayItems.length })
                      : dayFormatter.format(day)}
                    onClick={() => selectDate(key, true)}
                    onKeyDown={(event) => handleDayKeyDown(event, day)}
                  >
                    <span>{day.getDate()}</span>
                    {isExamDate ? (
                      <span className="wb-agenda-exam-dot" aria-hidden="true" />
                    ) : null}
                    <span className="wb-agenda-day-dots" aria-hidden="true">
                      {dayItems.slice(0, 3).map((item) => (
                        <i key={item.id} />
                      ))}
                    </span>
                  </DsButton>
                );
              })}
            </div>
          ))}
        </div>
      </div>

      <div className="wb-agenda-divider" />

      {!collapsed ? <ExamReadinessHud variant="agenda-strip" /> : null}

      <div className="wb-agenda-list-header">
        <div>
          <strong>{selectedLabel}</strong>
          {selectedKey === todayKey && overdueItems.length > 0 ? (
            <span className="wb-agenda-overdue-count">
              {t('agenda.overdueCount', { count: overdueItems.length })}
            </span>
          ) : null}
        </div>
        <button type="button" className="wb-agenda-open-button" onClick={() => void openTodoView()}>
          {t('agenda.openTodo')}
          <ArrowRight size={13} weight="bold" />
        </button>
      </div>

      <div className="wb-agenda-list" aria-live="polite" aria-busy={snapshot.isLoading}>
        <AgendaLoadFeedback snapshot={snapshot} className="wb-agenda-error" />
        {agendaItems.length === 0 ? snapshot.updatedAt > 0 && snapshot.error === null && (
          <button
            type="button"
            className="wb-agenda-empty wb-agenda-empty-action"
            data-agenda-entry
            onClick={() => void openTodoView()}
          >
            <Check size={16} weight="bold" />
            <span>{t('agenda.clear')}</span>
            <ArrowRight className="wb-agenda-empty-arrow" size={13} weight="bold" />
          </button>
        ) : (
          agendaItems.map((item, index) => {
            const overdue = Boolean(item.dueDate && item.dueDate < todayKey);
            const list = listsById.get(item.todoListId);
            return (
              <div className="wb-agenda-item" key={item.id} data-overdue={overdue || undefined}>
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={completingId === item.id}
                  className="wb-agenda-check"
                  aria-describedby={`${itemPrefix}-${index}`}
                  onKeyDown={event => {
                    if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
                  }}
                  disabled={completingId === item.id}
                  onClick={(event) => {
                    event.stopPropagation();
                    if (event.currentTarget === document.activeElement) {
                      pendingListFocus.current = { index, selector: '.wb-agenda-check' };
                    }
                    void completeItem(item);
                  }}
                  aria-label={t('agenda.completeCheckbox', { defaultValue: '标记此待办完成' })}
                  title={t('agenda.completeCheckbox', { defaultValue: '标记此待办完成' })}
                >
                  <span>
                    {completingId === item.id ? <Check size={9} weight="bold" /> : null}
                  </span>
                </button>
                {/* title 提示：标题溢出省略时仍可悬停查看全文 */}
                <button
                  type="button"
                  className="wb-agenda-item-main"
                  id={`${itemPrefix}-${index}`}
                  data-agenda-entry
                  title={item.title}
                  onClick={() => void openTodoItem(item)}
                >
                  <span className="wb-agenda-item-title">{item.title}</span>
                  <span className="wb-agenda-item-meta">
                    <span>{list?.title ?? t('agenda.unknownList')}</span>
                    <span>·</span>
                    <time>{overdue
                      ? [item.dueDate, item.dueTime].filter(Boolean).join(' ')
                      : item.dueTime || t('agenda.allDay')}</time>
                  </span>
                </button>
              </div>
            );
          })
        )}
      </div>
      {!collapsed && hiddenCount > 0 ? (
        <DsButton
          type="button"
          variant="ghost"
          size="sm"
          className="wb-agenda-more !h-auto"
          onClick={() => {
            pendingListFocus.current = { index: itemLimit, selector: '.wb-agenda-item-main' };
            setItemLimit(limit => limit + MAX_AGENDA_ITEMS);
          }}
        >
          {t('agenda.more', { count: hiddenCount })}
        </DsButton>
      ) : null}
    </section>
  );
});

DesktopAgendaWidget.displayName = 'DesktopAgendaWidget';

export default DesktopAgendaWidget;
