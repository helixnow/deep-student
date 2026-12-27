import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { EssayGradingAPI, type GradingRound } from '@/essay-grading/essayGradingApi';
import { isContentDirty, saveContentNow } from '@/shared/content/contentDirtyRegistry';
import { getSettingStrict } from '@/utils/settingsApi';
import { TauriAPI } from '@/utils/tauriApi';
import { EssayGradingWorkbench } from '../EssayGradingWorkbench';

vi.mock('@/utils/settingsApi', () => ({ getSettingStrict: vi.fn(async () => null) }));
vi.mock('@/utils/tauriApi', () => ({
  TauriAPI: { getSetting: async () => null, saveSetting: vi.fn(async () => {}) },
}));
vi.mock('@/shared/notes', () => ({
  useSaveAsNoteFlow: () => ({ pickerProps: { open: false } }),
  SaveAsNoteFolderPicker: () => null,
}));
vi.mock('@/components/essay-grading/GradingMain', () => ({
  GradingMain: ({ inputText, setInputText, gradingResult }: React.ComponentProps<
    typeof import('@/components/essay-grading/GradingMain').GradingMain
  >) => (
    <>
      <textarea aria-label="Essay" value={inputText} onChange={e => setInputText(e.target.value)} />
      <p>{gradingResult}</p>
    </>
  ),
}));

const id = 'essay-refresh';
const draftKey = `essay.draft.${id}`;
const session = {
  id, title: 'Essay', inputText: '', essayType: 'other', gradeLevel: 'high_school',
  modeId: 'practice', rounds: [], isFavorite: false, createdAt: 1, updatedAt: 2,
};
const round: GradingRound = {
  id: 'round-1', session_id: id, round_number: 1, input_text: 'Graded paragraph',
  grading_result: 'Good opening', overall_score: 80, dimension_scores_json: null, created_at: '2026-01-01',
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  localStorage.removeItem(`essay_draft_${id}`);
});

it.each(['completed', 'interrupted'])('keeps the restored grading round editable when a draft refresh is %s', async phase => {
  const history = Promise.withResolvers<GradingRound[]>();
  const refresh = Promise.withResolvers<null>();
  vi.spyOn(EssayGradingAPI, 'getModels').mockResolvedValue([]);
  vi.spyOn(EssayGradingAPI, 'getGradingModes').mockResolvedValue([]);
  vi.spyOn(EssayGradingAPI, 'getSession').mockResolvedValue({
    id, title: session.title, essay_type: session.essayType, grade_level: session.gradeLevel,
    custom_prompt: null, created_at: round.created_at, updated_at: round.created_at, is_favorite: false, total_rounds: 1,
  });
  vi.spyOn(EssayGradingAPI, 'getRounds').mockReturnValue(history.promise);
  const page = (active: boolean) => <EssayGradingWorkbench dstuMode={{ resourceId: id, session }} isActive={active} />;
  const view = render(page(true));
  const body = screen.getByRole('textbox', { name: 'Essay' });
  await waitFor(() => expect(body.closest('[inert]')).toBeNull());
  expect(body).toHaveValue('');

  // Reopen the tab while history is pending. The graded round arrives before the draft read.
  view.rerender(page(false));
  vi.mocked(getSettingStrict).mockReturnValueOnce(refresh.promise);
  view.rerender(page(true));
  expect(getSettingStrict).toHaveBeenCalledTimes(2);
  expect(getSettingStrict).toHaveBeenLastCalledWith(draftKey);
  await act(async () => { history.resolve([round]); });
  expect(body).toHaveValue(round.input_text);

  if (phase === 'interrupted') view.rerender(page(false));
  await act(async () => { refresh.resolve(null); });
  if (phase === 'interrupted') view.rerender(page(true));
  expect(body.closest('[inert]')).toBeNull();
  expect(body).toHaveValue(round.input_text);
  expect(screen.getByText(round.grading_result)).toBeInTheDocument();
  expect(isContentDirty('essay', id)).toBe(false);

  fireEvent.change(body, { target: { value: 'New revision' } });
  expect(await saveContentNow('essay', id)).toBe(true);
  const write = vi.mocked(TauriAPI.saveSetting).mock.calls.find(([key]) => key === draftKey);
  expect(JSON.parse(write?.[1] ?? 'null')).toMatchObject({ inputText: 'New revision', baseRoundId: round.id });
});
