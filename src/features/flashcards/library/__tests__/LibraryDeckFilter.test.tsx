import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { AnkiLibraryDeckCount } from '@/types';

vi.mock('@/components/custom-scroll-area', () => ({
  CustomScrollArea: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      const table: Record<string, string> = {
        'library.deck.label': '牌组',
        'library.deck.all': '全部牌组',
        'library.deck.ungrouped': '未分组',
        'library.deck.expand': '展开 {{name}} 的子牌组',
        'library.deck.collapse': '折叠 {{name}} 的子牌组',
      };
      const raw = table[key] ?? key;
      if (!opts) return raw;
      return raw.replace(/\{\{\s*([^}\s]+)\s*\}\}/g, (_, k) => String(opts[k] ?? ''));
    },
  }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));

import { LibraryDeckFilter } from '../LibraryDeckFilter';

const SAMPLE_DECKS: AnkiLibraryDeckCount[] = [
  { name: '考研词汇闪过 · 真题高频词::01 动词类', all: 595, due: 0, new: 595, notEnqueued: 0 },
  { name: '考研词汇闪过 · 真题高频词::02 名词类', all: 750, due: 0, new: 749, notEnqueued: 0 },
  { name: '考研词汇闪过 · 真题高频词::03 介词类::高频短语', all: 150, due: 0, new: 150, notEnqueued: 0 },
  { name: '数学::高数::微积分', all: 80, due: 5, new: 10, notEnqueued: 0 },
  { name: '', all: 25, due: 0, new: 0, notEnqueued: 25 },
];

describe('LibraryDeckFilter (Issue #624 collapsible deck tree)', () => {
  it('defers grouping inactive decks until opened and uses the latest counts', () => {
    const readName = vi.fn(() => '数学::代数');
    const decks = [{ ...SAMPLE_DECKS[0], get name() { return readName(); } }];
    const { rerender } = render(<LibraryDeckFilter value={null} decks={decks} onChange={vi.fn()} />);
    expect(readName).not.toHaveBeenCalled();
    const refreshed = [{ ...SAMPLE_DECKS[0], name: '数学::几何', all: 8 }];
    rerender(<LibraryDeckFilter value={null} decks={refreshed} onChange={vi.fn()} />);
    fireEvent.click(screen.getByTestId('fc-lib-deck-select'));
    expect(screen.getByTestId('fc-lib-deck-option-数学')).toHaveTextContent('8');
    fireEvent.click(screen.getByTestId('fc-lib-deck-toggle-数学'));
    expect(screen.getByTestId('fc-lib-deck-option-数学::几何')).toBeInTheDocument();
  });

  it('collapses all parent decks by default when opening the dropdown', () => {
    const onChange = vi.fn();
    render(<LibraryDeckFilter value={null} decks={SAMPLE_DECKS} onChange={onChange} />);

    fireEvent.click(screen.getByTestId('fc-lib-deck-select'));

    expect(screen.getByTestId('fc-lib-deck-option-all')).toBeInTheDocument();
    expect(screen.getByTestId('fc-lib-deck-option-考研词汇闪过 · 真题高频词')).toBeInTheDocument();
    expect(screen.getByTestId('fc-lib-deck-option-数学')).toBeInTheDocument();
    expect(screen.getByTestId('fc-lib-deck-option-ungrouped')).toBeInTheDocument();

    // Subdecks must be hidden while parent decks are collapsed by default.
    expect(screen.queryByTestId('fc-lib-deck-option-考研词汇闪过 · 真题高频词::01 动词类')).toBeNull();
    expect(screen.queryByTestId('fc-lib-deck-option-数学::高数')).toBeNull();
    expect(screen.getByTestId('fc-lib-deck-toggle-考研词汇闪过 · 真题高频词')).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });

  it('toggles subdecks open and closed without selecting or closing the dropdown', () => {
    const onChange = vi.fn();
    render(<LibraryDeckFilter value={null} decks={SAMPLE_DECKS} onChange={onChange} />);

    fireEvent.click(screen.getByTestId('fc-lib-deck-select'));

    const parentToggle = screen.getByTestId('fc-lib-deck-toggle-考研词汇闪过 · 真题高频词');
    fireEvent.click(parentToggle);

    expect(onChange).not.toHaveBeenCalled();
    expect(parentToggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('fc-lib-deck-option-考研词汇闪过 · 真题高频词::01 动词类')).toBeInTheDocument();
    expect(screen.getByTestId('fc-lib-deck-option-考研词汇闪过 · 真题高频词::02 名词类')).toBeInTheDocument();
    // Third-level grandchild stays collapsed until its parent is toggled.
    expect(
      screen.queryByTestId('fc-lib-deck-option-考研词汇闪过 · 真题高频词::03 介词类::高频短语'),
    ).toBeNull();

    fireEvent.click(screen.getByTestId('fc-lib-deck-toggle-考研词汇闪过 · 真题高频词::03 介词类'));
    expect(
      screen.getByTestId('fc-lib-deck-option-考研词汇闪过 · 真题高频词::03 介词类::高频短语'),
    ).toBeInTheDocument();

    // Collapsing the root hides both children and grandchildren immediately.
    fireEvent.click(parentToggle);
    expect(parentToggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('fc-lib-deck-option-考研词汇闪过 · 真题高频词::01 动词类')).toBeNull();
    expect(
      screen.queryByTestId('fc-lib-deck-option-考研词汇闪过 · 真题高频词::03 介词类::高频短语'),
    ).toBeNull();
  });

  it('selects either a collapsed parent deck or an expanded subdeck and closes the menu', () => {
    const onChange = vi.fn();
    render(<LibraryDeckFilter value={null} decks={SAMPLE_DECKS} onChange={onChange} />);

    // Select a collapsed parent deck directly
    fireEvent.click(screen.getByTestId('fc-lib-deck-select'));
    fireEvent.click(screen.getByTestId('fc-lib-deck-option-考研词汇闪过 · 真题高频词'));
    expect(onChange).toHaveBeenLastCalledWith('考研词汇闪过 · 真题高频词');

    // Reopen, expand, and select a child deck
    fireEvent.click(screen.getByTestId('fc-lib-deck-select'));
    fireEvent.click(screen.getByTestId('fc-lib-deck-toggle-考研词汇闪过 · 真题高频词'));
    fireEvent.click(screen.getByTestId('fc-lib-deck-option-考研词汇闪过 · 真题高频词::01 动词类'));
    expect(onChange).toHaveBeenLastCalledWith('考研词汇闪过 · 真题高频词::01 动词类');
  });

  it('auto-expands ancestors when initialized with a nested selected deck while keeping siblings collapsed', () => {
    const onChange = vi.fn();
    render(
      <LibraryDeckFilter
        value="考研词汇闪过 · 真题高频词::01 动词类"
        decks={SAMPLE_DECKS}
        onChange={onChange}
      />,
    );

    const trigger = screen.getByTestId('fc-lib-deck-select');
    expect(trigger).toHaveTextContent('考研词汇闪过 · 真题高频词 › 01 动词类');
    expect(trigger).toHaveTextContent('(595)');

    fireEvent.click(trigger);
    expect(screen.getByTestId('fc-lib-deck-option-考研词汇闪过 · 真题高频词::01 动词类')).toHaveAttribute(
      'data-selected',
      'true',
    );
    // Unrelated parent deck remains collapsed
    expect(screen.queryByTestId('fc-lib-deck-option-数学::高数')).toBeNull();
  });
});
