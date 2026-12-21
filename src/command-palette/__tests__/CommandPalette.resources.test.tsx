import React from 'react';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerOpenResourceHandler } from '@/dstu/openResource';
import { GLOBAL_SEARCH_DEBOUNCE_MS } from '@/features/workbench/search/globalSearchProviders';
import { SYNC_PROGRESS_EVENT } from '@/types/dataGovernance';
import type { CurrentView } from '@/types/navigation';
import { CommandPalette } from '../CommandPalette';
import { CommandPaletteProvider, useCommandPalette } from '../CommandPaletteProvider';

const mocks = vi.hoisted(() => ({
  search: vi.fn(), invoke: vi.fn(), notify: vi.fn(), focusCard: vi.fn(), load: vi.fn(),
}));
vi.mock('@/dstu/api', () => ({ search: mocks.search }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: mocks.notify }));
vi.mock('@/features/flashcards', () => ({
  useFsrsReviewStore: { getState: () => ({ setScreen: vi.fn() }) },
  useFlashcardsLibraryStore: { setState: vi.fn(), getState: () => ({ load: mocks.load }) },
  requestLibraryCardFocus: mocks.focusCard,
}));

const note = (id: string, type = 'note') => ({ id, name: id, path: '/test/' + id, type, createdAt: 1, updatedAt: 1 });
const rows = (...ids: string[]) => ({ ok: true, value: ids.map(id => note(id)) });
const opened = vi.fn();
let stopHandler: (() => void) | undefined;

function installHandler() {
  stopHandler = registerOpenResourceHandler({
    openInPanel: opened, openInPage: opened, openInModal: opened, openInFullscreen: opened,
  }, 'learning-hub');
}

function Trigger() {
  const { open } = useCommandPalette();
  return <button onClick={open}>launcher</button>;
}

function Shell() {
  const [view, navigate] = React.useState<CurrentView>('chat-v2');
  return (
    <CommandPaletteProvider currentView={view} navigate={navigate} isDarkMode={false}
      toggleTheme={vi.fn()} switchLanguage={vi.fn()}>
      <Trigger />
      <button onClick={() => navigate('settings')}>settings</button>
      <button onClick={() => navigate('learning-hub')}>back to files</button>
      <output>{view}</output>
      <CommandPalette />
    </CommandPaletteProvider>
  );
}

async function advance(ms = GLOBAL_SEARCH_DEBOUNCE_MS) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

async function search(value: string) {
  if (!screen.queryByRole('combobox')) fireEvent.click(screen.getByText('launcher'));
  const input = screen.getByRole('combobox');
  fireEvent.change(input, { target: { value } });
  await advance();
  return input;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.search.mockReset().mockImplementation(async (q) => rows(q));
  mocks.invoke.mockImplementation(async (cmd) => cmd === 'list_anki_library_cards'
    ? { items: [{ id: 'card-1', front: 'Biology', deck: 'Course' }] } : []);
  render(<Shell />);
});

afterEach(() => {
  cleanup();
  stopHandler?.();
  stopHandler = undefined;
  vi.useRealTimers();
});

describe('resource results and navigation handoff', () => {
  it('does not open the last committed hit by pointer while composing a different search', async () => {
    const input = await search('@Alpha');
    const previous = screen.getByRole('option');
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: '@生物' } });
    expect(input).toHaveValue('@生物');
    fireEvent.click(previous);
    expect(screen.getByText('chat-v2')).toBeInTheDocument();
    expect(screen.queryByRole('option')).toBeNull();
    expect(input).not.toHaveAttribute('aria-activedescendant');
    expect(mocks.search).toHaveBeenCalledOnce();
    fireEvent.compositionEnd(input);
    await advance();
    expect(screen.getByRole('option')).toHaveTextContent('生物');
    expect(mocks.search).toHaveBeenCalledTimes(2);
  });

  it('keeps matching file names distinguishable by version and opens the selected id', async () => {
    const prefix = 'Analysis ' + '细胞膜生物学实验原始数据整理及分析修订版'.repeat(5);
    const files = [1, 2].map(version => ({ ...note('note-' + version), name: prefix + '_v' + version + '.pdf' }));
    mocks.search.mockResolvedValue({ ok: true, value: files });
    const input = await search('@Analysis');
    const options = screen.getAllByRole('option');
    for (const [index, row] of options.entries()) {
      expect(row).toHaveAccessibleName(expect.stringContaining(files[index].name));
      expect(row.querySelector('mark')).toHaveTextContent('Analysis');
      expect(row.querySelector('[data-file-tail]')).toHaveTextContent('_v' + (index + 1) + '.pdf');
    }
    installHandler();
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(options[1]).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(input, { key: 'Enter' });
    await advance(100);
    expect(opened.mock.calls.map(([, node]) => node.id)).toEqual(['note-2']);
  });

  it('discards late file results across a scope switch and allows retry without losing the term', async () => {
    let release!: (value: ReturnType<typeof rows>) => void;
    mocks.search.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const input = await search('@Alpha');
    expect(screen.getByRole('listbox')).toHaveAttribute('aria-busy', 'true');
    await search('#Biology');
    await act(async () => { release(rows('Alpha')); });
    expect(screen.getByRole('option')).toHaveTextContent('Biology');
    mocks.search.mockRejectedValueOnce(new Error('offline'));
    await search('@Beta');
    expect(screen.queryByRole('option')).toBeNull();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByText('chat-v2')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(input).toHaveValue('@Beta');
    expect(input).toHaveFocus();
    await advance();
    expect(screen.getByRole('option')).toHaveTextContent('Beta');
  });

  it.each(['data-governance:local-change', SYNC_PROGRESS_EVENT, 'focus'])(
    'withdraws a completed file lookup immediately on %s and reruns it',
    async (type) => {
      const input = await search('@Alpha');
      const stale = screen.getByRole('option');
      mocks.search.mockResolvedValueOnce(rows('New'));
      act(() => { window.dispatchEvent(new CustomEvent(type, { detail: { outcome: 'partial' } })); });
      fireEvent.keyDown(input, { key: 'Enter' });
      fireEvent.click(stale);
      expect(screen.getByText('chat-v2')).toBeInTheDocument();
      expect(screen.queryByRole('option')).toBeNull();
      await advance();
      expect(screen.getByRole('option')).toHaveTextContent('New');
    },
  );

  it('does not deliver an earlier open when a second selection beats the delayed Learning Hub', async () => {
    const input = await search('@Alpha');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByText('learning-hub')).toBeInTheDocument();
    await search('@Beta');
    fireEvent.click(screen.getByRole('option'));
    installHandler();
    await advance(160);
    expect(opened.mock.calls.map(([, node]) => node.id)).toEqual(['Beta']);
  });

  it('does not dispatch the old note fallback after leaving Learning Hub', async () => {
    const fallback = vi.fn();
    const dispose = registerEventEntries([{ target: 'window', type: 'DSTU_OPEN_NOTE', listener: fallback }]);
    try {
      await search('@Alpha');
      fireEvent.click(screen.getByRole('option'));
      fireEvent.click(screen.getByText('settings'));
      await advance(4100);
      expect(fallback).not.toHaveBeenCalled();
      expect(mocks.notify).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });

  it('cancels an open even if the user returns to Learning Hub before the next handler check', async () => {
    await search('@Alpha');
    fireEvent.click(screen.getByRole('option'));
    expect(screen.getByText('learning-hub')).toBeInTheDocument();
    fireEvent.click(screen.getByText('settings'));
    fireEvent.click(screen.getByText('back to files'));
    installHandler();
    await advance(160);
    expect(opened).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it('stops waiting for the target when the shell unmounts', async () => {
    await search('@Alpha');
    fireEvent.click(screen.getByRole('option'));
    cleanup();
    installHandler();
    await advance(160);
    expect(opened).not.toHaveBeenCalled();
  });

  it('reports a file timeout and permits a successful retry', async () => {
    mocks.search.mockResolvedValue({ ok: true, value: [note('image-A', 'image')] });
    await search('@image');
    fireEvent.click(screen.getByRole('option'));
    await advance(4100);
    expect(mocks.notify).toHaveBeenCalledWith('error', expect.any(String));
    installHandler();
    await search('@image');
    fireEvent.click(screen.getByRole('option'));
    await advance(100);
    expect(opened).toHaveBeenCalledOnce();
  });

  it('does not let a late flashcard module move focus or navigate over the newer destination', async () => {
    await search('#Biology');
    fireEvent.click(screen.getByRole('option'));
    fireEvent.click(screen.getByText('settings'));
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(mocks.focusCard).not.toHaveBeenCalled();
    expect(mocks.load).not.toHaveBeenCalled();
    expect(screen.getByText('settings', { selector: 'output' })).toBeInTheDocument();
  });
});
