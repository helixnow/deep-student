import React from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QuestionFavoritesView } from '../QuestionFavoritesView';

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), notify: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: mocks.notify }));

function list(exam: string) {
  return { questions: [{
    id: 'q-' + exam, exam_id: exam, question_type: 'numeric', content: 'Question ' + exam,
    tags: [], status: 'review', is_favorite: true, structured_data: { answer_value: 7 },
    materials: [{ id: 'm1', content: 'Math', version: 1, images: [] }],
  }], total: 1 };
}

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('QuestionFavoritesView writes', () => {
  it('uses Enter to unfavorite the displayed question, preserving its fields and restoring it after failure', async () => {
    const user = userEvent.setup();
    mocks.invoke.mockResolvedValue(list('one'));
    const onSelectQuestion = vi.fn();
    const onToggleFavorite = vi.fn().mockRejectedValueOnce(new Error('private details'));
    render(<QuestionFavoritesView examId="one" {...{ onSelectQuestion, onToggleFavorite }} />);
    const star = await screen.findByRole('button', { name: '取消收藏' });
    star.focus();
    await user.keyboard('{Enter}');
    expect(onSelectQuestion).not.toHaveBeenCalled();
    expect(onToggleFavorite).toHaveBeenCalledWith('q-one', false, expect.objectContaining({
      content: 'Question one', structured_data: { answer_value: 7 }, materials: list('one').questions[0]!.materials,
    }));
    await waitFor(() => expect(mocks.notify).toHaveBeenCalledWith('error', expect.not.stringContaining('private details')));
    expect(screen.getByText('Question one')).toBeInTheDocument();
  });

  it.each(['failure', 'success'])('does not reload or roll back the previous set after a late %s', async outcome => {
    const user = userEvent.setup();
    mocks.invoke.mockResolvedValueOnce(list('one')).mockResolvedValueOnce(list('two'));
    let complete!: () => void;
    const onToggleFavorite = vi.fn(() => new Promise<void>((resolve, reject) => {
      complete = () => outcome === 'success' ? resolve() : reject(new Error('write failed'));
    }));
    const view = render(<QuestionFavoritesView examId="one" onToggleFavorite={onToggleFavorite} />);
    await user.click(await screen.findByRole('button', { name: '取消收藏' }));
    expect(screen.queryByText('Question one')).toBeNull();
    view.rerender(<QuestionFavoritesView examId="two" onToggleFavorite={onToggleFavorite} />);
    await screen.findByText('Question two');
    await act(async () => complete());
    expect(screen.getByText('Question two')).toBeInTheDocument();
    expect(mocks.invoke).toHaveBeenCalledTimes(2);
    expect(mocks.notify).not.toHaveBeenCalled();
  });
});
