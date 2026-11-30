import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: vi.fn() },
}));
vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));
vi.mock('@/utils/platform', () => ({
  isMobilePlatform: () => false,
}));
vi.mock('@/features/anki/taskControl', () => ({
  controlDocumentTask: vi.fn(),
}));
vi.mock('@/features/workbench/core/workbenchBus', () => ({
  workbenchBus: { activate: vi.fn() },
}));
vi.mock('../../../anki', () => ({
  saveCardsToLibrary: vi.fn(),
  exportCardsAsApkg: vi.fn(),
  importCardsViaAnkiConnect: vi.fn(),
  logChatAnkiEvent: vi.fn(),
}));

import { buildAnkiGenerationOptions } from '../ankiCardsBlockFields';
import { AnkiCardActionButtons } from '../AnkiCardActionButtons';

describe('Anki cards block hardening', () => {
  afterEach(() => {
    cleanup();
  });

  it('buildAnkiGenerationOptions falls back max_cards_per_mistake to max_cards_per_source before default 3', () => {
    expect(buildAnkiGenerationOptions({ max_cards_per_source: 5 })).toMatchObject({
      deck_name: 'Default',
      note_type: 'Basic',
      enable_images: false,
      max_cards_per_source: 5,
      max_cards_per_mistake: 5,
    });

    expect(buildAnkiGenerationOptions({ max_cards_per_mistake: 2, max_cards_per_source: 6 })).toMatchObject({
      max_cards_per_mistake: 2,
      max_cards_per_source: 6,
    });

    expect(buildAnkiGenerationOptions({})).toMatchObject({
      max_cards_per_mistake: 3,
      max_cards_per_source: 3,
    });
  });

  it('re-enables Add to Library button when deckName changes on a block persisted with empty deck_name', () => {
    const cards = [{ id: 'real-card-1', front: 'Q1', back: 'A1', tags: [] }];
    const data = {
      documentId: 'doc_1',
      deliveryStatus: 'ready' as const,
      options: { deck_name: '' },
    };

    const { rerender } = render(
      <AnkiCardActionButtons
        cards={cards}
        data={data as never}
        blockId="blk_1"
        blockStatus="success"
        isExpanded={false}
        onToggleExpand={vi.fn()}
        retryableTaskCount={0}
        retryStatus="idle"
        retryError={null}
        onRetryFailedSegments={vi.fn(async () => {})}
        deckName="Default"
        onDeckNameChange={vi.fn()}
      />,
    );

    const addedBtn = screen.getByRole('button', { name: 'blocks.ankiCards.addedToLibrary' }) as HTMLButtonElement;
    expect(addedBtn.disabled).toBe(true);

    rerender(
      <AnkiCardActionButtons
        cards={cards}
        data={data as never}
        blockId="blk_1"
        blockStatus="success"
        isExpanded={false}
        onToggleExpand={vi.fn()}
        retryableTaskCount={0}
        retryStatus="idle"
        retryError={null}
        onRetryFailedSegments={vi.fn(async () => {})}
        deckName="Physics"
        onDeckNameChange={vi.fn()}
      />,
    );

    const addBtn = screen.getByRole('button', { name: 'blocks.ankiCards.addToLibrary' }) as HTMLButtonElement;
    expect(addBtn.disabled).toBe(false);
  });
});
