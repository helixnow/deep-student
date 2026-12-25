/**
 * TodoItemDetail — 右侧详情面板（桌面 360px 抽屉 / 移动端全屏子屏共用）
 *
 * - 本地编辑态通过 useEffect 跟随 item 字段（行内改期/改名等外部更新不再陈旧）
 * - 属性行统一 12px 圆角 + --interactive-hover 悬停；分区之间以 --border-default 分隔线呼吸
 * - 日期：内联月历（MiniCalendar，InlineReveal 展开）+ 快捷 chip（今天/明天/周末/下周一）；
 *   提醒：准点/提前 15 分/提前 1 小时预设 + datetime-local 自定义兜底
 * - 标题/备注无边框行内编辑，自动增高；标题 Enter 提交、Shift+Enter 换行；
 *   两者 Esc 还原本字段并失焦（不冒泡关面板）
 * - 键盘：面板级 Esc 收起（先收内联日历）、⌘/Ctrl+Enter 立即保存
 * - 字段保存成功后顶栏对勾闪现（SaveTick）；删除走内联二次确认（无 Dialog）
 * - 顶栏勾选复用列表的 todo-check-pop 弹性动效（todo-motion.css 归 F2，只引用类名）
 * - 重复任务必须有锚定日期：清空到期日自动回填今天并给出内联提示
 * - 卸载（关面板/切任务）时无条件冲刷防抖保存，快速切换不丢编辑、不串写（面板按 item.id 挂 key）
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useReminderBlock } from '../../reminderAvailability';
import { useTranslation } from 'react-i18next';
import {
  ArrowRight,
  ArrowsClockwise,
  Bell,
  Brain,
  Calendar,
  CaretDown,
  Check,
  CheckCircle,
  Clock,
  Flag,
  LockSimple,
  Pause,
  Play,
  Repeat,
  Tag,
  X,
} from '@phosphor-icons/react';
import { cn } from '@/lib/utils';
import { DsButton } from '@/components/ui/DsButton';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import { Input } from '@/components/ui/shad/Input';
import { Textarea } from '@/components/ui/shad/Textarea';
import {
  formatClock,
  formatPomodoroPhase,
  listPomodorosByTodo,
  POMODORO_RECORD_SAVED_EVENT,
  usePomodoroStore,
  type PomodoroRecord,
} from '@/features/pomodoro';
import { useLocalDateKey } from '@/hooks/useLocalDateKey';
import { useTodoFocus } from './useTodoFocus';
import { listAllTags } from '../../api';
import { useTodoStore } from '../../stores/useTodoStore';
import type {
  TodoItem,
  TodoPriority,
  TodoRepeatFreq,
  UpdateTodoItemInput,
} from '../../types';
import {
  PRIORITY_CONFIG,
  REPEAT_OPTIONS,
  firstWorkday,
  localToday,
  nextRepeatOccurrence,
  parseRepeatRule,
  parseTags,
  repeatRuleLabel,
  serializeRepeatRule,
} from '../../types';
import '../../styles/todo-motion.css';
import { formatDueDateLabel } from './dueDateLabel';
import { InlineReveal } from './detail/InlineReveal';
import { QuickChip } from './detail/QuickChip';
import {
  REMINDER_QUICK_OFFSETS,
  getQuickDateOptions,
  normalizeReminderValue,
  reminderFromDue,
} from './detail/quickOptions';
import { MiniCalendar } from './detail/MiniCalendar';
import { PomodoroDots } from './detail/PomodoroDots';
import { SaveTick } from './detail/SaveTick';
import { InlineConfirmDelete } from './detail/InlineConfirmDelete';
import { TagsEditor } from './detail/TagsEditor';
import { SubtaskSection } from './detail/SubtaskSection';
import { FocusHistorySection } from './detail/FocusHistorySection';
import { LinkedResourcesSection } from './detail/LinkedResourcesSection';
import { registerBackHandler, BACK_PRIORITY } from '@/app/navigation/androidBackCoordinator';
import { addTypedEventListener } from '@/events';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { useUnsavedChangesGuard } from '@/hooks/useUnsavedChangesGuard';

interface DetailDraft {
  title: string;
  description: string;
  priority: TodoPriority;
  dueDate: string;
  dueTime: string;
  reminder: string;
  estimatedPomodoros: number;
}

function isDetailDraftDirty(draft: DetailDraft, committed: DetailDraft): boolean {
  return (
    draft.title !== committed.title ||
    draft.description !== committed.description ||
    draft.priority !== committed.priority ||
    draft.dueDate !== committed.dueDate ||
    draft.dueTime !== committed.dueTime ||
    draft.reminder !== committed.reminder ||
    draft.estimatedPomodoros !== committed.estimatedPomodoros
  );
}

/** 属性行统一视觉：12px 圆角、悬停 --interactive-hover（对齐设计规范） */
const PROPERTY_ROW_CLASS =
  'flex items-center gap-3 rounded-[var(--radius-shell-control)] px-2 -mx-2 py-1.5 transition-colors duration-150 hover:bg-[color:var(--interactive-hover)]';

/** 分区分隔（统一 border-border/35 分隔线 + 呼吸间距） */
const SECTION_CLASS = 'border-t border-border/35 pt-4';

/** chip 行缩进（与属性行的标签列对齐） */
const CHIP_INDENT_CLASS = 'flex items-start gap-3 px-2 -mx-2';

/** 勾选弹性动效时长（todo-check-pop 为 260ms，留缓冲后复位状态） */
const CHECK_POP_MS = 300;

/** 内联提示自动收起时长 */
const HINT_DISMISS_MS = 4000;

/** 只有当前任务的时钟订阅秒数，避免每秒重渲染整张编辑表单。 */
function TaskFocusTime() {
  const time = usePomodoroStore((s) => s.timeLeft);
  return <span role="timer" className="font-mono tabular-nums">{formatClock(time)}</span>;
}

/**
 * TodoMainPanel 在 document 上监听的列表快捷键（j/k 导航、Space/x 勾选、
 * Delete 删除、n/「/」聚焦输入等）。面板内的按键统一阻断冒泡——
 * 否则焦点落在子任务行这类非 input/button 元素上时，Space/Delete 会
 * 误操作列表区的键盘焦点行。
 */
const LIST_HOTKEY_KEYS = new Set([
  'j',
  'k',
  'x',
  ' ',
  'Enter',
  'ArrowDown',
  'ArrowUp',
  'Delete',
  'Backspace',
  'n',
  'N',
  '/',
]);

export const TodoItemDetail: React.FC<{
  item: TodoItem;
  onClose: () => void;
  className?: string;
  /** 移动端子屏承载时隐藏右上角关闭按钮（返回统一走顶栏返回箭头/系统返回键） */
  hideCloseButton?: boolean;
  /** 可选：向宿主暴露带未保存修改守卫的关闭入口（供文档级 Esc / 移动覆盖层返回复用） */
  requestCloseRef?: React.MutableRefObject<((onConfirmClose: () => void) => boolean) | null>;
}> = ({ item, onClose, className, hideCloseButton, requestCloseRef }) => {
  const { t, i18n } = useTranslation(['todo', 'common']);
  const items = useTodoStore((s) => s.items);
  const updateItem = useTodoStore((s) => s.updateItem);
  const toggleItem = useTodoStore((s) => s.toggleItem);
  const deleteItem = useTodoStore((s) => s.deleteItem);
  const ensureSubtasksLoaded = useTodoStore((s) => s.ensureSubtasksLoaded);

  const failedText = useTodoStore((s) => s.failedTextEdits?.[item.id]);
  const discardTextEdit = useTodoStore((s) => s.discardTextEdit);
  const updateFailedTextEdit = useTodoStore((s) => s.updateFailedTextEdit);
  const refreshItem = useTodoStore((s) => s.refreshItem);
  const [title, setTitle] = useState(failedText?.title ?? item.title);
  const [description, setDescription] = useState(failedText?.description ?? item.description ?? '');
  const [priority, setPriority] = useState<TodoPriority>(item.priority as TodoPriority);
  const [dueDate, setDueDate] = useState(item.dueDate || '');
  const [dueTime, setDueTime] = useState(item.dueTime || '');
  const reminderBlock = useReminderBlock();
  const [showSettingsHelp, setShowSettingsHelp] = useState(false);
  const [reminder, setReminder] = useState(normalizeReminderValue(item.reminder));
  const [estimatedPomodoros, setEstimatedPomodoros] = useState(item.estimatedPomodoros || 0);
  const [intervalDraft, setIntervalDraft] = useState('');
  const [pomodoroHistory, setPomodoroHistory] = useState<PomodoroRecord[]>([]);
  const [historyFailed, setHistoryFailed] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyRevision, setHistoryRevision] = useState(0);
  const historySection = useRef<HTMLDivElement>(null);
  const historyRetry = useRef<HTMLButtonElement>(null);
  const historyStartPending = useRef(false);
  const focusButton = useRef<HTMLButtonElement>(null);
  const [calendarOpen, setCalendarOpen] = useState(false);
  const calendarTrigger = useRef<HTMLButtonElement>(null);
  const calendarPanel = useRef<HTMLDivElement>(null);
  const closeCalendar = useCallback(() => {
    if (calendarPanel.current?.contains(document.activeElement)) calendarTrigger.current?.focus();
    setCalendarOpen(false);
  }, []);
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  // 同步草稿快照与已提交基准：onChange 同步写入 draftRef，保证未触发重渲染或未触发 blur
  // 即发生任务切换 / 面板卸载 / 页面刷新时，handleSave 也能立即读取最新文本并落库，且不会重复提交。
  const draftRef = useRef<DetailDraft>({
    title,
    description,
    priority: item.priority as TodoPriority,
    dueDate: item.dueDate || '',
    dueTime: item.dueTime || '',
    reminder: normalizeReminderValue(item.reminder),
    estimatedPomodoros: item.estimatedPomodoros || 0,
  });
  const committedRef = useRef<DetailDraft>({ ...draftRef.current, title: item.title, description: item.description || '' });
  const [committedSnapshot, setCommittedSnapshot] = useState<DetailDraft>(() => committedRef.current);
  const syncCommitted = useCallback((patch: Partial<DetailDraft>) => {
    committedRef.current = { ...committedRef.current, ...patch };
    setCommittedSnapshot((prev) => ({ ...prev, ...patch }));
  }, []);
  // 脏编辑态冻结基准版本（updatedAt）：干净态跟随 item.updatedAt；进入脏态或冲突态后冻结，
  // 后台同步更新 props/store 时绝不静默推进，保证全保存出口携带编辑起点 expectedUpdatedAt。
  const latestItemRef = useRef<TodoItem>(item);
  latestItemRef.current = item;
  const cleanUpdatedAtRef = useRef<string>(item.updatedAt || '');
  const dirtyBaseUpdatedAtRef = useRef<string | null>(
    failedText?.baseUpdatedAt ?? (failedText ? (item.updatedAt || null) : null),
  );
  const [conflictActive, setConflictActive] = useState<boolean>(() => Boolean(failedText?.conflict));
  const conflictActiveRef = useRef(conflictActive);
  conflictActiveRef.current = conflictActive;
  const [resolvingConflict, setResolvingConflict] = useState(false);

  const freezeDirtyBaseline = useCallback(() => {
    if (dirtyBaseUpdatedAtRef.current === null && cleanUpdatedAtRef.current) {
      dirtyBaseUpdatedAtRef.current = cleanUpdatedAtRef.current;
    }
  }, []);

  const getExpectedUpdatedAt = useCallback((overrideUpdatedAt?: string): string | undefined => {
    const candidate =
      overrideUpdatedAt ??
      dirtyBaseUpdatedAtRef.current ??
      cleanUpdatedAtRef.current ??
      latestItemRef.current.updatedAt;
    return candidate && candidate.trim() ? candidate : undefined;
  }, []);

  const withExpectedUpdatedAt = useCallback(
    <T extends UpdateTodoItemInput>(payload: T, overrideUpdatedAt?: string): T & { expectedUpdatedAt?: string } => {
      const expectedUpdatedAt = getExpectedUpdatedAt(overrideUpdatedAt);
      return expectedUpdatedAt ? { ...payload, expectedUpdatedAt } : payload;
    },
    [getExpectedUpdatedAt],
  );

  const advanceBaselineAfterOwnWrite = useCallback((usedExpectedUpdatedAt?: string) => {
    const latestFromStore =
      typeof useTodoStore.getState === 'function'
        ? useTodoStore.getState().items.find((candidate) => candidate.id === latestItemRef.current.id)
        : undefined;
    const nextUpdatedAt = latestFromStore?.updatedAt || latestItemRef.current.updatedAt || '';
    if (!nextUpdatedAt) return;
    cleanUpdatedAtRef.current = nextUpdatedAt;
    if (
      dirtyBaseUpdatedAtRef.current !== null &&
      (!usedExpectedUpdatedAt || dirtyBaseUpdatedAtRef.current === usedExpectedUpdatedAt)
    ) {
      const stillDirty =
        draftRef.current.title !== committedRef.current.title ||
        draftRef.current.description !== committedRef.current.description;
      dirtyBaseUpdatedAtRef.current = stillDirty ? nextUpdatedAt : null;
    }
  }, []);

  const confirmingUnsavedRef = useRef(false);
  const lastFocusedFieldRef = useRef<HTMLElement | null>(null);
  const continueEditingBtnRef = useRef<HTMLButtonElement | null>(null);
  const deletingRef = useRef(false);

  // 面板根节点（Android 返回键的保活可见性守卫用）
  const panelRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!calendarOpen) return;
    return registerBackHandler(() => {
      // 保活守卫：todo 视图在被隐藏的 ViewLayerRenderer 保活层里仍保持挂载
      // （visibility:hidden），日历展开态也随之滞留——此时不消费返回键，
      // 交还给当前活跃视图（对照 MobileDetailOverlay 的同款守卫）
      const el = panelRef.current;
      if (!el || !el.isConnected || el.getClientRects().length === 0) return false;
      if (window.getComputedStyle(el).visibility === 'hidden') return false;
      closeCalendar();
      return true;
    }, BACK_PRIORITY.overlay);
  }, [calendarOpen, closeCalendar]);
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const descriptionRef = useRef<HTMLTextAreaElement>(null);
  const dueTimeRef = useRef<HTMLInputElement>(null);
  const reminderRef = useRef<HTMLInputElement>(null);
  const inFlightFieldCountsRef = useRef<Partial<Record<keyof DetailDraft, number>>>({});
  const [fieldSyncVersion, setFieldSyncVersion] = useState(0);

  const trackFieldWrite = useCallback(
    (fields: Array<keyof DetailDraft>, promise: Promise<boolean>): Promise<boolean> => {
      for (const field of fields) {
        inFlightFieldCountsRef.current[field] = (inFlightFieldCountsRef.current[field] ?? 0) + 1;
      }
      return promise.finally(() => {
        let settledAny = false;
        for (const field of fields) {
          const nextCount = Math.max(0, (inFlightFieldCountsRef.current[field] ?? 1) - 1);
          if (nextCount === 0) {
            delete inFlightFieldCountsRef.current[field];
            settledAny = true;
          } else {
            inFlightFieldCountsRef.current[field] = nextCount;
          }
        }
        if (settledAny) {
          setFieldSyncVersion((v) => v + 1);
        }
      });
    },
    [],
  );

  useEffect(() => {
    if (failedText?.conflict) {
      conflictActiveRef.current = true;
      setConflictActive(true);
      if (failedText.baseUpdatedAt) {
        dirtyBaseUpdatedAtRef.current = failedText.baseUpdatedAt;
      }
    }
  }, [failedText?.conflict, failedText?.baseUpdatedAt]);

  useEffect(() => {
    const nextUpdatedAt = item.updatedAt || '';
    if (!nextUpdatedAt) return;
    const textDirty =
      draftRef.current.title !== committedRef.current.title ||
      draftRef.current.description !== committedRef.current.description;
    const textFocused =
      document.activeElement === titleRef.current ||
      document.activeElement === descriptionRef.current;
    if (!textDirty && !textFocused && !failedText && !conflictActiveRef.current && dirtyBaseUpdatedAtRef.current === null) {
      cleanUpdatedAtRef.current = nextUpdatedAt;
    }
  }, [item.updatedAt, failedText]);

  // 外部更新（行内改期/改名、拖拽换象限、后台同步等）跟随 prop 刷新本地编辑态。
  // 面板按 item.id 挂 key，重挂载覆盖新任务；这里处理同一任务字段被外部改写的情况。
  // 仅保护真实脏改、正聚焦或已入 failedText 的特定字段，不阻断未编辑兄弟字段同步远端新版，
  // 确保单字段冲突后显式覆盖绝不会把未编辑的旧标题/旧描述回写覆盖远端。
  useEffect(() => {
    const prevCommitted = committedRef.current.title;
    const isTitleDirty = draftRef.current.title !== prevCommitted && draftRef.current.title !== item.title;
    if (
      failedText?.title !== undefined ||
      document.activeElement === titleRef.current ||
      isTitleDirty
    ) {
      return;
    }
    syncCommitted({ title: item.title });
    draftRef.current.title = item.title;
    setTitle(item.title);
  }, [item.title, failedText?.title, syncCommitted]);
  useEffect(() => {
    const nextDesc = item.description || '';
    const prevCommitted = committedRef.current.description;
    const isDescDirty = draftRef.current.description !== prevCommitted && draftRef.current.description !== nextDesc;
    if (
      failedText?.description !== undefined ||
      document.activeElement === descriptionRef.current ||
      isDescDirty
    ) {
      return;
    }
    syncCommitted({ description: nextDesc });
    draftRef.current.description = nextDesc;
    setDescription(nextDesc);
  }, [item.description, failedText?.description, syncCommitted]);
  useEffect(() => {
    const nextPriority = item.priority as TodoPriority;
    if ((inFlightFieldCountsRef.current.priority ?? 0) > 0 && nextPriority !== draftRef.current.priority) {
      return;
    }
    const prevCommitted = committedRef.current.priority;
    syncCommitted({ priority: nextPriority });
    if (draftRef.current.priority !== prevCommitted && draftRef.current.priority !== nextPriority) return;
    draftRef.current.priority = nextPriority;
    setPriority(nextPriority);
  }, [item.priority, fieldSyncVersion, syncCommitted]);
  useEffect(() => {
    const nextDueDate = item.dueDate || '';
    if ((inFlightFieldCountsRef.current.dueDate ?? 0) > 0 && nextDueDate !== draftRef.current.dueDate) {
      return;
    }
    const prevCommitted = committedRef.current.dueDate;
    syncCommitted({ dueDate: nextDueDate });
    if (draftRef.current.dueDate !== prevCommitted && draftRef.current.dueDate !== nextDueDate) return;
    draftRef.current.dueDate = nextDueDate;
    setDueDate(nextDueDate);
  }, [item.dueDate, fieldSyncVersion, syncCommitted]);
  useEffect(() => {
    const nextDueTime = item.dueTime || '';
    if ((inFlightFieldCountsRef.current.dueTime ?? 0) > 0 && nextDueTime !== draftRef.current.dueTime) {
      return;
    }
    const prevCommitted = committedRef.current.dueTime;
    syncCommitted({ dueTime: nextDueTime });
    if (document.activeElement === dueTimeRef.current && draftRef.current.dueTime !== nextDueTime) return;
    if (draftRef.current.dueTime !== prevCommitted && draftRef.current.dueTime !== nextDueTime) return;
    draftRef.current.dueTime = nextDueTime;
    setDueTime(nextDueTime);
  }, [item.dueTime, fieldSyncVersion, syncCommitted]);
  // 提醒归一到分钟精度（旧数据可能带秒，datetime-local 会显示为空）
  useEffect(() => {
    const nextReminder = normalizeReminderValue(item.reminder);
    if ((inFlightFieldCountsRef.current.reminder ?? 0) > 0 && nextReminder !== draftRef.current.reminder) {
      return;
    }
    const prevCommitted = committedRef.current.reminder;
    syncCommitted({ reminder: nextReminder });
    if (document.activeElement === reminderRef.current && draftRef.current.reminder !== nextReminder) return;
    if (draftRef.current.reminder !== prevCommitted && draftRef.current.reminder !== nextReminder) return;
    draftRef.current.reminder = nextReminder;
    setReminder(nextReminder);
  }, [item.reminder, fieldSyncVersion, syncCommitted]);
  useEffect(() => {
    const nextEst = item.estimatedPomodoros || 0;
    if (
      (inFlightFieldCountsRef.current.estimatedPomodoros ?? 0) > 0 &&
      nextEst !== draftRef.current.estimatedPomodoros
    ) {
      return;
    }
    const prevCommitted = committedRef.current.estimatedPomodoros;
    syncCommitted({ estimatedPomodoros: nextEst });
    if (
      draftRef.current.estimatedPomodoros !== prevCommitted &&
      draftRef.current.estimatedPomodoros !== nextEst
    ) {
      return;
    }
    draftRef.current.estimatedPomodoros = nextEst;
    setEstimatedPomodoros(nextEst);
  }, [item.estimatedPomodoros, fieldSyncVersion, syncCommitted]);

  // 标题/备注多行自动增高（overflow-hidden 的固定 rows 会截断长内容；scrollHeight===0 时保留 CSS min-h）
  useEffect(() => {
    const el = titleRef.current;
    if (!el) return;
    el.style.height = 'auto';
    if (el.scrollHeight > 0) {
      el.style.height = `${el.scrollHeight}px`;
    }
  }, [title]);
  useEffect(() => {
    const el = descriptionRef.current;
    if (!el) return;
    el.style.height = 'auto';
    if (el.scrollHeight > 0) {
      el.style.height = `${el.scrollHeight}px`;
    }
  }, [description]);

  // 中断记录不改变完成数。按保存事件补读，批量重试后事件不携带单一任务 id。
  const refreshHistory = useCallback(() => setHistoryRevision((revision) => revision + 1), []);
  // 其他窗口写入或删除的中断记录不会触发本窗口的保存事件。
  const refreshOnWake = useCallback(() => {
    if (!document.hidden) refreshHistory();
  }, [refreshHistory]);
  useEventRegistry([
    {
      target: 'window', type: POMODORO_RECORD_SAVED_EVENT, listener: (event) => {
        const id = (event as CustomEvent<{ todoItemId?: string | null }>).detail?.todoItemId;
        if (id === undefined || id === item.id) refreshHistory();
      },
    },
    { target: 'window', type: 'focus', listener: refreshOnWake },
    { target: 'window', type: 'pageshow', listener: refreshOnWake },
    { target: 'document', type: 'visibilitychange', listener: refreshOnWake },
  ], [item.id, refreshHistory, refreshOnWake]);
  useEffect(() => {
    let cancelled = false;
    setHistoryLoading(true);
    listPomodorosByTodo(item.id)
      .then((records) => {
        if (cancelled) return;
        const work = records.filter((r) => r.type === 'work');
        if (historyRetry.current && document.activeElement === historyRetry.current) {
          (work.length ? historySection : panelRef).current?.focus({ preventScroll: true });
        }
        setPomodoroHistory(work);
        setHistoryFailed(false);
      })
      .catch(() => {
        if (!cancelled) setHistoryFailed(true);
      })
      .finally(() => {
        if (!cancelled) setHistoryLoading(false);
      });
    return () => { cancelled = true; };
  }, [item.id, item.completedPomodoros, historyRevision]);

  // ===== 保存反馈：字段保存成功后顶栏对勾闪现 =====
  const [savePulse, setSavePulse] = useState(0);
  const markSaved = useCallback((saved = true) => {
    setSavePulse((n) => saved ? n + 1 : 0);
  }, []);

  // 标签直接从 item 派生（updateItem 后 store 刷新，prop 同步更新）
  const tags = useMemo(() => parseTags(item.tagsJson), [item.tagsJson]);

  // 标签自动补全词表：全库词表（listAllTags，按使用数降序；后端借道 stats 聚合，
  // 上限 100 个标签）优先，已加载条目的本地汇总作即时补充/兜底——
  // 覆盖刚创建还没进词表的、超出 100 上限的，以及词表拉取失败的场景。
  const [allTags, setAllTags] = useState<string[]>([]);
  useEffect(() => {
    let cancelled = false;
    listAllTags()
      .then((tags) => {
        if (!cancelled) setAllTags(tags);
      })
      .catch(() => {
        // 拉取失败静默降级为本地汇总（allTags 保持空）
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const tagSuggestions = useMemo(() => {
    const freq = new Map<string, number>();
    for (const it of items) {
      for (const tag of parseTags(it.tagsJson)) {
        freq.set(tag, (freq.get(tag) ?? 0) + 1);
      }
    }
    const local = [...freq.entries()].sort((a, b) => b[1] - a[1]).map(([tag]) => tag);
    if (allTags.length === 0) return local;
    const seen = new Set(allTags.map((tag) => tag.toLowerCase()));
    return [...allTags, ...local.filter((tag) => !seen.has(tag.toLowerCase()))];
  }, [items, allTags]);

  const handleTagsChange = useCallback(
    (next: string[]) => {
      const payload = withExpectedUpdatedAt({ id: item.id, tags: next });
      void updateItem(payload).then((saved) => {
        if (saved !== false) advanceBaselineAfterOwnWrite(payload.expectedUpdatedAt);
        markSaved(saved);
      });
    },
    [item.id, updateItem, markSaved, withExpectedUpdatedAt, advanceBaselineAfterOwnWrite],
  );

  // 子任务（顶层任务才显示子任务区；不支持多级嵌套）
  const subtasks = useMemo(
    () => items.filter((i) => i.parentId === item.id),
    [items, item.id],
  );
  const isSubtask = Boolean(item.parentId);
  const isCompleted = item.status === 'completed';

  // 从矩阵 / 已完成 / 搜索等视图打开父任务详情时，兜底拉取其直接子任务，
  // 保证详情面板始终能渲染每条子任务的独立勾选框与完成状态。
  useEffect(() => {
    if (isSubtask || typeof ensureSubtasksLoaded !== 'function') return;
    void ensureSubtasksLoaded(item.id, item.todoListId);
  }, [isSubtask, item.id, item.todoListId, ensureSubtasksLoaded]);

  // ===== 顶栏勾选：与列表一致的弹性勾选动效 =====
  const [checkPop, setCheckPop] = useState(false);
  const checkPopTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (checkPopTimerRef.current !== null) window.clearTimeout(checkPopTimerRef.current);
    };
  }, []);
  const handleToggleSelf = useCallback(() => {
    if (!isCompleted) {
      if (checkPopTimerRef.current !== null) window.clearTimeout(checkPopTimerRef.current);
      setCheckPop(true);
      checkPopTimerRef.current = window.setTimeout(() => {
        checkPopTimerRef.current = null;
        setCheckPop(false);
      }, CHECK_POP_MS);
    }
    void toggleItem(item.id);
  }, [isCompleted, item.id, toggleItem]);

  const { focusStatus, startFocus, taskDialog, nextFocusDuration, focusButtonEvents } =
    useTodoFocus(item, 'detail');
  const strictMode = usePomodoroStore((s) => s.settings.strictMode);
  const pauseLocked = focusStatus === 'running' && strictMode;
  const focusAction = pauseLocked
    ? t('todo:pomodoro.strictHint')
    : focusStatus === 'running'
      ? t('todo:pomodoro.controls.pause')
      : focusStatus === 'paused'
        ? t('todo:pomodoro.controls.resume')
        : t('todo:actions.startFocusSession');
  const startFromHistory = () => {
    historyStartPending.current = true;
    startFocus();
  };
  useEffect(() => {
    if (!historyStartPending.current || taskDialog) return;
    historyStartPending.current = false;
    // 成功后历史入口卸载，继续从计时按钮操作。取消时由弹窗还焦原入口。
    if (focusStatus && document.activeElement === document.body) {
      (pauseLocked ? historySection : focusButton).current?.focus({ preventScroll: true });
    }
  }, [focusStatus, pauseLocked, taskDialog]);

  // 重复规则直接从 item 派生（updateItem 后 store 刷新，prop 同步更新）
  const repeatRule = useMemo(() => parseRepeatRule(item.repeatJson), [item.repeatJson]);

  // 间隔草稿跟随规则（失焦/回车才落库，避免逐键触发后端更新）
  useEffect(() => {
    setIntervalDraft(repeatRule ? String(repeatRule.interval) : '');
  }, [repeatRule]);

  const todayKey = useLocalDateKey();
  // 下次出现预览（基于当前到期日推进一步，逾期则跳到 >= 今天）
  const nextOccurrence = useMemo(() => {
    if (!repeatRule || !item.dueDate || item.status !== 'pending') return null;
    return nextRepeatOccurrence(repeatRule, item.dueDate, todayKey);
  }, [repeatRule, item.dueDate, item.status, todayKey]);

  // ===== 重复锚定日期提示（重复任务清空到期日 → 回填今天 + 内联提示） =====
  const [repeatAnchorHint, setRepeatAnchorHint] = useState(false);
  const anchorHintTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (anchorHintTimerRef.current !== null) window.clearTimeout(anchorHintTimerRef.current);
    };
  }, []);
  const triggerRepeatAnchorHint = useCallback(() => {
    if (anchorHintTimerRef.current !== null) window.clearTimeout(anchorHintTimerRef.current);
    setRepeatAnchorHint(true);
    anchorHintTimerRef.current = window.setTimeout(() => {
      anchorHintTimerRef.current = null;
      setRepeatAnchorHint(false);
    }, HINT_DISMISS_MS);
  }, []);

  const handleRepeatChange = useCallback(
    (freq: TodoRepeatFreq | 'none') => {
      const changes: UpdateTodoItemInput = { id: item.id };
      if (freq === 'none') {
        changes.repeatJson = '';
      } else {
        // 同频率保留 quickAdd 解析出的自定义间隔与多选星期
        const sameFreq = repeatRule && repeatRule.freq === freq;
        changes.repeatJson = serializeRepeatRule(sameFreq ? repeatRule : {
          freq, interval: 1, until: repeatRule?.until,
        });
        // 重复任务必须有到期日（后端生成下一次依赖 dueDate）
        const start = dueDate || localToday();
        const anchor = freq === 'weekdays' ? firstWorkday(start) : start;
        if (dueDate !== anchor) {
          changes.dueDate = anchor;
          draftRef.current.dueDate = anchor;
          syncCommitted({ dueDate: anchor });
          setDueDate(anchor);
        }
      }
      const payload = withExpectedUpdatedAt(changes);
      if (payload.dueDate !== undefined) {
        void trackFieldWrite(['dueDate'], updateItem(payload)).then((saved) => {
          if (saved !== false) advanceBaselineAfterOwnWrite(payload.expectedUpdatedAt);
          markSaved(saved);
        });
      } else {
        void updateItem(payload).then((saved) => {
          if (saved !== false) advanceBaselineAfterOwnWrite(payload.expectedUpdatedAt);
          markSaved(saved);
        });
      }
    },
    [
      item.id,
      repeatRule,
      dueDate,
      updateItem,
      markSaved,
      syncCommitted,
      trackFieldWrite,
      withExpectedUpdatedAt,
      advanceBaselineAfterOwnWrite,
    ],
  );

  /** 自定义间隔（如「每 2 周」）；weekdays 语义固定不支持间隔 */
  const handleIntervalCommit = useCallback(() => {
    if (!repeatRule || repeatRule.freq === 'weekdays') return;
    const interval = Math.min(999, Math.max(1, Math.round(Number(intervalDraft)) || 1));
    setIntervalDraft(String(interval));
    if (interval === repeatRule.interval) return;
    const payload = withExpectedUpdatedAt({
      id: item.id,
      repeatJson: serializeRepeatRule({ ...repeatRule, interval }),
    });
    void updateItem(payload).then((saved) => {
      if (saved !== false) advanceBaselineAfterOwnWrite(payload.expectedUpdatedAt);
      markSaved(saved);
    });
  }, [item.id, repeatRule, intervalDraft, updateItem, markSaved, withExpectedUpdatedAt, advanceBaselineAfterOwnWrite]);

  /** weekly 多选星期切换（全部取消则回到普通每周） */
  const handleToggleWeekday = useCallback(
    (day: number) => {
      if (!repeatRule || repeatRule.freq !== 'weekly') return;
      const current = repeatRule.byWeekday ?? [];
      const next = current.includes(day)
        ? current.filter((d) => d !== day)
        : [...current, day].sort((a, b) => a - b);
      const payload = withExpectedUpdatedAt({
        id: item.id,
        repeatJson: serializeRepeatRule({
          ...repeatRule,
          byWeekday: next.length > 0 ? next : undefined,
        }),
      });
      void updateItem(payload).then((saved) => {
        if (saved !== false) advanceBaselineAfterOwnWrite(payload.expectedUpdatedAt);
        markSaved(saved);
      });
    },
    [item.id, repeatRule, updateItem, markSaved, withExpectedUpdatedAt, advanceBaselineAfterOwnWrite],
  );

  // ===== 日期/提醒快捷 chip =====
  // 以本地日期为 key：面板跨午夜常驻时预设自动滚动到新的一天
  // Tomorrow and next Monday can be the same date. Keep one selected shortcut.
  const quickDates = useMemo(() => getQuickDateOptions().filter(
    (option, i, all) => all.findIndex(other => other.date === option.date) === i,
  ), [todayKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const applyDueDate = useCallback(
    (date: string) => {
      draftRef.current.dueDate = date;
      syncCommitted({ dueDate: date });
      setDueDate(date);
      const payload = withExpectedUpdatedAt({ id: item.id, dueDate: date });
      void trackFieldWrite(['dueDate'], updateItem(payload)).then((saved) => {
        if (saved !== false) advanceBaselineAfterOwnWrite(payload.expectedUpdatedAt);
        markSaved(saved);
      });
    },
    [item.id, updateItem, markSaved, syncCommitted, trackFieldWrite, withExpectedUpdatedAt, advanceBaselineAfterOwnWrite],
  );

  /** 编辑时间时始终保留原有截止日期（含逾期日期），仅在尚未设置日期且填入非空时间时默认今天 */
  const applyDueTime = useCallback(
    (nextTime: string) => {
      const existingDueDate =
        draftRef.current.dueDate || committedRef.current.dueDate || item.dueDate || '';
      const resolvedDueDate =
        existingDueDate || (nextTime.trim() ? localToday() : '');
      draftRef.current.dueTime = nextTime;
      setDueTime(nextTime);
      const trackedFields: Array<keyof DetailDraft> = ['dueTime'];
      if (resolvedDueDate) {
        draftRef.current.dueDate = resolvedDueDate;
        setDueDate(resolvedDueDate);
        syncCommitted({ dueTime: nextTime, dueDate: resolvedDueDate });
        trackedFields.push('dueDate');
      } else {
        syncCommitted({ dueTime: nextTime });
      }
      const payload = withExpectedUpdatedAt({
        id: item.id,
        dueTime: nextTime,
        ...(resolvedDueDate ? { dueDate: resolvedDueDate } : {}),
      });
      void trackFieldWrite(trackedFields, updateItem(payload)).then((saved) => {
        if (saved !== false) advanceBaselineAfterOwnWrite(payload.expectedUpdatedAt);
        markSaved(saved);
      });
    },
    [
      item.id,
      item.dueDate,
      updateItem,
      markSaved,
      syncCommitted,
      trackFieldWrite,
      withExpectedUpdatedAt,
      advanceBaselineAfterOwnWrite,
    ],
  );

  const clearDueDate = useCallback(() => {
    draftRef.current.dueDate = '';
    draftRef.current.dueTime = '';
    syncCommitted({ dueDate: '', dueTime: '' });
    setDueDate('');
    setDueTime('');
    const payload = withExpectedUpdatedAt({ id: item.id, dueDate: '', dueTime: '' });
    void trackFieldWrite(['dueDate', 'dueTime'], updateItem(payload)).then((saved) => {
      if (saved !== false) advanceBaselineAfterOwnWrite(payload.expectedUpdatedAt);
      markSaved(saved);
    });
  }, [item.id, updateItem, markSaved, syncCommitted, trackFieldWrite, withExpectedUpdatedAt, advanceBaselineAfterOwnWrite]);

  const applyReminder = useCallback(
    (value: string) => {
      draftRef.current.reminder = value;
      syncCommitted({ reminder: value });
      setReminder(value);
      const payload = withExpectedUpdatedAt({ id: item.id, reminder: value });
      void trackFieldWrite(['reminder'], updateItem(payload)).then((saved) => {
        if (saved !== false) advanceBaselineAfterOwnWrite(payload.expectedUpdatedAt);
        markSaved(saved);
      });
    },
    [item.id, updateItem, markSaved, syncCommitted, trackFieldWrite, withExpectedUpdatedAt, advanceBaselineAfterOwnWrite],
  );

  /** 汇总本地草稿（draftRef）与已提交基准（committedRef）的差异并立即发起持久化 */
  const handleSave = useCallback(async (options?: {
    forceExpectedUpdatedAt?: string;
    allowDuringConflict?: boolean;
  }): Promise<boolean> => {
    if (conflictActiveRef.current && !options?.allowDuringConflict) {
      return false;
    }
    const draft = draftRef.current;
    const base = committedRef.current;
    // 用户把失败的字段改回原值时无需再次写入，也不可在重开时复活旧草稿。
    if (failedText && !failedText.conflict) {
      const pending = inFlightFieldCountsRef.current;
      const titleRestored = failedText.title !== undefined && draft.title === base.title && !pending.title;
      const descriptionRestored = failedText.description !== undefined &&
        draft.description === base.description && !pending.description;
      if (titleRestored || descriptionRestored) {
        discardTextEdit(item.id, {
          title: titleRestored ? draft.title : undefined,
          description: descriptionRestored ? draft.description : undefined,
        });
      }
    }
    const changes: UpdateTodoItemInput = { id: item.id };
    let hasChanges = false;
    // 仅提交用户真实修改过的脏字段（含冲突草稿中明确记录的脏字段），
    // 绝不把未编辑的兄弟字段旧值混入覆盖载荷误盖远端新版。
    if (draft.title !== base.title || (options?.allowDuringConflict && failedText?.title !== undefined)) {
      changes.title = draft.title;
      hasChanges = true;
    }
    if (
      draft.description !== base.description ||
      (options?.allowDuringConflict && failedText?.description !== undefined)
    ) {
      changes.description = draft.description;
      hasChanges = true;
    }
    if (draft.priority !== base.priority) {
      changes.priority = draft.priority;
      hasChanges = true;
    }
    if (draft.dueDate !== base.dueDate) {
      if (!draft.dueDate && repeatRule) {
        // 重复任务必须有锚定日期：清空时自动回填今天并给出内联提示
        const today = localToday();
        draft.dueDate = today;
        setDueDate(today);
        triggerRepeatAnchorHint();
        if (today !== base.dueDate) {
          changes.dueDate = today;
          hasChanges = true;
        }
      } else {
        changes.dueDate = draft.dueDate;
        hasChanges = true;
      }
    }
    if (draft.dueTime !== base.dueTime) {
      changes.dueTime = draft.dueTime;
      if (changes.dueDate === undefined) {
        const preservedDueDate = draft.dueDate || base.dueDate || item.dueDate || '';
        const resolvedDueDate =
          preservedDueDate || (draft.dueTime.trim() ? localToday() : '');
        if (resolvedDueDate) {
          draft.dueDate = resolvedDueDate;
          setDueDate(resolvedDueDate);
          changes.dueDate = resolvedDueDate;
        }
      }
      hasChanges = true;
    }
    if (draft.reminder !== base.reminder) {
      changes.reminder = draft.reminder;
      hasChanges = true;
    }
    if (draft.estimatedPomodoros !== base.estimatedPomodoros) {
      changes.estimatedPomodoros = draft.estimatedPomodoros;
      hasChanges = true;
    }

    if (hasChanges) {
      const payload = withExpectedUpdatedAt(changes, options?.forceExpectedUpdatedAt);
      const changedFields: Array<keyof DetailDraft> = [];
      if (payload.title !== undefined) changedFields.push('title');
      if (payload.description !== undefined) changedFields.push('description');
      if (payload.priority !== undefined) changedFields.push('priority');
      if (payload.dueDate !== undefined) changedFields.push('dueDate');
      if (payload.dueTime !== undefined) changedFields.push('dueTime');
      if (payload.reminder !== undefined) changedFields.push('reminder');
      if (payload.estimatedPomodoros !== undefined) changedFields.push('estimatedPomodoros');
      const prevCommitted = { ...committedRef.current };
      const nextCommitted: DetailDraft = { ...prevCommitted };
      for (const field of changedFields) {
        (nextCommitted as Record<keyof DetailDraft, DetailDraft[keyof DetailDraft]>)[field] = draft[field];
      }
      committedRef.current = nextCommitted;
      setCommittedSnapshot(nextCommitted);
      const saved = await trackFieldWrite(changedFields, updateItem(payload));
      if (saved === false) {
        const rollbackPatch: Partial<DetailDraft> = {};
        for (const field of changedFields) {
          if (committedRef.current[field] === nextCommitted[field]) {
            (rollbackPatch as Record<keyof DetailDraft, DetailDraft[keyof DetailDraft]>)[field] = prevCommitted[field];
          }
        }
        if (Object.keys(rollbackPatch).length > 0) {
          syncCommitted(rollbackPatch);
        }
        const latestFailed =
          typeof useTodoStore.getState === 'function'
            ? useTodoStore.getState().failedTextEdits?.[item.id]
            : undefined;
        if (latestFailed?.conflict) {
          conflictActiveRef.current = true;
          setConflictActive(true);
        }
        markSaved(false);
        return false;
      }
      conflictActiveRef.current = false;
      setConflictActive(false);
      advanceBaselineAfterOwnWrite(payload.expectedUpdatedAt);
    } else if (!failedText && !conflictActiveRef.current && dirtyBaseUpdatedAtRef.current !== null) {
      dirtyBaseUpdatedAtRef.current = null;
    }
    return hasChanges;
  }, [
    item.id,
    item.dueDate,
    failedText,
    discardTextEdit,
    repeatRule,
    triggerRepeatAnchorHint,
    markSaved,
    syncCommitted,
    trackFieldWrite,
    updateItem,
    withExpectedUpdatedAt,
    advanceBaselineAfterOwnWrite,
  ]);

  // blur 保存 300ms 防抖（针对 time / number 等输入控件）；
  // 标题与描述另有 200ms 输入自动落库 + blur/unmount 零延迟冲刷，防止未失焦即切任务或重载丢数据。
  const saveRef = useRef(handleSave);
  saveRef.current = handleSave;
  const blurTimerRef = useRef<number | null>(null);
  const textSaveTimerRef = useRef<number | null>(null);
  const clearPendingSaveTimers = useCallback(() => {
    if (blurTimerRef.current !== null) {
      window.clearTimeout(blurTimerRef.current);
      blurTimerRef.current = null;
    }
    if (textSaveTimerRef.current !== null) {
      window.clearTimeout(textSaveTimerRef.current);
      textSaveTimerRef.current = null;
    }
  }, []);

  const isDirty = isDetailDraftDirty(
    { title, description, priority, dueDate, dueTime, reminder, estimatedPomodoros },
    committedSnapshot,
  );

  const unsavedGuard = useUnsavedChangesGuard({
    isDirty,
    getIsDirty: () => isDetailDraftDirty(draftRef.current, committedRef.current),
    copy: {
      message: t('todo:detail.unsavedChangesPrompt', { defaultValue: '有未保存修改，确定放弃？' }),
      continueLabel: t('todo:detail.continueEditing', { defaultValue: '继续编辑' }),
      discardLabel: t('todo:detail.discardChanges', { defaultValue: '放弃修改' }),
    },
    onDiscard: () => {
      confirmingUnsavedRef.current = false;
      clearPendingSaveTimers();
      if (failedText) discardTextEdit?.(item.id);
      conflictActiveRef.current = false;
      setConflictActive(false);
      dirtyBaseUpdatedAtRef.current = null;
      const latest = latestItemRef.current;
      cleanUpdatedAtRef.current = latest.updatedAt || '';
      const base: DetailDraft = {
        title: latest.title,
        description: latest.description || '',
        priority: latest.priority as TodoPriority,
        dueDate: latest.dueDate || '',
        dueTime: latest.dueTime || '',
        reminder: normalizeReminderValue(latest.reminder),
        estimatedPomodoros: latest.estimatedPomodoros || 0,
      };
      committedRef.current = base;
      setCommittedSnapshot(base);
      draftRef.current = { ...base };
      setTitle(base.title);
      setDescription(base.description);
      setPriority(base.priority);
      setDueDate(base.dueDate);
      setDueTime(base.dueTime);
      setReminder(base.reminder);
      setEstimatedPomodoros(base.estimatedPomodoros);
      setIntervalDraft(repeatRule ? String(repeatRule.interval) : '');
    },
    onContinueEditing: () => {
      confirmingUnsavedRef.current = false;
      const field = lastFocusedFieldRef.current;
      if (field && field.isConnected) {
        field.focus();
      }
    },
  });
  confirmingUnsavedRef.current = unsavedGuard.isConfirming;

  const handleRequestCloseWith = useCallback(
    (confirmClose: () => void): boolean => {
      if (isDetailDraftDirty(draftRef.current, committedRef.current)) {
        clearPendingSaveTimers();
        confirmingUnsavedRef.current = true;
        const active = document.activeElement;
        if (active instanceof HTMLElement && panelRef.current?.contains(active)) {
          lastFocusedFieldRef.current = active;
        }
      }
      return unsavedGuard.requestClose(confirmClose);
    },
    [clearPendingSaveTimers, unsavedGuard],
  );

  const handleRequestClose = useCallback(() => {
    handleRequestCloseWith(onClose);
  }, [handleRequestCloseWith, onClose]);

  useEffect(() => {
    if (!requestCloseRef) return;
    requestCloseRef.current = handleRequestCloseWith;
    return () => {
      if (requestCloseRef.current === handleRequestCloseWith) {
        requestCloseRef.current = null;
      }
    };
  }, [requestCloseRef, handleRequestCloseWith]);

  const { isConfirming, continueEditing } = unsavedGuard;
  useEffect(() => {
    if (!isConfirming) return;
    continueEditingBtnRef.current?.focus({ preventScroll: true });
    return registerBackHandler(() => {
      const el = panelRef.current;
      if (!el || !el.isConnected || el.getClientRects().length === 0) return false;
      if (window.getComputedStyle(el).visibility === 'hidden') return false;
      continueEditing();
      return true;
    }, BACK_PRIORITY.overlay);
  }, [isConfirming, continueEditing]);

  const handleAdoptLatestAfterConflict = useCallback(async () => {
    if (resolvingConflict) return;
    setResolvingConflict(true);
    clearPendingSaveTimers();
    try {
      const latest = (typeof refreshItem === 'function' ? await refreshItem(item.id) : null) ?? latestItemRef.current;
      discardTextEdit?.(item.id);
      conflictActiveRef.current = false;
      setConflictActive(false);
      dirtyBaseUpdatedAtRef.current = null;
      cleanUpdatedAtRef.current = latest.updatedAt || '';
      const nextBase: DetailDraft = {
        title: latest.title,
        description: latest.description || '',
        priority: latest.priority as TodoPriority,
        dueDate: latest.dueDate || '',
        dueTime: latest.dueTime || '',
        reminder: normalizeReminderValue(latest.reminder),
        estimatedPomodoros: latest.estimatedPomodoros || 0,
      };
      committedRef.current = nextBase;
      setCommittedSnapshot(nextBase);
      draftRef.current = { ...nextBase };
      setTitle(nextBase.title);
      setDescription(nextBase.description);
      setPriority(nextBase.priority);
      setDueDate(nextBase.dueDate);
      setDueTime(nextBase.dueTime);
      setReminder(nextBase.reminder);
      setEstimatedPomodoros(nextBase.estimatedPomodoros);
    } finally {
      setResolvingConflict(false);
    }
  }, [resolvingConflict, clearPendingSaveTimers, refreshItem, item.id, discardTextEdit]);

  const handleOverwriteAfterConflict = useCallback(async () => {
    if (resolvingConflict) return;
    setResolvingConflict(true);
    clearPendingSaveTimers();
    try {
      // 严禁写前静默 refreshItem 再盲取最新 updatedAt：必须以冲突条当前已向用户展示的
      // observedRemoteUpdatedAt 发起条件写；若远端在阅读期间已推进至用户未见过的 T3，
      // 宿主将再次返回 TODO_CONFLICT，前端顺势刷新预览至 T3 并保持冲突条，绝不盲覆。
      const observedRemoteUpdatedAt = latestItemRef.current.updatedAt || undefined;
      const saved = await saveRef.current({
        forceExpectedUpdatedAt: observedRemoteUpdatedAt,
        allowDuringConflict: true,
      });
      if (saved) markSaved(true);
    } finally {
      setResolvingConflict(false);
    }
  }, [resolvingConflict, clearPendingSaveTimers, markSaved]);

  const handleBlur = useCallback(
    (e?: React.FocusEvent<HTMLElement>) => {
      if (confirmingUnsavedRef.current) return;
      const nextTarget = e?.relatedTarget as HTMLElement | null;
      if (nextTarget?.closest('[data-testid="unsaved-changes-guard-bar"], [data-testid="todo-conflict-banner"], [data-todo-detail-close]')) {
        return;
      }
      if (blurTimerRef.current !== null) window.clearTimeout(blurTimerRef.current);
      blurTimerRef.current = window.setTimeout(() => {
        blurTimerRef.current = null;
        if (confirmingUnsavedRef.current) return;
        void saveRef.current().then((changed) => {
          if (changed) markSaved();
        });
      }, 300);
    },
    [markSaved],
  );

  /** ⌘/Ctrl+Enter 或文本字段失焦：跳过防抖立即保存 */
  const flushSaveNow = useCallback(() => {
    clearPendingSaveTimers();
    void saveRef.current().then((changed) => {
      if (changed) markSaved();
    });
  }, [clearPendingSaveTimers, markSaved]);

  const handleTextBlur = useCallback(
    (e: React.FocusEvent<HTMLTextAreaElement>) => {
      if (confirmingUnsavedRef.current) return;
      const nextTarget = e.relatedTarget as HTMLElement | null;
      if (nextTarget?.closest('[data-testid="unsaved-changes-guard-bar"], [data-testid="todo-conflict-banner"], [data-todo-detail-close]')) {
        return;
      }
      if (conflictActiveRef.current) {
        clearPendingSaveTimers();
        return;
      }
      if (!isDetailDraftDirty(draftRef.current, committedRef.current) && !failedText && dirtyBaseUpdatedAtRef.current === null) {
        const latest = latestItemRef.current;
        const nextDesc = latest.description || '';
        cleanUpdatedAtRef.current = latest.updatedAt || cleanUpdatedAtRef.current;
        if (committedRef.current.title !== latest.title) {
          syncCommitted({ title: latest.title });
          draftRef.current.title = latest.title;
          setTitle(latest.title);
        }
        if (committedRef.current.description !== nextDesc) {
          syncCommitted({ description: nextDesc });
          draftRef.current.description = nextDesc;
          setDescription(nextDesc);
        }
        return;
      }
      flushSaveNow();
    },
    [clearPendingSaveTimers, failedText, flushSaveNow, syncCommitted],
  );

  /** 文本输入过程中短防抖自动落库：用户未失焦直接 F5 重载也不会丢失已输入的描述 */
  const scheduleTextAutoSave = useCallback(() => {
    if (conflictActiveRef.current) return;
    if (textSaveTimerRef.current !== null) window.clearTimeout(textSaveTimerRef.current);
    textSaveTimerRef.current = window.setTimeout(() => {
      textSaveTimerRef.current = null;
      if (confirmingUnsavedRef.current || conflictActiveRef.current) return;
      void saveRef.current().then((changed) => {
        if (changed) markSaved();
      });
    }, 200);
  }, [markSaved]);

  // 卸载（关面板/切任务）及页面隐藏/刷新前无条件同步冲刷：handleSave 以 committedRef 去重，重复调用零副作用。
  useEffect(() => {
    const flushBeforePageExit = () => {
      clearPendingSaveTimers();
      void saveRef.current();
    };
    const disposePageHide = addTypedEventListener('pagehide', () => flushBeforePageExit());
    const disposeBeforeUnload = addTypedEventListener('beforeunload', () => flushBeforePageExit());
    const disposeVisibility = addTypedEventListener(
      'visibilitychange',
      () => {
        if (document.visibilityState === 'hidden') flushBeforePageExit();
      },
      undefined,
      'document',
    );
    return () => {
      disposePageHide();
      disposeBeforeUnload();
      disposeVisibility();
      flushBeforePageExit();
    };
  }, [clearPendingSaveTimers]);

  // ===== 面板级键盘：Esc 收起（先收确认条/内联日历，有未保存修改时内联确认），⌘/Ctrl+Enter 立即保存 =====
  // 字段级 Esc（标题/备注、标签/子任务草稿）在各自 handler 内 stopPropagation
  const handlePanelKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (!e.currentTarget.contains(e.target as Node) || isComposingKeyEvent(e)) return;
      if (e.key === 'Escape') {
        // 面板消费 Esc 后阻断冒泡：TodoMainPanel 的 document 级 Esc
        // （清多选/关面板）不再与本层级（确认条→日历→面板）双重触发
        e.stopPropagation();
        if (unsavedGuard.isConfirming) {
          e.preventDefault();
          unsavedGuard.continueEditing();
          return;
        }
        if (calendarOpen) {
          closeCalendar();
          return;
        }
        handleRequestClose();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        unsavedGuard.resetPrompt();
        confirmingUnsavedRef.current = false;
        // 先失焦让受控字段结束编辑（blur 的防抖随即被 flush 清掉）
        const active = document.activeElement;
        if (active instanceof HTMLElement) active.blur();
        flushSaveNow();
        return;
      }
      // 列表快捷键隔离：面板内按键不冒泡到 TodoMainPanel 的 document 监听
      // （不 preventDefault，输入框打字/按钮激活等默认行为不受影响）
      if (!e.metaKey && !e.ctrlKey && !e.altKey && LIST_HOTKEY_KEYS.has(e.key)) {
        e.stopPropagation();
      }
    },
    [calendarOpen, closeCalendar, handleRequestClose, flushSaveNow, unsavedGuard],
  );

  const completedPomodoros = item.completedPomodoros || 0;

  return (
    <aside
      ref={panelRef}
      tabIndex={-1}
      data-todo-detail-panel
      onKeyDown={handlePanelKeyDown}
      className={cn(
        '@container/todo-detail flex h-full flex-col bg-[color:var(--shell-inspector-panel)] outline-none',
        className,
      )}
    >
      <div className="flex items-center justify-between border-b border-border/25 px-5 py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <DsButton
            type="button"
            variant="ghost"
            size="sm"
            iconOnly
            onClick={handleToggleSelf}
            className="!h-6 !w-6 !min-h-0 !min-w-0 rounded-full !p-0 hover:!bg-transparent [@media(pointer:coarse)]:!p-3 [@media(pointer:coarse)]:-m-3 [@media(pointer:coarse)]:box-content"
            aria-label={isCompleted ? t('todo:actions.markPending') : t('todo:actions.markCompleted')}
          >
            {isCompleted ? (
              <CheckCircle
                size={20}
                weight="fill"
                className={cn(
                  'text-[color:hsl(var(--success))]',
                  checkPop && 'todo-check-pop',
                )}
              />
            ) : (
              <div className="group/check flex h-5 w-5 items-center justify-center rounded-full border-[1.5px] border-[color:var(--border-default)] transition-colors duration-150 hover:border-[color:hsl(var(--primary))]">
                <Check
                  size={12}
                  className="text-[color:hsl(var(--primary))] opacity-0 transition-opacity duration-150 group-hover/check:opacity-40"
                />
              </div>
            )}
          </DsButton>
          <div className="flex min-w-0 flex-wrap items-center gap-x-2">
            <span className="text-sm font-medium leading-none text-muted-foreground">
              {t('todo:detail.title')}
            </span>
            {!failedText && savePulse > 0 && <SaveTick pulse={savePulse} />}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <div className={cn(
            'flex min-h-8 flex-col items-end justify-center gap-0.5 text-sm font-medium leading-none',
            focusStatus === 'running' ? 'text-primary' : 'text-muted-foreground',
          )}>
            <span role="status">{focusStatus && formatPomodoroPhase('work', focusStatus, t)}</span>
            {focusStatus && <TaskFocusTime />}
            {!isCompleted && nextFocusDuration && (
              <span id={`todo-focus-duration-${item.id}`} className="flex flex-col items-end gap-1 text-xs">
                {t('todo:pomodoro.settings.workDuration')}
                <span className="text-sm font-medium tabular-nums text-foreground">{nextFocusDuration}</span>
              </span>
            )}
          </div>
          {(!isCompleted || focusStatus) && (
            <DsButton
              ref={focusButton}
              variant="utility"
              size="icon"
              iconOnly
              {...focusButtonEvents}
              disabled={pauseLocked}
              title={focusAction}
              aria-label={focusAction}
              aria-describedby={nextFocusDuration ? `todo-focus-duration-${item.id}` : undefined}
              className={cn('lg:h-7 lg:w-7', focusStatus && '!text-primary')}
            >
              {pauseLocked ? <LockSimple size={16} /> : focusStatus === 'running' ? <Pause size={16} /> : <Play size={16} />}
            </DsButton>
          )}
          {!hideCloseButton && (
            <DsButton
              variant="utility"
              size="icon"
              iconOnly
              data-todo-detail-close=""
              onMouseDown={(e) => {
                if (isDetailDraftDirty(draftRef.current, committedRef.current)) {
                  e.preventDefault();
                }
              }}
              onClick={handleRequestClose}
              aria-label={t('common:actions.close')}
              className="lg:h-7 lg:w-7"
            >
              <X size={16} />
            </DsButton>
          )}
        </div>
      </div>

      {(conflictActive || failedText?.conflict) && !unsavedGuard.isConfirming && (
        <div
          data-testid="todo-conflict-banner"
          role="alert"
          className="mx-4 mb-2 flex flex-col gap-2 rounded-[var(--radius-shell-control)] border border-[color:hsl(var(--warning))]/40 bg-[color:hsl(var(--warning))]/[0.08] px-3 py-2 text-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="min-w-0 flex-1 font-medium text-foreground">
              {t('todo:apiErrors.conflict', {
                defaultValue: '这条待办已在其他位置更新。已保留你的未保存草稿，请刷新加载最新或显式覆盖。',
              })}
            </span>
            <div className="ml-auto flex shrink-0 items-center gap-1.5 whitespace-nowrap">
              <DsButton
                type="button"
                variant="utility"
                size="sm"
                data-testid="todo-conflict-refresh"
                disabled={resolvingConflict}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  void handleAdoptLatestAfterConflict();
                }}
              >
                {t('common:refresh', { defaultValue: '刷新' })}
              </DsButton>
              <DsButton
                type="button"
                variant="danger"
                size="sm"
                data-testid="todo-conflict-overwrite"
                disabled={resolvingConflict}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  void handleOverwriteAfterConflict();
                }}
              >
                {t('todo:detail.overwriteWithDraft', { defaultValue: '用草稿覆盖' })}
              </DsButton>
            </div>
          </div>
          {(item.title !== title || (item.description || '') !== description) && (
            <div
              data-testid="todo-conflict-remote-preview"
              className="rounded border border-border/50 bg-background/60 px-2.5 py-1.5 text-[11px] leading-relaxed text-muted-foreground space-y-0.5"
            >
              {item.title !== title && (
                <div className="truncate">
                  <span className="font-medium text-foreground">{t('todo:placeholders.title')}：</span>
                  {item.title}
                </div>
              )}
              {(item.description || '') !== description && (
                <div className="line-clamp-2 break-words">
                  <span className="font-medium text-foreground">{t('todo:fields.description')}：</span>
                  {item.description || '—'}
                </div>
              )}
            </div>
          )}
        </div>
      )}
      {failedText && !failedText.conflict && !conflictActive && !unsavedGuard.isConfirming && (
        <div role="status" className="flex shrink-0 items-center gap-2 px-5 py-1 text-xs">
          <span className="min-w-0 flex-1 text-destructive">{t('todo:detail.textSaveFailed')}</span>
          <DsButton variant="ghost" size="sm" className="shrink-0"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              const field = failedText.title !== undefined ? titleRef : descriptionRef;
              field.current?.focus();
              flushSaveNow();
            }}
          >
            {t('common:retry')}
          </DsButton>
        </div>
      )}
      {unsavedGuard.isConfirming && (
        <div
          data-testid="unsaved-changes-guard-bar"
          role="alert"
          className="mx-4 mb-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-[var(--radius-shell-control)] border border-[color:hsl(var(--warning))]/30 bg-[color:hsl(var(--warning))]/[0.08] px-3 py-2"
        >
          <span className="text-xs font-medium text-foreground">
            {unsavedGuard.copy.message}
          </span>
          <div className="ml-auto flex shrink-0 items-center gap-1.5 whitespace-nowrap">
            <DsButton
              ref={continueEditingBtnRef}
              type="button"
              variant="utility"
              size="sm"
              data-testid="unsaved-changes-continue"
              onMouseDown={(e) => e.preventDefault()}
              onClick={(e) => {
                e.stopPropagation();
                unsavedGuard.continueEditing();
              }}
              className="shrink-0 whitespace-nowrap"
            >
              {unsavedGuard.copy.continueLabel}
            </DsButton>
            <DsButton
              type="button"
              variant="danger"
              size="sm"
              data-testid="unsaved-changes-discard"
              onMouseDown={(e) => e.preventDefault()}
              onClick={(e) => {
                e.stopPropagation();
                unsavedGuard.confirmDiscard();
              }}
              className="shrink-0 whitespace-nowrap"
            >
              {unsavedGuard.copy.discardLabel}
            </DsButton>
          </div>
        </div>
      )}

      <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 space-y-4">
        <Textarea
          ref={titleRef}
          value={title}
          onChange={(e) => {
            freezeDirtyBaseline();
            const next = e.target.value;
            draftRef.current.title = next;
            setTitle(next);
            if (conflictActiveRef.current) {
              updateFailedTextEdit?.(item.id, { title: next });
              return;
            }
            scheduleTextAutoSave();
          }}
          onBlur={handleTextBlur}
          onKeyDown={(e) => {
            // Enter 提交（失焦触发保存），Shift+Enter 换行；
            // Esc 有未保存修改时触发内联放弃确认，干净态下失焦
            // IME 组字中的 Enter/Esc 属于输入法，不提交也不关闭
            if (isComposingKeyEvent(e)) return;
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              e.currentTarget.blur();
              return;
            }
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              if (isDetailDraftDirty(draftRef.current, committedRef.current)) {
                lastFocusedFieldRef.current = e.currentTarget;
                handleRequestClose();
              } else {
                e.currentTarget.blur();
              }
            }
          }}
          className={cn(
            'w-full resize-none overflow-hidden bg-transparent border-0 focus-visible:ring-0 text-lg font-semibold tracking-tight leading-tight placeholder:text-muted-foreground/50 transition-colors min-h-0',
            isCompleted && 'text-muted-foreground line-through',
          )}
          rows={2}
          aria-label={t('todo:placeholders.title')}
          placeholder={t('todo:placeholders.title')}
        />

        {/* S4-09：描述/备注紧跟标题置于首屏可见区（不再沉底被滚动视口裁剪到「描述 / 更新于 / 删除」之间） */}
        <div className="space-y-1.5" data-testid="todo-detail-description-section">
          <span className="block text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {t('todo:fields.description')}
          </span>
          <Textarea
            ref={descriptionRef}
            data-testid="todo-detail-description"
            aria-label={t('todo:fields.description')}
            value={description}
            onChange={(e) => {
              freezeDirtyBaseline();
              const next = e.target.value;
              draftRef.current.description = next;
              setDescription(next);
              if (conflictActiveRef.current) {
                updateFailedTextEdit?.(item.id, { description: next });
                return;
              }
              scheduleTextAutoSave();
            }}
            onBlur={handleTextBlur}
            onKeyDown={(e) => {
              if (isComposingKeyEvent(e)) return;
              // Esc 有未保存修改时触发内联放弃确认而非静默清空；换行保持原生 Enter
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                if (isDetailDraftDirty(draftRef.current, committedRef.current)) {
                  lastFocusedFieldRef.current = e.currentTarget;
                  handleRequestClose();
                } else {
                  e.currentTarget.blur();
                }
              }
            }}
            placeholder={t('todo:placeholders.description')}
            rows={3}
            className="w-full resize-none overflow-hidden leading-relaxed min-h-[4.75rem]"
          />
          {description.trim().length > 0 && (
            <span className="sr-only" data-testid="todo-detail-description-text">
              {description}
            </span>
          )}
          {!isCompleted && description.trim() && (
            <p className="text-xs leading-relaxed text-muted-foreground">{t('todo:detail.focusDurationHint')}</p>
          )}
        </div>

        {/* 子任务区（仅顶层任务；紧随描述置于首屏可见区，提供逐条勾选框、删除线与实时进度） */}
        {!isSubtask && (
          <div className={SECTION_CLASS}>
            <SubtaskSection key={item.id} item={item} subtasks={subtasks} />
          </div>
        )}

        {/* 属性面板 — 扁平属性行，统一圆角/悬停语言 */}
        <div className="space-y-0.5">
          <div className={cn(PROPERTY_ROW_CLASS, 'flex-wrap gap-y-1')}>
            <span className="flex w-[5.25rem] flex-shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
              <Flag size={14} />
              {t('todo:fields.priority')}
            </span>
            <SegmentedControl<TodoPriority>
              ariaLabel={t('todo:fields.priority')}
              value={priority}
              onValueChange={(p) => {
                draftRef.current.priority = p;
                syncCommitted({ priority: p });
                setPriority(p);
                const payload = withExpectedUpdatedAt({ id: item.id, priority: p });
                void trackFieldWrite(['priority'], updateItem(payload)).then((saved) => {
                  if (saved !== false) advanceBaselineAfterOwnWrite(payload.expectedUpdatedAt);
                  markSaved(saved);
                });
              }}
              size="compact"
              className="flex-wrap max-md:w-full [@media(pointer:coarse)]:w-full"
              itemClassName="!h-auto !px-1.5 !py-0.5 text-xs font-medium max-md:!min-h-11 max-md:!min-w-11 max-md:grow [@media(pointer:coarse)]:!min-w-[var(--touch-target-size)] [@media(pointer:coarse)]:grow"
              options={(['none', 'low', 'medium', 'high', 'urgent'] as TodoPriority[]).map((p) => {
                const isActive = priority === p;
                return {
                  value: p,
                  title: t(PRIORITY_CONFIG[p].labelKey),
                  label: (
                    <span className={isActive ? PRIORITY_CONFIG[p].color : ''}>
                      {t(PRIORITY_CONFIG[p].labelKey)}
                    </span>
                  ),
                };
              })}
            />
          </div>

          <div className={PROPERTY_ROW_CLASS}>
            <span className="flex w-[5.25rem] flex-shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
              <Calendar size={14} />
              {t('todo:fields.dueDate')}
            </span>
            <div className="flex flex-1 items-center gap-1.5">
              <DsButton
                type="button"
                variant="ghost"
                size="sm"
                data-testid="todo-detail-due-date"
                ref={calendarTrigger}
                onClick={() => setCalendarOpen((v) => !v)}
                aria-expanded={calendarOpen}
                title={dueDate || undefined}
                className={cn(
                  '!h-auto min-w-0 flex-1 !justify-between gap-1.5 rounded-[var(--radius-shell-control)] !px-2 !py-1 text-left text-sm font-normal',
                  dueDate ? 'text-foreground' : 'text-muted-foreground/70',
                )}
              >
                <span className="truncate">
                  {dueDate
                    ? formatDueDateLabel(dueDate, t, i18n.language)
                    : t('todo:reschedule.pickDate')}
                </span>
                <CaretDown
                  size={12}
                  className={cn(
                    'flex-shrink-0 text-muted-foreground/60 transition-transform duration-200 motion-reduce:transition-none',
                    calendarOpen && 'rotate-180',
                  )}
                />
              </DsButton>
              {/* 重复任务需要锚定日期：开启重复时不提供一键清空 */}
              {dueDate && !repeatRule && (
                <DsButton
                  variant="utility"
                  size="icon"
                  iconOnly
                  onClick={clearDueDate}
                  aria-label={t('todo:reschedule.clear')}
                  title={t('todo:reschedule.clear')}
                  className="lg:h-6 lg:w-6"
                >
                  <X size={13} />
                </DsButton>
              )}
            </div>
          </div>

          {/* 日期快捷 chip（今天/明天/周末/下周一），内联月历兜底 */}
          <div className={cn(CHIP_INDENT_CLASS, 'pb-1')}>
            <span className="w-[4.75rem] flex-shrink-0" />
            <div className="flex flex-1 flex-wrap items-center gap-1">
              {quickDates.map((opt) => (
                <QuickChip
                  key={opt.key}
                  active={dueDate === opt.date}
                  onClick={() => applyDueDate(opt.date)}
                  title={opt.date}
                >
                  {t(`todo:reschedule.${opt.key}`)}
                </QuickChip>
              ))}
            </div>
          </div>

          {/* 内联月历（单列无外层套盒边框，选中即收起；Esc 也可收起） */}
          <InlineReveal open={calendarOpen}>
            <div ref={calendarPanel} className="border-y border-border/25 py-2">
              {calendarOpen && (
                <MiniCalendar
                  value={dueDate}
                  onSelect={(date) => {
                    applyDueDate(date);
                    closeCalendar();
                  }}
                />
              )}
            </div>
          </InlineReveal>

          <div className={PROPERTY_ROW_CLASS}>
            <span className="flex w-[5.25rem] flex-shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
              <Clock size={14} />
              {t('todo:fields.dueTime')}
            </span>
            <Input
              ref={dueTimeRef}
              type="time"
              data-testid="todo-detail-due-time"
              aria-label={t('todo:fields.dueTime')}
              value={dueTime}
              onChange={(e) => {
                applyDueTime(e.target.value);
              }}
              onBlur={handleBlur}
              className="flex-1"
            />
          </div>

          <div className={cn(PROPERTY_ROW_CLASS, 'grid grid-cols-[minmax(0,1fr)_auto] gap-y-1 @[400px]/todo-detail:grid-cols-[5.25rem_minmax(0,1fr)_auto]')}>
            <span className="flex w-[5.25rem] flex-shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
              <Bell size={14} />
              {t('todo:fields.reminder')}
            </span>
            <Input
              ref={reminderRef}
              type="datetime-local"
              data-testid="todo-detail-reminder"
              aria-label={t('todo:fields.reminder')}
              value={reminder}
              onChange={(e) => {
                const next = e.target.value;
                draftRef.current.reminder = next;
                setReminder(next);
                if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(next)) {
                  applyReminder(next);
                }
              }}
              onBlur={handleBlur}
              className="col-span-full row-start-2 min-w-0 px-2 @[400px]/todo-detail:col-span-1 @[400px]/todo-detail:col-start-2 @[400px]/todo-detail:row-start-1"
            />
            {reminder && (
              <DsButton
                variant="utility"
                size="icon"
                iconOnly
                onClick={() => applyReminder('')}
                aria-label={t('todo:reminder.clear')}
                className="col-start-2 row-start-1 @[400px]/todo-detail:col-start-3 lg:h-6 lg:w-6"
              >
                <X size={13} />
              </DsButton>
            )}
          </div>

          {reminder && item.status === 'pending' && (
            <>
              {dueDate && reminder > (dueDate + 'T' + (dueTime || '23:59')) && (
                <p role="status" className="py-1 text-xs text-[color:hsl(var(--warning))]">
                  {t('todo:reminder.late')}
                </p>
              )}
              {reminderBlock && (
                <div role="status" className="flex flex-wrap items-center gap-x-2 rounded-lg bg-muted px-3 py-2 text-xs leading-relaxed">
                  <span>{t(reminderBlock === 'policy' ? 'todo:reminder.policyOff' :
                    showSettingsHelp ? 'todo:reminder.manualSettings' : 'todo:reminder.allowInSettings')}</span>
                  {reminderBlock === 'permission' && (
                    <DsButton type="button" size="sm" variant="ghost" className="min-h-11 text-primary"
                      onClick={async () => {
                        try {
                          const { invoke } = await import('@tauri-apps/api/core');
                          await invoke('plugin:notification|open_settings');
                        } catch {
                          setShowSettingsHelp(true);
                        }
                      }}>
                      {t('todo:reminder.openSettings')}
                    </DsButton>
                  )}
                </div>
              )}
            </>
          )}

          {/* 提醒快捷 chip（准点/提前 15 分/提前 1 小时）——需要截止日期作基准 */}
          <InlineReveal open={Boolean(dueDate)}>
            <div className={cn(CHIP_INDENT_CLASS, 'pb-1')}>
              <span className="w-[4.75rem] flex-shrink-0" />
              <div className="flex flex-1 flex-wrap items-center gap-1">
                {REMINDER_QUICK_OFFSETS.map(({ key, minutes }) => {
                  const value = dueDate ? reminderFromDue(dueDate, dueTime, minutes) : '';
                  return (
                    <QuickChip
                      key={key}
                      active={Boolean(value) && reminder === value && item.reminderOffsetMinutes !== null && (item.reminderOffsetMinutes === undefined || item.reminderOffsetMinutes === minutes)}
                      onClick={() => value && applyReminder(value)}
                      title={value.replace('T', ' ')}
                    >
                      {t(`todo:detail.${key}`)}
                    </QuickChip>
                  );
                })}
              </div>
            </div>
          </InlineReveal>

          <div className={PROPERTY_ROW_CLASS}>
            <span className="flex w-[5.25rem] flex-shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
              <Repeat size={14} />
              {t('todo:fields.repeat')}
            </span>
            <SegmentedControl<TodoRepeatFreq | 'none'>
              ariaLabel={t('todo:fields.repeat')}
              value={repeatRule?.freq ?? 'none'}
              onValueChange={handleRepeatChange}
              size="compact"
              className="flex-wrap"
              itemClassName="!h-auto !px-1.5 @[320px]/todo-detail:!px-2 !py-0.5 text-xs font-medium"
              options={REPEAT_OPTIONS.map((opt) => ({
                value: opt.value,
                title: t(opt.labelKey),
                label: <span>{t(opt.labelKey)}</span>,
              }))}
            />
          </div>

          {/* 重复任务清空到期日 → 已自动回填今天的内联提示 */}
          <InlineReveal open={repeatAnchorHint}>
            <div className="flex items-center gap-3 px-2 -mx-2 py-1">
              <span className="w-[5.25rem] flex-shrink-0" />
              <span className="text-xs text-[color:hsl(var(--warning))]" role="status">
                {t('todo:detail.repeatNeedsDueDate')}
              </span>
            </div>
          </InlineReveal>

          {/* 自定义间隔：如「每 2 周」（weekdays 语义固定，不提供间隔） */}
          {repeatRule && repeatRule.freq !== 'weekdays' && (
            <div className={PROPERTY_ROW_CLASS}>
              <span className="flex w-[5.25rem] flex-shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                <ArrowsClockwise size={14} />
                {t('todo:fields.repeatInterval')}
              </span>
              <div className="flex flex-1 items-center gap-2">
                <Input
                  type="number"
                  min={1}
                  max={999}
                  aria-label={t('todo:fields.repeatInterval')}
                  value={intervalDraft}
                  onChange={(e) => setIntervalDraft(e.target.value)}
                  onBlur={handleIntervalCommit}
                  onKeyDown={(e) => {
                    if (isComposingKeyEvent(e)) return;
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleIntervalCommit();
                    }
                  }}
                  className="w-20 tabular-nums"
                />
              </div>
            </div>
          )}

          {/* weekly：多选星期（如「每周一、三、五」） */}
          {repeatRule?.freq === 'weekly' && (
            <div className={PROPERTY_ROW_CLASS}>
              <span className="hidden w-[5.25rem] flex-shrink-0 sm:block" />
              <div
                className="flex flex-wrap items-center gap-1"
                role="group"
                aria-label={t('todo:repeat.pickWeekdays')}
              >
                {[1, 2, 3, 4, 5, 6, 0].map((day) => {
                  const active = repeatRule.byWeekday?.includes(day) ?? false;
                  return (
                    <DsButton
                      key={day}
                      type="button"
                      variant="ghost"
                      size="sm"
                      iconOnly
                      aria-pressed={active}
                      onClick={() => handleToggleWeekday(day)}
                      className={cn(
                        'lg:h-6 lg:w-6 rounded-full !p-0 text-xs font-medium',
                        active
                          ? '!bg-primary !text-primary-foreground hover:!bg-primary/90'
                          : 'bg-muted text-muted-foreground hover:bg-[color:var(--interactive-hover)]',
                      )}
                    >
                      {t(`todo:repeat.weekdayShort.${day}`)}
                    </DsButton>
                  );
                })}
              </div>
            </div>
          )}

          {/* 重复规则的人类可读摘要 + 下次出现预览（完成当前后将滚动到该日期） */}
          {repeatRule && (
            <div className="flex items-center gap-3 px-2 -mx-2 py-1">
              <span className="w-[5.25rem] flex-shrink-0" />
              <span className="inline-flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground/80">
                <span className="font-medium text-muted-foreground">
                  {repeatRuleLabel(repeatRule, t)}
                </span>
                {nextOccurrence && (
                  <span className="inline-flex items-center gap-1">
                    <ArrowRight size={11} />
                    {t('todo:repeat.nextOccurrence', { date: nextOccurrence })}
                  </span>
                )}
              </span>
            </div>
          )}

          <div className={cn(PROPERTY_ROW_CLASS, 'items-start')}>
            <span className="flex w-[5.25rem] flex-shrink-0 items-center gap-1.5 pt-1.5 text-xs text-muted-foreground">
              <Tag size={14} />
              {t('todo:fields.tags')}
            </span>
            <TagsEditor tags={tags} onChange={handleTagsChange} suggestions={tagSuggestions} />
          </div>

          <div className={PROPERTY_ROW_CLASS}>
            <span className="flex w-[5.25rem] flex-shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
              <Brain size={14} />
              {t('todo:fields.pomodoros')}
            </span>
            <div className="flex flex-1 items-center gap-2">
              <Input
                type="number"
                min={0}
                max={99}
                value={estimatedPomodoros || ''}
                onChange={(e) => {
                  const next = Number(e.target.value) || 0;
                  draftRef.current.estimatedPomodoros = next;
                  setEstimatedPomodoros(next);
                }}
                onBlur={handleBlur}
                placeholder="0"
                className="w-20 tabular-nums"
              />
              {completedPomodoros > 0 && !estimatedPomodoros && (
                <span className="text-xs tabular-nums text-muted-foreground">
                  {t('todo:pomodoro.completedCount', { count: completedPomodoros })}
                </span>
              )}
            </div>
          </div>

          {/* 番茄进度点阵（预估 vs 已完成） */}
          {Boolean(estimatedPomodoros) && (
            <div className="flex items-center gap-3 px-2 -mx-2 py-1">
              <span className="w-[4.75rem] flex-shrink-0" />
              <div
                className="flex flex-1 items-center gap-2"
                title={t('todo:detail.pomodoroProgress', {
                  done: completedPomodoros,
                  total: estimatedPomodoros,
                })}
              >
                <PomodoroDots done={completedPomodoros} total={estimatedPomodoros} />
                <span className="text-xs tabular-nums text-muted-foreground/70">
                  {completedPomodoros}/{estimatedPomodoros}
                </span>
              </div>
            </div>
          )}
        </div>

        <div className={SECTION_CLASS}>
          <LinkedResourcesSection item={item} onSaved={markSaved} />
        </div>

        {taskDialog}
        {/* 专注历史（有记录才显示） */}
        {(pomodoroHistory.length > 0 || historyFailed) && (
          <div
            ref={historySection}
            role="group"
            aria-label={t('todo:focusHistory.title')}
            tabIndex={-1}
            className={SECTION_CLASS}
            aria-busy={historyLoading}
          >
            {historyFailed && (
              <div role="status" className="flex items-center gap-2 text-xs">
                <span className="min-w-0 flex-1 text-destructive">{t('todo:focusHistory.loadFailed')}</span>
                <DsButton
                  ref={historyRetry}
                  variant="ghost"
                  size="sm"
                  aria-disabled={historyLoading}
                  onClick={historyLoading ? undefined : refreshHistory}
                  className="shrink-0"
                >
                  {t('common:retry')}
                </DsButton>
              </div>
            )}
            <FocusHistorySection
              records={pomodoroHistory}
              todayKey={todayKey}
              onStartFocus={isCompleted || focusStatus ? undefined : startFromHistory}
            />
          </div>
        )}
      </div>

      {/* 底部安全区由 MobileDetailOverlay 容器统一兜底，此处不再重复叠加 */}
      <div className="flex items-center justify-between gap-3 border-t border-border/35 px-5 py-3">
        {!confirmingDelete && (
          <span
            data-testid="todo-detail-updated-at"
            className="min-w-0 flex-shrink truncate text-xs text-muted-foreground"
          >
            {item.updatedAt
              ? t('todo:detail.updatedAt', {
                  date: new Date(item.updatedAt).toLocaleDateString(),
                })
              : ''}
          </span>
        )}
        <InlineConfirmDelete
          label={t('common:actions.delete')}
          question={t('todo:detail.deleteConfirm')}
          confirmLabel={t('common:actions.delete')}
          cancelLabel={t('common:actions.cancel')}
          onConfirmingChange={setConfirmingDelete}
          onConfirm={() => {
            if (deletingRef.current) return;
            deletingRef.current = true;
            clearPendingSaveTimers();
            draftRef.current = { ...committedRef.current };
            void Promise.resolve(deleteItem(item.id)).finally(() => {
              deletingRef.current = false;
            });
            onClose();
          }}
        />
      </div>
    </aside>
  );
};
