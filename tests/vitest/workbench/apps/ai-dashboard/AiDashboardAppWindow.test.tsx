import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import React from 'react';
import { createInstance } from 'i18next';
import enUi from '@/locales/en-US/generativeUi.json';
import enWorkbench from '@/locales/en-US/workbench.json';
import zhUi from '@/locales/zh-CN/generativeUi.json';
import zhWorkbench from '@/locales/zh-CN/workbench.json';
import { GenerativeUIPanel } from '@/features/generative-ui/components/GenerativeUIPanel';
import { buildIntentExportMarkdown } from '@/features/generative-ui/utils/buildIntentExportMarkdown';
import { buildExportMarkdownI18nLabels } from '@/features/generative-ui/utils/buildExportMarkdownI18nLabels';

const i18n = createInstance();
const resources = {
  'zh-CN': { generativeUi: zhUi, workbench: zhWorkbench },
  'en-US': { generativeUi: enUi, workbench: enWorkbench },
};

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty' as const, init: () => {} },
  useTranslation: (ns: string | string[]) => ({ t: i18n.getFixedT(null, ns), i18n }),
}));

vi.mock('@/features/generative-ui/components/GenerativeUIPanel', { spy: true });

let cards: number | null;
let today: { mistakes: number; notes: number; failed?: string[] };
vi.mock('@/features/learning-today/todayLearningStore', () => ({
  getTodayLearningSnapshot: () => today,
  subscribeTodayLearning: () => () => {},
}));

vi.mock('@/features/generative-ui/handlers/workbenchLearningHandlers', () => ({
  workbenchLearningHandlers: {},
  createWorkbenchLearningHandlers: () => ({}),
}));

vi.mock('@/features/workbench/apps/system/flashcardsDueSource', () => ({
  getFlashcardsDueCount: () => 4,
  getFlashcardsDueSnapshot: () => cards,
  subscribeFlashcardsDueCount: () => () => {},
}));

vi.mock('@/features/workbench/apps/system/ankiTaskSource', () => ({
  getActiveAnkiTaskCount: () => 2,
  getAnkiTaskSnapshot: () => 2,
  subscribeAnkiTaskCount: () => () => {},
}));

const todoAgendaSnapshot = {
  items: [{ id: '1', dueDate: '2099-01-01', status: 'pending' as const }],
  lists: [],
  isLoading: false,
  error: null,
  updatedAt: 1,
};

vi.mock('@/features/workbench/apps/system/todoAgendaSource', () => ({
  getTodoAgendaSnapshot: () => todoAgendaSnapshot,
  subscribeTodoAgenda: () => () => {},
}));

import AiDashboardAppWindow from '@/features/workbench/apps/ai-dashboard/AiDashboardAppWindow';

const windowProps = {
  windowId: 'w1', instanceKey: null, launchPayload: undefined, isActive: true, isVisible: true,
  onTitleChange: vi.fn(), requestClose: vi.fn(),
};

describe('AiDashboardAppWindow', () => {
  beforeAll(async () => {
    await i18n.init({ resources, lng: 'zh-CN', fallbackLng: false });
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('zh-CN');
    cards = 4;
    today = { mistakes: 0, notes: 0 };
  });

  it('renders dashboard window with briefing stats', async () => {
    render(<AiDashboardAppWindow {...windowProps} />);
    const dashboard = screen.getByTestId('wb-ai-dashboard-window');
    expect(dashboard).toBeInTheDocument();
    expect(windowProps.onTitleChange).toHaveBeenCalledWith('AI 仪表盘');
    expect((await screen.findAllByText('可练闪卡', undefined, { timeout: 10000 })).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('4').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('进行中制卡').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('2').length).toBeGreaterThanOrEqual(1);
    expect(dashboard.querySelector('[data-generative-block="chart"]')).toBeTruthy();
    expect(dashboard.querySelector('[data-generative-chart]')).toBeTruthy();
  });

  it.each([
    ['zh-CN', '暂无可练', '暂无到期', '暂时无法获取', '待复习 4 项'],
    ['en-US', 'None available', 'None due', 'Unavailable', '4 to review'],
  ] as const)('distinguishes available cards, scheduled reviews and failed reads in %s', async (
    language, noCards, noneDue, unavailable, calendarLabel,
  ) => {
    await i18n.changeLanguage(language);
    const { briefing, dashboard } = resources[language].generativeUi.workbench;
    const view = render(<AiDashboardAppWindow {...windowProps} />);
    const labels = buildExportMarkdownI18nLabels(i18n.getFixedT(null, 'generativeUi'));
    const expectMetrics = (...metrics: [string, string, string][]) => {
      const intent = vi.mocked(GenerativeUIPanel).mock.lastCall![0].intent;
      if (!intent || typeof intent === 'string') throw new Error('Expected a dashboard intent');
      const markdown = buildIntentExportMarkdown(intent, labels.intent);
      for (const [name, count, label] of metrics) {
        const region = within(screen.getByRole('region', { name }));
        expect(region.getByText(count)).toBeVisible();
        expect(region.getByText(label)).toBeVisible();
        const trend = Number(count) > 0 ? 'up' : 'neutral';
        expect(markdown).toContain(`${name}: ${count}\n${trend} · ${label}`);
      }
    };

    // The card queue is ready even when question and note reviews are scheduled for later.
    const calendar = await screen.findByRole('region', { name: dashboard.review_calendar_title });
    expect(within(calendar).getByRole('listitem')).toHaveAccessibleName(expect.stringContaining(calendarLabel));
    expectMetrics(
      [briefing.due_flashcards_title, '4', briefing.due_trend_due],
      [dashboard.due_mistakes_title, '0', noneDue],
      [dashboard.due_notes_title, '0', noneDue],
    );

    cards = 0;
    today = { mistakes: 1, notes: 2 };
    view.rerender(<AiDashboardAppWindow {...windowProps} />);
    expectMetrics(
      [briefing.due_flashcards_title, '0', noCards],
      [dashboard.due_mistakes_title, '1', briefing.due_trend_due],
      [dashboard.due_notes_title, '2', briefing.due_trend_due],
    );

    cards = null;
    today = { mistakes: 0, notes: 2, failed: ['notes'] };
    view.rerender(<AiDashboardAppWindow {...windowProps} />);
    expectMetrics(
      [briefing.due_flashcards_title, '—', unavailable],
      [dashboard.due_mistakes_title, '0', noneDue],
      [dashboard.due_notes_title, '—', unavailable],
    );
    expect(screen.queryByText(dashboard.review_empty)).toBeNull();

    cards = 0;
    today = { mistakes: 0, notes: 0 };
    view.rerender(<AiDashboardAppWindow {...windowProps} />);
    expectMetrics(
      [briefing.due_flashcards_title, '0', noCards],
      [dashboard.due_mistakes_title, '0', noneDue],
      [dashboard.due_notes_title, '0', noneDue],
    );
    expect(screen.getByText(dashboard.review_empty)).toBeVisible();
  });
});
