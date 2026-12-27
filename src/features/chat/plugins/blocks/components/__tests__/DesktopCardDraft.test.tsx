import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ChatToolResultProps } from '@/ui-kernel/contracts/chat';
import type { AnkiCard } from '@/types';
import { DesktopCardDraft } from '../DesktopCardDraft';
import { resetAnkiBlockUiState } from '../ankiCardsBlockState';

const { load, save } = vi.hoisted(() => ({ load: vi.fn(), save: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: load }));
vi.mock('@/services/ankiApiAdapter', () => ({ ankiApiAdapter: { saveAnkiCards: save } }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, params?: { index?: number; count?: number; numbers?: string }) =>
    [key, params?.index ?? params?.count ?? params?.numbers].filter(x => x !== undefined).join(' ') }),
}));

const props = {
  block: { id: 'demo', status: 'success' },
  toolName: 'builtin-desktop_prepare_cards',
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

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
const setLocks = (value: unknown) => Object.defineProperty(navigator, 'locks', { configurable: true, value });

describe('DesktopCardDraft', () => {
  let rows: AnkiCard[];
  beforeEach(() => {
    setLocks({ request: (_name: string, run: () => Promise<AnkiCard[]>) => run() });
    rows = [];
    resetAnkiBlockUiState();
    load.mockReset().mockImplementation(async () => [...rows]);
    save.mockReset().mockImplementation(async ({ cards }: { cards: AnkiCard[] }) => {
      rows.push(...cards.map(c => ({ ...c, extra_fields: c.fields })));
      return { savedIds: cards.map(c => c.id) };
    });
  });
  afterEach(() => {
    cleanup();
    if (originalLocks) Object.defineProperty(navigator, 'locks', originalLocks);
    else Reflect.deleteProperty(navigator, 'locks');
  });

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

  it('shares the pending write and verified receipt with other views and a remounted draft', async () => {
    const write = gate();
    save.mockImplementationOnce(async ({ cards }: { cards: AnkiCard[] }) => {
      await write.promise;
      rows.push(...cards);
      return { savedIds: cards.map(c => c.id) };
    });
    const first = render(<DesktopCardDraft {...props} />);
    const button = await screen.findByTestId('desktop-save-cards');
    const second = render(<DesktopCardDraft {...props} />);
    await waitFor(() => expect(screen.getAllByTestId('desktop-save-cards')).toHaveLength(2));
    try {
      fireEvent.click(button);
      const other = screen.getAllByTestId('desktop-save-cards')[1] as HTMLButtonElement;
      expect(other.disabled).toBe(true);
      fireEvent.click(other);
      first.unmount();
      second.unmount();
      render(<DesktopCardDraft {...props} />);
      expect(screen.queryByText('desktop.saveCards 1')).toBeNull();
    } finally {
      await act(async () => { write.release(); });
    }
    await screen.findByText('desktop.reviewRemaining 1');
    expect(screen.queryByTestId('desktop-save-cards')).toBeNull();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('ignores a late initial read from a sibling and keeps a separate session usable', async () => {
    const initial = gate();
    const verify = gate();
    const store = { getState: () => ({ sessionId: 'adjacent' }) } as ChatToolResultProps['store'];
    render(<DesktopCardDraft {...props} />);
    const button = await screen.findByTestId('desktop-save-cards');
    load.mockImplementationOnce(async () => { await initial.promise; return []; });
    render(<DesktopCardDraft {...props} />);
    render(<DesktopCardDraft {...props} store={store} />);
    await waitFor(() => expect(screen.getAllByTestId('desktop-save-cards')).toHaveLength(2));
    const readBack = vi.fn(async () => { await verify.promise; return [...rows]; });
    load.mockResolvedValueOnce([]).mockImplementationOnce(readBack);
    try {
      fireEvent.click(button);
      await waitFor(() => expect(readBack).toHaveBeenCalledTimes(1));
      const adjacent = screen.getAllByTestId('desktop-save-cards')[1] as HTMLButtonElement;
      expect(adjacent.disabled).toBe(false);
      expect((button as HTMLButtonElement).disabled).toBe(true);
    } finally {
      await act(async () => { verify.release(); });
      await act(async () => { initial.release(); });
    }
    expect(screen.getAllByTestId('desktop-cards-saved')).toHaveLength(2);
    expect(screen.getAllByTestId('desktop-save-cards')).toHaveLength(1);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('rechecks a rejected save before allowing retry after remount', async () => {
    const write = gate();
    save.mockImplementationOnce(async () => { await write.promise; throw new Error('rejected'); });
    const first = render(<DesktopCardDraft {...props} />);
    fireEvent.click(await screen.findByTestId('desktop-save-cards'));
    first.unmount();
    render(<DesktopCardDraft {...props} />);
    await act(async () => { write.release(); });
    await screen.findByText('desktop.saveError');
    fireEvent.click(screen.getByTestId('desktop-save-cards'));
    await screen.findByText('desktop.reviewRemaining 1');
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('requires successful read-back after a lost write response and failed verification', async () => {
    save.mockImplementationOnce(async ({ cards }: { cards: AnkiCard[] }) => {
      rows.push(...cards);
      throw new Error('lost response');
    });
    render(<DesktopCardDraft {...props} />);
    const button = await screen.findByTestId('desktop-save-cards');
    load.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(button);
    fireEvent.click(await screen.findByText('desktop.checkSaved'));
    await screen.findByText('desktop.reviewRemaining 1');
    expect(screen.queryByTestId('desktop-save-cards')).toBeNull();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('accepts an identical card saved since mount without updating it again', async () => {
    render(<DesktopCardDraft {...props} />);
    const button = await screen.findByTestId('desktop-save-cards');
    rows.push({
      id: 'desktop-cards-demo-0', front: 'Which compound?', back: 'NADPH',
      tags: [], images: [], extra_fields: {
        _deck: 'Biology', Source: 'Biology.pdf · p. 17', Quote: 'Measured excerpt', _source_quote_status: 'matched',
      },
    });
    fireEvent.click(button);
    await screen.findByText('desktop.saved 1');
    expect(save).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps a different version intact, shows the unsaved draft and saves only missing IDs', async () => {
    render(<DesktopCardDraft {...props} />);
    fireEvent.click(await screen.findByRole('button', { name: 'desktop.selectCandidate 2' }));
    rows.push({
      id: 'desktop-cards-demo-0', front: 'Which compound?', back: 'Peer edit',
      tags: [], images: [], extra_fields: { _deck: 'Biology' },
    });
    fireEvent.click(screen.getByTestId('desktop-save-cards'));
    await screen.findByText('desktop.saveConflict');
    expect(screen.getByRole('alert').textContent).toContain('NADPH');
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(expect.objectContaining({
      cards: [expect.objectContaining({ id: 'desktop-cards-demo-1' })],
    }));
    expect(screen.queryByText('desktop.saved 2')).toBeNull();
    fireEvent.click(screen.getByText('desktop.openCards'));
    expect(screen.getByText('Peer edit')).toBeTruthy();
  });

  it('checks the submitted content even when a rejected write needs a manual verification retry', async () => {
    save.mockImplementationOnce(async ({ cards }: { cards: AnkiCard[] }) => {
      rows.push({ ...cards[0]!, back: 'Already saved elsewhere' });
      throw new Error('rejected');
    });
    render(<DesktopCardDraft {...props} />);
    const button = await screen.findByTestId('desktop-save-cards');
    load.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(button);
    fireEvent.click(await screen.findByText('desktop.checkSaved'));
    await screen.findByText('desktop.saveConflict');
    expect(screen.queryByText('desktop.saved 1')).toBeNull();
    expect(screen.queryByTestId('desktop-save-cards')).toBeNull();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('stops before a write if the fresh list cannot be read', async () => {
    render(<DesktopCardDraft {...props} />);
    const button = await screen.findByTestId('desktop-save-cards');
    load.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(button);
    fireEvent.click(await screen.findByText('desktop.checkSaved'));
    expect(save).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByTestId('desktop-save-cards'));
    await screen.findByText('desktop.saved 1');
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('warns if the host updated a card that appeared after the last read', async () => {
    save.mockImplementationOnce(async ({ cards }: { cards: AnkiCard[] }) => {
      rows.push(...cards);
      return { savedIds: [], duplicatedIds: cards.map(c => c.id) };
    });
    render(<DesktopCardDraft {...props} />);
    fireEvent.click(await screen.findByTestId('desktop-save-cards'));
    await screen.findByText('desktop.saveOverlap');
    expect(screen.queryByText('desktop.saved 1')).toBeNull();
    expect(screen.queryByText('desktop.saveConflict')).toBeNull();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('keeps the local edit and conflict when the request finishes while unmounted', async () => {
    const first = render(<DesktopCardDraft {...props} />);
    fireEvent.click(await screen.findByTestId('desktop-edit-card'));
    fireEvent.change(screen.getByLabelText('desktop.back'), { target: { value: 'My version' } });
    const verify = gate();
    load.mockImplementationOnce(async () => {
      await verify.promise;
      return [...rows];
    });
    rows.push({
      id: 'desktop-cards-demo-0', front: 'Which compound?', back: 'Peer version',
      tags: [], images: [], extra_fields: { _deck: 'Biology' },
    });
    fireEvent.click(screen.getByTestId('desktop-save-cards'));
    first.unmount();
    await act(async () => { verify.release(); });
    render(<DesktopCardDraft {...props} />);
    await screen.findByText('desktop.saveConflict');
    expect(screen.getByRole('alert').textContent).toContain('My version');
    fireEvent.click(screen.getByText('desktop.openCards'));
    expect(screen.getByText('Peer version')).toBeTruthy();
    expect(save).not.toHaveBeenCalled();
  });

  it('requires a separate deck decision before saving the remaining card', async () => {
    const first = render(<DesktopCardDraft {...props} />);
    fireEvent.click(await screen.findByRole('button', { name: 'desktop.selectCandidate 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'desktop.selectCandidate 2' }));
    rows.push({
      id: 'desktop-cards-demo-0', front: 'Which compound?', back: 'NADPH',
      tags: [], images: [], extra_fields: { _deck: 'Shared deck' },
    });
    fireEvent.click(screen.getByTestId('desktop-save-cards'));
    await screen.findByText('desktop.deckChanged');
    expect(screen.getByRole('alert').textContent).toContain('Biology → Shared deck');
    expect((screen.getByTestId('desktop-deck') as HTMLInputElement).value).toBe('Biology');
    fireEvent.click(screen.getByTestId('desktop-save-cards'));
    first.unmount();
    render(<DesktopCardDraft {...props} />);
    fireEvent.click(await screen.findByTestId('desktop-confirm-deck'));
    expect(save).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('desktop-save-cards'));
    await screen.findByText('desktop.saved 2');
    expect(rows[1]?.extra_fields?._deck).toBe('Shared deck');
  });

  it.each(['missing', 'denied'])('requires consent with %s Web Locks and remembers a lost response', async mode => {
    setLocks(mode === 'missing' ? undefined : {
      request: () => Promise.reject(new DOMException('disabled', 'SecurityError')),
    });
    save.mockImplementationOnce(async ({ cards }: { cards: AnkiCard[] }) => {
      rows.push(...cards);
      throw new Error('lost response');
    });
    const first = render(<DesktopCardDraft {...props} />);
    fireEvent.click(await screen.findByTestId('desktop-save-cards'));
    await screen.findByText('desktop.saveWithoutLock');
    expect(save).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('desktop-save-unlocked'));
    await screen.findByText('desktop.saveUnverified');
    expect(save).toHaveBeenCalledTimes(1);
    first.unmount();
    render(<DesktopCardDraft {...props} />);
    await screen.findByText('desktop.saveUnverified');
    expect(screen.queryByText('desktop.saved 1')).toBeNull();
  });

  it('reports the first failed item even if a later item was a duplicate', async () => {
    save.mockResolvedValueOnce({
      savedIds: [], failed: [{ id: 'desktop-cards-demo-0', error: 'failed' }],
      cardIdMappings: [{ inputId: 'desktop-cards-demo-1', persistedId: 'other' }],
    });
    render(<DesktopCardDraft {...props} />);
    fireEvent.click(await screen.findByRole('button', { name: 'desktop.selectCandidate 2' }));
    fireEvent.click(screen.getByTestId('desktop-save-cards'));
    await screen.findByText('desktop.saveError');
    expect(screen.queryByText('desktop.duplicateCard')).toBeNull();
  });

  it('checks a new cloze edit against the library after a failed Basic submission', async () => {
    save.mockRejectedValueOnce(new Error('rejected'));
    const first = render(<DesktopCardDraft {...props} />);
    fireEvent.click(await screen.findByTestId('desktop-save-cards'));
    await screen.findByText('desktop.saveError');
    fireEvent.click(screen.getByTestId('desktop-format-cloze'));
    fireEvent.click(screen.getByTestId('desktop-edit-card'));
    fireEvent.change(screen.getByLabelText('desktop.front'), { target: { value: 'Recent ___ edit' } });
    rows.push({
      id: 'desktop-cards-demo-0', front: 'Which compound?', back: 'NADPH',
      tags: [], images: [], extra_fields: { _deck: 'Biology' },
    });
    first.unmount();
    render(<DesktopCardDraft {...props} />);
    await screen.findByText('desktop.saveConflict');
    expect(screen.getByRole('alert').textContent).toContain('Recent');
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('does not flag a saved Basic edit when another card switches to cloze', async () => {
    render(<DesktopCardDraft {...props} />);
    fireEvent.click(await screen.findByTestId('desktop-edit-card'));
    fireEvent.change(screen.getByLabelText('desktop.front'), { target: { value: 'Basic revision' } });
    fireEvent.click(screen.getByTestId('desktop-save-cards'));
    fireEvent.click(await screen.findByText('desktop.reviewRemaining 1'));
    fireEvent.click(screen.getByTestId('desktop-format-cloze'));
    expect(screen.getByText('desktop.saved 1')).toBeTruthy();
    expect(screen.queryByText('desktop.saveConflict')).toBeNull();
  });

  it('recovers the first of two overlapping edits with both prompt formats', async () => {
    const first = render(<DesktopCardDraft {...props} />);
    await screen.findByTestId('desktop-edit-card');
    const second = render(<DesktopCardDraft {...props} />);
    await waitFor(() => expect(screen.getAllByTestId('desktop-edit-card')).toHaveLength(2));
    fireEvent.click(screen.getAllByTestId('desktop-format-cloze')[0]!);
    fireEvent.click(screen.getAllByTestId('desktop-edit-card')[0]!);
    fireEvent.change(screen.getByLabelText('desktop.front'), { target: { value: 'First ___ prompt' } });
    fireEvent.click(screen.getAllByTestId('desktop-format-basic')[0]!);
    fireEvent.change(screen.getByLabelText('desktop.front'), { target: { value: 'First question' } });
    fireEvent.change(screen.getByLabelText('desktop.back'), { target: { value: 'First answer' } });
    fireEvent.click(screen.getAllByTestId('desktop-edit-card')[1]!);
    fireEvent.change(screen.getAllByLabelText('desktop.back')[1]!, { target: { value: 'Second answer' } });
    fireEvent.click(screen.getAllByTestId('desktop-save-cards')[1]!);
    await screen.findByText('desktop.saveConflict');
    first.unmount();
    second.unmount();
    render(<DesktopCardDraft {...props} />);
    await screen.findByText('desktop.saveConflict');
    const local = screen.getByRole('alert').textContent;
    expect(local).toContain('First ___ prompt');
    expect(local).toContain('First question');
    expect(local).toContain('First answer');
    expect(rows[0]?.back).toEqual('Second answer');
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('does not redisplay a dismissed draft until the user restores it', async () => {
    const first = render(<DesktopCardDraft {...props} />);
    await screen.findByTestId('desktop-edit-card');
    const second = render(<DesktopCardDraft {...props} />);
    await waitFor(() => expect(screen.getAllByTestId('desktop-edit-card')).toHaveLength(2));
    fireEvent.click(screen.getAllByTestId('desktop-edit-card')[0]!);
    fireEvent.change(screen.getByLabelText('desktop.back'), { target: { value: 'Private change' } });
    fireEvent.click(screen.getAllByText('desktop.discard')[0]!);
    fireEvent.click(screen.getByTestId('desktop-save-cards'));
    await screen.findByText('desktop.saved 1');
    expect(screen.queryByText('Private change')).toBeNull();
    first.unmount();
    second.unmount();
    render(<DesktopCardDraft {...props} />);
    fireEvent.click(await screen.findByText('desktop.restore'));
    await screen.findByText('desktop.saveConflict');
    expect(screen.getByRole('alert').textContent).toContain('Private change');
  });

  it.each(['Source', 'Quote', '_source_quote_status'])('checks the stored %s even with identical content', async key => {
    render(<DesktopCardDraft {...props} />);
    const button = await screen.findByTestId('desktop-save-cards');
    rows.push({
      id: 'desktop-cards-demo-0', front: 'Which compound?', back: 'NADPH', tags: [], images: [],
      extra_fields: {
        _deck: 'Biology', Source: 'Biology.pdf · p. 17', Quote: 'Measured excerpt',
        _source_quote_status: 'matched', [key]: 'different',
      },
    });
    fireEvent.click(button);
    await screen.findByText('desktop.saveConflict');
    expect(screen.getByRole('alert').textContent).toContain('Measured excerpt');
    expect(save).not.toHaveBeenCalled();
  });

  it('keeps a warning after a locked request loses its reply despite identical read-back', async () => {
    save.mockImplementationOnce(async ({ cards }: { cards: AnkiCard[] }) => {
      rows.push(...cards);
      throw new Error('missing reply');
    });
    const first = render(<DesktopCardDraft {...props} />);
    fireEvent.click(await screen.findByTestId('desktop-save-cards'));
    await screen.findByText('desktop.saveUnverified');
    first.unmount();
    render(<DesktopCardDraft {...props} />);
    await screen.findByText('desktop.saveUnverified');
    expect(screen.queryByText('desktop.saved 1')).toBeNull();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('keeps a deleted card out of a retry and shows the failed card by its original ID', async () => {
    rows.push({
      id: 'desktop-cards-demo-0', front: 'Which compound?', back: 'NADPH',
      tags: [], images: [], extra_fields: { _deck: 'Biology' },
    });
    render(<DesktopCardDraft {...props} />);
    fireEvent.click(await screen.findByText('desktop.reviewRemaining 1'));
    fireEvent.click(screen.getByRole('checkbox'));
    rows = [];
    save.mockRejectedValueOnce(new Error('rejected'));
    fireEvent.click(screen.getByTestId('desktop-save-cards'));
    await screen.findByText('desktop.saveError');
    fireEvent.click(screen.getByTestId('desktop-edit-card'));
    expect((screen.getByLabelText('desktop.front') as HTMLTextAreaElement).value).toEqual('Where?');
    fireEvent.click(screen.getByTestId('desktop-save-cards'));
    await screen.findByText('desktop.saved 1');
    expect(rows.map(row => row.id)).toEqual(['desktop-cards-demo-1']);
  });

  it('deselects a removed card for a parked view after the other view has already seen the deletion', async () => {
    rows.push({
      id: 'desktop-cards-demo-0', front: 'Which compound?', back: 'NADPH',
      tags: [], images: [], extra_fields: { _deck: 'Biology' },
    });
    const first = render(<DesktopCardDraft {...props} />);
    await screen.findByText('desktop.reviewRemaining 1');
    const second = render(<DesktopCardDraft {...props} />);
    await waitFor(() => expect(screen.getAllByText('desktop.reviewRemaining 1')).toHaveLength(2));
    fireEvent.click(screen.getAllByText('desktop.reviewRemaining 1')[1]!);
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByTestId('desktop-edit-card'));
    fireEvent.change(screen.getByLabelText('desktop.back'), { target: { value: 'Parked edit' } });
    second.unmount();
    fireEvent.click(screen.getByText('desktop.reviewRemaining 1'));
    fireEvent.click(screen.getByRole('checkbox'));
    rows = [];
    save.mockRejectedValueOnce(new Error('rejected'));
    fireEvent.click(screen.getByTestId('desktop-save-cards'));
    await screen.findByText('desktop.saveError');
    render(<DesktopCardDraft {...props} />);
    await waitFor(() => expect(screen.getAllByTestId('desktop-save-cards')).toHaveLength(2));
    first.unmount();
    fireEvent.click(screen.getByTestId('desktop-save-cards'));
    await screen.findByText('desktop.saved 1');
    expect(rows.map(row => [row.id, row.back])).toEqual([['desktop-cards-demo-1', 'Parked edit']]);
  });

  it('resumes distinct edits when both virtualized views remount in one commit', async () => {
    const twoViews = <><DesktopCardDraft {...props} /><DesktopCardDraft {...props} /></>;
    const first = render(twoViews);
    await waitFor(() => expect(screen.getAllByTestId('desktop-edit-card')).toHaveLength(2));
    for (const button of screen.getAllByTestId('desktop-edit-card')) fireEvent.click(button);
    fireEvent.change(screen.getAllByLabelText('desktop.back')[0]!, { target: { value: 'Left edit' } });
    fireEvent.change(screen.getAllByLabelText('desktop.back')[1]!, { target: { value: 'Right edit' } });
    first.unmount();
    render(twoViews);
    await screen.findByText('Left edit');
    expect(screen.getByText('Right edit')).toBeTruthy();
  });

  it('does not copy an active edit into a new view when the original is dismissed', async () => {
    render(<DesktopCardDraft {...props} />);
    fireEvent.click(await screen.findByTestId('desktop-edit-card'));
    fireEvent.change(screen.getByLabelText('desktop.back'), { target: { value: 'Only my view' } });
    render(<DesktopCardDraft {...props} />);
    await waitFor(() => expect(screen.getAllByTestId('desktop-edit-card')).toHaveLength(2));
    fireEvent.click(screen.getAllByText('desktop.discard')[0]!);
    expect(screen.queryByText('Only my view')).toBeNull();
    expect(screen.getByText('NADPH')).toBeTruthy();
  });

  it('keeps the deck and format of a parked view without text edits', async () => {
    render(<DesktopCardDraft {...props} />);
    await screen.findByTestId('desktop-format-cloze');
    const peer = render(<DesktopCardDraft {...props} />);
    await waitFor(() => expect(screen.getAllByTestId('desktop-format-cloze')).toHaveLength(2));
    fireEvent.click(screen.getAllByTestId('desktop-format-cloze')[1]!);
    fireEvent.change(screen.getAllByTestId('desktop-deck')[1]!, { target: { value: 'Chosen deck' } });
    peer.unmount();
    fireEvent.click(screen.getByTestId('desktop-edit-card'));
    fireEvent.change(screen.getByLabelText('desktop.back'), { target: { value: 'New answer' } });
    render(<DesktopCardDraft {...props} />);
    await waitFor(() => expect(screen.getAllByTestId('desktop-deck')).toHaveLength(2));
    expect((screen.getAllByTestId('desktop-deck')[1] as HTMLInputElement).value).toEqual('Chosen deck');
    expect(screen.getAllByTestId('desktop-format-cloze')[1]!.getAttribute('aria-pressed')).toEqual('true');
  });

  it('remembers a save and removal while another view is parked without undoing explicit reselection', async () => {
    render(<DesktopCardDraft {...props} />);
    await screen.findByTestId('desktop-save-cards');
    const second = render(<DesktopCardDraft {...props} />);
    await waitFor(() => expect(screen.getAllByTestId('desktop-save-cards')).toHaveLength(2));
    second.unmount();
    fireEvent.click(screen.getByTestId('desktop-save-cards'));
    fireEvent.click(await screen.findByText('desktop.reviewRemaining 1'));
    fireEvent.click(screen.getByRole('checkbox'));
    rows = [];
    save.mockRejectedValueOnce(new Error('rejected'));
    fireEvent.click(screen.getByTestId('desktop-save-cards'));
    await screen.findByText('desktop.saveError');
    const resumed = render(<DesktopCardDraft {...props} />);
    await waitFor(() => expect(screen.getAllByTestId('desktop-save-cards')).toHaveLength(2));
    const parked = screen.getAllByRole('button', { name: 'desktop.selectCandidate 1' })[1]!;
    expect(parked.getAttribute('aria-pressed')).toEqual('false');
    fireEvent.click(parked);
    resumed.unmount();
    render(<DesktopCardDraft {...props} />);
    await waitFor(() => expect(screen.getAllByTestId('desktop-save-cards')).toHaveLength(2));
    expect(screen.getAllByRole('button', { name: 'desktop.selectCandidate 1' })[1]!.getAttribute('aria-pressed')).toEqual('true');
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('remembers a verified save after every view unmounts even if the reply was lost', async () => {
    const reply = gate();
    const checked = gate();
    save.mockImplementationOnce(async ({ cards }: { cards: AnkiCard[] }) => {
      await reply.promise;
      rows.push(...cards);
      throw new Error('reply lost');
    });
    const view = render(<DesktopCardDraft {...props} />);
    const button = await screen.findByTestId('desktop-save-cards');
    load.mockResolvedValueOnce([]).mockImplementationOnce(async () => {
      checked.release();
      return [...rows];
    });
    fireEvent.click(button);
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    view.unmount();
    await act(async () => { reply.release(); await checked.promise; });
    expect(rows).toHaveLength(1);
    rows = [];
    render(<DesktopCardDraft {...props} />);
    const first = await screen.findByRole('button', { name: 'desktop.selectCandidate 1' });
    expect(first.getAttribute('aria-pressed')).toEqual('false');
    expect((screen.getByTestId('desktop-save-cards') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(first);
    fireEvent.click(screen.getByTestId('desktop-save-cards'));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  });

  it('keeps a confirmed ID across a failed read-back and a later empty list', async () => {
    render(<DesktopCardDraft {...props} />);
    const button = await screen.findByTestId('desktop-save-cards');
    load.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(button);
    const retry = await screen.findByText('desktop.checkSaved');
    expect(rows).toHaveLength(1);
    rows = [];
    fireEvent.click(retry);
    const first = await screen.findByRole('button', { name: 'desktop.selectCandidate 1' });
    expect(first.getAttribute('aria-pressed')).toEqual('false');
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('focuses the submitted card when a different card seen at preflight disappears', async () => {
    render(<DesktopCardDraft {...props} />);
    fireEvent.click(await screen.findByRole('button', { name: 'desktop.selectCandidate 2' }));
    rows.push({
      id: 'desktop-cards-demo-0', front: 'Which compound?', back: 'NADPH',
      tags: [], images: [], extra_fields: { _deck: 'Biology' },
    });
    save.mockImplementationOnce(async () => { rows = []; throw new Error('rejected'); });
    fireEvent.click(screen.getByTestId('desktop-save-cards'));
    await screen.findByText('desktop.saveError');
    expect(save).toHaveBeenCalledWith(expect.objectContaining({
      cards: [expect.objectContaining({ id: 'desktop-cards-demo-1' })],
    }));
    fireEvent.click(screen.getByTestId('desktop-edit-card'));
    expect((screen.getByLabelText('desktop.front') as HTMLTextAreaElement).value).toEqual('Where?');
    fireEvent.click(screen.getByTestId('desktop-save-cards'));
    await screen.findByText('desktop.saved 1');
    expect(rows.map(row => row.id)).toEqual(['desktop-cards-demo-1']);
  });

  it('retains the selection when no persisted ID was ever observed', async () => {
    save.mockRejectedValueOnce(new Error('rejected'));
    render(<DesktopCardDraft {...props} />);
    fireEvent.click(await screen.findByTestId('desktop-save-cards'));
    await screen.findByText('desktop.saveError');
    expect(screen.getByRole('button', { name: 'desktop.selectCandidate 1' }).getAttribute('aria-pressed')).toEqual('true');
    fireEvent.click(screen.getByTestId('desktop-save-cards'));
    await screen.findByText('desktop.saved 1');
    expect(save).toHaveBeenCalledTimes(2);
  });

  it.each(['default', 'reselected'])('checks a stale active %s selection before sending', async mode => {
    const both = { ...props, toolOutput: { ...(props.toolOutput as object), matched: [true, true] } };
    render(<DesktopCardDraft {...both} />);
    const saveButton = await screen.findByTestId('desktop-save-cards');
    rows.push({
      id: 'desktop-cards-demo-0', front: 'Which compound?', back: 'NADPH',
      tags: [], images: [], extra_fields: { _deck: 'Biology' },
    });
    const sibling = render(<DesktopCardDraft {...both} />);
    await screen.findByText('desktop.saved 1');
    rows = [];
    if (mode === 'reselected') {
      const button = screen.getByRole('button', { name: 'desktop.selectCandidate 1' });
      fireEvent.click(button);
      fireEvent.click(button);
    }
    fireEvent.click(saveButton);
    const ids = mode === 'default' ? ['desktop-cards-demo-1'] : ['desktop-cards-demo-0', 'desktop-cards-demo-1'];
    await waitFor(() => expect(rows.map(row => row.id)).toEqual(ids));
    expect(save).toHaveBeenCalledTimes(1);
    sibling.unmount();
  });

  it('keeps a manual reselection when the first editor finishes reading after it unmounted', async () => {
    const previous = {
      id: 'desktop-cards-demo-0', front: 'Which compound?', back: 'NADPH',
      tags: [], images: [], extra_fields: { _deck: 'Biology' },
    };
    const slow = gate();
    load.mockImplementationOnce(async () => { await slow.promise; return [previous]; });
    const first = render(<DesktopCardDraft {...props} />);
    first.unmount();
    rows.push(previous);
    const second = render(<DesktopCardDraft {...props} />);
    await screen.findByText('desktop.saved 1');
    second.unmount();
    rows = [];
    const third = render(<DesktopCardDraft {...props} />);
    const button = await screen.findByRole('button', { name: 'desktop.selectCandidate 1' });
    expect(button.getAttribute('aria-pressed')).toEqual('false');
    fireEvent.click(button);
    third.unmount();
    await act(async () => { slow.release(); });
    render(<DesktopCardDraft {...props} />);
    const selected = await screen.findByRole('button', { name: 'desktop.selectCandidate 1' });
    expect(selected.getAttribute('aria-pressed')).toEqual('true');
    fireEvent.click(screen.getByTestId('desktop-save-cards'));
    await screen.findByText('desktop.saved 1');
    expect(rows.map(row => row.id)).toEqual(['desktop-cards-demo-0']);
  });

  it('lets another editor verify the write and resume at the submitted card after the sender unmounts', async () => {
    const first = render(<DesktopCardDraft {...props} />);
    await screen.findByTestId('desktop-save-cards');
    render(<DesktopCardDraft {...props} />);
    await waitFor(() => expect(screen.getAllByTestId('desktop-save-cards')).toHaveLength(2));
    for (const button of screen.getAllByRole('button', { name: 'desktop.selectCandidate 2' })) fireEvent.click(button);
    rows.push({
      id: 'desktop-cards-demo-0', front: 'Which compound?', back: 'NADPH',
      tags: [], images: [], extra_fields: { _deck: 'Biology' },
    });
    load.mockResolvedValueOnce([...rows]).mockRejectedValueOnce(new Error('offline'));
    save.mockImplementationOnce(async () => { rows = []; throw new Error('not sent'); });
    fireEvent.click(screen.getAllByTestId('desktop-save-cards')[0]!);
    await waitFor(() => expect(screen.getAllByText('desktop.checkSaved')).toHaveLength(2));
    first.unmount();
    fireEvent.click(screen.getByText('desktop.checkSaved'));
    await screen.findByText('desktop.saveError');
    fireEvent.click(screen.getByTestId('desktop-edit-card'));
    expect((screen.getByLabelText('desktop.front') as HTMLTextAreaElement).value).toEqual('Where?');
    fireEvent.click(screen.getByTestId('desktop-save-cards'));
    await screen.findByText('desktop.saveUnverified');
    expect(rows.map(row => row.id)).toEqual(['desktop-cards-demo-1']);
  });

  async function staleSecondCard() {
    const both = { ...props, toolOutput: { ...(props.toolOutput as object), matched: [true, true] } };
    render(<DesktopCardDraft {...both} />);
    await screen.findByText('desktop.saveCards 2');
    rows.push({
      id: 'desktop-cards-demo-1', front: 'Where?', back: 'Chloroplast',
      tags: [], images: [], extra_fields: { _deck: 'Biology' },
    });
    const sibling = render(<DesktopCardDraft {...both} />);
    await screen.findByText('desktop.saved 1');
    sibling.unmount();
    rows = [];
  }

  it('explains zero writes and returns to the edited, removed card for explicit reselection', async () => {
    await staleSecondCard();
    fireEvent.click(screen.getByRole('button', { name: 'desktop.selectCandidate 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'desktop.next' }));
    fireEvent.click(screen.getByTestId('desktop-edit-card'));
    fireEvent.change(screen.getByLabelText('desktop.back'), { target: { value: 'Revised' } });
    fireEvent.click(screen.getByText('desktop.saveCards 1'));
    await screen.findByText('desktop.noCardsWritten');
    expect(screen.getByText('desktop.skippedRemoved 2')).toBeTruthy();
    expect(save).toHaveBeenCalledTimes(0);
    expect((screen.getByLabelText('desktop.back') as HTMLTextAreaElement).value).toEqual('Revised');
    const include = screen.getByRole('checkbox') as HTMLInputElement;
    expect(include.checked).toBe(false);
    expect(document.activeElement).toBe(include);
    fireEvent.click(include);
    fireEvent.click(screen.getByText('desktop.saveCards 1'));
    await screen.findByText('desktop.saved 1');
    expect(screen.queryByTestId('desktop-save-summary')).toBeNull();
    expect(rows[0]).toMatchObject({ id: 'desktop-cards-demo-1', back: 'Revised' });
  });

  it.each(['locked', 'unlocked', 'lost receipt'])('reports only confirmed additions after skipping a removed card (%s)', async mode => {
    await staleSecondCard();
    if (mode === 'unlocked') setLocks(undefined);
    if (mode === 'lost receipt') save.mockImplementationOnce(async ({ cards }: { cards: AnkiCard[] }) => {
      rows.push(...cards.map(c => ({ ...c, extra_fields: c.fields })));
      throw new Error('reply lost');
    });
    fireEvent.click(screen.getByText('desktop.saveCards 2'));
    if (mode === 'unlocked') {
      await screen.findByText('desktop.noCardsWritten');
      expect(screen.getByText('desktop.skippedRemoved 2')).toBeTruthy();
      expect(save).toHaveBeenCalledTimes(0);
      fireEvent.click(screen.getByTestId('desktop-save-unlocked'));
    }
    await screen.findByText(mode === 'lost receipt' ? 'desktop.submittedThisTime 1' : 'desktop.addedThisTime 1');
    expect(screen.getByText('desktop.skippedRemoved 2')).toBeTruthy();
    expect(rows.map(row => row.id)).toEqual(['desktop-cards-demo-0']);
    if (mode === 'lost receipt') expect(screen.getByText('desktop.saveUnverified')).toBeTruthy();
  });

  it('distinguishes an already stored card from a removed one when neither is submitted', async () => {
    await staleSecondCard();
    rows.push({
      id: 'desktop-cards-demo-0', front: 'Which compound?', back: 'NADPH',
      tags: [], images: [], extra_fields: { _deck: 'Biology' },
    });
    fireEvent.click(screen.getByText('desktop.saveCards 2'));
    await screen.findByText('desktop.noCardsWritten');
    expect(screen.getByText('desktop.skippedExisting 1')).toBeTruthy();
    expect(screen.getByText('desktop.skippedRemoved 2')).toBeTruthy();
    expect(save).toHaveBeenCalledTimes(0);
    expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false);
  });

  it.each(['existing', 'unlocked', 'deck'])('keeps a sibling editing its original card after a %s preflight', async mode => {
    const sender = render(<DesktopCardDraft {...props} />);
    await screen.findByText('desktop.saveCards 1');
    if (mode !== 'existing') fireEvent.click(screen.getByRole('button', { name: 'desktop.selectCandidate 2' }));
    const peer = render(<DesktopCardDraft {...props} />);
    await waitFor(() => expect(screen.getAllByTestId('desktop-save-cards')).toHaveLength(2));
    fireEvent.click(peer.container.querySelector('[aria-label="desktop.next"]')!);
    fireEvent.click(peer.container.querySelector('[data-testid="desktop-edit-card"]')!);
    const answer = peer.container.querySelectorAll('textarea')[1]!;
    fireEvent.change(answer, { target: { value: 'Only in the second view' } });
    answer.focus();
    if (mode === 'unlocked') setLocks(undefined);
    rows.push({
      id: 'desktop-cards-demo-0', front: 'Which compound?', back: 'NADPH',
      tags: [], images: [], extra_fields: { _deck: mode === 'deck' ? 'Other' : 'Biology' },
    });
    const reading = gate();
    load.mockImplementationOnce(async () => { await reading.promise; return [...rows]; });
    fireEvent.click(sender.container.querySelector('[data-testid="desktop-save-cards"]')!);
    expect(answer.readOnly).toBe(true);
    expect(answer.disabled).toBe(false);
    await act(async () => { reading.release(); });
    await waitFor(() => expect(answer.readOnly).toBe(false));
    expect(save).toHaveBeenCalledTimes(0);
    expect(document.activeElement).toBe(answer);
    expect(peer.container.querySelectorAll('textarea')[1]).toBe(answer);
    expect(answer.value).toEqual('Only in the second view');
    expect(peer.container.querySelector('[data-testid="desktop-save-unlocked"]')).toBeNull();
    if (mode === 'unlocked') expect(screen.getByTestId('desktop-save-unlocked')).toBeTruthy();
    if (mode === 'deck') expect(sender.container.querySelector('[data-testid="desktop-confirm-deck"]')).toBeTruthy();
  });

  function storedCard(index: number): AnkiCard {
    return {
      id: 'desktop-cards-demo-' + index, front: 'Q' + index, back: 'A' + index,
      tags: [], images: [], extra_fields: { _deck: 'Biology' },
    };
  }

  async function openRemaining(selected: number) {
    const cards = Array.from({ length: 5 }, (_, i) => ({
      question: 'Q' + i, answer: 'A' + i, quote: 'Excerpt ' + i, location: 'p. ' + i,
    }));
    const view = render(<DesktopCardDraft {...props}
      toolInput={{ ...props.toolInput, cards }}
      toolOutput={{ source: 'Biology.pdf', sharingEnded: true, matched: cards.map(() => true) }}
    />);
    const panel = within(view.container);
    if (rows.length) fireEvent.click(await panel.findByText('desktop.reviewRemaining ' + (cards.length - rows.length)));
    await panel.findByTestId('desktop-save-cards');
    for (const i of cards.keys()) {
      const toggle = panel.queryByLabelText('desktop.selectCandidate ' + (i + 1));
      if (toggle && i !== selected) fireEvent.click(toggle);
    }
    return panel;
  }

  it.each(['already saved', 'current card saved', 'deck confirmation', 'unlocked confirmation', 'partial write'])(
    'keeps a missing submission in view when another editor verifies it during preflight (%s)', async mode => {
      const sender = await openRemaining(2);
      const peer = await openRemaining(2);
      if (mode === 'unlocked confirmation') fireEvent.click(peer.getByText('4. Q3'));
      fireEvent.click(peer.getByTestId('desktop-edit-card'));
      fireEvent.change(peer.getByLabelText('desktop.back'), { target: { value: 'Peer edit' } });

      const partial = mode === 'partial write';
      if (partial) {
        fireEvent.click(sender.getByLabelText('desktop.selectCandidate 4'));
        fireEvent.click(peer.getByLabelText('desktop.selectCandidate 4'));
      }
      save.mockImplementationOnce(async () => {
        if (partial) rows.push(storedCard(2));
        throw new Error('write failed');
      });
      load.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('read-back failed'));
      fireEvent.click(sender.getByTestId('desktop-save-cards'));
      await peer.findByText('desktop.checkSaved');
      fireEvent.click(sender.getByText('desktop.checkSaved'));
      await sender.findByText('desktop.saveError');
      expect(peer.getByText('desktop.checkSaved')).toBeTruthy();

      if (mode === 'unlocked confirmation') {
        setLocks(undefined);
      } else if (mode === 'deck confirmation') {
        rows = [{ ...storedCard(4), extra_fields: { _deck: 'Other' } }];
      } else {
        fireEvent.click(sender.getByLabelText('desktop.selectCandidate ' + (partial ? 4 : 3)));
        fireEvent.click(sender.getByLabelText('desktop.selectCandidate 5'));
        rows.push(storedCard(4));
        if (mode === 'current card saved') rows.push(storedCard(0));
      }
      fireEvent.click(sender.getByTestId('desktop-save-cards'));
      await peer.findByText(mode === 'deck confirmation' ? 'desktop.deckChanged' : 'desktop.saveError');
      expect(peer.queryByLabelText('desktop.back')).toBeNull();
      expect(peer.getByText(partial ? 'Q3' : 'Q2')).toBeTruthy();
      if (mode === 'current card saved') expect(peer.getByText('Peer edit')).toBeTruthy();
      expect((peer.getByRole('checkbox') as HTMLInputElement).checked).toBe(true);
      expect(save).toHaveBeenCalledTimes(1);
      expect(save).toHaveBeenCalledWith(expect.objectContaining({
        cards: (partial ? [2, 3] : [2]).map(i => expect.objectContaining({ id: 'desktop-cards-demo-' + i })),
      }));
    }
  );

  async function editThirdCard() {
    const panel = await openRemaining(2);
    fireEvent.click(panel.getByLabelText('desktop.next'));
    fireEvent.click(panel.getByTestId('desktop-edit-card'));
    fireEvent.change(panel.getByLabelText('desktop.back'), { target: { value: 'Local answer' } });
    return panel;
  }

  async function saveRestoredEdit(panel: Awaited<ReturnType<typeof editThirdCard>>, unlocked = false) {
    expect((await panel.findByLabelText('desktop.front') as HTMLTextAreaElement).value).toBe('Q2');
    expect((panel.getByLabelText('desktop.back') as HTMLTextAreaElement).value).toBe('Local answer');
    expect((panel.getByRole('checkbox') as HTMLInputElement).checked).toBe(true);
    fireEvent.change(panel.getByLabelText('desktop.back'), { target: { value: 'Final answer' } });
    const left = 5 - rows.length - 1;
    fireEvent.click(panel.getByText('desktop.saveCards 1'));
    if (unlocked) fireEvent.click(await panel.findByTestId('desktop-save-unlocked'));
    await panel.findByText('desktop.reviewRemaining ' + left);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(expect.objectContaining({
      cards: [expect.objectContaining({ id: 'desktop-cards-demo-2', front: 'Q2', back: 'Final answer' })],
    }));
    expect(rows.find(row => row.id === 'desktop-cards-demo-2')?.back).toBe('Final answer');
  }

  it.each(['earlier insertion', 'equal-length replacement', 'unlocked confirmation', 'current card stored'])(
    'tracks a collapsed editor through a sibling preflight with %s', async mode => {
      rows = [storedCard(0)];
      const sender = await openRemaining(mode === 'earlier insertion' ? 1 : mode === 'current card stored' ? 2 : 4);
      const peer = await editThirdCard();
      fireEvent.click(peer.getByText('desktop.closeRemaining'));
      const unlocked = mode === 'unlocked confirmation';
      if (unlocked) {
        setLocks(undefined);
        rows = [];
      } else if (mode === 'equal-length replacement') {
        rows = [storedCard(4)];
      } else {
        rows.push(storedCard(mode === 'earlier insertion' ? 1 : 2));
      }
      fireEvent.click(sender.getByTestId('desktop-save-cards'));
      if (unlocked) await sender.findByTestId('desktop-save-unlocked');
      else await sender.findByText('desktop.noCardsWritten');
      expect(save).not.toHaveBeenCalled();
      if (rows.length) {
        expect(peer.queryByTestId('desktop-card-draft')).toBeNull();
        fireEvent.click(peer.getByText('desktop.reviewRemaining ' + (5 - rows.length)));
      }
      if (mode === 'current card stored') {
        expect(peer.getByText('desktop.saveConflict')).toBeTruthy();
        expect(peer.getByText('Local answer')).toBeTruthy();
        expect(peer.queryByLabelText('desktop.back')).toBeNull();
      } else {
        await saveRestoredEdit(peer, unlocked);
      }
    }
  );

  it('submits the original card after repeated read failures and an equal-length replacement', async () => {
    rows = [storedCard(0)];
    const sender = await editThirdCard();
    load.mockRejectedValueOnce(new Error('preflight failed')).mockRejectedValueOnce(new Error('retry failed'));
    fireEvent.click(sender.getByTestId('desktop-save-cards'));
    fireEvent.click(await sender.findByText('desktop.checkSaved'));
    await sender.findByText('desktop.checkSaved');
    rows = [storedCard(4)];
    expect(save).not.toHaveBeenCalled();
    fireEvent.click(sender.getByText('desktop.checkSaved'));
    await saveRestoredEdit(sender);
  });

  it('does not carry another editor’s provisional skips into a separate save', async () => {
    await staleSecondCard();
    setLocks(undefined);
    const sender = screen.getByTestId('desktop-save-cards');
    fireEvent.click(sender);
    await screen.findByText('desktop.skippedRemoved 2');
    const peer = render(<DesktopCardDraft {...props} />);
    await waitFor(() => expect(screen.getAllByTestId('desktop-save-cards')).toHaveLength(2));
    expect(peer.container.querySelector('[data-testid="desktop-save-summary"]')).toBeNull();
    fireEvent.click(peer.container.querySelector('[data-testid="desktop-save-cards"]')!);
    await waitFor(() => expect(peer.container.querySelector('[data-testid="desktop-save-unlocked"]')).toBeTruthy());
    fireEvent.click(peer.container.querySelector('[data-testid="desktop-save-unlocked"]')!);
    await waitFor(() => expect(screen.getAllByTestId('desktop-cards-saved')).toHaveLength(2));
    expect(screen.queryByTestId('desktop-save-summary')).toBeNull();
    expect(rows.map(row => row.id)).toEqual(['desktop-cards-demo-0']);
  });

  it.each(['locked', 'unlocked'])('keeps a failed %s preflight local to its sender', async mode => {
    if (mode === 'unlocked') setLocks(undefined);
    const sender = render(<DesktopCardDraft {...props} />);
    await screen.findByTestId('desktop-save-cards');
    const peer = render(<DesktopCardDraft {...props} />);
    await waitFor(() => expect(screen.getAllByTestId('desktop-save-cards')).toHaveLength(2));
    fireEvent.click(peer.container.querySelector('[aria-label="desktop.next"]')!);
    fireEvent.click(peer.container.querySelector('[data-testid="desktop-edit-card"]')!);
    const answer = peer.container.querySelectorAll('textarea')[1]!;
    fireEvent.change(answer, { target: { value: 'Peer draft' } });
    answer.focus();
    const button = sender.container.querySelector('[data-testid="desktop-save-cards"]')!;
    if (mode === 'unlocked') {
      fireEvent.click(button);
      await screen.findByTestId('desktop-save-unlocked');
    }
    load.mockRejectedValueOnce(new Error('preflight unavailable'));
    fireEvent.click(mode === 'unlocked' ? screen.getByTestId('desktop-save-unlocked') : button);
    await screen.findByText('desktop.checkSaved');
    expect(save).toHaveBeenCalledTimes(0);
    expect(document.activeElement).toBe(answer);
    expect(peer.container.querySelectorAll('textarea')[1]).toBe(answer);
    expect(answer.value).toEqual('Peer draft');
    expect(answer.readOnly).toBe(false);
    fireEvent.click(screen.getByText('desktop.checkSaved'));
    await waitFor(() => expect(screen.getAllByTestId('desktop-save-cards')).toHaveLength(2));
    expect(peer.container.querySelectorAll('textarea')[1]).toBe(answer);
  });

  it('starts an independent read for a new editor when another editor’s preflight fails', async () => {
    const sender = render(<DesktopCardDraft {...props} />);
    const button = await screen.findByTestId('desktop-save-cards');
    const reading = gate();
    load.mockImplementationOnce(async () => { await reading.promise; throw new Error('offline'); });
    fireEvent.click(button);
    const peer = render(<DesktopCardDraft {...props} />);
    await act(async () => { reading.release(); });
    await waitFor(() => expect(peer.container.querySelector('[data-testid="desktop-save-cards"]')).toBeTruthy());
    expect(screen.getByText('desktop.checkSaved')).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(3);
    expect(save).toHaveBeenCalledTimes(0);
    sender.unmount();
    fireEvent.click(screen.getByTestId('desktop-save-cards'));
    await screen.findByText('desktop.saved 1');
    expect(save).toHaveBeenCalledTimes(1);
  });

  it.each(['removed earlier card', 'stored current card'])('resumes the right editor after retrying a preflight with a %s', async mode => {
    rows.push({
      id: 'desktop-cards-demo-0', front: 'Which compound?', back: 'NADPH',
      tags: [], images: [], extra_fields: { _deck: 'Biology' },
    });
    const view = render(<DesktopCardDraft {...props} />);
    fireEvent.click(await screen.findByText('desktop.reviewRemaining 1'));
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByTestId('desktop-edit-card'));
    fireEvent.change(screen.getByLabelText('desktop.back'), { target: { value: 'My unsaved edit' } });
    load.mockRejectedValueOnce(new Error('preflight failed')).mockRejectedValueOnce(new Error('retry failed'));
    fireEvent.click(screen.getByTestId('desktop-save-cards'));
    fireEvent.click(await screen.findByText('desktop.checkSaved'));
    await screen.findByText('desktop.checkSaved');
    rows = mode === 'removed earlier card' ? [] : [{
      id: 'desktop-cards-demo-1', front: 'Where?', back: 'Library version',
      tags: [], images: [], extra_fields: { _deck: 'Biology' },
    }];
    fireEvent.click(screen.getByText('desktop.checkSaved'));
    if (mode === 'removed earlier card') {
      const front = await screen.findByLabelText('desktop.front') as HTMLTextAreaElement;
      expect(front.value).toEqual('Where?');
      expect((screen.getByLabelText('desktop.back') as HTMLTextAreaElement).value).toEqual('My unsaved edit');
    } else {
      await screen.findByText('desktop.saveConflict');
      expect(screen.getByText('My unsaved edit')).toBeTruthy();
      fireEvent.click(screen.getByText('desktop.reviewRemaining 1'));
      expect(view.container.querySelector('textarea')).toBeNull();
    }
    expect(save).toHaveBeenCalledTimes(0);
  });
});
