/**
 * TodoMainPanel - 待办项主面板
 *
 * 设计原则：扁平工作区，避免"盒中盒"嵌套。
 * - 顶部 study-shell-toolbar 承载标题/搜索/排序/优先级筛选
 * - 中部直接平铺快速添加栏 + 列表项（或空状态）；大列表虚拟化
 * - 右侧详情抽屉（桌面端）或全屏覆盖（移动端）
 * - 底部嵌入番茄钟面板
 *
 * 键盘：/ 搜索、n 快加、j/k 或 ↑/↓ 移动焦点、Space/x 完成、
 * Enter 打开详情、Delete 删除、Esc 关闭详情/清除焦点。
 * 子组件拆分在 ./main/ 目录（行、详情、四象限、改期菜单等）。
 */

import { TodayTodoSummaryBar } from './main/TodayTodoSummaryBar';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import {
  Calendar,
  CalendarPlus,
  CaretDown,
  CheckCircle,
  CircleNotch,
  Flag,
  ListChecks,
  MagnifyingGlass,
  Plus,
  SlidersHorizontal,
  X,
} from '@phosphor-icons/react';
import {
  DndContext,
  closestCenter,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { restrictToVerticalAxis } from '@dnd-kit/modifiers';
import { useTouchFriendlyDndSensors, SHELL_SAFE_AUTO_SCROLL } from '@/hooks/useTouchFriendlyDndSensors';
import { cn } from '@/utils/cn';
import { DsButton } from '@/components/ui/DsButton';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Input } from '@/components/ui/shad/Input';
import {
  AppMenu,
  AppMenuContent,
  AppMenuItem,
  AppMenuLabel,
  AppMenuSeparator,
  AppMenuTrigger,
} from '@/components/ui/app-menu/AppMenu';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { useDesktopHeader, useHasDesktopHeaderHost } from '@/components/layout/DesktopHeaderContext';
import { DesktopHeaderSearch } from '@/components/layout/DesktopHeaderSearch';
import {
  TITLEBAR_CONTROL_CLASS,
  TITLEBAR_INPUT_CLASS,
  TITLEBAR_TITLE_CLASS,
} from '@/components/layout/desktopTitlebarTokens';
import { useTodoStore } from '../stores/useTodoStore';
import { PomodoroPanel } from '@/features/pomodoro';
import { shiftLocalDateKey } from '@/shared/utils/localDate';
import { useLocalDateKey } from '@/hooks/useLocalDateKey';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';
import '../styles/todo-motion.css';
import type { EisenhowerQuadrant, TodoDueBucket, TodoItem, TodoPriority, TodoSortBy } from '../types';
import {
  PRIORITY_CONFIG,
  classifyEisenhower,
  detailBackTarget,
  groupItemsByDueBucket,
  localToday,
  sortTodoItems,
} from '../types';
import { useViewStore } from '@/stores/viewStore';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import { useKeyboardInset } from '@/hooks/useKeyboardHeight';
import { registerBackHandler, BACK_PRIORITY } from '@/app/navigation/androidBackCoordinator';
import { isEffectivelyVisible } from '../utils/domVisibility';
import { PriorityIcon, TodoDayContext, TodoItemRow, SortableTodoItemRow } from './main/TodoItemRow';
import { TodoRowsList, type TodoRowSpec } from './main/TodoRowsList';
import { TodoItemDetail } from './main/TodoItemDetail';
import { MatrixBoard } from './main/MatrixBoard';
import { TodoQuickAdd } from './main/TodoQuickAdd';
import { BulkActionBar } from './main/BulkActionBar';
import { mergeBatchItemsResults, runChunkedBulk } from './main/bulkChunks';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { InlineReveal } from './main/detail/InlineReveal';

// formatDueDateLabel 的实现移到 main/dueDateLabel.ts（行/chip/quick add 共用）；
// 这里保持导出位置不变（tests/vitest/todo/formatDueDateLabel.test.ts 从本模块导入）
export { formatDueDateLabel } from './main/dueDateLabel';

// ============================================================================
// MobileDetailOverlay — 移动端子屏全屏覆盖层（详情/回收站/番茄设置等共用）
// 滑入/滑出过渡 + Android 系统返回键关闭（BACK_PRIORITY.view：
// 叠加在其上的确认对话框等 overlay 层先于子屏被返回键关闭）
// 左边缘（24px）右滑返回：translateX 跟手，松手超过 1/3 宽度即关闭
// ============================================================================

const MOBILE_DETAIL_EXIT_MS = 200;
/** 左边缘触发返回手势的宽度 */
const OVERLAY_EDGE_WIDTH = 24;
/** 手势轴锁定阈值：位移超过该值且大于另一轴位移才接管 */
const OVERLAY_AXIS_LOCK_PX = 10;

export const MobileDetailOverlay: React.FC<{
  open: boolean;
  onClose: () => void;
  children: React.ReactNode;
}> = ({ open, onClose, children }) => {
  const [visible, setVisible] = useState(open);
  const [entered, setEntered] = useState(false);
  // 键盘避让（G3/残留#4）：iOS overlay 键盘下布局视口不变，聚焦低位输入框
  // （备注/提醒等）会被键盘遮住——用实时 inset 收缩内容区，让内部滚动容器
  // 能把焦点滚到可视区。Android adjustResize 下 inset≈0，无双重抬升。
  // （订阅该 hook 同时保证 useKeyboardHeight 单例开始向 root 写 --keyboard-inset）
  const keyboardInset = useKeyboardInset();
  // 退场动画期间 children 已变 null，缓存最后一帧内容避免闪空
  const lastChildrenRef = useRef<React.ReactNode>(children);
  if (open) {
    lastChildrenRef.current = children;
  }

  useEffect(() => {
    if (open) {
      setVisible(true);
      const frame = requestAnimationFrame(() => setEntered(true));
      return () => cancelAnimationFrame(frame);
    }
    setEntered(false);
    const timer = window.setTimeout(() => setVisible(false), MOBILE_DETAIL_EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [open]);

  const containerRef = useRef<HTMLDivElement | null>(null);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    return registerBackHandler(() => {
      // 保活守卫：todo 视图在被隐藏的 ViewLayerRenderer 离场层里仍保持挂载
      // （visibility:hidden），此时不消费返回键，交还给当前活跃视图
      if (!isEffectivelyVisible(containerRef.current)) return false;
      onCloseRef.current();
      return true;
    }, BACK_PRIORITY.view);
  }, [open]);

  useEventRegistry(
    open
      ? [
          {
            target: 'document',
            type: 'keydown',
            listener: (event: Event) => {
              const e = event as KeyboardEvent;
              if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
              if (!isEffectivelyVisible(containerRef.current)) return;
              const target = e.target instanceof Element ? e.target : null;
              if (
                target?.closest(
                  '[role="menu"], [role="listbox"], [role="dialog"]:not([data-wb-window]), [role="alertdialog"]',
                )
              ) {
                return;
              }
              e.preventDefault();
              e.stopPropagation();
              onCloseRef.current();
            },
          },
        ]
      : [],
    [open],
  );

  // ===== 左边缘右滑返回（触屏；pointer events + 轴锁定，内联实现） =====
  const [edgeDragX, setEdgeDragX] = useState(0);
  const edgeDragXRef = useRef(0);
  const edgeGestureRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    locked: boolean | 'rejected';
  }>({ pointerId: -1, startX: 0, startY: 0, locked: false });

  const setEdgeDrag = useCallback((x: number) => {
    edgeDragXRef.current = x;
    setEdgeDragX(x);
  }, []);

  useEffect(() => {
    if (!open) setEdgeDrag(0);
  }, [open, setEdgeDrag]);

  // 子屏全屏期间隔断页级三屏手势：MobileSlidingLayout 通过 touchstart/mousedown
  // 冒泡到布局容器启动手势，这里在子屏层截断冒泡，避免详情覆盖层上的滑动
  // 同时把下层侧栏拖出来（stopPropagation 不影响子屏内的滚动与点击）
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !visible) return;
    const stop = (e: Event) => e.stopPropagation();
    el.addEventListener('touchstart', stop, { passive: true });
    el.addEventListener('mousedown', stop);
    return () => {
      el.removeEventListener('touchstart', stop);
      el.removeEventListener('mousedown', stop);
    };
  }, [visible]);

  const handlePointerDown = useCallback((e: React.PointerEvent) => {
    if (!open || e.pointerType === 'mouse') return;
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect || e.clientX - rect.left > OVERLAY_EDGE_WIDTH) return;
    edgeGestureRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      locked: false,
    };
  }, [open]);

  const handlePointerMove = useCallback((e: React.PointerEvent) => {
    const g = edgeGestureRef.current;
    if (g.pointerId !== e.pointerId || g.locked === 'rejected') return;
    const dx = e.clientX - g.startX;
    const dy = e.clientY - g.startY;
    if (g.locked !== true) {
      if (Math.abs(dy) > OVERLAY_AXIS_LOCK_PX && Math.abs(dy) > Math.abs(dx)) {
        g.locked = 'rejected';
        return;
      }
      if (dx > OVERLAY_AXIS_LOCK_PX && dx > Math.abs(dy)) {
        g.locked = true;
        containerRef.current?.setPointerCapture(e.pointerId);
      } else {
        return;
      }
    }
    setEdgeDrag(Math.max(0, dx));
  }, [setEdgeDrag]);

  const handlePointerEnd = useCallback((e: React.PointerEvent) => {
    const g = edgeGestureRef.current;
    if (g.pointerId !== e.pointerId) return;
    const wasLocked = g.locked === true;
    edgeGestureRef.current.pointerId = -1;
    if (!wasLocked) return;
    const width = containerRef.current?.offsetWidth || window.innerWidth;
    const shouldClose = e.type !== 'pointercancel' && edgeDragXRef.current > width / 3;
    setEdgeDrag(0);
    if (shouldClose) onCloseRef.current();
  }, [setEdgeDrag]);

  React.useLayoutEffect(() => {
    containerRef.current?.toggleAttribute('inert', !open);
  }, [open]);

  if (!visible && !open) return null;

  return (
    <div
      ref={containerRef}
      data-no-screen-swipe
      className={cn(
        'absolute inset-0 z-40 flex bg-[color:var(--surface-root)]',
        'transition-transform duration-200 ease-out motion-reduce:transition-none',
        entered && open ? 'translate-x-0' : 'translate-x-full',
      )}
      style={{
        touchAction: 'pan-y',
        // 键盘弹出时收缩内容区（padding 变化无需过渡：键盘弹出本身就是瞬时事件）；
        // 底部安全区由 overlay 统一兜底（与键盘 inset 取大），子屏不再各自记得补
        paddingBottom: `max(${keyboardInset}px, var(--mobile-safe-area-bottom, 0px))`,
        ...(edgeDragX > 0
          ? { transform: `translateX(${edgeDragX}px)`, transition: 'none' as const }
          : null),
      }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerEnd}
      onPointerCancel={handlePointerEnd}
    >
      {open ? children : lastChildrenRef.current}
    </div>
  );
};

// ============================================================================
// TodoMainPanel
// ============================================================================

export type PomodoroSubView = 'settings' | 'stats';

interface TodoMainPanelProps {
  /**
   * 移动端：番茄钟设置/统计以 inline 子屏形式打开（由 TodoContentView 承载，
   * 联动统一顶栏返回箭头与 Android 返回键）。未提供时番茄钟按钮走桌面锚定弹层。
   */
  onOpenPomodoroSubView?: (view: PomodoroSubView) => void;
  /**
   * 桌面端：窗口标题栏 portal 目标（workbench 窗口的 wb-titlebar-slot）。
   * 提供时工具栏整体迁入窗口标题栏，页内不再重复渲染一条顶栏。
   */
  titlebarPortalTarget?: HTMLElement | null;
  /**
   * 移动端：工具栏操作已收进全局 UnifiedMobileHeader（搜索 + 更多菜单），
   * 隐藏页内冗余的 .study-shell-toolbar 顶栏行，仅在搜索开启时展开内联搜索框。
   */
  hideMobileToolbar?: boolean;
  /** 移动端受控搜索展开态（由 TodoContentView 顶栏搜索按钮驱动） */
  mobileSearchOpen?: boolean;
  onMobileSearchOpenChange?: (open: boolean) => void;
  /** 移动端受控批量多选态（由 TodoContentView 顶栏「更多」菜单驱动） */
  checkMode?: boolean;
  onCheckModeChange?: (active: boolean) => void;
  /** 与外层移动端顶栏共享详情未保存守卫 ref */
  detailCloseGuardRef?: React.MutableRefObject<((onConfirmClose: () => void) => boolean) | null>;
}

export const TodoMainPanel: React.FC<TodoMainPanelProps> = ({
  onOpenPomodoroSubView,
  titlebarPortalTarget,
  hideMobileToolbar = false,
  mobileSearchOpen: mobileSearchOpenProp,
  onMobileSearchOpenChange,
  checkMode: checkModeProp,
  onCheckModeChange,
  detailCloseGuardRef: externalDetailCloseGuardRef,
}) => {
  const { t } = useTranslation(['todo', 'common', 'sidebar']);
  const { isSmallScreen } = useBreakpoint();
  // workbench 窗口标题栏槽位走 portal；经典壳桌面端走统一 useDesktopHeader（面包屑范式）
  const hasDesktopHeaderHost = useHasDesktopHeaderHost();
  const toolbarPortalTarget = titlebarPortalTarget ?? null;
  const useClassicDesktopHeader = !isSmallScreen && !toolbarPortalTarget && hasDesktopHeaderHost;
  const inTitlebar = Boolean(toolbarPortalTarget) || useClassicDesktopHeader;

  // 细粒度订阅：只在各自切片变化时重渲染（zustand action 引用稳定）
  const items = useTodoStore((s) => s.items);
  const activeListId = useTodoStore((s) => s.activeListId);
  const setActiveList = useTodoStore((s) => s.setActiveList);
  const lists = useTodoStore((s) => s.lists);
  const isLoadingItems = useTodoStore((s) => s.isLoadingItems);
  const itemsLoadFailed = useTodoStore((s) => s.itemsLoadFailed);
  const itemsReady = !isLoadingItems && !itemsLoadFailed;
  const filter = useTodoStore((s) => s.filter);
  const selectedItemId = useTodoStore((s) => s.selectedItemId);
  const toggleItem = useTodoStore((s) => s.toggleItem);
  const deleteItem = useTodoStore((s) => s.deleteItem);
  const reorderItems = useTodoStore((s) => s.reorderItems);
  const selectItem = useTodoStore((s) => s.selectItem);
  const updateItem = useTodoStore((s) => s.updateItem);
  const setSearch = useTodoStore((s) => s.setSearch);
  const setPriorityFilter = useTodoStore((s) => s.setPriorityFilter);
  const setShowCompleted = useTodoStore((s) => s.setShowCompleted);
  const setSortBy = useTodoStore((s) => s.setSortBy);
  const setViewFilter = useTodoStore((s) => s.setViewFilter);
  const counts = useTodoStore((s) => s.counts);
  const overdueCount = useTodoStore((s) => s.overdueCount);
  const todayCompletedCount = useTodoStore((s) => s.todayCompletedCount);

  // Keep the open panel and quick-add draft in place across local midnight and wake-up.
  const todayKey = useLocalDateKey();
  const previousDay = useRef(todayKey);
  useEffect(() => {
    if (previousDay.current === todayKey) return;
    previousDay.current = todayKey;
    const state = useTodoStore.getState();
    void state.refreshCounts();
    if (!state.filter.search.trim() && ['today', 'overdue', 'upcoming'].includes(state.filter.view)) {
      void state.reloadCurrentView({ background: true });
    }
  }, [todayKey]);

  const activeList = lists.find((l) => l.id === activeListId);
  const selectedItem = items.find((i) => i.id === selectedItemId);
  const parentDetailId = detailBackTarget(items, selectedItem);
  const closeDetail = useCallback(() => selectItem(parentDetailId), [parentDetailId, selectItem]);

  // 虚拟化滚动容器（CustomScrollArea 的 viewport）
  const [scrollViewport, setScrollViewport] = useState<HTMLDivElement | null>(null);

  // 面板根节点：快捷键门禁用它判定承载环境（legacy 页面 vs workbench 窗口）
  const panelRootRef = useRef<HTMLDivElement | null>(null);
  const listColumnRef = useRef<HTMLDivElement | null>(null);
  const detailOpener = useRef<HTMLElement | null>(null);
  const detailId = selectedItem?.id;

  React.useLayoutEffect(() => {
    const root = panelRootRef.current;
    const list = listColumnRef.current;
    if (!root || !list) return;
    // 与实际容器查询结果同步。桌面分屏也可能使用覆盖布局，宽窗并排时列表仍可用。
    const syncDetail = () => {
      const detail = detailId ? root.querySelector<HTMLElement>('[data-todo-detail-panel]') : null;
      const coversList = !!detail && (isSmallScreen || getComputedStyle(detail).position === 'absolute');
      const active = document.activeElement;
      if (coversList && detail) {
        if (active instanceof HTMLElement && list.contains(active)) detailOpener.current = active;
        if (!list.hasAttribute('inert') || active === document.body) {
          if (list.contains(active) || active === document.body) detail.focus({ preventScroll: true });
        }
        list.setAttribute('inert', '');
      } else {
        list.removeAttribute('inert');
        if (!detailId) {
          const opener = detailOpener.current;
          detailOpener.current = null;
          if (opener?.isConnected && (active === document.body || root.contains(active))) {
            opener.focus({ preventScroll: true });
          }
        }
      }
    };
    syncDetail();
    if (!detailId || isSmallScreen || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(syncDetail);
    observer.observe(root);
    return () => observer.disconnect();
  }, [detailId, isSmallScreen]);

  // 详情面板未保存修改守卫：Esc / 移动端覆盖层返回 / 移动端顶栏返回箭头先经详情守卫确认
  const internalDetailCloseGuardRef = useRef<((onConfirmClose: () => void) => boolean) | null>(null);
  const detailCloseGuardRef = externalDetailCloseGuardRef ?? internalDetailCloseGuardRef;

  // 键盘导航焦点行（j/k / ↑↓ 移动；Space/x 完成；Enter 详情；Delete 删除）
  const [focusedItemId, setFocusedItemId] = useState<string | null>(null);

  // 窄屏：搜索折叠为图标（或由全局顶栏触发），开启后在顶部展开内联输入行
  const mobileSearchTriggerRef = useRef<HTMLButtonElement>(null);
  const [internalMobileSearchOpen, setInternalMobileSearchOpen] = useState(false);
  const mobileSearchOpen = mobileSearchOpenProp ?? internalMobileSearchOpen;
  const setMobileSearchOpen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      const resolved = typeof next === 'function' ? next(mobileSearchOpen) : next;
      if (onMobileSearchOpenChange) onMobileSearchOpenChange(resolved);
      else setInternalMobileSearchOpen(resolved);
    },
    [mobileSearchOpen, onMobileSearchOpenChange],
  );

  // 批量多选（Cmd/Ctrl 点选 + Shift 范围选）；非空时工具栏下方出现内联批量操作条
  const [checkedIds, setCheckedIds] = useState<ReadonlySet<string>>(new Set());
  const lastCheckedIdRef = useRef<string | null>(null);
  const checkedIdsRef = useRef(checkedIds);
  checkedIdsRef.current = checkedIds;

  const clearChecked = useCallback(() => {
    lastCheckedIdRef.current = null;
    setCheckedIds((prev) => (prev.size > 0 ? new Set() : prev));
  }, []);

  // 移动端顶栏退出多选模式时同步清空已勾选条目，避免批量操作栏残留
  useEffect(() => {
    if (checkModeProp === false) {
      clearChecked();
    }
  }, [checkModeProp, clearChecked]);

  // 触屏批量多选模式：触屏无 Cmd/Ctrl/Shift 修饰键，工具栏/顶栏「选择」开关进入，
  // 进入后行首显示复选框、点行即勾选（不打开详情）。行内左右滑手势暂停避免误触。
  const [internalCheckMode, setInternalCheckMode] = useState(false);
  const checkMode = checkModeProp ?? internalCheckMode;
  const setCheckMode = useCallback(
    (active: boolean) => {
      if (onCheckModeChange) onCheckModeChange(active);
      else setInternalCheckMode(active);
    },
    [onCheckModeChange],
  );
  const exitCheckMode = useCallback(() => {
    setCheckMode(false);
    clearChecked();
  }, [setCheckMode, clearChecked]);

  // 多选模式下 Android 返回键 = 退出多选（先于导航返回）
  useEffect(() => {
    if (!checkMode) return;
    return registerBackHandler(() => {
      // 保活守卫：todo 视图在被隐藏的 ViewLayerRenderer 保活层里仍保持挂载
      // （visibility:hidden），此时不消费返回键，交还给当前活跃视图
      if (!isEffectivelyVisible(panelRootRef.current)) return false;
      exitCheckMode();
      return true;
    }, BACK_PRIORITY.overlay);
  }, [checkMode, exitCheckMode]);

  // 分组折叠（upcoming/today 视图的时间段分组）
  const [collapsedBuckets, setCollapsedBuckets] = useState<ReadonlySet<TodoDueBucket>>(new Set());
  const [completedCollapsed, setCompletedCollapsed] = useState(false);
  const toggleBucketCollapsed = useCallback((bucket: TodoDueBucket) => {
    setCollapsedBuckets((prev) => {
      const next = new Set(prev);
      if (next.has(bucket)) next.delete(bucket);
      else next.add(bucket);
      return next;
    });
  }, []);

  const { filteredItems, pendingCount, completedCount } = useMemo(() => {
    // 计数与列表同口径：搜索/优先级筛选后的当前数据集
    const byPriority = items.filter(
      (item) => !filter.priorityFilter || item.priority === filter.priorityFilter,
    );
    const visible = byPriority.filter(
      (item) =>
        filter.view === 'completed' || filter.showCompleted || item.status !== 'completed',
    );
    return {
      filteredItems: sortTodoItems(visible, filter.sortBy),
      pendingCount: byPriority.filter((i) => !i.parentId && i.status === 'pending').length,
      completedCount: byPriority.filter((i) => !i.parentId && i.status === 'completed').length,
    };
  }, [items, filter.priorityFilter, filter.showCompleted, filter.view, filter.sortBy]);

  const activeTodayOrOverdueCount =
    filter.view === 'today' && !filter.search.trim() && !filter.priorityFilter && !isLoadingItems
      ? pendingCount
      : Math.max(counts?.todayCount ?? 0, overdueCount);

  // ===== 主列表只展示顶层任务：子任务一律归属父任务（父行展示 done/total 进度徽标，详情面板交互勾选），绝不平铺成独立顶层行 =====
  const isManualSortView = filter.view === 'all' && !filter.search.trim() && filter.sortBy === 'manual';

  const topLevelItems = useMemo(
    () => filteredItems.filter((item) => !item.parentId),
    [filteredItems],
  );

  const splitCompletedSection = filter.view !== 'completed' && filter.showCompleted && filter.view !== 'matrix';
  const activeTopLevelItems = useMemo(
    () => (splitCompletedSection ? topLevelItems.filter((item) => item.status !== 'completed') : topLevelItems),
    [splitCompletedSection, topLevelItems],
  );
  const completedSectionItems = useMemo(
    () => (splitCompletedSection ? topLevelItems.filter((item) => item.status === 'completed') : []),
    [splitCompletedSection, topLevelItems],
  );

  // ===== 'upcoming'/'today' 视图：按时间段分组（仅活跃顶层任务参与分桶） =====
  const upcomingGroups = useMemo(() => {
    if (filter.view !== 'upcoming' && filter.view !== 'today') return null;
    const groups = groupItemsByDueBucket(activeTopLevelItems, todayKey);
    // today 视图只有逾期/今天两组；只有「今天」一组时无需组头，退回普通列表
    if (filter.view === 'today' && groups.length === 1 && groups[0].bucket === 'today') {
      return null;
    }
    return groups;
  }, [filter.view, activeTopLevelItems, todayKey]);

  // ===== 'matrix' 视图：四象限归类 =====
  const matrixQuadrants = useMemo(() => {
    if (filter.view !== 'matrix') return null;
    const map: Record<EisenhowerQuadrant, TodoItem[]> = {
      urgentImportant: [],
      importantNotUrgent: [],
      urgentNotImportant: [],
      neither: [],
    };
    for (const item of topLevelItems) {
      map[classifyEisenhower(item, todayKey)].push(item);
    }
    return map;
  }, [filter.view, topLevelItems, todayKey]);

  // 计算子任务进度（含被 showCompleted 过滤掉的已完成子任务，进度才真实）。
  // 一次 O(n) 预聚合成 Map，替代此前每个父行 O(n) 过滤（大列表 O(n²) 热点）
  const subtaskProgressById = useMemo(() => {
    const map = new Map<string, { done: number; total: number }>();
    for (const item of items) {
      if (!item.parentId) continue;
      let entry = map.get(item.parentId);
      if (!entry) {
        entry = { done: 0, total: 0 };
        map.set(item.parentId, entry);
      }
      entry.total += 1;
      if (item.status === 'completed') entry.done += 1;
    }
    return map;
  }, [items]);

  const subtaskProgressOf = useCallback(
    (parentId: string): { done: number; total: number } | undefined =>
      subtaskProgressById.get(parentId),
    [subtaskProgressById],
  );

  // 分组内行规格：仅渲染顶层任务行，父行保留子任务进度徽标
  const upcomingGroupRows = useMemo(() => {
    if (!upcomingGroups) return null;
    return upcomingGroups.map((group) => ({
      ...group,
      rows: group.items.map((item): TodoRowSpec => ({
        item,
        subtaskProgress: subtaskProgressOf(item.id),
      })),
    }));
  }, [upcomingGroups, subtaskProgressOf]);

  // 顶层行规格交给 TodoRowsList（>100 行自动虚拟化）
  const listRows = useMemo<TodoRowSpec[]>(
    () => activeTopLevelItems.map((item) => ({ item, subtaskProgress: subtaskProgressOf(item.id) })),
    [activeTopLevelItems, subtaskProgressOf],
  );
  const completedSectionRows = useMemo<TodoRowSpec[]>(
    () => completedSectionItems.map((item) => ({ item, subtaskProgress: subtaskProgressOf(item.id) })),
    [completedSectionItems, subtaskProgressOf],
  );

  // 键盘导航的可见行顺序（跨所有视图分支统一口径；折叠分组内的行不参与 j/k）
  const visibleRowIds = useMemo(() => {
    if (matrixQuadrants) {
      return (Object.keys(matrixQuadrants) as EisenhowerQuadrant[]).flatMap((q) =>
        matrixQuadrants[q].map((i) => i.id),
      );
    }
    const activeIds = upcomingGroupRows
      ? upcomingGroupRows
          .filter((g) => !collapsedBuckets.has(g.bucket))
          .flatMap((g) => g.rows.map((r) => r.item.id))
      : listRows.map((r) => r.item.id);
    const completedIds = !completedCollapsed ? completedSectionRows.map((r) => r.item.id) : [];
    return [...activeIds, ...completedIds];
  }, [matrixQuadrants, upcomingGroupRows, listRows, collapsedBuckets, completedCollapsed, completedSectionRows]);

  const visibleRowIdsRef = useRef<string[]>(visibleRowIds);
  visibleRowIdsRef.current = itemsReady ? visibleRowIds : [];
  const focusedItemIdRef = useRef<string | null>(focusedItemId);
  focusedItemIdRef.current = itemsReady ? focusedItemId : null;

  // 焦点行不在当前可见集合时清除（切换视图/过滤/删除后）
  useEffect(() => {
    if (focusedItemId && !visibleRowIds.includes(focusedItemId)) {
      setFocusedItemId(null);
    }
  }, [visibleRowIds, focusedItemId]);

  // 多选集合同步收敛：已不可见的行（删除/过滤/切视图）移出选择集
  useEffect(() => {
    setCheckedIds((prev) => {
      if (prev.size === 0) return prev;
      const visible = new Set(visibleRowIds);
      const next = new Set([...prev].filter((id) => visible.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [visibleRowIds]);

  // Cmd/Ctrl 点选切换；Shift 从上一次点选位置做范围并选。
  const handleCheckToggle = useCallback((id: string, opts: { shift: boolean }) => {
    const ids = visibleRowIdsRef.current;
    setCheckedIds((prev) => {
      const next = new Set(prev);
      const anchor = lastCheckedIdRef.current;
      if (opts.shift && anchor && ids.includes(anchor) && ids.includes(id)) {
        const from = ids.indexOf(anchor);
        const to = ids.indexOf(id);
        for (let i = Math.min(from, to); i <= Math.max(from, to); i++) {
          next.add(ids[i]);
        }
      } else if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
    lastCheckedIdRef.current = id;
    // 多选期间同步键盘焦点，j/k 从最近点选位置继续
    setFocusedItemId(id);
  }, []);

  // 焦点行滚动到可见区域（虚拟化分支由 TodoRowsList 内部 scrollToIndex 兜底）
  useEffect(() => {
    if (!focusedItemId) return;
    panelRootRef.current
      ?.querySelector(`[data-agent-entity="todo:${focusedItemId}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [focusedItemId]);

  // 键盘快捷键（非输入态生效）。作用域门禁分两种承载环境：
  // - legacy 页面：currentView === 'todo'；
  // - workbench 窗口（祖先带 data-wb-sys-app="todo"，见 TodoAppWindow）：
  //   legacy currentView 恒不为 'todo'，改为要求事件发生在本面板所在的
  //   聚焦窗口内（窗壳 data-focused 仅聚焦时存在，见 WindowShell）。
  const handleDocumentKeyDown = useCallback((event: Event) => {
    const e = event as KeyboardEvent;
    if (e.defaultPrevented || isComposingKeyEvent(e)) return;
    if (e.repeat && [' ', 'x', 'Enter', 'Backspace', 'Delete'].includes(e.key)) return;
    if (listColumnRef.current?.hasAttribute('inert') && e.key !== 'Escape') return;
    const moveFocus = (delta: number) => {
      const ids = visibleRowIdsRef.current;
      if (ids.length === 0) return;
      const current = focusedItemIdRef.current;
      const index = current ? ids.indexOf(current) : -1;
      const next =
        index < 0
          ? delta > 0
            ? 0
            : ids.length - 1
          : Math.min(ids.length - 1, Math.max(0, index + delta));
      setFocusedItemId(ids[next]);
    };

    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const target = e.target instanceof HTMLElement ? e.target : null;
    const wbHost = panelRootRef.current?.closest<HTMLElement>('[data-wb-sys-app="todo"]');
    const windowShell = wbHost?.closest<HTMLElement>('[data-wb-window]');
    if (wbHost) {
      if (windowShell && !windowShell.hasAttribute('data-focused')) return;
      const scope = windowShell ?? wbHost;
      if (!target || !scope.contains(target)) return;
    } else if (useViewStore.getState().currentView !== 'todo') {
      return;
    }
    if (
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable)
    ) {
      return;
    }
    // 焦点在按钮/菜单/弹层内时不做列表导航（Space/Enter 会双重触发）；
    // 注意工作台窗口外壳（[data-wb-window]）自身带 role="dialog"，不应屏蔽窗口内列表导航；
    // / 与 n 这类无冲突入口仍然放行
    // 焦点或事件源在右侧/内联任务详情抽屉内时，完全交由详情面板自身处理，
    // 防止在子任务输入框清空/失焦或点击详情非输入区域后按 Backspace/Delete 误删父任务。
    if (target?.closest('[data-todo-detail-panel]')) {
      return;
    }
    const inControl = Boolean(
      target?.closest('button, [role="menu"], [role="dialog"]:not([data-wb-window]), [role="listbox"]'),
    );
    const isListNavKey = [
      'j', 'k', 'ArrowDown', 'ArrowUp', ' ', 'x', 'Enter', 'Delete', 'Backspace',
    ].includes(e.key);
    if (inControl && isListNavKey) return;
    if (e.key === '/') {
      const searchHost = windowShell ?? wbHost ?? (useClassicDesktopHeader ? document : panelRootRef.current);
      const search = searchHost?.querySelector<HTMLInputElement>('[data-todo-search]');
      if (search || isSmallScreen) {
        e.preventDefault();
        if (search) search.focus();
        else setMobileSearchOpen(true);
      }
    } else if (e.key === 'n' || e.key === 'N') {
      const quickAdd = panelRootRef.current?.querySelector<HTMLInputElement>('[data-todo-quick-add]');
      if (quickAdd) {
        e.preventDefault();
        quickAdd.focus();
      }
    } else if (e.key === 'j' || e.key === 'ArrowDown') {
      e.preventDefault();
      moveFocus(1);
    } else if (e.key === 'k' || e.key === 'ArrowUp') {
      e.preventDefault();
      moveFocus(-1);
    } else if ((e.key === ' ' || e.key === 'x') && focusedItemIdRef.current) {
      e.preventDefault();
      void useTodoStore.getState().toggleItem(focusedItemIdRef.current);
    } else if (e.key === 'Enter' && focusedItemIdRef.current) {
      e.preventDefault();
      useTodoStore.getState().selectItem(focusedItemIdRef.current);
    } else if (
      (e.key === 'Delete' || e.key === 'Backspace') &&
      focusedItemIdRef.current &&
      !useTodoStore.getState().selectedItemId
    ) {
      e.preventDefault();
      const id = focusedItemIdRef.current;
      // 删除前把焦点交给相邻行，键盘流不中断（删除本身带撤销 toast）
      const ids = visibleRowIdsRef.current;
      const index = ids.indexOf(id);
      setFocusedItemId(ids[index + 1] ?? ids[index - 1] ?? null);
      void useTodoStore.getState().deleteItem(id);
    } else if (e.key === 'Escape') {
      // 桌面端：Esc 依次退出 多选 → 详情面板 → 键盘焦点行
      const { selectedItemId: selected } = useTodoStore.getState();
      if (checkedIdsRef.current.size > 0) {
        e.preventDefault();
        clearChecked();
      } else if (selected) {
        e.preventDefault();
        const guard = detailCloseGuardRef.current;
        if (guard) {
          guard(closeDetail);
        } else {
          closeDetail();
        }
      } else if (focusedItemIdRef.current) {
        e.preventDefault();
        setFocusedItemId(null);
      }
    }
  }, [clearChecked, closeDetail, detailCloseGuardRef, isSmallScreen, setMobileSearchOpen, useClassicDesktopHeader]);

  useEventRegistry(
    [{ target: 'document', type: 'keydown', listener: handleDocumentKeyDown }],
    [handleDocumentKeyDown],
  );

  // 触屏友好：TouchSensor 长按 250ms 激活 + 8px 容差，避免竖向滚动被拖拽排序劫持（R2-07）；
  // 与 FinderFileList 等共用同一传感器范式。桌面 MouseSensor 距离激活，键盘可达。
  const sensors = useTouchFriendlyDndSensors();

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      const { active, over } = event;
      if (!over || active.id === over.id) return;
      const ids = activeTopLevelItems.map((i) => i.id);
      const from = ids.indexOf(String(active.id));
      const to = ids.indexOf(String(over.id));
      if (from < 0 || to < 0) return;
      const reordered = [...ids];
      reordered.splice(to, 0, ...reordered.splice(from, 1));
      void reorderItems(reordered);
    },
    [activeTopLevelItems, reorderItems],
  );

  // 行内改名（双击标题触发）
  const handleRename = useCallback(
    (id: string, title: string) => {
      void updateItem({ id, title });
    },
    [updateItem],
  );

  // 点击选中行时同步键盘焦点，j/k 从当前位置继续；普通点击同时退出多选
  const handleSelect = useCallback(
    (id: string) => {
      clearChecked();
      setFocusedItemId(id);
      selectItem(id);
    },
    [clearChecked, selectItem],
  );

  // 逾期分组头「全部改到今天」：store 批量改期（每片单事务 + 乐观更新 + 失败回滚 + 静默校准）。
  // 后端单命令上限 500：超限时经 runChunkedBulk 按片顺序调用，聚合各片结果统一 toast/撤销
  const [reschedulingOverdue, setReschedulingOverdue] = useState(false);
  const handleRescheduleOverdueToToday = useCallback(
    async (overdueItems: TodoItem[]) => {
      if (overdueItems.length === 0) return;
      setReschedulingOverdue(true);
      try {
        // 固定「今天」于操作起点：分片顺序执行跨午夜时各片仍改到同一天
        const today = localToday();
        const { results, failed } = await runChunkedBulk(
          overdueItems.map((i) => i.id),
          (chunk) => useTodoStore.getState().bulkRescheduleItems(chunk, today),
        );
        const merged = mergeBatchItemsResults(results);
        if (merged.items.length === 0) {
          // 全部被跳过（如并发删除）也给出反馈；分片失败时 store 已弹错，这里不再叠加
          if (!failed && merged.skippedIds.length > 0) {
            showGlobalNotification(
              'info',
              t('todo:bulk.skippedCount', {
                count: merged.skippedIds.length,
                defaultValue: '跳过 {{count}} 项',
              }),
            );
          }
          return;
        }
        // 撤销覆盖聚合后的全部生效项：按原到期日分组批量改回。
        // 正向操作未传 dueTime（= 保留原时间），撤销只需还原日期
        const affectedIds = new Set(merged.items.map((i) => i.id));
        const idsByOriginalDate = new Map<string, string[]>();
        for (const item of overdueItems) {
          if (!affectedIds.has(item.id) || !item.dueDate) continue;
          const group = idsByOriginalDate.get(item.dueDate);
          if (group) group.push(item.id);
          else idsByOriginalDate.set(item.dueDate, [item.id]);
        }
        showGlobalNotification(
          'success',
          t('todo:reschedule.movedToToday', {
            count: merged.items.length,
            defaultValue: '已把 {{count}} 项改到今天',
          }),
          undefined,
          {
            action: {
              label: t('todo:notifications.undo'),
              onClick: () => {
                void (async () => {
                  for (const [date, ids] of idsByOriginalDate) {
                    await runChunkedBulk(ids, (chunk) =>
                      useTodoStore.getState().bulkRescheduleItems(chunk, date),
                    );
                  }
                })();
              },
            },
          },
        );
      } finally {
        setReschedulingOverdue(false);
      }
    },
    [t],
  );

  const viewTitle = (() => {
    switch (filter.view) {
      case 'today':
        return t('todo:views.today');
      case 'upcoming':
        return t('todo:views.upcoming');
      case 'matrix':
        return t('todo:views.matrix');
      case 'overdue':
        return t('todo:views.overdue');
      case 'completed':
        return t('todo:views.completed');
      default:
        return activeList?.title || t('todo:views.inbox');
    }
  })();

  const effectiveTodayCompletedCount =
    filter.view === 'today' && !filter.showCompleted && !filter.priorityFilter
      ? Math.max(completedCount, todayCompletedCount)
      : completedCount;
  const isPriorityFilteredEmpty = Boolean(filter.priorityFilter && !filter.search.trim() && topLevelItems.length === 0);
  const otherPendingLists =
    filter.view === 'all' && !filter.search.trim() && !filter.priorityFilter &&
    !topLevelItems.length && (!activeList || activeList.isDefault)
      ? (counts?.perList ?? []).flatMap(({ listId, pendingCount: count }) => {
          const list = count > 0 ? lists.find((candidate) => candidate.id === listId) : null;
          return list && !list.isDefault && !list.deletedAt ? [{ list, count }] : [];
        })
      : [];
  const isTodayAllDone =
    !filter.search.trim() &&
    !filter.priorityFilter &&
    filter.view === 'today' &&
    effectiveTodayCompletedCount > 0 &&
    pendingCount === 0;
  const isTodayFreshEmpty =
    !filter.search.trim() &&
    !filter.priorityFilter &&
    filter.view === 'today' &&
    effectiveTodayCompletedCount === 0 &&
    pendingCount === 0;

  // 空态按视图差异化：清零类视图用庆祝语气；今日全部完成时附带完成数与衔接行动。
  const emptyState = (() => {
    if (filter.search.trim()) {
      return {
        icon: MagnifyingGlass,
        title: t('todo:empty.noSearchResults'),
        hint: t('todo:empty.noSearchResultsHint'),
        celebratory: false,
      };
    }
    if (isPriorityFilteredEmpty && filter.priorityFilter) {
      return {
        icon: Flag,
        title: t('todo:empty.noSearchResults'),
        hint: t('todo:filters.priorityActive', { priority: t(PRIORITY_CONFIG[filter.priorityFilter].labelKey) }),
        celebratory: false,
      };
    }
    switch (filter.view) {
      case 'today':
        return {
          icon: CheckCircle,
          title: t('todo:empty.todayClear'),
          hint: isTodayAllDone ? t('todo:empty.todayAllDoneHint') : t('todo:empty.todayClearHint'),
          celebratory: true,
        };
      case 'overdue':
        return {
          icon: CheckCircle,
          title: t('todo:empty.overdueClear'),
          hint: t('todo:empty.overdueClearHint'),
          celebratory: true,
        };
      case 'upcoming':
        return {
          icon: Calendar,
          title: t('todo:empty.upcomingClear'),
          hint: t('todo:empty.upcomingClearHint'),
          celebratory: false,
        };
      case 'completed':
        return {
          icon: ListChecks,
          title: t('todo:empty.completedEmpty'),
          hint: t('todo:empty.completedEmptyHint'),
          celebratory: false,
        };
      default: {
        if (activeTodayOrOverdueCount > 0) {
          const isInboxView = !activeList || activeList.isDefault;
          return {
            icon: Calendar,
            title: isInboxView
              ? t('todo:empty.inboxClearWithToday', { count: activeTodayOrOverdueCount })
              : t('todo:empty.listEmptyWithToday', { list: viewTitle, count: activeTodayOrOverdueCount }),
            hint: t('todo:empty.inboxClearWithTodayHint'),
            celebratory: false,
          };
        }
        return {
          icon: ListChecks,
          title: t('todo:empty.noItems'),
          hint: t('todo:empty.hint'),
          celebratory: false,
        };
      }
    }
  })();

  // 今日负荷摘要：未完成顶层任务的预估番茄合计（仅 today 视图、有预估时显示）
  const todayPomodoroLoad = useMemo(() => {
    if (filter.view !== 'today') return 0;
    return items
      .filter((i) => !i.parentId && i.status === 'pending')
      .reduce((acc, i) => {
        const remaining = (i.estimatedPomodoros || 0) - (i.completedPomodoros || 0);
        return acc + Math.max(0, remaining);
      }, 0);
  }, [filter.view, items]);

  // 快速添加在所有可编辑视图可用（completed 只读）；智能视图带上合适的默认截止日
  const showQuickAdd = filter.view !== 'completed';
  const quickAddDefaultDueDate = (() => {
    switch (filter.view) {
      case 'today':
      case 'overdue':
        return todayKey;
      case 'upcoming':
        return shiftLocalDateKey(todayKey, 1);
      default:
        return undefined;
    }
  })();

  // 各优先级在当前数据集中的条数（合并进视图选项菜单，选择前可预知筛选规模）
  const countByPriority = useMemo(() => {
    const map: Record<TodoPriority, number> = {
      none: 0,
      low: 0,
      medium: 0,
      high: 0,
      urgent: 0,
    };
    for (const item of items) {
      if (item.parentId) continue;
      if (filter.view !== 'completed' && !filter.showCompleted && item.status === 'completed') {
        continue;
      }
      map[item.priority as TodoPriority] = (map[item.priority as TodoPriority] ?? 0) + 1;
    }
    return map;
  }, [items, filter.view, filter.showCompleted]);

  const hasActiveViewOption =
    Boolean(filter.priorityFilter) ||
    filter.sortBy !== 'manual' ||
    (filter.showCompleted && filter.view !== 'completed') ||
    checkMode;

  const statsMeta = itemsReady ? (
    <span className="inline-flex min-w-0 items-center gap-2">
      <span className="min-w-0 truncate font-mono text-xs tabular-nums text-muted-foreground/60">
        {pendingCount}&nbsp;{t('todo:stats.pending')}
        {completedCount > 0 && (
          <>
            <span className="mx-1 text-muted-foreground/30">·</span>
            {completedCount}&nbsp;{t('todo:stats.completed')}
          </>
        )}
        {todayPomodoroLoad > 0 && (
          <>
            <span className="mx-1 text-muted-foreground/30">·</span>
            <span title={t('todo:stats.pomodoroLoadHint')}>
              {t('todo:stats.pomodoroLoad', { count: todayPomodoroLoad })}
            </span>
          </>
        )}
      </span>
      {/* 完成进度微条（与番茄目标条同款视觉；完成即清零的视图不显示） */}
      {filter.view !== 'completed' && completedCount > 0 && pendingCount + completedCount > 0 && (
        <span
          className="inline-flex h-1 w-14 flex-shrink-0 self-center overflow-hidden rounded-full bg-[color:var(--shell-workspace-border)]"
          title={t('todo:stats.progressTitle', {
            done: completedCount,
            total: pendingCount + completedCount,
          })}
        >
          <span
            className="h-full rounded-full bg-[color:hsl(var(--success))] transition-all duration-500 motion-reduce:transition-none"
            style={{
              width: `${Math.round((completedCount / (pendingCount + completedCount)) * 100)}%`,
            }}
          />
        </span>
      )}
    </span>
  ) : null;

  const closeMobileSearch = () => {
    if (filter.search) setSearch('');
    setMobileSearchOpen(false);
    mobileSearchTriggerRef.current?.focus({ preventScroll: true });
  };
  // 窄窗标题栏只能放触发按钮。搜索行留在内容区，供标题栏、移动顶栏和内联工具栏共用。
  const mobileSearchRow = isSmallScreen && mobileSearchOpen && (
    <div className={cn('ui-rise-in flex w-full min-w-0 shrink-0 items-center gap-2',
      toolbarPortalTarget || hideMobileToolbar
        ? 'border-b border-[color:var(--shell-workspace-border)] px-4 py-2'
        : 'pb-1',
    )}>
      <div className="relative min-w-0 flex-1">
        <MagnifyingGlass className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground/60" size={15} />
        <Input
          type="search"
          autoFocus
          value={filter.search}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Escape' || isComposingKeyEvent(e)) return;
            e.preventDefault();
            e.stopPropagation();
            closeMobileSearch();
          }}
          aria-label={t('todo:actions.search')}
          placeholder={t('todo:actions.search')}
          data-todo-search
          className="h-10 w-full pl-9 pr-3 text-base [@media(pointer:coarse)]:h-11"
        />
      </div>
      <DsButton variant="ghost" size="icon" iconOnly onClick={closeMobileSearch}
        aria-label={t('common:actions.close', '关闭')} className="flex-shrink-0">
        <X size={16} />
      </DsButton>
    </div>
  );

  const actionControls = (
    <>
      {isSmallScreen ? (
        // 窄屏：搜索折叠为图标（≥44px 触控），点击展开下方内联输入行
        <DsButton
          variant="ghost"
          size="icon"
          iconOnly
          ref={mobileSearchTriggerRef}
          onClick={() => mobileSearchOpen ? closeMobileSearch() : setMobileSearchOpen(true)}
          aria-expanded={mobileSearchOpen}
          aria-label={t('todo:actions.search')}
          title={t('todo:actions.search')}
          className={cn(
            (mobileSearchOpen || filter.search.trim()) && 'text-primary',
          )}
        >
          <MagnifyingGlass size={16} />
        </DsButton>
      ) : useClassicDesktopHeader ? (
        <DesktopHeaderSearch
          value={filter.search}
          onChange={setSearch}
          placeholder={t('todo:actions.search')}
          inputDataAttrs={{ 'data-todo-search': '' }}
        />
      ) : (
        <div className="relative">
          <MagnifyingGlass className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground/60" size={14} />
          <Input
            type="search"
            value={filter.search}
            onChange={(e) => setSearch(e.target.value)}
            aria-label={t('todo:actions.search')}
            placeholder={t('todo:actions.search')}
            data-todo-search
            className={inTitlebar
              ? cn(TITLEBAR_INPUT_CLASS, 'w-36 pl-8 pr-3 transition-[width] duration-150 focus:w-48')
              : 'h-8 w-28 pl-8 pr-3 text-xs sm:w-48'}
          />
        </div>
      )}

      {/* 已激活优先级筛选时外露一键清除芯片，避免用户忘记列表被筛选 */}
      {filter.priorityFilter && (
        <DsButton
          variant="ghost"
          size="sm"
          onClick={() => setPriorityFilter(null)}
          title={t('todo:filters.clearFilter', '清除筛选')}
          aria-label={t('todo:filters.clearFilter', '清除筛选')}
          className={cn(
            inTitlebar && TITLEBAR_CONTROL_CLASS,
            'bg-primary/10 text-primary hover:bg-primary/15',
          )}
        >
          <PriorityIcon priority={filter.priorityFilter} className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">{t(PRIORITY_CONFIG[filter.priorityFilter].labelKey)}</span>
          <X size={12} />
        </DsButton>
      )}

      {/* 多选模式激活时外露快捷退出入口 */}
      {checkMode && (
        <DsButton
          variant="ghost"
          size="sm"
          onClick={exitCheckMode}
          data-selected="true"
          aria-pressed="true"
          aria-label={t('todo:bulk.selectMode', '选择')}
          title={t('todo:bulk.selectMode', '选择')}
          className={cn(
            inTitlebar && TITLEBAR_CONTROL_CLASS,
            'bg-primary/10 text-primary hover:bg-primary/15',
          )}
        >
          <ListChecks size={14} />
          <span className="hidden sm:inline">{t('todo:bulk.selectMode', '选择')}</span>
          <X size={12} />
        </DsButton>
      )}

      {/* 统一视图选项菜单：收敛排序、优先级筛选、显示已完成与批量选择，保持顶栏清爽 */}
      <AppMenu>
        <AppMenuTrigger asChild>
          <DsButton
            variant="ghost"
            size="sm"
            data-testid="todo-view-options-trigger"
            data-selected={hasActiveViewOption}
            aria-label={t('todo:filters.viewOptions', '视图')}
            title={t('todo:filters.viewOptions', '视图')}
            className={cn(
              inTitlebar && TITLEBAR_CONTROL_CLASS,
              hasActiveViewOption && 'bg-primary/10 text-primary hover:bg-primary/15',
            )}
          >
            <SlidersHorizontal size={14} />
            <span className="hidden sm:inline">{t('todo:filters.viewOptions', '视图')}</span>
          </DsButton>
        </AppMenuTrigger>
        <AppMenuContent align="end" width={204}>
          <AppMenuLabel>{t('todo:sort.label')}</AppMenuLabel>
          {(['manual', 'dueDate', 'priority', 'title'] as TodoSortBy[]).map((sortBy) => (
            <AppMenuItem
              key={sortBy}
              checked={filter.sortBy === sortBy}
              onClick={() => setSortBy(sortBy)}
            >
              {t(`todo:sort.${sortBy}`)}
            </AppMenuItem>
          ))}
          <AppMenuSeparator />
          <AppMenuLabel>{t('todo:filters.priority')}</AppMenuLabel>
          <AppMenuItem
            checked={!filter.priorityFilter}
            onClick={() => setPriorityFilter(null)}
          >
            {t('todo:filters.allPriorities')}
          </AppMenuItem>
          {(['urgent', 'high', 'medium', 'low', 'none'] as TodoPriority[]).map((p) => (
            <AppMenuItem
              key={p}
              checked={filter.priorityFilter === p}
              icon={<PriorityIcon priority={p} className="h-3.5 w-3.5" />}
              suffix={
                itemsReady && countByPriority[p] > 0 ? (
                  <span className="text-xs tabular-nums text-muted-foreground/60">
                    {countByPriority[p]}
                  </span>
                ) : undefined
              }
              onClick={() => setPriorityFilter(p)}
            >
              {t(PRIORITY_CONFIG[p].labelKey)}
            </AppMenuItem>
          ))}
          <AppMenuSeparator />
          <AppMenuLabel>{t('todo:filters.display', '显示')}</AppMenuLabel>
          <AppMenuItem
            checked={filter.showCompleted}
            disabled={filter.view === 'completed'}
            icon={<CheckCircle size={14} />}
            onClick={() => setShowCompleted(!filter.showCompleted)}
          >
            {t('todo:filters.showCompleted')}
          </AppMenuItem>
          <AppMenuItem
            checked={checkMode}
            icon={<ListChecks size={14} />}
            onClick={() => (checkMode ? exitCheckMode() : setCheckMode(true))}
          >
            {t('todo:bulk.selectMode', '选择')}
          </AppMenuItem>
        </AppMenuContent>
      </AppMenu>
    </>
  );

  useDesktopHeader(
    'todo',
    {
      breadcrumbs: [
        { id: 'todo-root', label: t('sidebar:navigation.todo', { defaultValue: t('todo:sidebar.title') }) },
        { id: 'todo-view', label: viewTitle },
      ],
      meta: statsMeta,
      actions: actionControls,
    },
    [
      t,
      viewTitle,
      itemsReady,
      pendingCount,
      completedCount,
      todayPomodoroLoad,
      filter.view,
      filter.search,
      filter.priorityFilter,
      filter.sortBy,
      filter.showCompleted,
      checkMode,
      countByPriority,
      hasActiveViewOption,
    ],
    useClassicDesktopHeader,
  );

  // Workbench 窗口标题栏与移动端内联共用工具栏组合
  const toolbarClusters = (
    <>
      <div className="flex min-w-0 flex-1 items-baseline gap-2.5">
        {!isSmallScreen && (
          <span className={inTitlebar ? cn(TITLEBAR_TITLE_CLASS, 'shrink-0') : 'shrink-0 truncate text-base font-semibold text-foreground'}>
            {viewTitle}
          </span>
        )}
        {statsMeta}
      </div>

      <div className={cn('flex flex-shrink-0 items-center gap-1.5', toolbarPortalTarget && 'pointer-events-auto')}>
        {actionControls}
      </div>
    </>
  );

  return (
    // h-full：MobileSlidingLayout 的内容窗格是普通块级容器（非 flex），flex-1 在其中不生效，
    // 高度会塌缩成内容高度，导致移动端详情覆盖层（absolute inset-0）跟着变矮
    <div ref={panelRootRef} className="@container/todo-main relative flex h-full min-w-0 flex-1 flex-row overflow-hidden">
      {/* 主列 */}
      <div ref={listColumnRef} className="relative flex min-w-0 flex-1 flex-col overflow-hidden">
        {/* 顶部工具栏：经典壳桌面端走 useDesktopHeader；Workbench 窗口 portal 进窗口标题栏；移动端由 UnifiedMobileHeader 承载 */}
        {useClassicDesktopHeader ? null : toolbarPortalTarget ? (
          <>
            {createPortal(
              <div className="pointer-events-none flex h-full min-w-0 items-center gap-3 px-2">
                {toolbarClusters}
              </div>,
              toolbarPortalTarget,
            )}
            {mobileSearchRow}
          </>
        ) : isSmallScreen && hideMobileToolbar ? (
          mobileSearchRow
        ) : (
          <div className="study-shell-toolbar flex flex-shrink-0 flex-wrap items-center gap-3 px-4 py-3 sm:px-6">
            {toolbarClusters}
            {mobileSearchRow}
          </div>
        )}

        {/* 批量多选操作条（内联，非弹窗）：Cmd/Ctrl/Shift 点选行或多选模式勾选后出现 */}
        {checkedIds.size > 0 && itemsReady && (
          <BulkActionBar
            checkedIds={checkedIds}
            onClear={checkMode ? exitCheckMode : clearChecked}
          />
        )}

        {/* 内容区 */}
        <TodoDayContext.Provider value={todayKey}>
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {matrixQuadrants && itemsReady ? (
            <>
              {showQuickAdd && <TodoQuickAdd defaultDueDate={quickAddDefaultDueDate} />}
              <MatrixBoard
                quadrants={matrixQuadrants}
                selectedItemId={selectedItemId}
                focusedItemId={focusedItemId}
                checkedIds={checkedIds}
                onCheckToggle={handleCheckToggle}
                checkMode={checkMode}
                onToggle={toggleItem}
                onSelect={handleSelect}
                onDelete={deleteItem}
                onRename={handleRename}
              />
            </>
          ) : (
          <ScrollArea
            className="flex-1 min-h-0"
            viewportClassName="pb-[calc(1.5rem+var(--keyboard-inset,0px))]"
            viewportRef={setScrollViewport}
          >
            <div className="mx-auto w-full max-w-[820px]">
            {showQuickAdd && (
              <>
                <TodoQuickAdd defaultDueDate={quickAddDefaultDueDate} />
                <div className="h-px bg-border/20" />
              </>
            )}

            {/* 今日学习汇总：仅在「今日」视图以紧凑双行（窄屏）/单行（宽容器）展示到期复习与冲刺入口，收件箱/自定义清单保持纯粹待办流 */}
            {filter.view === 'today' && !filter.search.trim() && itemsReady && (
              <TodayTodoSummaryBar
                inTodayTodoView
                todoDueCount={pendingCount}
                onOpenTodos={() => {
                  const quickInput = panelRootRef.current?.querySelector<HTMLInputElement>('[data-todo-quick-add]');
                  quickInput?.focus();
                }}
              />
            )}

            {isLoadingItems ? (
              <div role="status" aria-label={t('common:loading')} className="flex items-center justify-center py-20">
                <CircleNotch aria-hidden="true" size={24} className="animate-spin text-muted-foreground/60" />
              </div>
            ) : itemsLoadFailed ? (
              <div role="alert" className="flex flex-wrap items-center justify-center gap-3 px-4 py-8 text-sm">
                <span className="min-w-0 break-words">{t('todo:itemsLoadFailed')}</span>
                <DsButton variant="outline" size="sm" onClick={() => void useTodoStore.getState().reloadCurrentView()}>
                  {t('common:retry')}
                </DsButton>
              </div>
            ) : topLevelItems.length === 0 ? (
              <div
                data-testid="todo-empty-state"
                className="study-shell-empty-state !border-0 !bg-transparent m-4 sm:m-6 ui-rise-in motion-reduce:animate-none"
              >
                <div
                  className={cn(
                    'study-shell-empty-state__icon',
                    // 清零类空态：一次性亮色 scale 弹跳（无 confetti，reduced-motion 下退化）
                    emptyState.celebratory &&
                      '!text-[color:hsl(var(--success))] todo-celebrate-pop motion-reduce:animate-none',
                  )}
                >
                  <emptyState.icon size={28} weight={emptyState.celebratory ? 'fill' : 'regular'} aria-hidden="true" />
                </div>
                <h3 className="study-shell-empty-state__title">{emptyState.title}</h3>
                {filter.view === 'all' && !filter.search.trim() && !isPriorityFilteredEmpty && (
                  <p
                    data-testid="todo-empty-scope-caption"
                    className="mt-1 text-xs font-medium text-muted-foreground"
                  >
                    {t('todo:empty.scopeCaption', { view: viewTitle, count: topLevelItems.length })}
                  </p>
                )}
                {isTodayAllDone && (
                  <span
                    data-testid="todo-today-all-done-badge"
                    className="mt-1.5 inline-flex items-center gap-1.5 rounded-full border border-[color:hsl(var(--success))]/25 bg-[color:hsl(var(--success))]/10 px-2.5 py-0.5 font-mono text-xs font-medium tabular-nums text-[color:hsl(var(--success))]"
                  >
                    <CheckCircle size={12} weight="fill" aria-hidden="true" />
                    {t('todo:empty.todayCompletedBadge', { count: effectiveTodayCompletedCount })}
                  </span>
                )}
                <p className="study-shell-empty-state__description">
                  {otherPendingLists.length ? t('todo:empty.otherPendingLists') : emptyState.hint}
                </p>
                {otherPendingLists.length > 0 && (
                  <div className="mt-2 flex w-full min-w-0 flex-col items-center gap-1">
                    {otherPendingLists.map(({ list, count }) => (
                      <DsButton
                        key={list.id}
                        variant="utility"
                        size="sm"
                        className="!min-h-11 max-w-full gap-2"
                        onClick={() => setActiveList(list.id)}
                      >
                        <ListChecks className="shrink-0" size={16} />
                        <span className="min-w-0 truncate">{list.title}</span>
                        <span className="shrink-0 tabular-nums">{count}</span>
                      </DsButton>
                    ))}
                  </div>
                )}
                {isPriorityFilteredEmpty && (
                  <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
                    <DsButton
                      variant="utility"
                      size="sm"
                      onClick={() => setPriorityFilter(null)}
                      className="gap-1.5 text-xs"
                    >
                      <Flag size={14} />
                      {t('todo:filters.clearFilter')}
                    </DsButton>
                  </div>
                )}
                {isTodayAllDone && (
                  <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
                    <DsButton
                      variant="utility"
                      size="sm"
                      onClick={() => setViewFilter('upcoming')}
                      className="gap-1.5 text-xs transition-[transform,background-color,border-color,color] duration-150 active:scale-95 motion-reduce:transition-none motion-reduce:active:scale-100"
                    >
                      <Calendar size={14} />
                      {t('todo:empty.planUpcoming')}
                    </DsButton>
                    <DsButton
                      variant="ghost"
                      size="sm"
                      onClick={() => setShowCompleted(true)}
                      className="gap-1.5 text-xs transition-[transform,background-color,border-color,color] duration-150 active:scale-95 motion-reduce:transition-none motion-reduce:active:scale-100"
                    >
                      <ListChecks size={14} />
                      {t('todo:empty.reviewCompleted')}
                    </DsButton>
                  </div>
                )}
                {showQuickAdd && !isTodayAllDone && !isPriorityFilteredEmpty && !filter.search.trim() && (
                  <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
                    {filter.view === 'all' && activeTodayOrOverdueCount > 0 && (
                      <DsButton
                        variant="primary"
                        size="sm"
                        data-testid="todo-empty-view-today"
                        onClick={() => setViewFilter('today')}
                        className="gap-1.5 text-xs transition-[transform,background-color,border-color,color] duration-150 active:scale-95 motion-reduce:transition-none motion-reduce:active:scale-100"
                      >
                        <Calendar size={14} />
                        {t('todo:empty.viewTodayWithCount', { count: activeTodayOrOverdueCount })}
                      </DsButton>
                    )}
                    <DsButton
                      variant="utility"
                      size="sm"
                      data-testid="todo-empty-add-button"
                      onClick={() => {
                        const target =
                          panelRootRef.current?.querySelector<HTMLInputElement>('[data-todo-quick-add]') ??
                          document.querySelector<HTMLInputElement>('[data-todo-quick-add]');
                        target?.focus();
                      }}
                      className="gap-1.5 text-xs transition-[transform,background-color,border-color,color] duration-150 active:scale-95 motion-reduce:transition-none motion-reduce:active:scale-100"
                    >
                      <Plus size={14} />
                      {isTodayFreshEmpty ? t('todo:empty.addFirstToday') : t('todo:empty.addItemCta')}
                    </DsButton>
                  </div>
                )}
              </div>
            ) : isManualSortView ? (
              <DndContext
                sensors={sensors}
                autoScroll={SHELL_SAFE_AUTO_SCROLL}
                collisionDetection={closestCenter}
                modifiers={[restrictToVerticalAxis]}
                onDragEnd={handleDragEnd}
              >
                <SortableContext
                  items={activeTopLevelItems.map((i) => i.id)}
                  strategy={verticalListSortingStrategy}
                >
                  <div className="flex flex-col divide-y divide-border/[0.08]">
                    {activeTopLevelItems.map((item) => (
                      <SortableTodoItemRow
                        key={item.id}
                        item={item}
                        onToggle={toggleItem}
                        onSelect={handleSelect}
                        onDelete={deleteItem}
                        onRename={handleRename}
                        isSelected={selectedItemId === item.id}
                        isFocused={focusedItemId === item.id}
                        isChecked={checkedIds.has(item.id)}
                        onCheckToggle={handleCheckToggle}
                        checkMode={checkMode}
                        subtaskProgress={subtaskProgressOf(item.id)}
                      />
                    ))}
                  </div>
                </SortableContext>
              </DndContext>
            ) : upcomingGroupRows ? (
              <div className="flex flex-col">
                {upcomingGroupRows.map((group) => {
                  const collapsed = collapsedBuckets.has(group.bucket);
                  return (
                    <div key={group.bucket}>
                      <div
                        data-wb-blur-surface
                        className="sticky top-0 z-10 flex items-center gap-2 border-b border-border/15 bg-[color:var(--surface-root)]/95 px-4 py-2 backdrop-blur-sm sm:px-6"
                      >
                        {/* 组头可点击折叠/展开（caret 旋转 + InlineReveal 收合动画） */}
                        <DsButton
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => toggleBucketCollapsed(group.bucket)}
                          aria-expanded={!collapsed}
                          className="group/header !h-auto -mx-1 min-w-0 gap-1.5 rounded !border-0 !bg-transparent !px-1 !py-0.5 hover:!bg-transparent"
                        >
                          <CaretDown
                            size={11}
                            weight="bold"
                            data-collapsed={collapsed}
                            className="todo-group-caret flex-shrink-0 text-muted-foreground/40 group-hover/header:text-muted-foreground"
                          />
                          <span
                            className={cn(
                              'text-xs font-semibold uppercase tracking-wide',
                              group.bucket === 'overdue'
                                ? 'text-[color:hsl(var(--destructive))]'
                                : 'text-muted-foreground',
                            )}
                          >
                            {t(`todo:groups.${group.bucket}`)}
                          </span>
                          <span className="font-mono text-xs tabular-nums text-muted-foreground/50">
                            {group.items.length}
                          </span>
                        </DsButton>
                        {group.bucket === 'overdue' && (
                          <DsButton
                            variant="utility"
                            size="sm"
                            disabled={reschedulingOverdue}
                            onClick={() => void handleRescheduleOverdueToToday(group.items)}
                            title={t('todo:reschedule.allToTodayHint')}
                            className="ml-auto h-6 gap-1 !px-2 text-xs"
                          >
                            <CalendarPlus size={12} />
                            {t('todo:reschedule.allToToday')}
                          </DsButton>
                        )}
                      </div>
                      <InlineReveal open={!collapsed}>
                        <div className="flex flex-col divide-y divide-border/[0.08]">
                          {group.rows.map((row) => (
                            <TodoItemRow
                              key={row.item.id}
                              item={row.item}
                              depth={row.depth}
                              subtaskProgress={row.subtaskProgress}
                              onToggle={toggleItem}
                              onSelect={handleSelect}
                              onDelete={deleteItem}
                              onRename={handleRename}
                              isSelected={selectedItemId === row.item.id}
                              isFocused={focusedItemId === row.item.id}
                              isChecked={checkedIds.has(row.item.id)}
                              onCheckToggle={handleCheckToggle}
                              checkMode={checkMode}
                            />
                          ))}
                        </div>
                      </InlineReveal>
                    </div>
                  );
                })}
              </div>
            ) : (
              <TodoRowsList
                rows={listRows}
                scrollElement={scrollViewport}
                selectedItemId={selectedItemId}
                focusedItemId={focusedItemId}
                checkedIds={checkedIds}
                onCheckToggle={handleCheckToggle}
                checkMode={checkMode}
                onToggle={toggleItem}
                onSelect={handleSelect}
                onDelete={deleteItem}
                onRename={handleRename}
              />
            )}

            {completedSectionRows.length > 0 && (
              <div
                data-testid="todo-completed-section"
                className="mt-3 border-t border-border/20 opacity-65 transition-opacity hover:opacity-90"
              >
                <div className="sticky top-0 z-10 flex items-center gap-2 border-b border-border/10 bg-[color:var(--surface-root)]/95 px-4 py-2 backdrop-blur-sm sm:px-6">
                  <DsButton
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setCompletedCollapsed((prev) => !prev)}
                    aria-expanded={!completedCollapsed}
                    className="group/header !h-auto -mx-1 min-w-0 gap-1.5 rounded !border-0 !bg-transparent !px-1 !py-0.5 hover:!bg-transparent"
                  >
                    <CaretDown
                      size={11}
                      weight="bold"
                      data-collapsed={completedCollapsed}
                      className="todo-group-caret flex-shrink-0 text-muted-foreground/40 group-hover/header:text-muted-foreground"
                    />
                    <span className="text-xs font-medium text-muted-foreground/80">
                      {t('todo:views.completed')}
                    </span>
                    <span className="font-mono text-xs tabular-nums text-muted-foreground/50">
                      {completedSectionRows.length}
                    </span>
                  </DsButton>
                </div>
                <InlineReveal open={!completedCollapsed}>
                  <div className="flex flex-col divide-y divide-border/[0.06]">
                    {completedSectionRows.map((row) => (
                      <TodoItemRow
                        key={row.item.id}
                        item={row.item}
                        depth={row.depth}
                        subtaskProgress={row.subtaskProgress}
                        onToggle={toggleItem}
                        onSelect={handleSelect}
                        onDelete={deleteItem}
                        onRename={handleRename}
                        isSelected={selectedItemId === row.item.id}
                        isFocused={focusedItemId === row.item.id}
                        isChecked={checkedIds.has(row.item.id)}
                        onCheckToggle={handleCheckToggle}
                        checkMode={checkMode}
                      />
                    ))}
                  </div>
                </InlineReveal>
              </div>
            )}
            </div>
          </ScrollArea>
          )}
        </div>
        </TodoDayContext.Provider>

        <PomodoroPanel
          onOpenSettingsSubView={
            isSmallScreen && onOpenPomodoroSubView
              ? () => onOpenPomodoroSubView('settings')
              : undefined
          }
          onOpenStatsSubView={
            isSmallScreen && onOpenPomodoroSubView
              ? () => onOpenPomodoroSubView('stats')
              : undefined
          }
        />
      </div>

      {/* 移动端详情：全屏覆盖（滑入/滑出 + 系统返回键关闭；顶栏返回箭头由 TodoContentView 联动） */}
      {isSmallScreen && (
        <MobileDetailOverlay
          open={!!selectedItem}
          onClose={() => {
            const guard = detailCloseGuardRef.current;
            if (guard) {
              guard(closeDetail);
            } else {
              closeDetail();
            }
          }}
        >
          {selectedItem && (
            <TodoItemDetail
              key={selectedItem.id}
              item={selectedItem}
              onClose={closeDetail}
              requestCloseRef={detailCloseGuardRef}
              className="w-full"
              hideCloseButton
            />
          )}
        </MobileDetailOverlay>
      )}

      {/* 桌面端详情：宽容器并排，窄分屏 (<680px) 自动转为右侧覆盖抽屉不挤压列表 */}
      {!isSmallScreen && selectedItem && (
        <TodoItemDetail
          key={selectedItem.id}
          item={selectedItem}
          onClose={closeDetail}
          requestCloseRef={detailCloseGuardRef}
          className="absolute inset-y-0 right-0 z-20 w-[min(360px,84%)] min-w-[260px] flex-shrink-0 border-l border-[color:var(--shell-seam)] bg-[color:var(--shell-workspace-panel)] shadow-floating ui-slide-fade-in [--ui-enter-x:32px] @[680px]/todo-main:static @[680px]/todo-main:w-[min(360px,46%)] @[680px]/todo-main:shadow-none"
        />
      )}
    </div>
  );
};
