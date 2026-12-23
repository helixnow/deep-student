import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { invokeMock, labTemplate, redactionTemplate, templateState } = vi.hoisted(() => {
  const lab = {
    id: 'design-lab',
    fields: ['Subject', 'Question', 'optiona', 'optionb', 'optionc', 'optiond', 'correct', 'explanation'],
    note_type: 'Basic',
  };
  const redaction = {
    id: 'design-redaction',
    fields: ['Header', 'Text', 'Extra'],
    note_type: 'Cloze',
  };
  return {
    invokeMock: vi.fn(async (_cmd: string, _payload?: unknown) => null as unknown),
    labTemplate: lab,
    redactionTemplate: redaction,
    templateState: { lab, initialLoadPending: false },
  };
});

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));
vi.mock('@/data/ankiTemplates', () => ({
  templateManager: {
    get isInitialLoadPending() { return templateState.initialLoadPending; },
    getTemplateById: (id: string) => id === 'design-lab' ? templateState.lab : undefined,
  },
}));
vi.mock('@/components/anki/AnkiTemplateCardFace', () => ({
  AnkiTemplateCardFace: () => <div data-testid="card-face" />,
}));
vi.mock('@/hooks/useAnkiTemplateLoader', () => ({
  useAnkiTemplateLoader: (templateId?: string | null) => ({
    template: templateId === 'design-redaction' ? redactionTemplate : templateState.lab,
    loading: false,
  }),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => ({
      'card.noBack': '无背面',
      'card.untitled': '无正面',
      'session.again': '重来',
      'session.back': '背面',
      'session.cancelEdit': '取消',
      'session.easy': '简单',
      'session.edit': '编辑卡片',
      'session.exit': '退出',
      'session.front': '正面',
      'session.good': '良好',
      'session.hard': '困难',
      'session.progress': '复习进度',
      'session.saveEdit': '保存',
      'session.showBack': '显示背面',
      'session.showFront': '显示正面',
      'session.suspend': '暂停卡片',
      'session.undo': '撤销评分',
    }[key] ?? key),
  }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));

import { ReviewSessionScreen } from '../screens/ReviewSessionScreen';
import { useFsrsReviewStore, type ReviewCard } from '../store/fsrsReviewStore';

function seedCard(card: ReviewCard): void {
  useFsrsReviewStore.setState({
    screen: 'session',
    dueCards: [card],
    dueTotal: 1,
    queue: [card],
    queueIndex: 0,
    flipped: false,
    loading: false,
    ratingBusy: false,
    error: null,
    errorKind: null,
    lastRated: null,
    lastReview: null,
    lastSuspended: null,
    retryBatchRequest: null,
    sessionRatedCount: 0,
    sessionAgainCount: 0,
    remainingDueAfterSession: null,
    ratingPreviews: null,
    lastSchedule: null,
  });
}

describe('ReviewSessionScreen template-aware editing', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(null);
    templateState.lab = labTemplate;
    templateState.initialLoadPending = false;
  });

  it('edits a named field alone, preserving unedited data in the review and due queues', async () => {
    templateState.lab = { ...labTemplate, fields: ['Front', 'Back', 'Tags', 'Notes', '例句', '读音'] };
    const original = {
      id: 'word', ankiCardId: 'anki-word', front: '文具', back: 'stationery', templateId: 'design-lab',
      tags: ['a,b'], extraFields: { _deck: '听写', Notes: '名词', 例句: 'Buy ___.', 读音: '重读首音节', _note_key: 'keep' },
    };
    seedCard(original);
    render(<ReviewSessionScreen />);
    fireEvent.click(screen.getByTestId('fc-review-more-actions'));
    fireEvent.click(screen.getByTestId('fc-review-edit'));
    expect(screen.getByLabelText('例句')).toHaveValue('Buy ___.');
    expect(screen.getByTestId('fc-edit-mode-cloze')).toBeDisabled();
    expect(screen.getByTestId('fc-edit-insert-cloze')).toBeDisabled();
    expect(screen.queryByLabelText('_deck')).toBeNull();
    fireEvent.change(screen.getByLabelText('例句'), { target: { value: 'Buy some ___.' } });
    fireEvent.change(screen.getByLabelText('读音'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    const expectedFields = { ...original.extraFields, Front: '文具', Back: 'stationery', 例句: 'Buy some ___.', 读音: '' };
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith('update_anki_card', {
      card: expect.objectContaining({ id: 'anki-word', tags: ['a,b'], extra_fields: expectedFields }),
    }));
    expect(useFsrsReviewStore.getState().queue[0].extraFields).toEqual(expectedFields);
    expect(useFsrsReviewStore.getState().dueCards[0].extraFields).toEqual(expectedFields);
  });

  it('rejects an incompatible conversion before writing a templated manual card', async () => {
    const original = {
      id: 'word', ankiCardId: 'anki-word', front: '文具', back: 'stationery', templateId: 'dictation',
      extraFields: { _source_origin: 'manual', 例句: 'Buy ___.' },
    };
    seedCard(original);
    const updated = await useFsrsReviewStore.getState().updateCurrentCard(
      '{{c1::文具}}', 'stationery', { note_type: 'Basic', fields: ['Front', 'Back', '例句'] },
      { forceCloze: true, templateFields: { 例句: 'NEW' } },
    );
    expect(updated).toBe(false);
    expect(invokeMock).not.toHaveBeenCalled();
    expect(useFsrsReviewStore.getState().queue).toEqual([original]);
  });

  it('saves the imported reverse card with its own direction and no undefined text field', async () => {
    const extraFields = {
      _anki_fields: '["Front","Back","Source"]', _anki_reversed: '1', AnkiCardOrd: '1', Source: '植物生理 第 7 页',
    };
    seedCard({ id: 'state-reverse', ankiCardId: 'anki-reverse', front: '三碳化合物', back: 'C3', extraFields });
    const saved = await useFsrsReviewStore.getState().updateCurrentCard('三碳化合物', 'C3', null);
    expect(saved).toBe(true);
    expect(invokeMock).toHaveBeenCalledWith('update_anki_card', {
      card: expect.objectContaining({ id: 'anki-reverse', front: '三碳化合物', back: 'C3', extra_fields: extraFields }),
    });
    expect(invokeMock).not.toHaveBeenCalledWith('update_anki_card', {
      card: expect.objectContaining({ text: undefined }),
    });
  });

  it('preserves an in-progress draft when the same card template refreshes', () => {
    seedCard({
      id: 'state-refresh',
      ankiCardId: 'anki-refresh',
      front: 'core question',
      back: 'core answer',
      templateId: 'design-lab',
      extraFields: {
        Question: 'Stored question',
        explanation: 'Stored explanation',
      },
    });

    const view = render(<ReviewSessionScreen />);
    fireEvent.click(screen.getByTestId('fc-review-more-actions'));
    fireEvent.click(screen.getByTestId('fc-review-edit'));
    fireEvent.change(screen.getByLabelText('正面'), { target: { value: 'Unsaved draft' } });

    templateState.lab = { ...labTemplate };
    view.rerender(<ReviewSessionScreen />);

    expect(screen.getByLabelText('正面')).toHaveValue('Unsaved draft');
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.queryByTestId('fc-review-more-actions')).toBeNull();
    expect(screen.queryByRole('button', { name: '退出' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '保存' })).toBeInTheDocument();
  });

  it('edits a missed card with the fields it displayed, even after navigating to a different template', async () => {
    seedCard({
      id: 'missed', ankiCardId: 'lab-card', templateId: 'design-lab',
      front: 'core', back: 'answer',
      extraFields: {
        Front: 'older mirror', Back: 'older answer',
        Question: 'Visible question', explanation: 'Visible explanation', correct: 'A',
      },
    });
    const first = useFsrsReviewStore.getState().queue[0];
    useFsrsReviewStore.setState({
      queue: [first, {
        id: 'next', ankiCardId: 'next-card', templateId: 'design-redaction',
        front: '{{c1::Oxygen}}', back: '',
      }],
      sessionMode: 'batch', flipped: true,
    });
    invokeMock.mockImplementation(async (cmd: string) => cmd === 'fsrs_rate' ? {
      logId: 'again-log', dueMs: Date.now() + 60_000, cardState: { state: 1 },
    } : null);
    templateState.initialLoadPending = true;
    const view = render(<ReviewSessionScreen />);
    fireEvent.keyDown(window, { key: '1' });
    const edit = await screen.findByTestId('fc-nudge-edit-card');
    expect(edit).toBeDisabled();
    templateState.initialLoadPending = false;
    view.rerender(<ReviewSessionScreen />);
    expect(edit).toBeEnabled();
    fireEvent.click(edit);
    expect(screen.getByLabelText('正面')).toHaveValue('Visible question');
    const back = screen.getByLabelText('背面');
    expect(back).toHaveValue('Visible explanation');
    fireEvent.change(back, { target: { value: 'Revised explanation' } });
    fireEvent.keyDown(back, { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith('update_anki_card', {
      card: expect.objectContaining({
        id: 'lab-card', front: 'Visible question',
        extra_fields: expect.objectContaining({
          Question: 'Visible question', explanation: 'Revised explanation', correct: 'A',
        }),
      }),
    }));
    expect(useFsrsReviewStore.getState().queue[0].id).toBe('next');
  });

  it('opens with design-lab primary fields and saves them through the store payload', async () => {
    seedCard({
      id: 'state-1',
      ankiCardId: 'anki-1',
      front: 'stale core question',
      back: 'stale core explanation',
      templateId: 'design-lab',
      extraFields: {
        Subject: 'Biology',
        Question: 'Actual question',
        optiona: 'A',
        optionb: 'B',
        optionc: 'C',
        optiond: 'D',
        correct: 'A',
        explanation: 'Actual explanation',
        Untouched: 'keep',
      },
    });

    render(<ReviewSessionScreen />);
    fireEvent.click(screen.getByTestId('fc-review-more-actions'));
    fireEvent.click(screen.getByTestId('fc-review-edit'));
    const front = screen.getByLabelText('正面');
    const back = screen.getByLabelText('背面');
    expect(front).toHaveValue('Actual question');
    expect(back).toHaveValue('Actual explanation');

    fireEvent.change(front, { target: { value: 'Edited question' } });
    fireEvent.change(back, { target: { value: '' } });
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
    fireEvent.change(back, { target: { value: 'Edited explanation' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith('update_anki_card', {
      card: expect.objectContaining({
        id: 'anki-1',
        front: 'Edited question',
        back: 'Edited explanation',
        extra_fields: expect.objectContaining({
          Question: 'Edited question',
          explanation: 'Edited explanation',
          Subject: 'Biology',
          Untouched: 'keep',
        }),
      }),
    }));
    expect(useFsrsReviewStore.getState().queue[0]).toEqual(expect.objectContaining({
      front: 'Edited question',
      back: 'Edited explanation',
      extraFields: expect.objectContaining({
        Question: 'Edited question',
        explanation: 'Edited explanation',
      }),
    }));
  });

  it('saves a Cloze card with an empty optional Extra and core back', async () => {
    seedCard({
      id: 'state-empty-extra',
      ankiCardId: 'anki-empty-extra',
      front: 'stale core',
      back: 'Existing revealed answer',
      text: 'Earth {{c1::orbits}} the Sun.',
      templateId: 'design-redaction',
      extraFields: {
        Header: 'SPACE',
        Text: 'Earth {{c1::orbits}} the Sun.',
        Extra: '',
      },
    });

    render(<ReviewSessionScreen />);
    fireEvent.click(screen.getByTestId('fc-review-more-actions'));
    fireEvent.click(screen.getByTestId('fc-review-edit'));
    expect(screen.getByLabelText('背面')).toHaveValue('');
    const save = screen.getByRole('button', { name: '保存' });
    expect(save).toBeEnabled();
    fireEvent.click(save);

    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith('update_anki_card', {
      card: expect.objectContaining({
        id: 'anki-empty-extra',
        back: '',
        text: 'Earth {{c1::orbits}} the Sun.',
        extra_fields: expect.objectContaining({ Extra: '' }),
      }),
    }));
  });

  it('keeps Cloze save disabled until the edited Text has a valid deletion', () => {
    seedCard({
      id: 'state-2',
      ankiCardId: 'anki-2',
      front: 'stale core',
      back: 'stale core',
      text: 'Earth {{c1::orbits}} the Sun.',
      templateId: 'design-redaction',
      extraFields: {
        Header: 'SPACE',
        Text: 'Earth {{c1::orbits}} the Sun.',
        Extra: 'Astronomy note',
      },
    });

    render(<ReviewSessionScreen />);
    fireEvent.click(screen.getByTestId('fc-review-more-actions'));
    fireEvent.click(screen.getByTestId('fc-review-edit'));
    const front = screen.getByLabelText('正面');
    const save = screen.getByRole('button', { name: '保存' });
    expect(front).toHaveValue('Earth {{c1::orbits}} the Sun.');

    fireEvent.change(front, { target: { value: 'Earth orbits the Sun.' } });
    expect(save).toBeDisabled();
    expect(invokeMock).not.toHaveBeenCalledWith('update_anki_card', expect.anything());

    fireEvent.change(front, { target: { value: 'Earth {{c1::orbits}} the Sun.' } });
    expect(save).toBeEnabled();
  });
});
