import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AppsPanel } from '@/features/workbench/components/AppsPanel';
import { closeAppsPanel, isAppsPanelOpen, openAppsPanel } from '@/features/workbench/components/appsPanelStore';
import { GLOBAL_SEARCH_DEBOUNCE_MS } from '@/features/workbench/search/globalSearchProviders';

const { cards, listeners } = vi.hoisted(() => ({
  cards: vi.fn(),
  listeners: new Map<string, () => void>(),
}));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (cmd: string) => cmd === 'list_anki_library_cards' ? cards() : [],
}));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, fn: () => void) => {
    listeners.set(name, fn);
    return () => listeners.delete(name);
  },
}));
vi.mock('@/dstu/api', () => ({ search: async () => ({ ok: true, value: [] }) }));

afterEach(() => {
  cleanup();
  closeAppsPanel();
  listeners.clear();
  vi.useRealTimers();
});

it('withdraws flashcard hits in the combined resource section after a card edit', async () => {
  vi.useFakeTimers();
  cards.mockResolvedValueOnce({ items: [{ id: 'card_1', front: '映射' }] })
    .mockResolvedValue({ items: [] });
  render(<AppsPanel />);
  act(openAppsPanel);
  const input = screen.getByTestId('wb-apps-search');
  fireEvent.change(input, { target: { value: '映射' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(GLOBAL_SEARCH_DEBOUNCE_MS); });
  const stale = screen.getByRole('option', { name: /映射/ });
  act(() => { listeners.get('fsrs://changed')?.(); });
  expect(stale).not.toBeInTheDocument();
  fireEvent.click(stale);
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(isAppsPanelOpen()).toBe(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(GLOBAL_SEARCH_DEBOUNCE_MS); });
  expect(screen.getByTestId('wb-apps-empty')).toBeVisible();
  expect(cards).toHaveBeenCalledTimes(2);
});
