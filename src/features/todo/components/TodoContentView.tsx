/**
 * TodoContentView - 待办列表主视图
 *
 * 作为 Todo 页面的顶层壳体，负责：
 * - 套用应用统一的 study-shell-page 外壳
 * - 桌面端：仅渲染 TodoMainPanel（侧边栏已移至 Shell 导航位置，由 TodoShellSidebar 提供）
 * - 移动端：MobileSlidingLayout 手势滑动切换侧栏 / 主视图
 * - 注册 useMobileHeader，保持与其他页面一致的移动端顶栏；
 *   子层级（任务详情 / 回收站 / 番茄钟设置与统计）打开时切换为返回箭头
 * - 移动端子屏（回收站 / 番茄钟设置 / 番茄钟统计）在此全屏承载
 *
 * R1-14：todo://changed 经 registerDomainListener；详情面板编辑中延迟 reload。
 */

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckCircle, DotsThree, ListChecks, MagnifyingGlass, Plus } from '@phosphor-icons/react';
import { APP_EVENTS, addAppEventListener } from '@/events';
import { onLearningSync } from '@/events/learningSync';
import { cn } from '@/utils/cn';
import { ShellViewSwitch } from '@/components/ui/ShellViewSwitch';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { MobileSlidingLayout, useMobileHeader } from '@/components/layout';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import { DsButton } from '@/components/ui/DsButton';
import {
  AppMenu,
  AppMenuContent,
  AppMenuItem,
  AppMenuLabel,
  AppMenuSeparator,
  AppMenuTrigger,
} from '@/components/ui/app-menu/AppMenu';
import { PomodoroSettingsContent, PomodoroStatsContent } from '@/features/pomodoro';
import { registerDomainListener } from '@/features/workbench/agent/domainEvents';
import { useTodoStore } from '../stores/useTodoStore';
import { useAutomationStore } from '../stores/useAutomationStore';
import { requestAutomationCreate } from '../automationCreateRequest';
import { detailBackTarget, PRIORITY_CONFIG, type TodoPriority, type TodoSortBy } from '../types';
import { PriorityIcon } from './main/TodoItemRow';
import { TodoSidebar } from './TodoSidebar';
import { TodoMainPanel, MobileDetailOverlay, type PomodoroSubView } from './TodoMainPanel';
import { TodoTrashScreen, TodoTrashWorkspace, useTodoTrashView } from './TodoTrashDialog';
import { TodoAutomationWorkspace } from './TodoAutomationWorkspace';

const MOBILE_PRIORITY_ORDER: readonly TodoPriority[] = ['urgent', 'high', 'medium', 'low', 'none'];
const MOBILE_SORT_ORDER: readonly TodoSortBy[] = ['manual', 'dueDate', 'priority', 'title'];

interface TodoContentViewProps {
  todoListId?: string;
  initialView?: 'todos' | 'automations';
  className?: string;
  /** workbench 窗口标题栏槽位（TodoAppWindow 传入）；提供时主面板工具栏迁入窗口标题栏 */
  titlebarPortalTarget?: HTMLElement | null;
}

/** 详情面板内焦点守卫：activeElement 落在 data-todo-detail-panel 内则延迟 reload */
const DETAIL_PANEL_SELECTOR = '[data-todo-detail-panel]';
const RELOAD_RETRY_MS = 400;
const RELOAD_MAX_ATTEMPTS = 25;
/** 与 learning-today/openTodayReview 共用的智能视图信标键（避免新增跨 feature import） */
const TODO_PENDING_SMART_VIEW_KEY = 'todo.pendingSmartView';

function isDetailPanelFocused(): boolean {
  if (typeof document === 'undefined') return false;
  const el = document.activeElement;
  if (!el || !(el instanceof Element)) return false;
  return Boolean(el.closest(DETAIL_PANEL_SELECTOR));
}

function scheduleTodoReload(signal: { cancelled: boolean }): void {
  let attempts = 0;
  const tryReload = () => {
    if (signal.cancelled) return;
    if (isDetailPanelFocused() && attempts < RELOAD_MAX_ATTEMPTS) {
      attempts += 1;
      window.setTimeout(tryReload, RELOAD_RETRY_MS);
      return;
    }
    const store = useTodoStore.getState();
    void store.loadLists();
    void store.reloadCurrentView({ background: true });
    // 软删除/恢复也走同一事件；顺带校准侧栏回收站徽标（失败静默）
    void store.refreshTrashCounts();
  };
  tryReload();
}

export const TodoContentView: React.FC<TodoContentViewProps> = ({
  todoListId,
  initialView,
  className,
  titlebarPortalTarget,
}) => {
  const { t } = useTranslation(['todo', 'common']);
  const { isSmallScreen } = useBreakpoint();
  const {
    initialize,
    setActiveList,
    setViewFilter,
    activeListId,
    filter,
    lists,
    items,
    selectedItemId,
    selectItem,
    setSearch,
    setPriorityFilter,
    setSortBy,
    setShowCompleted,
    workspaceView,
    setWorkspaceView,
  } = useTodoStore();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const [mobileCheckMode, setMobileCheckMode] = useState(false);
  const detailCloseGuardRef = useRef<((onConfirmClose: () => void) => boolean) | null>(null);
  // 移动端 inline 子屏（全屏替换中屏内容，返回走顶栏箭头 / Android 返回键）。
  // 注意：移动端回收站入口走本地 trashOpen（TodoSidebar 的 onOpenTrash 回调），
  // 与桌面端的 useTodoTrashView 共享 store 是两条独立路径——移动端需要接入
  // 统一顶栏返回箭头与 Android 返回键的 MobileDetailOverlay 承载，无法直接
  // 复用桌面 store。代价是 todoActivation 的 closeTrashView 只覆盖桌面路径；
  // 移动端 ACR 导航不受影响（子屏覆盖层在导航后由用户返回键收起）。
  const [trashOpen, setTrashOpen] = useState(false);
  const [pomodoroSubView, setPomodoroSubView] = useState<PomodoroSubView | null>(null);
  // 桌面端内联回收站视图（侧栏点击后主内容区切换，经共享 store 协调）
  const desktopTrashOpen = useTodoTrashView((s) => s.isOpen);
  const closeDesktopTrash = useTodoTrashView((s) => s.close);
  const reloadGuardRef = useRef<{ cancelled: boolean }>({ cancelled: false });

  // 自动化视图的移动端顶栏动作（≤2 契约）：页内标题栏在移动壳下隐藏
  // （TodoAutomationWorkspace hideHeader），新建上移统一顶栏。
  // 新建复用 requestAutomationCreate 共享入口（工作区消费，与命令面板同路径，
  // 内部另有满容量兜底）；容量门禁与工作区页内按钮同一判定。
  const automationCount = useAutomationStore((s) => s.count);
  const automationMax = useAutomationStore((s) => s.max);
  const automationCapacityFull = automationMax > 0 && automationCount >= automationMax;

  // Workbench 窄窗双导航防御：窗口化承载（TodoAppWindow）已自带
  // WorkbenchSidebarLayout 的 compact 抽屉导航；此时若视口恰好 <768px，
  // 页内再启用 MobileSlidingLayout 会出现「窗口抽屉 + 页内滑动侧栏」双导航。
  // 通过 data-wb-sys-app 祖先判定（挂载后布局前完成，无闪烁），
  // 在 Workbench 窗内强制走桌面分支。
  // 三态：null = 尚未检测（首次 commit）。useMobileHeader 只在判定为
  // 独立视图（=== false）后启用，窗口化实例连首帧都不会往共享的
  // 'todo' viewId 写入顶栏配置（见下方 useMobileHeader 的 enabled 参数）。
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [inWorkbenchWindow, setInWorkbenchWindow] = useState<boolean | null>(null);
  useLayoutEffect(() => {
    setInWorkbenchWindow(Boolean(rootRef.current?.closest('[data-wb-sys-app]')));
  }, []);
  const useMobileLayout = isSmallScreen && !inWorkbenchWindow;

  const consumePendingSmartView = useCallback((): boolean => {
    try {
      const pending = localStorage.getItem(TODO_PENDING_SMART_VIEW_KEY);
      if (pending === 'today') {
        localStorage.removeItem(TODO_PENDING_SMART_VIEW_KEY);
        closeDesktopTrash();
        setTrashOpen(false);
        setWorkspaceView('todos');
        setViewFilter('today');
        return true;
      }
    } catch {
      // localStorage 不可用时静默降级
    }
    return false;
  }, [closeDesktopTrash, setViewFilter, setWorkspaceView]);

  useEffect(() => {
    const hasPendingToday = (() => {
      try {
        return localStorage.getItem(TODO_PENDING_SMART_VIEW_KEY) === 'today';
      } catch {
        return false;
      }
    })();
    void Promise.resolve(
      initialize({
        skipAutoToday: Boolean(todoListId || initialView === 'automations' || hasPendingToday),
      }),
    ).finally(() => {
      consumePendingSmartView();
    });
  }, [initialize, consumePendingSmartView]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    return addAppEventListener(APP_EVENTS.NAVIGATE_TO_VIEW, (detail) => {
      if (detail?.view === 'todo') {
        consumePendingSmartView();
      }
    });
  }, [consumePendingSmartView]);

  useEffect(() => {
    if (initialView) setWorkspaceView(initialView);
  }, [initialView, setWorkspaceView]);

  // AI / agent 写库后 todo://changed：经 domainEvents 统一订阅（去重复 listen）
  // 详情面板编辑中（焦点在 data-todo-detail-panel）则延迟到 blur 再 reload
  useEffect(() => {
    reloadGuardRef.current = { cancelled: false };
    const signal = reloadGuardRef.current;
    const reload = () => scheduleTodoReload(signal);
    const unlisten = registerDomainListener('todo://changed', reload);
    const stopSync = onLearningSync(reload);
    return () => {
      signal.cancelled = true;
      unlisten();
      stopSync();
    };
  }, []);

  // 工作台启动参数是一次导航。消费后允许用户从侧栏切到其他清单或智能视图。
  const appliedListRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (appliedListRef.current === todoListId) return;
    appliedListRef.current = todoListId;
    if (!todoListId) return;
    closeDesktopTrash();
    if (!initialView) setWorkspaceView('todos');
    if (filter.search) setSearch('');
    setActiveList(todoListId);
    if (filter.view !== 'all') setViewFilter('all');
  }, [todoListId, initialView, filter.view, filter.search, setActiveList, setViewFilter,
    setWorkspaceView, setSearch, closeDesktopTrash]);

  // 计算当前视图标题（移动端顶栏用）
  const activeList = lists.find((l) => l.id === activeListId);
  const headerTitle = (() => {
    if (workspaceView === 'automations') return t('todo:automation.title', '定时任务');
    switch (filter.view) {
      case 'today': return t('todo:views.today');
      case 'upcoming': return t('todo:views.upcoming');
      case 'matrix': return t('todo:views.matrix');
      case 'overdue': return t('todo:views.overdue');
      case 'completed': return t('todo:views.completed');
      default: return activeList?.title || t('todo:views.inbox');
    }
  })();

  // 移动端详情子屏是否打开（与 TodoMainPanel 内的覆盖层同一判定）
  const mobileDetailItem = workspaceView === 'todos' && useMobileLayout
    ? items.find((item) => item.id === selectedItemId) ?? null
    : null;
  const mobileDetailOpen = Boolean(mobileDetailItem);
  const detailParent = detailBackTarget(items, mobileDetailItem);

  // 子层级打开时统一顶栏切返回箭头（契约 1）；层级优先级与视觉堆叠一致
  const headerConfig = (() => {
    if (useMobileLayout) {
      if (trashOpen) {
        return {
          title: t('todo:trash.title'),
          showBackArrow: true,
          onMenuClick: () => setTrashOpen(false),
        };
      }
      if (pomodoroSubView === 'settings') {
        return {
          title: t('todo:pomodoro.settings.title'),
          showBackArrow: true,
          onMenuClick: () => setPomodoroSubView(null),
        };
      }
      if (pomodoroSubView === 'stats') {
        return {
          title: t('todo:pomodoro.statsPopover.title'),
          showBackArrow: true,
          onMenuClick: () => setPomodoroSubView(null),
        };
      }
      if (mobileDetailOpen) {
        return {
          title: mobileDetailItem?.title || t('todo:detail.title'),
          showBackArrow: true,
          onMenuClick: () => {
            const guard = detailCloseGuardRef.current;
            if (guard) {
              guard(() => selectItem(detailParent));
            } else {
              selectItem(detailParent);
            }
          },
        };
      }
    }
    const hasActiveMoreOption =
      Boolean(filter.priorityFilter) || filter.showCompleted || mobileCheckMode;

    return {
      title: headerTitle,
      showMenu: true,
      onMenuClick: () => setSidebarOpen(true),
      // 统一顶栏右侧动作（≤2 槽位）：自动化视图收「新建」；待办视图收「搜索」+「更多（筛选/排序/已完成/选择）」
      rightActions: workspaceView === 'automations' ? (
        <DsButton
          variant="ghost"
          size="icon"
          iconOnly
          aria-label={t('todo:automation.new')}
          disabled={automationCapacityFull}
          onClick={() => requestAutomationCreate()}
        >
          <Plus size={18} />
        </DsButton>
      ) : (
        <>
          <DsButton
            variant="ghost"
            size="icon"
            iconOnly
            aria-label={t('todo:actions.search')}
            aria-expanded={mobileSearchOpen}
            className={cn((mobileSearchOpen || filter.search.trim()) && 'text-primary')}
            onClick={() => {
              setMobileSearchOpen((prev) => {
                if (prev) setSearch('');
                return !prev;
              });
            }}
          >
            <MagnifyingGlass size={18} />
          </DsButton>
          <AppMenu>
            <AppMenuTrigger asChild>
              <DsButton
                variant="ghost"
                size="icon"
                iconOnly
                aria-label={t('common:actions.more', '更多')}
                className={cn(hasActiveMoreOption && 'text-primary')}
              >
                <DotsThree size={20} weight="bold" />
              </DsButton>
            </AppMenuTrigger>
            <AppMenuContent align="end" width={200}>
              <AppMenuLabel>{t('todo:filters.priority')}</AppMenuLabel>
              <AppMenuItem
                checked={!filter.priorityFilter}
                onClick={() => setPriorityFilter(null)}
              >
                {t('todo:filters.allPriorities')}
              </AppMenuItem>
              {MOBILE_PRIORITY_ORDER.map((priority) => (
                <AppMenuItem
                  key={priority}
                  checked={filter.priorityFilter === priority}
                  icon={<PriorityIcon priority={priority} className="h-3.5 w-3.5" />}
                  onClick={() => setPriorityFilter(priority)}
                >
                  {t(PRIORITY_CONFIG[priority].labelKey)}
                </AppMenuItem>
              ))}
              <AppMenuSeparator />
              <AppMenuLabel>{t('todo:sort.label')}</AppMenuLabel>
              {MOBILE_SORT_ORDER.map((sortBy) => (
                <AppMenuItem
                  key={sortBy}
                  checked={filter.sortBy === sortBy}
                  onClick={() => setSortBy(sortBy)}
                >
                  {t(`todo:sort.${sortBy}`)}
                </AppMenuItem>
              ))}
              <AppMenuSeparator />
              <AppMenuItem
                checked={filter.showCompleted}
                disabled={filter.view === 'completed'}
                icon={<CheckCircle size={14} />}
                onClick={() => setShowCompleted(!filter.showCompleted)}
              >
                {t('todo:filters.showCompleted')}
              </AppMenuItem>
              <AppMenuItem
                checked={mobileCheckMode}
                icon={<ListChecks size={14} />}
                onClick={() => setMobileCheckMode((prev) => !prev)}
              >
                {t('todo:bulk.selectMode', '选择')}
              </AppMenuItem>
            </AppMenuContent>
          </AppMenu>
        </>
      ),
    };
  })();

  // enabled = 仅独立 todo 视图写顶栏：窗口化承载（TodoAppWindow）与独立视图
  // 共用 'todo' viewId，窗口实例若也写入会覆盖独立视图的配置、卸载时还会
  // 误清其缓存（挂错实例的 onMenuClick，汉堡菜单失灵）。检测未完成（null）
  // 一并视为禁用，避免首次 commit 抢写；判定落定由 deps 里的
  // inWorkbenchWindow 触发补写（useLayoutEffect 链在首帧绘制前完成，无闪烁）。
  useMobileHeader(
    'todo',
    headerConfig,
    [
      headerTitle, useMobileLayout, trashOpen, pomodoroSubView, mobileDetailOpen,
      mobileDetailItem?.title, detailParent, inWorkbenchWindow,
      workspaceView, automationCapacityFull,
      mobileSearchOpen, mobileCheckMode, filter.search, filter.priorityFilter,
      filter.sortBy, filter.showCompleted, filter.view,
    ],
    inWorkbenchWindow === false,
  );

  // ===== 移动端：MobileSlidingLayout =====
  if (useMobileLayout) {
    return (
      <div
        ref={rootRef}
        className={cn(
          'study-shell-page relative flex h-full w-full flex-col overflow-hidden',
          className,
        )}
      >
        <MobileSlidingLayout
          sidebar={
            <div className="min-h-0">
              <TodoSidebar
                onItemSelect={() => setSidebarOpen(false)}
                onOpenTrash={() => {
                  setSidebarOpen(false);
                  setTrashOpen(true);
                }}
              />
            </div>
          }
          sidebarOpen={sidebarOpen}
          onSidebarOpenChange={setSidebarOpen}
          sidebarWidth="auto"
          enableGesture
          threshold={0.3}
          showContentOverlay
          className="flex-1"
        >
          <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
            {workspaceView === 'automations'
              ? <TodoAutomationWorkspace hideHeader />
              : (
                <TodoMainPanel
                  onOpenPomodoroSubView={setPomodoroSubView}
                  hideMobileToolbar
                  mobileSearchOpen={mobileSearchOpen}
                  onMobileSearchOpenChange={setMobileSearchOpen}
                  checkMode={mobileCheckMode}
                  onCheckModeChange={setMobileCheckMode}
                  detailCloseGuardRef={detailCloseGuardRef}
                />
              )}

            {/* 回收站 inline 子屏（锚定在 MobileInFlowHeader 下方 + 系统返回键 + Esc + 顶栏返回箭头） */}
            <MobileDetailOverlay open={trashOpen} onClose={() => setTrashOpen(false)}>
              <TodoTrashScreen className="w-full" />
            </MobileDetailOverlay>

            {/* 番茄钟设置 / 统计 inline 子屏（锚定在 MobileInFlowHeader 下方，替代桌面锚定弹层） */}
            <MobileDetailOverlay
              open={pomodoroSubView !== null}
              onClose={() => setPomodoroSubView(null)}
            >
              <div className="flex h-full w-full flex-col bg-[color:var(--surface-root)]">
                <CustomScrollArea
                  className="min-h-0 flex-1"
                  viewportClassName="px-4 py-3"
                >
                  {pomodoroSubView === 'stats' ? (
                    <PomodoroStatsContent showTitle={false} />
                  ) : (
                    <PomodoroSettingsContent size="md" />
                  )}
                </CustomScrollArea>
              </div>
            </MobileDetailOverlay>
          </div>
        </MobileSlidingLayout>
      </div>
    );
  }

  // ===== 桌面端：仅主面板（侧边栏已移至 Shell 导航位置） =====
  // 回收站为内联视图优先级最高（侧栏点击切换，带返回）。
  const desktopMode = desktopTrashOpen
    ? 'trash'
    : workspaceView === 'automations'
      ? 'automations'
      : 'todos';
  return (
    <div
      ref={rootRef}
      className={cn(
        'study-shell-page flex h-full w-full overflow-hidden',
        className,
      )}
    >
      <ShellViewSwitch viewKey={desktopMode} className="flex w-full min-w-0">
          {desktopMode === 'trash' ? (
            <TodoTrashWorkspace titlebarPortalTarget={titlebarPortalTarget} />
          ) : desktopMode === 'automations' ? (
            <TodoAutomationWorkspace titlebarPortalTarget={titlebarPortalTarget} />
          ) : (
            <TodoMainPanel titlebarPortalTarget={titlebarPortalTarget} />
          )}
      </ShellViewSwitch>
    </div>
  );
};
