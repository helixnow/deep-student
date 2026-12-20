import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import type { AnchorRevealHandler } from '@/ui-kernel/services/anchors';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const viewport = vi.hoisted(() => ({ width: 390, phone: true }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => []) }));
vi.mock('@/utils/platform', async (original) => ({
  ...await original<typeof import('@/utils/platform')>(),
  isMobilePlatform: () => viewport.phone,
}));
vi.mock('@/hooks/useBreakpoint', () => ({
  useBreakpoint: () => ({ isSmallScreen: viewport.width < 768 }),
}));
vi.mock('@/components/layout/MobileHeaderContext', () => ({
  useMobileHeader: () => undefined,
}));
vi.mock('@/components/layout/MobileSlidingLayout', () => ({
  MobileSlidingLayout: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="mobile-sliding-layout">{children}</div>
  ),
}));
const register = vi.hoisted(() => vi.fn<(
  kind: 'custom', handler: AnchorRevealHandler<'custom'>,
) => () => void>(() => () => undefined));
vi.mock('@/ui-kernel/bootstrap', () => ({
  getAppKernel: () => ({ anchors: { registerAnchorRevealHandler: register } }),
}));
vi.mock('../review/StudyPreview', () => ({
  StudyPreview: ({ cards }: { cards: { front: string }[] }) => <div>{cards[0].front}</div>,
}));
vi.mock('@/app/navigation/androidBackCoordinator', () => ({
  BACK_PRIORITY: { view: 1 },
  registerVisibilityGuardedBackHandler: () => () => undefined,
}));
vi.mock('../screens/TodayScreen', () => ({
  TodayScreen: () => <div data-testid="today-screen">today</div>,
}));
vi.mock('../screens/LibraryScreen', () => ({
  LibraryScreen: () => <div data-testid="library-screen">library</div>,
}));
vi.mock('../screens/StatisticsScreen', () => ({
  StatisticsScreen: () => <div data-testid="statistics-screen">statistics</div>,
}));
vi.mock('../screens/ReviewSessionScreen', () => ({
  ReviewSessionScreen: () => <div data-testid="session-screen">session</div>,
}));
vi.mock('../occlusion/ImageOcclusionBuilderModal', () => ({
  ImageOcclusionBuilderModal: () => null,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => ({
      'tabs.nav': '闪卡视图',
      'tabs.today': '今日',
      'tabs.library': '库',
      'tabs.statistics': '统计',
      'today.title': '今日复习',
      'library.title': '卡片库',
      'statistics.title': '统计',
      'sidebar:navigation.flashcards': '闪卡',
    }[key] ?? key),
  }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));

import { FlashcardsApp } from '../FlashcardsApp';
import { useFsrsReviewStore } from '../store/fsrsReviewStore';

describe('FlashcardsApp 360px mobile navigation tabs', () => {
  beforeEach(() => {
    viewport.width = 390;
    viewport.phone = true;
    useFsrsReviewStore.setState({
      screen: 'today',
      dueCards: [],
      dueTotal: 0,
      queue: [],
      queueIndex: 0,
      loading: false,
      error: null,
      errorKind: null,
    });
  });

  it('hides the desktop top tab bar on mobile so navigation stays in the sliding drawer', () => {
    render(<FlashcardsApp />);

    expect(screen.queryByTestId('fc-tab-today')).toBeNull();
    expect(screen.queryByTestId('fc-tab-library')).toBeNull();
    expect(screen.queryByTestId('fc-tab-settings')).toBeNull();
    expect(screen.getByTestId('today-screen')).toBeInTheDocument();
  });

  it.each(['library', 'session'] as const)('keeps the %s screen mounted when rotating across the shell breakpoint', (name) => {
    useFsrsReviewStore.setState({ screen: name });
    const { rerender } = render(<FlashcardsApp />);
    const original = screen.getByTestId(name + '-screen');
    viewport.width = 844;
    rerender(<FlashcardsApp />);
    expect(screen.getByTestId(name + '-screen')).toBe(original);
    if (name === 'library') expect(screen.getByTestId('fc-tab-library')).toBeVisible();
    viewport.width = 390;
    rerender(<FlashcardsApp />);
    expect(screen.getByTestId(name + '-screen')).toBe(original);
    expect(screen.queryByTestId('fc-tab-library')).toBeNull();
  });

  it('opens a flashcard backlink by ID without enrolling it or replacing the active question', async () => {
    const queue = [{ id: 'active', front: 'Question', back: 'Answer' }];
    useFsrsReviewStore.setState({ screen: 'session', queue, flipped: true });
    render(<FlashcardsApp />);
    const handler = register.mock.calls.at(-1)![1];
    const anchor = { kind: 'custom', namespace: 'flashcard', resourceId: 'card-7', locator: 'node' } as const;
    vi.mocked(invoke).mockClear().mockResolvedValueOnce({ id: 'card-7', front: 'Target', back: 'Answer' });
    await act(async () => {
      expect(await handler.reveal(anchor, { pulse: true })).toBe(true);
    });
    expect(screen.getByText('Target')).toBeVisible();
    expect(invoke).toHaveBeenCalledWith('get_anki_library_card_content', { cardId: 'card-7' });
    expect(invoke).not.toHaveBeenCalledWith('fsrs_enqueue_cards', expect.anything());
    expect(useFsrsReviewStore.getState()).toMatchObject({ screen: 'session', queue, flipped: true });
    vi.mocked(invoke).mockResolvedValueOnce(null);
    expect(await handler.reveal({ ...anchor, resourceId: 'missing' }, { pulse: true })).toBe(false);
  });

  it('keeps the wide desktop free of drawer layout', () => {
    viewport.width = 844;
    viewport.phone = false;
    render(<FlashcardsApp />);
    expect(screen.queryByTestId('mobile-sliding-layout')).toBeNull();
    expect(screen.getByTestId('fc-tab-today')).toBeVisible();
  });
});
