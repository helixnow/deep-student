import React from 'react';
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty' as const, init: () => {} },
  useTranslation: () => ({
    t: (key: string, opts?: { defaultValue?: string; count?: number }) => {
      const base = opts?.defaultValue ?? key;
      return typeof opts?.count === 'number'
        ? base.replace('{{count}}', String(opts.count))
        : base;
    },
  }),
}));

vi.mock('@/features/generative-ui/handlers/workbenchLearningHandlers', () => ({
  createWorkbenchLearningHandlers: () => ({
    'start-review': { id: 'start-review', label: '开始复习', riskLevel: 'low', handler: vi.fn() },
    'open-qbank': { id: 'open-qbank', label: '打开题目集', riskLevel: 'low', handler: vi.fn() },
  }),
}));

vi.mock('@/features/learning-today/openTodayReview', () => ({
  openTodayReviewTarget: vi.fn(),
}));

vi.mock('../../core/workbenchBus', () => ({ workbenchBus: { launch: vi.fn() } }));

vi.mock('../../apps/system/flashcardsDueSource', () => ({
  getFlashcardsDueCount: () => 0,
  subscribeFlashcardsDueCount: () => () => {},
}));

const todoAgendaSnapshot = {
  items: [],
  lists: [],
  isLoading: false,
  error: null,
  updatedAt: 1,
};

vi.mock('../../apps/system/todoAgendaSource', () => ({
  getTodoAgendaSnapshot: () => todoAgendaSnapshot,
  subscribeTodoAgenda: () => () => {},
}));

const todayState = {
  cards: 0,
  mistakes: 0,
  notes: 0,
  notesTotal: 12,
  dueNotes: [] as unknown[],
};

vi.mock('@/features/learning-today/todayLearningStore', () => ({
  getTodayLearningSnapshot: () => todayState,
  subscribeTodayLearning: () => () => {},
}));

import { DesktopAiBriefingWidget } from '../DesktopAiBriefingWidget';
import { DESKTOP_WIDGET_COLLAPSE_KEY, reloadDesktopWidgetCollapse } from '../desktopWidgetCollapse';

describe('DesktopAiBriefingWidget notesTotal clarity', () => {
  beforeEach(() => {
    localStorage.removeItem(DESKTOP_WIDGET_COLLAPSE_KEY);
    reloadDesktopWidgetCollapse();
  });

  it('shows total library notes with 0 due subtext when notes=0 and notesTotal=12', () => {
    Object.assign(todayState, { notes: 0, notesTotal: 12 });
    render(<DesktopAiBriefingWidget />);

    expect(screen.getByText('12')).toBeInTheDocument();
    expect(screen.getByText('知识库笔记')).toBeInTheDocument();
    expect(screen.getByText('0 待复习')).toBeInTheDocument();
  });

  it('shows due notes with total count subtext when notes=3 and notesTotal=12', () => {
    Object.assign(todayState, { notes: 3, notesTotal: 12 });
    render(<DesktopAiBriefingWidget />);

    expect(screen.getByText('3')).toBeInTheDocument();
    expect(screen.getByText('待复习笔记')).toBeInTheDocument();
    expect(screen.getByText('共 12 篇')).toBeInTheDocument();
  });
});
