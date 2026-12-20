import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ChatToolResultProps } from '@/ui-kernel/contracts/chat';
import type { AnkiCard } from '@/types';
import { DesktopCardDraft } from '../DesktopCardDraft';
import { resetAnkiBlockUiState } from '../ankiCardsBlockState';

const { load, save } = vi.hoisted(() => ({ load: vi.fn(), save: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: load }));
vi.mock('@/services/ankiApiAdapter', () => ({ ankiApiAdapter: { saveAnkiCards: save } }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, params?: { index?: number; count?: number }) =>
    [key, params?.index ?? params?.count].filter(x => x !== undefined).join(' ') }),
}));

const props = {
  block: { id: 'demo' },
  toolInput: {
    deck: 'Biology',
    format: 'basic',
    cards: [
      { question: 'Which compound?', answer: 'NADPH', location: 'p. 17', quote: 'Measured excerpt' },
      { question: 'Where?', answer: 'Chloroplast', location: 'p. 17', quote: 'Unconfirmed excerpt' },
    ],
  },
  toolOutput: { source: 'Biology.pdf', matched: [true, false], sharingEnded: true },
} as unknown as ChatToolResultProps;

describe('DesktopCardDraft', () => {
  let rows: AnkiCard[];
  beforeEach(() => {
    rows = [];
    resetAnkiBlockUiState();
    load.mockReset().mockImplementation(async () => [...rows]);
    save.mockReset().mockImplementation(async ({ cards }: { cards: AnkiCard[] }) => {
      rows.push(...cards.map(c => ({ ...c, extra_fields: c.fields })));
      return { savedIds: cards.map(c => c.id) };
    });
  });
  afterEach(cleanup);

  it('lists excerpts, saves only selected cards and keeps manual edits across message virtualization', async () => {
    const { unmount } = render(<DesktopCardDraft {...props} />);
    await screen.findByText('desktop.saveCards 1');
    expect(screen.getByText('Measured excerpt')).toBeTruthy();
    expect(screen.getByText('Unconfirmed excerpt')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'desktop.next' }));
    expect(screen.getByText('desktop.unmatched')).toBeTruthy();
    expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByTestId('desktop-edit-card'));
    fireEvent.change(screen.getByLabelText('desktop.back'), { target: { value: 'Stroma' } });
    fireEvent.click(screen.getByTestId('desktop-save-cards'));
    await screen.findByText('desktop.reviewRemaining 1');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      back: 'NADPH',
      extra_fields: { Quote: 'Measured excerpt', _source_quote_status: 'matched' },
    });
    unmount();
    render(<DesktopCardDraft {...props} />);
    fireEvent.click(await screen.findByText('desktop.reviewRemaining 1'));
    expect(screen.getByText('Stroma')).toBeTruthy();
    expect((screen.getByTestId('desktop-save-cards') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByTestId('desktop-save-cards'));
    await waitFor(() => expect(rows).toHaveLength(2));
    expect(rows[1]).toMatchObject({
      id: 'desktop-cards-demo-1', back: 'Stroma',
      extra_fields: { Quote: 'Unconfirmed excerpt', _source_quote_status: 'unverified' },
    });
  });

  it('does not save the wrong item after deselecting a card from the list', async () => {
    render(<DesktopCardDraft {...props} />);
    fireEvent.click(await screen.findByRole('button', { name: 'desktop.selectCandidate 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'desktop.selectCandidate 2' }));
    fireEvent.click(screen.getByTestId('desktop-save-cards'));
    await screen.findByText('desktop.reviewRemaining 1');
    expect(rows.map(row => row.id)).toEqual(['desktop-cards-demo-1']);
    fireEvent.click(screen.getByText('desktop.reviewRemaining 1'));
    expect(screen.getByText('Which compound?')).toBeTruthy();
  });
});
