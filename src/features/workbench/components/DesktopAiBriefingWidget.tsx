/**
 * 桌面右栏「AI 学习简报」小组件：今天该做的四件事一眼看完，点哪项进哪项。
 *
 * 此前复用 AI 仪表盘的 GenerativeUI intent（两张统计卡 + 把同样五个数字再列一遍的表 + 按钮），
 * 在日程下方的窄栏里纵向堆得很高、常被截断。桌面组件改为紧凑布局：
 * - 卡片 / 错题 / 笔记 / 待办四格一行，数字为主、标签为辅；0 弱化，逾期待办单独标红；
 * - 每格可点：三条复习线进各自的复习（与对话首页「今日待复习」同一入口），待办打开待办；
 * - 底部「开始复习」（无到期时隐藏）与「打开题目集」。
 * AI 仪表盘窗口仍用完整 intent（buildLearningBriefingIntent），不受影响。
 */
import React, { useMemo, useRef, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { CaretDown, CaretUp } from '@phosphor-icons/react';
import { createWorkbenchLearningHandlers } from '@/features/generative-ui/handlers/workbenchLearningHandlers';
import { openTodayReviewTarget, type TodayReviewTarget } from '@/features/learning-today/openTodayReview';
import {
  getTodayLearningSnapshot,
  subscribeTodayLearning,
} from '@/features/learning-today/todayLearningStore';
import { WallpaperReplica } from '../core/liquidGlassLens';
import { useAdaptiveGlassTone } from '../core/useAdaptiveGlassTone';
import { workbenchBus } from '../core/workbenchBus';
import { useWindowStore } from '../core/windowStore';
import {
  getFlashcardsDueCount,
  subscribeFlashcardsDueCount,
} from '../apps/system/flashcardsDueSource';
import {
  getTodoAgendaSnapshot,
  subscribeTodoAgenda,
} from '../apps/system/todoAgendaSource';
import { formatLocalDateKey } from './DesktopAgendaWidget';
import { useDesktopWidgetCollapsed } from './desktopWidgetCollapse';
import './DesktopAiBriefingWidget.css';

interface BriefingTile {
  key: TodayReviewTarget | 'todos';
  label: string;
  count: number;
  /** 可选副说明（如笔记总数或零待复习说明，避免无复习日期的笔记误显示成令人恐慌的「0 笔记」） */
  sub?: string;
  /** 逾期提示（仅待办） */
  alert?: string;
  onOpen: () => void;
}

export const DesktopAiBriefingWidget: React.FC = React.memo(() => {
  const { t } = useTranslation(['workbench', 'generativeUi']);
  const widgetRef = useRef<HTMLElement | null>(null);
  useAdaptiveGlassTone(widgetRef);
  const [collapsed, toggleCollapsed] = useDesktopWidgetCollapsed('briefing');
  const dueCards = useSyncExternalStore(subscribeFlashcardsDueCount, getFlashcardsDueCount, () => 0);
  const agenda = useSyncExternalStore(subscribeTodoAgenda, getTodoAgendaSnapshot, getTodoAgendaSnapshot);
  const today = useSyncExternalStore(subscribeTodayLearning, getTodayLearningSnapshot, getTodayLearningSnapshot);

  const hasVisibleWindows = useWindowStore((s) => {
    for (const win of Object.values(s.windows)) {
      if (!win.minimized) return true;
    }
    return false;
  });

  const { pendingTodos, overdueTodos } = useMemo(() => {
    const todayKey = formatLocalDateKey(new Date());
    let overdue = 0;
    for (const item of agenda.items) {
      if (item.dueDate && item.dueDate < todayKey) overdue += 1;
    }
    return { pendingTodos: agenda.items.length, overdueTodos: overdue };
  }, [agenda.items]);

  const actions = useMemo(
    () =>
      createWorkbenchLearningHandlers({
        startReview: t('generativeUi:workbench.briefing.start_review'),
        openQbank: t('generativeUi:workbench.briefing.open_qbank'),
      }),
    [t],
  );

  const totalDue = dueCards + today.mistakes + today.notes;
  const hasNotesInLibrary = typeof today.notesTotal === 'number' && today.notesTotal > 0;
  const notesTile: BriefingTile =
    today.notes > 0
      ? {
          key: 'notes',
          label: t('workbench:desktopWidgets.briefingNotesDue', { defaultValue: '待复习笔记' }),
          count: today.notes,
          sub: hasNotesInLibrary
            ? t('workbench:desktopWidgets.briefingNotesTotalShort', {
                count: today.notesTotal,
                defaultValue: '共 {{count}} 篇',
              })
            : undefined,
          onOpen: () => openTodayReviewTarget('notes'),
        }
      : hasNotesInLibrary
        ? {
            key: 'notes',
            label: t('workbench:desktopWidgets.briefingNotesTotal', { defaultValue: '知识库笔记' }),
            count: today.notesTotal!,
            sub: t('workbench:desktopWidgets.briefingNoDueShort', { defaultValue: '0 待复习' }),
            onOpen: () => openTodayReviewTarget('notes'),
          }
        : {
            key: 'notes',
            label: t('workbench:desktopWidgets.briefingNotesDue', { defaultValue: '待复习笔记' }),
            count: 0,
            onOpen: () => openTodayReviewTarget('notes'),
          };
  const tiles: BriefingTile[] = [
    { key: 'cards', label: t('generativeUi:workbench.briefing.tile_cards'), count: dueCards, onOpen: () => openTodayReviewTarget('cards') },
    { key: 'mistakes', label: t('generativeUi:workbench.briefing.tile_mistakes'), count: today.mistakes, onOpen: () => openTodayReviewTarget('mistakes') },
    notesTile,
    {
      key: 'todos',
      label: t('generativeUi:workbench.briefing.todos_title'),
      count: pendingTodos,
      alert: overdueTodos > 0 ? t('generativeUi:workbench.briefing.overdue_short', { count: overdueTodos }) : undefined,
      onOpen: () => workbenchBus.launch({ typeId: 'todo', reason: 'api' }),
    },
  ];

  const startReview = actions['start-review'];
  const openQbank = actions['open-qbank'];

  return (
    <section
      ref={widgetRef}
      className="wb-ai-briefing-widget wb-glass wb-glass-widget wb-glass-highlight"
      data-testid="wb-ai-briefing-widget"
      data-wb-widget-dim={hasVisibleWindows || undefined}
      data-collapsed={collapsed || undefined}
      aria-label={t('generativeUi:workbench.briefing_label')}
    >
      <WallpaperReplica hostRef={widgetRef} variant="widget" />
      <header className="wb-ai-briefing-header">
        <span>{t('generativeUi:workbench.briefing_label')}</span>
        <span className="wb-ai-briefing-summary" data-testid="wb-ai-briefing-summary">
          {totalDue > 0
            ? t('generativeUi:workbench.briefing.due_total', { count: totalDue })
            : t('generativeUi:workbench.briefing.all_clear')}
        </span>
        <button
          type="button"
          className="wb-ai-briefing-collapse"
          data-testid="wb-ai-briefing-collapse"
          onClick={toggleCollapsed}
          aria-expanded={!collapsed}
          aria-label={collapsed ? t('workbench:desktopWidgets.expand') : t('workbench:desktopWidgets.collapse')}
          title={collapsed ? t('workbench:desktopWidgets.expand') : t('workbench:desktopWidgets.collapse')}
        >
          {collapsed ? <CaretDown size={14} weight="bold" /> : <CaretUp size={14} weight="bold" />}
        </button>
      </header>

      {collapsed ? null : (
        <>
          <div className="wb-ai-briefing-tiles">
            {tiles.map((tile) => (
              <button
                key={tile.key}
                type="button"
                className="wb-ai-briefing-tile"
                data-testid={`wb-ai-briefing-tile-${tile.key}`}
                data-empty={tile.count === 0 || undefined}
                onClick={tile.onOpen}
              >
                <span className="wb-ai-briefing-tile-head">
                  <span className="wb-ai-briefing-tile-count">{tile.count}</span>
                  {tile.alert ? (
                    <span className="wb-ai-briefing-tile-alert">{tile.alert}</span>
                  ) : null}
                </span>
                <span className="wb-ai-briefing-tile-label" title={tile.label}>{tile.label}</span>
                {tile.sub ? <span className="wb-ai-briefing-tile-sub">{tile.sub}</span> : null}
              </button>
            ))}
          </div>

          <div className="wb-ai-briefing-actions">
            {totalDue > 0 && startReview ? (
              <button
                type="button"
                className="wb-ai-briefing-action wb-ai-briefing-action-primary"
                onClick={() => { void startReview.handler(); }}
              >
                {startReview.label}
              </button>
            ) : null}
            {openQbank ? (
              <button
                type="button"
                className="wb-ai-briefing-action"
                onClick={() => { void openQbank.handler(); }}
              >
                {openQbank.label}
              </button>
            ) : null}
          </div>
        </>
      )}
    </section>
  );
});

DesktopAiBriefingWidget.displayName = 'DesktopAiBriefingWidget';

export default DesktopAiBriefingWidget;
